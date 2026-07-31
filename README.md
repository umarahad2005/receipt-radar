# ReceiptRadar 🧾

**Photograph a receipt. Get a categorised expense row. Never open a spreadsheet again.**

Built for the [AWS Builder Center Weekend Challenge: Turn One Annoying Task Into an App](https://builder.aws.com/content/3GxtLI0iB7TmUZdYmgcPMrwUTVh/weekend-challenge-turn-one-annoying-task-into-an-app).

**Live:** https://d22rjclt1d116y.cloudfront.net/

## The annoying task

Every week ends the same way: a pocket full of paper receipts and a spreadsheet
that wants vendor, date, amount and category typed in by hand. It takes twenty
minutes, it is entirely mechanical, and skipping it just makes next week worse.

ReceiptRadar does the typing. Drop a photo in, Amazon Textract reads it, and the
row lands in DynamoDB already categorised. At month end you press **Export CSV**
and hand it to whoever needed it.

## Architecture

```mermaid
flowchart TD
    U["Browser<br/>single-page UI<br/>resizes image client-side"]
    CF["Amazon CloudFront<br/>TLS · HTTP/3 · compression"]
    G["Amazon API Gateway<br/>HTTP API · $default route"]
    L["AWS Lambda<br/>receiptradar-api<br/>Node.js 22 · arm64"]
    T["Amazon Textract<br/>AnalyzeExpense"]
    S["Amazon S3<br/>receipt images"]
    D["Amazon DynamoDB<br/>ReceiptRadarExpenses"]
    C["Amazon CloudWatch Logs"]

    U -->|HTTPS| CF --> G --> L
    L -->|PutObject| S
    L -->|"AnalyzeExpense(S3Object)"| T
    T -->|"typed fields + line items"| L
    L -->|PutItem / Query| D
    L --> C
    D -->|newest-first rows| U
```

One Lambda serves both the HTML and the JSON API, so there is no CORS anywhere
and no separate frontend to deploy. The whole app is one CloudFormation stack.

### How a receipt flows through

1. The browser resizes the photo to 1400 px and re-encodes it as JPEG, stepping
   quality down until the payload is comfortably small. A 4 MB phone photo
   becomes ~120 KB before it ever leaves the device.
2. `POST /api/extract` puts the image in S3 **first**, so a Textract failure
   still leaves the evidence behind.
3. Textract is pointed at the S3 object rather than re-sent the bytes. S3 has
   been strongly consistent for new PUTs since 2020, so there is no
   read-after-write race.
4. `AnalyzeExpense` returns typed summary fields — `VENDOR_NAME`, `TOTAL`,
   `TAX`, `INVOICE_RECEIPT_DATE` — plus `ITEM`/`PRICE` groups per line.
5. Lambda normalises the strings (see below), assigns a category, grades
   confidence, and writes one row to DynamoDB.
6. `receiptId` is `<epoch-millis>-<uuid8>`, so a descending range query is
   already newest-first. No secondary index needed.

### The parsing is the actual work

Textract reads the paper accurately. Turning those strings into numbers you can
sum is where the bugs live, and all of it is covered by `npm test`:

- **`Rs. 1234` is not 0.12.** Stripping non-numeric characters leaves the period
  from `Rs.` behind, which reads as a decimal point. Stray leading and trailing
  separators have to go first.
- **`1,234` is not 1.234.** A lone separator followed by exactly three digits is
  a thousands group; followed by one or two, it is a fraction. Guessing wrong is
  a 1000x error on the total.
- **`07/08/2026` is genuinely undecidable.** Where the numbers settle it —
  `26/07` must be day-first — the parser uses them. Where they do not, it falls
  back to your preference and *flags the row as ambiguous* rather than pretending.
- **`31/02/2026` must not silently become 3 March**, which is what naive
  `Date` construction does.

### Categories are keyword rules, not an LLM

The vendor name is a near-perfect category signal, and a rule you can read is a
rule you can correct — no prompting, no drift, no per-request cost. The vendor
is treated as *authoritative* rather than merely weighted: a KFC receipt is
Dining even when its line items mention milk, bread and rice. Weighting alone
lets four grocery-ish words outvote one decisive vendor match.

Unmatched receipts land in `Other` and say so. The trade-off is coverage, and
being honest about it beats a confident wrong answer.

### Routes

| Route | What it does |
| --- | --- |
| `GET /` | The single-page UI |
| `GET /api/health` | Config echo — first thing to check on a fresh deploy |
| `POST /api/extract` | Image in, categorised expense row out |
| `GET /api/list` | Newest-first receipts for the caller |
| `POST /api/delete` | Removes the row and the image |
| `GET /api/export` | Everything as a CSV download |

## Notes from the build

Two things cost real time and are worth knowing before you start:

**Amazon Bedrock is not available on new Free Plan accounts.** The original
design used Nova Lite's vision capability. Every model, in every region,
returned `ValidationException: Error 002: Access to Bedrock models is not
allowed for this account`. The Bedrock console's "Model access" page has been
retired — serverless models now auto-enable on first invoke — so there is no
toggle to flip and nothing in the console that explains the block. Textract
turned out to be the better tool anyway: `AnalyzeExpense` is purpose-built for
receipts and returned every field at 99%+ confidence on the first try.

**Lambda Function URLs return 403 on this account.** The first design served
everything from a Function URL. It 403'd with `AuthType: NONE` and a correct
`Principal: "*"` resource policy, then 403'd again behind CloudFront Origin
Access Control with `AuthType: AWS_IAM` and a correctly scoped `SourceArn`. A
direct `aws lambda invoke` returned 200 the whole time, and the account is
standalone with no Organizations SCPs — so the function was fine and the URL
feature was blocked. API Gateway HTTP API's payload format 2.0 is byte-identical
to the Function URL event shape, so switching front doors changed the
CloudFormation template and not one line of the handler.

## Deploy it yourself

**Prerequisites:** AWS CLI configured, Node.js 20+. No model access to request.

```powershell
git clone https://github.com/<you>/receipt-radar.git
cd receipt-radar
powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1
```

The script runs the tests, bundles the Lambda with esbuild, uploads the zip,
applies `template.yaml`, and prints the live URL. It refuses to deploy if the
tests fail. Re-run it any time — it is an idempotent `cloudformation deploy`.

Options: `-Region us-west-2`, `-StackName my-stack`.

```powershell
npm test    # 13 parser tests, no AWS calls, runs in under a second
```

## Cost

Free Tier friendly. Lambda's 1M free requests and API Gateway's 1M free HTTP API
calls per month cover the traffic; S3 and DynamoDB usage is measured in
megabytes. Textract `AnalyzeExpense` has a free tier for new accounts and is
priced per page after that, so a few hundred receipts a month stays in pocket
change. The synthetic-receipt test suite makes zero AWS calls.

## Known limitations

Honest list, because this was built in a weekend:

- **No authentication.** Receipts are scoped to a random ID in `localStorage`.
  Clear your browser data and they are orphaned. A real version needs Amazon
  Cognito.
- **The API is public.** Fine for a demo, wrong for real expense data. Anyone
  with the URL and a guessed user ID could read rows — the ID is 40 random
  characters, which is obscurity, not security.
- **No editing.** You can delete a bad row and re-upload, but not correct a field.
- **Faded thermal paper is genuinely hard.** That is why every row carries a
  confidence grade and the dashboard counts how many rows a human should
  re-check, rather than pretending the number is authoritative.
- **HEIC uploads** depend on the browser being able to decode them; Safari is
  fine, others may need a JPEG export.
- **Category rules are tuned for Pakistani and international chains.** Adding a
  vendor is one line in `CATEGORY_RULES`.

## Teardown

```powershell
aws cloudformation delete-stack --stack-name receiptradar --region us-east-1
```

The S3 receipts bucket is `DeletionPolicy: Retain`, so images survive the stack
delete on purpose. Empty and remove it by hand when you actually want them gone.
The CloudFront distribution takes 10–15 minutes to disable and delete.

## Licence

MIT.
