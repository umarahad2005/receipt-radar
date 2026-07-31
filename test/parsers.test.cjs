'use strict';

/**
 * Parser tests. `node --test test/` runs them, no framework needed.
 *
 * The AnalyzeExpense fixture is a real Textract response for the receipt in
 * test/fixtures, with Geometry and Blocks stripped since the parser never
 * reads them. Every assertion about field names and shapes therefore reflects
 * what the service actually returns, not what the docs imply it returns.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.RECEIPTS_BUCKET = 'test-bucket';
process.env.EXPENSES_TABLE = 'test-table';
process.env.AWS_REGION = 'us-east-1';

const {
  toMoney,
  parseReceiptDate,
  classify,
  readExpenseDocument,
  detectCurrency,
  detectPaymentMethod,
  gradeConfidence,
} = require('../src/index.js').__internals;

const fixture = require('./fixtures/textract-analyze-expense.json');

test('toMoney handles the separator conventions receipts actually print', () => {
  assert.equal(toMoney('PKR 5,908.50'), 5908.5);
  assert.equal(toMoney('5.908,50'), 5908.5, 'European decimal comma');
  assert.equal(toMoney('$12.99'), 12.99);
  assert.equal(toMoney('858.50'), 858.5);
  assert.equal(toMoney(1234.567), 1234.57, 'numbers are rounded, not truncated');
  assert.equal(toMoney('-40.00'), 40, 'refund lines are stored as magnitudes');
  assert.equal(toMoney('N/A'), 0);
  assert.equal(toMoney(undefined), 0);
});

test('toMoney does not treat the period in "Rs." as a decimal point', () => {
  // Regression: stray leading separators once turned 1234 into 0.12.
  assert.equal(toMoney('Rs. 1234'), 1234);
  assert.equal(toMoney('Rs.1,500'), 1500);
});

test('toMoney reads a lone 3-digit group as thousands, not a fraction', () => {
  // Guessing wrong here is a 1000x error on the expense total.
  assert.equal(toMoney('1,234'), 1234);
  assert.equal(toMoney('1.234'), 1234);
  assert.equal(toMoney('1.234.567'), 1234567);
  assert.equal(toMoney('0,50'), 0.5, 'a 2-digit tail is still a fraction');
});

test('parseReceiptDate resolves order from the numbers when it can', () => {
  assert.equal(parseReceiptDate('2026-07-26', true).date, '2026-07-26');
  assert.equal(parseReceiptDate('26/07/2026', false).date, '2026-07-26', 'day > 12 forces day-first');
  assert.equal(parseReceiptDate('07/26/2026', true).date, '2026-07-26', 'middle > 12 forces month-first');
  assert.equal(parseReceiptDate('26 Jul 2026', true).date, '2026-07-26');
  assert.equal(parseReceiptDate('Jul 26, 2026', true).date, '2026-07-26');
  assert.equal(parseReceiptDate('26/07/26', true).date, '2026-07-26', 'two-digit year');
});

test('parseReceiptDate falls back to the caller preference and flags the coin flip', () => {
  assert.equal(parseReceiptDate('07/08/2026', true).date, '2026-08-07');
  assert.equal(parseReceiptDate('07/08/2026', false).date, '2026-07-08');
  assert.equal(parseReceiptDate('07/08/2026', true).ambiguous, true);
  assert.equal(parseReceiptDate('26/07/2026', true).ambiguous, false, 'resolvable dates are not flagged');
});

test('parseReceiptDate refuses impossible dates instead of rolling them over', () => {
  assert.equal(parseReceiptDate('31/02/2026', true).parsed, false, '31 Feb must not become 3 Mar');
  assert.equal(parseReceiptDate('####', true).parsed, false);
  assert.equal(parseReceiptDate('', true).parsed, false);
});

test('classify treats the vendor name as authoritative', () => {
  assert.equal(classify('AL-FATAH SUPERSTORE', 'Milk Pak Brown Bread').category, 'Groceries');
  assert.equal(classify('PSO FILLING STATION', 'petrol').category, 'Fuel');
  assert.equal(classify('Servaid Pharmacy', 'panadol tablet').category, 'Health');
  assert.equal(classify('Careem', 'ride fare').category, 'Transport');
  // Regression: four grocery-ish item words used to outvote one vendor match.
  assert.equal(classify('KFC Gulberg', 'milk bread eggs rice').category, 'Dining');
});

test('classify says Other rather than guessing', () => {
  const out = classify('Zzz Traders', 'widget');
  assert.equal(out.category, 'Other');
  assert.equal(out.score, 0);
});

test('readExpenseDocument pulls the summary fields off a real response', () => {
  const { fields } = readExpenseDocument(fixture);
  assert.equal(fields.VENDOR_NAME.value, 'AL-FATAH SUPERSTORE');
  assert.equal(fields.INVOICE_RECEIPT_DATE.value, '26/07/2026');
  assert.equal(fields.INVOICE_RECEIPT_ID.value, '884213');
  assert.equal(toMoney(fields.TOTAL.value), 5908.5);
  assert.equal(toMoney(fields.SUBTOTAL.value), 5050);
  assert.equal(toMoney(fields.TAX.value), 858.5);
});

test('readExpenseDocument pulls every line item with its price', () => {
  const { lineItems } = readExpenseDocument(fixture);
  assert.equal(lineItems.length, 6);
  assert.deepEqual(
    lineItems.map((li) => [li.description, li.amount]),
    [
      ['Milk Pak 1L x2', 420],
      ['Brown Bread', 180],
      ['Eggs Dozen', 360],
      ['Basmati Rice 5kg', 2150],
      ['Cooking oil 3L', 1290],
      ['Tea Bags 100pc', 650],
    ]
  );
});

test('readExpenseDocument survives an empty or malformed response', () => {
  assert.deepEqual(readExpenseDocument({}), { fields: {}, others: [], lineItems: [] });
  assert.deepEqual(readExpenseDocument({ ExpenseDocuments: [] }), { fields: {}, others: [], lineItems: [] });
});

test('currency and payment method come off the receipt text', () => {
  const { fields, others } = readExpenseDocument(fixture);
  assert.equal(detectCurrency([fields.TOTAL.value], ''), 'PKR');
  assert.equal(detectPaymentMethod(others), 'Visa card');
  assert.equal(detectCurrency(['1234'], 'usd'), 'USD', 'falls back to the caller hint');
  assert.equal(detectCurrency(['1234'], ''), '', 'no hint, no guess');
});

test('confidence grading demotes a receipt with no total', () => {
  const { fields } = readExpenseDocument(fixture);
  assert.equal(gradeConfidence(fields, 5908.5).grade, 'high');
  assert.equal(gradeConfidence(fields, 0).grade, 'low', 'a missing total is never high confidence');
  assert.equal(gradeConfidence({}, 100).grade, 'low', 'no fields read at all');
});
