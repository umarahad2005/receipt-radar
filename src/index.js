'use strict';

/**
 * ReceiptRadar - single Lambda that serves both the UI and the JSON API
 * behind a Lambda Function URL.
 *
 * Extraction uses Amazon Textract's AnalyzeExpense, which is purpose-built for
 * receipts and invoices: it returns typed summary fields (VENDOR_NAME, TOTAL,
 * TAX, INVOICE_RECEIPT_DATE, ...) plus per-line-item ITEM/PRICE/QUANTITY
 * groups. Category is then assigned by a deterministic keyword classifier -
 * see classify() for why that is a feature, not a shortcut.
 *
 * Routes
 *   GET  /              -> the single-page UI
 *   GET  /api/health    -> config echo, useful for debugging a fresh deploy
 *   POST /api/extract   -> {imageBase64, currencyHint, dayFirst} -> expense row
 *   GET  /api/list      -> newest-first receipts for the caller
 *   POST /api/delete    -> {receiptId} removes the row and the image
 *   GET  /api/export    -> everything as a CSV download
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  DeleteCommand,
} = require('@aws-sdk/lib-dynamodb');
const { TextractClient, AnalyzeExpenseCommand } = require('@aws-sdk/client-textract');

const RECEIPTS_BUCKET = process.env.RECEIPTS_BUCKET;
const EXPENSES_TABLE = process.env.EXPENSES_TABLE;
const ENGINE = 'amazon-textract-analyze-expense';

const s3 = new S3Client({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const textract = new TextractClient({});

const MAX_IMAGE_BYTES = 4_500_000; // Function URL request payload ceiling is 6 MB
const USER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

let uiCache = null;
function uiHtml() {
  if (uiCache === null) {
    uiCache = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  }
  return uiCache;
}

// ---------------------------------------------------------------- errors

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(statusCode, payload) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Request body must be JSON.');
  }
}

function requireUserId(event, body) {
  const id =
    (event.headers && (event.headers['x-rr-user'] || event.headers['X-RR-User'])) || body.userId;
  if (!id || !USER_ID_RE.test(id)) {
    throw new HttpError(400, 'Missing or malformed x-rr-user header.');
  }
  return id;
}

// ---------------------------------------------------------------- parsing

function clampString(value, max) {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max) : t;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Handles "PKR 5,908.50", "Rs. 1234", "$12.99", "1,234" and the European
 * "5.908,50".
 *
 * Two traps this walks around. The period in "Rs." is not a decimal point, so
 * stray leading and trailing separators get stripped before anything else. And
 * a lone separator followed by exactly three digits ("1,234" / "1.234") is a
 * thousands group, not a fraction - guessing wrong there is a 1000x error.
 */
function toMoney(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return round2(value);
  if (typeof value !== 'string') return 0;

  const s = value.replace(/[^\d.,]/g, '').replace(/^[.,]+/, '').replace(/[.,]+$/, '');
  if (!s) return 0;

  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  let decimalAt = -1;

  if (lastComma >= 0 && lastDot >= 0) {
    // Both present: the later one is the decimal point, the other groups digits.
    decimalAt = Math.max(lastComma, lastDot);
  } else if (lastComma >= 0 || lastDot >= 0) {
    const at = Math.max(lastComma, lastDot);
    const sep = s[at];
    const tailLength = s.length - at - 1;
    const occurrences = s.split(sep).length - 1;
    decimalAt = occurrences === 1 && tailLength !== 3 ? at : -1;
  }

  const intPart =
    decimalAt >= 0 ? s.slice(0, decimalAt).replace(/[.,]/g, '') : s.replace(/[.,]/g, '');
  const fracPart = decimalAt >= 0 ? s.slice(decimalAt + 1).replace(/[.,]/g, '') : '';

  const n = Number.parseFloat(fracPart ? `${intPart}.${fracPart}` : intPart);
  return Number.isFinite(n) ? round2(Math.abs(n)) : 0;
}

const CURRENCY_WORDS = [
  [/\bPKR\b|\bRS\.?\b|\bRUPEES?\b|₨/i, 'PKR'],
  [/\bUSD\b|\$/i, 'USD'],
  [/\bEUR\b|€/i, 'EUR'],
  [/\bGBP\b|£/i, 'GBP'],
  [/\bAED\b|\bDHS?\b/i, 'AED'],
  [/\bINR\b|₹/i, 'INR'],
  [/\bSAR\b/i, 'SAR'],
];

function detectCurrency(texts, hint) {
  const blob = texts.filter(Boolean).join(' ');
  for (const [re, code] of CURRENCY_WORDS) {
    if (re.test(blob)) return code;
  }
  const h = clampString(hint, 3);
  return h ? h.toUpperCase() : '';
}

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function buildIso(y, m, d) {
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  // Rejects things like 31 February, which roll over to March.
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/**
 * Receipts print dates every way imaginable, and 07/08/2026 is genuinely
 * undecidable without knowing the region. So: resolve what we can from the
 * numbers themselves, fall back to the caller's day-first preference, and
 * report when the answer was a coin flip so the UI can say so.
 */
function parseReceiptDate(raw, dayFirst) {
  const fallback = { date: todayIso(), parsed: false, ambiguous: false };
  const t = clampString(raw, 60);
  if (!t) return fallback;

  // 2026-07-26
  let m = t.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) {
    const iso = buildIso(+m[1], +m[2], +m[3]);
    if (iso) return { date: iso, parsed: true, ambiguous: false };
  }

  // 26 Jul 2026  /  26 July 2026
  m = t.match(/(\d{1,2})[\s-]+([A-Za-z]{3,})\.?,?[\s-]+(\d{2,4})/);
  if (m) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon) {
      const year = +m[3] < 100 ? 2000 + +m[3] : +m[3];
      const iso = buildIso(year, mon, +m[1]);
      if (iso) return { date: iso, parsed: true, ambiguous: false };
    }
  }

  // Jul 26, 2026
  m = t.match(/([A-Za-z]{3,})\.?[\s-]+(\d{1,2})(?:st|nd|rd|th)?,?[\s-]+(\d{2,4})/);
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) {
      const year = +m[3] < 100 ? 2000 + +m[3] : +m[3];
      const iso = buildIso(year, mon, +m[2]);
      if (iso) return { date: iso, parsed: true, ambiguous: false };
    }
  }

  // 26/07/2026 or 07/26/26 - order unknown
  m = t.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    const year = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    let iso = null;
    let ambiguous = false;
    if (a > 12 && b <= 12) {
      iso = buildIso(year, b, a); // must be day-first
    } else if (b > 12 && a <= 12) {
      iso = buildIso(year, a, b); // must be month-first
    } else {
      ambiguous = a !== b; // 05/05 is the same either way
      iso = dayFirst === false ? buildIso(year, a, b) : buildIso(year, b, a);
    }
    if (iso) return { date: iso, parsed: true, ambiguous };
  }

  return fallback;
}

// ---------------------------------------------------------------- category

// Keyword classification instead of an LLM. Two reasons it earns its place:
// the vendor name on a receipt is a near-perfect category signal, and a rule
// you can read is a rule you can correct - no re-prompting, no drift, no
// per-request cost. The trade-off is coverage, so unmatched rows land in
// "Other" honestly rather than being guessed at.
const CATEGORY_RULES = [
  ['Groceries', ['supermarket', 'superstore', 'grocer', 'mart', 'bazaar', 'hyperstar', 'carrefour', 'metro cash', 'imtiaz', 'al-fatah', 'alfatah', 'naheed', 'chase up', 'milk', 'bread', 'eggs', 'rice', 'atta', 'flour', 'sugar', 'vegetable', 'fruit', 'masala', 'cooking oil', 'tea bags', 'yogurt', 'dahi']],
  ['Dining', ['restaurant', 'cafe', 'café', 'coffee', 'pizza', 'burger', 'kfc', 'mcdonald', 'subway', 'bakery', 'biryani', 'karahi', 'bbq', 'barbeque', 'kitchen', 'diner', 'juice', 'dessert', 'shawarma', 'tikka', 'nihari', 'food court', 'bistro', 'grill']],
  ['Fuel', ['petrol', 'diesel', 'fuel', 'filling station', 'gas station', 'pso ', 'shell ', 'total parco', 'attock petroleum', 'hascol', 'cng', 'octane', 'pump']],
  ['Transport', ['uber', 'careem', 'indrive', 'bykea', 'taxi', 'rickshaw', 'metro bus', 'orange line', 'toll', 'parking', 'fare', 'ride']],
  ['Travel', ['hotel', 'motel', 'guest house', 'resort', 'airline', 'airways', 'flight', 'airport', 'boarding pass', 'booking.com', 'travel', 'tours', 'emirates', 'qatar airways', 'pia ']],
  ['Utilities', ['electric', 'wapda', 'lesco', 'k-electric', 'iesco', 'gepco', 'sui gas', 'ssgc', 'sngpl', 'water board', 'internet', 'broadband', 'ptcl', 'stormfiber', 'nayatel', 'jazz', 'zong', 'ufone', 'telenor', 'mobile load', 'easyload', 'recharge', 'utility bill']],
  ['Office', ['stationery', 'stationary', 'printing', 'photocopy', 'photostat', 'cartridge', 'toner', 'courier', 'tcs ', 'leopard', 'dhl', 'fedex', 'office supplies', 'notebook', 'ream', 'binding', 'envelope']],
  ['Health', ['pharmacy', 'medical store', 'chemist', 'clinic', 'hospital', 'diagnostic', 'laborator', 'chughtai', 'shaukat khanum', 'aga khan', 'medicine', 'tablet', 'syrup', 'dental', 'optic', 'doctor', 'physio']],
  ['Entertainment', ['cinema', 'cinepax', 'nueplex', 'netflix', 'spotify', 'youtube premium', 'arcade', 'bowling', 'theatre', 'theater', 'amusement', 'gaming', 'playstation', 'ticket']],
  ['Shopping', ['garment', 'fashion', 'clothing', 'apparel', 'shoes', 'footwear', 'khaadi', 'gul ahmed', 'sapphire', 'outfitters', 'bonanza', 'electronics', 'hardware', 'furniture', 'cosmetic', 'perfume', 'jewel', 'toy', 'mobile shop', 'accessories']],
];

/**
 * The vendor name is treated as authoritative rather than merely weighted: a
 * KFC receipt is Dining even when its line items mention milk, bread and rice.
 * Weighting alone lets four grocery-ish item words outvote one decisive vendor
 * match, so line-item keywords are only consulted when no vendor rule fired.
 */
function classify(vendor, itemText) {
  const v = String(vendor || '').toLowerCase();
  const i = String(itemText || '').toLowerCase();

  const scored = CATEGORY_RULES.map(([category, keywords]) => {
    let vendorHits = 0;
    let itemHits = 0;
    const signals = [];
    for (const kw of keywords) {
      if (v.includes(kw)) {
        vendorHits += 1;
        signals.push(kw);
      } else if (i.includes(kw)) {
        itemHits += 1;
        signals.push(kw);
      }
    }
    return { category, vendorHits, itemHits, signals };
  });

  const byVendor = scored.filter((s) => s.vendorHits > 0);
  const pool = byVendor.length > 0 ? byVendor : scored.filter((s) => s.itemHits > 0);
  if (pool.length === 0) return { category: 'Other', score: 0, signals: [] };

  pool.sort((a, b) => b.vendorHits - a.vendorHits || b.itemHits - a.itemHits);
  const best = pool[0];
  return {
    category: best.category,
    score: best.vendorHits * 3 + best.itemHits,
    signals: best.signals.slice(0, 5),
  };
}

// ---------------------------------------------------------------- Textract

const WANTED = new Set([
  'VENDOR_NAME', 'NAME', 'INVOICE_RECEIPT_DATE', 'TOTAL', 'SUBTOTAL', 'TAX',
  'INVOICE_RECEIPT_ID', 'VENDOR_PHONE', 'VENDOR_ADDRESS', 'PAYMENT_TERMS', 'AMOUNT_PAID',
]);

function readExpenseDocument(res) {
  const doc = (res.ExpenseDocuments || [])[0];
  if (!doc) return { fields: {}, others: [], lineItems: [] };

  const fields = {};
  const others = [];
  for (const f of doc.SummaryFields || []) {
    const type = f?.Type?.Text;
    const value = clampString(f?.ValueDetection?.Text, 200);
    const conf = Number(f?.ValueDetection?.Confidence) || 0;
    if (!type || !value) continue;
    if (type === 'OTHER') {
      others.push(value);
      continue;
    }
    if (!WANTED.has(type)) continue;
    // Textract can emit a type more than once; keep the confident one.
    if (!fields[type] || conf > fields[type].confidence) {
      fields[type] = { value, confidence: conf };
    }
  }

  const lineItems = [];
  for (const group of doc.LineItemGroups || []) {
    for (const li of group.LineItems || []) {
      let description;
      let amount;
      let quantity;
      for (const f of li.LineItemExpenseFields || []) {
        const type = f?.Type?.Text;
        const value = f?.ValueDetection?.Text;
        if (!type || !value) continue;
        if (type === 'ITEM' && !description) description = clampString(value, 120);
        if ((type === 'PRICE' || type === 'UNIT_PRICE') && amount === undefined) amount = toMoney(value);
        if (type === 'QUANTITY' && !quantity) quantity = clampString(value, 20);
      }
      if (description || amount !== undefined) {
        lineItems.push({
          description: description || 'Item',
          amount: amount === undefined ? 0 : amount,
          quantity,
        });
      }
      if (lineItems.length >= 25) break;
    }
  }

  return { fields, others, lineItems };
}

const PAYMENT_PATTERNS = [
  [/\bvisa\b/i, 'Visa card'],
  [/\bmaster\s?card\b|\bmc\b/i, 'Mastercard'],
  [/\bunion\s?pay\b/i, 'UnionPay'],
  [/\bamex\b|american express/i, 'Amex'],
  [/\bdebit\b/i, 'Debit card'],
  [/\bcredit\b/i, 'Credit card'],
  [/\bcard\b/i, 'Card'],
  [/\bcash\b/i, 'Cash'],
  [/easypaisa|jazzcash|sadapay|nayapay|wallet|\bupi\b/i, 'Mobile wallet'],
  [/\bbank transfer\b|\bibft\b/i, 'Bank transfer'],
];

function detectPaymentMethod(texts) {
  const blob = texts.filter(Boolean).join(' ');
  for (const [re, label] of PAYMENT_PATTERNS) {
    if (re.test(blob)) return label;
  }
  return '';
}

function gradeConfidence(fields, total) {
  const key = ['VENDOR_NAME', 'INVOICE_RECEIPT_DATE', 'TOTAL']
    .map((k) => (fields[k] ? fields[k].confidence : 0));
  const weakest = Math.min(...key);
  if (total === 0) return { grade: 'low', weakest };
  if (weakest >= 95) return { grade: 'high', weakest };
  if (weakest >= 85) return { grade: 'medium', weakest };
  return { grade: 'low', weakest };
}

// ---------------------------------------------------------------- routes

async function handleExtract(event) {
  const body = parseBody(event);
  const userId = requireUserId(event, body);

  if (!body.imageBase64 || typeof body.imageBase64 !== 'string') {
    throw new HttpError(400, 'imageBase64 is required.');
  }

  const imageBytes = Buffer.from(body.imageBase64, 'base64');
  if (imageBytes.length === 0) throw new HttpError(400, 'Image data was empty.');
  if (imageBytes.length > MAX_IMAGE_BYTES) {
    throw new HttpError(413, 'Image is too large after compression. Try a tighter crop.');
  }

  const receiptId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const s3Key = `receipts/${userId}/${receiptId}.jpg`;

  // Store the image first, then point Textract at the object rather than
  // re-uploading the bytes. S3 has been strongly consistent for new PUTs since
  // 2020, so there is no read-after-write race to worry about here.
  await s3.send(
    new PutObjectCommand({
      Bucket: RECEIPTS_BUCKET,
      Key: s3Key,
      Body: imageBytes,
      ContentType: 'image/jpeg',
      Metadata: { userid: userId, receiptid: receiptId },
    })
  );

  const res = await textract.send(
    new AnalyzeExpenseCommand({
      Document: { S3Object: { Bucket: RECEIPTS_BUCKET, Name: s3Key } },
    })
  );

  const { fields, others, lineItems } = readExpenseDocument(res);

  const vendor =
    (fields.VENDOR_NAME && fields.VENDOR_NAME.value) ||
    (fields.NAME && fields.NAME.value) ||
    'Unknown vendor';

  const totalText = fields.TOTAL ? fields.TOTAL.value : fields.AMOUNT_PAID ? fields.AMOUNT_PAID.value : '';
  const subtotalText = fields.SUBTOTAL ? fields.SUBTOTAL.value : '';
  const taxText = fields.TAX ? fields.TAX.value : '';

  let total = toMoney(totalText);
  const subtotal = toMoney(subtotalText);
  const taxAmount = toMoney(taxText);
  // Some receipts print only subtotal + tax and no grand total.
  if (total === 0 && subtotal > 0) total = Math.round((subtotal + taxAmount) * 100) / 100;

  const when = parseReceiptDate(
    fields.INVOICE_RECEIPT_DATE ? fields.INVOICE_RECEIPT_DATE.value : '',
    body.dayFirst !== false
  );

  const itemText = lineItems.map((li) => li.description).join(' ');
  const cat = classify(vendor, itemText);
  const { grade, weakest } = gradeConfidence(fields, total);

  const notes = [];
  if (!when.parsed) notes.push('No readable date on the receipt - filed under today.');
  else if (when.ambiguous) notes.push('Day/month order was ambiguous; assumed your selected format.');
  if (total === 0) notes.push('No total found - check this one by hand.');
  if (cat.category === 'Other') notes.push('No category keyword matched.');

  const item = {
    userId,
    receiptId,
    vendor: clampString(vendor, 120) || 'Unknown vendor',
    purchaseDate: when.date,
    dateAmbiguous: when.ambiguous,
    dateParsed: when.parsed,
    total,
    subtotal,
    taxAmount,
    currency: detectCurrency([totalText, subtotalText, ...others], body.currencyHint),
    category: cat.category,
    categorySignals: cat.signals,
    paymentMethod: detectPaymentMethod([...others, fields.PAYMENT_TERMS && fields.PAYMENT_TERMS.value]),
    invoiceId: fields.INVOICE_RECEIPT_ID ? fields.INVOICE_RECEIPT_ID.value : '',
    vendorPhone: fields.VENDOR_PHONE ? fields.VENDOR_PHONE.value : '',
    lineItems,
    confidence: grade,
    fieldConfidence: Math.round(weakest * 10) / 10,
    notes: notes.join(' '),
    s3Key,
    imageBytes: imageBytes.length,
    engine: ENGINE,
    createdAt: new Date().toISOString(),
  };

  await ddb.send(new PutCommand({ TableName: EXPENSES_TABLE, Item: item }));
  return json(200, { receipt: item });
}

async function queryReceipts(userId, limit = 300) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: EXPENSES_TABLE,
      KeyConditionExpression: 'userId = :u',
      ExpressionAttributeValues: { ':u': userId },
      ScanIndexForward: false, // receiptId starts with a timestamp -> newest-first
      Limit: limit,
    })
  );
  return res.Items || [];
}

async function handleList(event) {
  const userId = requireUserId(event, {});
  const items = await queryReceipts(userId);
  return json(200, { receipts: items, count: items.length });
}

async function handleDelete(event) {
  const body = parseBody(event);
  const userId = requireUserId(event, body);
  const receiptId = clampString(body.receiptId, 64);
  if (!receiptId) throw new HttpError(400, 'receiptId is required.');

  await ddb.send(new DeleteCommand({ TableName: EXPENSES_TABLE, Key: { userId, receiptId } }));
  // Best effort - a stranded object is cheaper than a failed delete.
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: RECEIPTS_BUCKET,
        Key: `receipts/${userId}/${receiptId}.jpg`,
      })
    );
  } catch (err) {
    console.warn('image delete failed', receiptId, err.name);
  }
  return json(200, { deleted: receiptId });
}

function csvCell(value) {
  const s = value === undefined || value === null ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function handleExport(event) {
  const userId = requireUserId(event, {});
  const items = await queryReceipts(userId, 1000);

  const header = [
    'purchase_date', 'vendor', 'category', 'subtotal', 'tax_amount', 'total',
    'currency', 'payment_method', 'invoice_id', 'confidence', 'field_confidence',
    'item_count', 'date_ambiguous', 'notes', 'uploaded_at',
  ];
  const rows = items
    .slice()
    .sort((a, b) => String(a.purchaseDate).localeCompare(String(b.purchaseDate)))
    .map((r) =>
      [
        r.purchaseDate, r.vendor, r.category, r.subtotal, r.taxAmount, r.total,
        r.currency, r.paymentMethod, r.invoiceId, r.confidence, r.fieldConfidence,
        Array.isArray(r.lineItems) ? r.lineItems.length : 0,
        r.dateAmbiguous ? 'yes' : 'no', r.notes, r.createdAt,
      ].map(csvCell).join(',')
    );

  const csv = [header.join(','), ...rows].join('\r\n');
  return {
    statusCode: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="receiptradar-${todayIso()}.csv"`,
      'cache-control': 'no-store',
    },
    body: csv,
  };
}

function handleHealth() {
  return json(200, {
    ok: true,
    engine: ENGINE,
    table: EXPENSES_TABLE,
    bucket: RECEIPTS_BUCKET,
    region: process.env.AWS_REGION,
    categories: CATEGORY_RULES.map(([c]) => c).concat('Other'),
  });
}

// Exposed for unit tests only; not part of the HTTP surface.
exports.__internals = {
  toMoney,
  parseReceiptDate,
  classify,
  readExpenseDocument,
  detectCurrency,
  detectPaymentMethod,
  gradeConfidence,
};

// ---------------------------------------------------------------- entrypoint

exports.handler = async (event) => {
  const method = event?.requestContext?.http?.method || 'GET';
  const rawPath = event?.rawPath || '/';
  const route = `${method} ${rawPath.replace(/\/+$/, '') || '/'}`;

  try {
    switch (route) {
      case 'GET /':
      case 'GET /index.html':
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
          body: uiHtml(),
        };
      case 'GET /api/health':
        return handleHealth();
      case 'POST /api/extract':
        return await handleExtract(event);
      case 'GET /api/list':
        return await handleList(event);
      case 'POST /api/delete':
        return await handleDelete(event);
      case 'GET /api/export':
        return await handleExport(event);
      case 'GET /favicon.ico':
        return { statusCode: 204, body: '' };
      default:
        return json(404, { error: `No route for ${route}` });
    }
  } catch (err) {
    if (err instanceof HttpError) {
      console.warn(route, err.status, err.message);
      return json(err.status, { error: err.message });
    }
    console.error(route, err);
    const name = err?.name || 'Error';
    const detail =
      name === 'UnsupportedDocumentException'
        ? 'Textract could not read that file. It needs a JPEG or PNG photo of a receipt.'
        : name === 'InvalidS3ObjectException'
          ? 'Textract could not fetch the uploaded image from S3.'
          : name === 'DocumentTooLargeException'
            ? 'That image is too large for Textract. Try a tighter crop.'
            : name === 'ProvisionedThroughputExceededException' || name === 'ThrottlingException'
              ? 'Textract throttled the request. Wait a moment and retry.'
              : name === 'AccessDeniedException'
                ? 'The Lambda role is missing a permission for this call.'
                : err?.message || 'Unexpected error.';
    return json(500, { error: detail, errorName: name });
  }
};
