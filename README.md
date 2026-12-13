# @saferlayer/client

Official Node.js client for the [SaferLayer Watermark API](https://saferlayer.com).

Apply secure watermarks to images and PDFs with a simple API.

## Installation

```bash
npm install @saferlayer/client
```

Requires Node.js 18 or higher.
The API is available to Enterprise accounts.

## Quick Start

```typescript
import SaferLayer from '@saferlayer/client';
import { writeFile } from 'fs/promises';

const client = new SaferLayer({
  apiKey: 'sk_...', // or set SAFERLAYER_API_KEY env var
});

// Watermark one or more images
const results = await client.watermarks.create({
  watermarks: [
    { image: './id-front.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
    { image: './id-back.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
  ],
});

// Save the watermarked images
for (const result of results) {
  await writeFile(`${result.watermarkId}.png`, result.image);
}
```

API keys are `sk_` followed by 32 hexadecimal characters.

## Usage

### Single Image

```typescript
const [result] = await client.watermarks.create({
  watermarks: [
    {
      image: './document.jpg',        // File path, Buffer, or Blob
      text: 'Submitted by John Smith for ID verification only',
      skipFilters: ['isoline'],       // Optional: skip certain filters
    },
  ],
});

// result.fileType: 'image'
// result.watermarkId: string - unique ID for this job
// result.image: Buffer - the watermarked PNG image
// result.metadata.originalSize: { width, height }
// result.metadata.watermarkedSize: { width, height }
// result.metadata.processingTime: number (ms)
```

### PDFs

Pass `pdf` instead of `image`.
Every page is watermarked with the same text, and the result holds the watermarked PDF.

```typescript
const [result] = await client.watermarks.create({
  watermarks: [
    { pdf: './contract.pdf', text: 'Submitted by Jane Doe for ACME Realty' },
  ],
  onStatusChange: (id, status) => {
    if (status.pages) {
      console.log(`${id}: ${status.pages.completed}/${status.pages.total} pages`);
    }
  },
});

await writeFile('contract_watermarked.pdf', result.pdf);

// result.fileType: 'pdf'
// result.pdf: Buffer - the watermarked PDF
// result.metadata.pageCount: number - pages watermarked (one watermark each)
```

PDFs are recognized by their content (a `%PDF-` header in the first 1024 bytes), not by their file name.
Passing something that is not a PDF as `pdf`, or a PDF as `image`, throws a `ValidationError` before anything is uploaded.

A PDF fails as a whole if any of its pages fails; the error message names the page.

### Images and PDFs in One Batch

A batch can mix both.
Results come back in input order; narrow each one by `fileType`:

```typescript
const results = await client.watermarks.create({
  watermarks: [
    { image: './id-front.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
    { pdf: './bank-statement.pdf', text: 'Submitted by Jane Doe for ACME Realty' },
  ],
});

for (const result of results) {
  if (result.fileType === 'pdf') {
    await writeFile(`${result.watermarkId}.pdf`, result.pdf);
  } else {
    await writeFile(`${result.watermarkId}.png`, result.image);
  }
}
```

TypeScript types the results from the inputs: an image-only batch is `WatermarkResult[]`, a PDF-only batch `PdfWatermarkResult[]`, a mixed batch an array of both.

### Callbacks

```typescript
const results = await client.watermarks.create({
  watermarks: [
    { image: './id-front.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
    { image: './id-back.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
    { pdf: buffer, text: 'Submitted by Jane Doe for ACME Realty' },
  ],
  onStatusChange: (id, status, index) => {
    console.log(`[${index}] ${id}: ${status.status}`);
  },
  onComplete: (id, result, index) => {
    console.log(`[${index}] ${id}: Done in ${result.metadata.processingTime}ms`);
  },
  onError: (id, error, index) => {
    // An accepted job failed (processing, timeout, download)
    console.log(`[${index}] ${id}: Failed: ${error.message}`);
  },
  onSubmitError: (error, index) => {
    // The API rejected the upload (e.g. quota or size), so no job exists
    console.log(`[${index}] Rejected: ${error.message}`);
  },
});
```

Every callback receives the index of the input in `watermarks`.
If `onComplete` throws, that input counts as failed.

### Partial Failures

Each input is submitted, processed and downloaded on its own.
When some inputs fail, the others still finish, and `create()` rejects with a `PartialFailureError` that carries both:

```typescript
import { PartialFailureError } from '@saferlayer/client';

try {
  await client.watermarks.create({ watermarks });
} catch (error) {
  if (!(error instanceof PartialFailureError)) throw error;

  for (const { index, result } of error.results) {
    // Finished (and billed) watermarks, by input index
  }
  for (const { index, watermarkId, error: cause } of error.failures) {
    // watermarkId is undefined when the API rejected the upload itself
    console.log(`Input ${index} failed: ${cause.message}`);
  }
}
```

Results and failures are tagged with their input index, so a result can never be matched to the wrong input.

### Health Check

```typescript
const health = await client.health.check();

console.log(health.data.status);            // 'healthy'
console.log(health.data.apiVersion);        // '1.0.0'
console.log(health.data.saferlayerVersion); // '1.0.0'
console.log(health.data.service);           // 'saferlayer-api'
console.log(health.data.timestamp);         // '2024-01-15T12:00:00.000Z'
```

## Limits and Billing

| | Limit |
|---|---|
| Image | 30 MB |
| PDF | 50 MB and 50 pages, not encrypted |
| Watermark text | 100 characters |

1 watermark = 1 image or 1 PDF page.
A 12-page PDF uses 12 watermarks.

Watermarked outputs can be downloaded for 1 hour after they complete.
The SDK and CLI download each output as soon as it is ready; the window matters if you use the REST API directly.

## CLI

The package includes a command-line tool:

```bash
# Install globally
npm install -g @saferlayer/client

# Or use npx
npx @saferlayer/client watermark image.jpg -t "CONFIDENTIAL"
```

### Commands

#### watermark

Watermark one or more files, images or PDFs:

```bash
saferlayer watermark id-front.jpg contract.pdf -t "Submitted by Jane Doe for ACME Realty"

# Options:
#   -t, --text <text>        Watermark text (required)
#   -o, --output <dir>       Output directory (default: current directory)
#   --skip-filters <list>    Comma-separated filters to skip: isoline, bulge
#   --api-key <key>          API key (or use SAFERLAYER_API_KEY env var)
#   --api-url <url>          API URL (or use SAFERLAYER_API_URL env var)

# Output files are named {original-name}_watermarked.png for images
# and {original-name}_watermarked.pdf for PDFs.
```

PDFs are detected by content, so a scan saved as `.jpg` is still treated as a PDF.
While PDFs process, the status line shows their pages, e.g. `contract.pdf processing 12/50 pages`.
The summary reports the watermarks used, e.g. `Watermarks used: 51 (50 PDF pages + 1 image)`.

If some files fail, the others are still written, each failure is listed with its reason, and the command exits with code 1.

#### health

Check API status:

```bash
saferlayer health
```

## REST API

Other languages can call the API directly.
Every request sends the API key in the `X-Api-Key` header.
This watermarks a PDF with `curl` and `jq`:

```bash
API=https://api.saferlayer.com

# 1. Submit the PDF. Send the same Idempotency-Key on any retry of this
#    upload, so a retry never creates (and bills) a second job.
KEY=$(uuidgen)
ID=$(curl -sS "$API/api/watermarks/pdf" \
  -H "X-Api-Key: $SAFERLAYER_API_KEY" \
  -H "Idempotency-Key: $KEY" \
  -F "pdf=@contract.pdf;type=application/pdf" \
  --form-string "watermarkText=Submitted by Jane Doe for ACME Realty" \
  | jq -r .watermarkId)
# Response: { "success": true, "watermarkId": "...", "status": "queued",
#             "fileType": "pdf", "pageCount": 12 }

# 2. Poll until it completes
while :; do
  STATUS=$(curl -sS "$API/api/watermarks/$ID" -H "X-Api-Key: $SAFERLAYER_API_KEY")
  echo "$STATUS" | jq -c '{status, pages}'
  case $(echo "$STATUS" | jq -r .status) in
    completed) break ;;
    failed) echo "$STATUS" | jq .error; exit 1 ;;
  esac
  sleep 2
done

# 3. Download within 1 hour of completion
curl -sS -o contract_watermarked.pdf "$API/api/watermarks/$ID/download" \
  -H "X-Api-Key: $SAFERLAYER_API_KEY"
```

Images work the same way through `POST /api/watermarks` with the file in an `image` field; the download is a PNG.
Both endpoints also take an optional `skipFilters` field (`isoline`, `bulge`, comma-separated).

The status response has `status` (`queued`, `processing`, `completed` or `failed`), `fileType`, and for PDFs `pages: { completed, total, failed }`.
A failed job has `error: { message, statusCode, page? }`, where `page` is the 1-based page that failed.
The download carries `X-Original-Width`, `X-Original-Height`, `X-Watermarked-Width`, `X-Watermarked-Height`, `X-Processing-Time` and, for PDFs, `X-Page-Count` headers.

Error responses are JSON with `success: false` and an `error` message:

| Status | Meaning |
|---|---|
| 400 | Invalid request (missing field, wrong file type, text too long) |
| 401 | Missing, invalid or expired API key |
| 402 | `code: QUOTA_EXCEEDED`: not enough watermarks left; `trialQuota` is what remains, `required` what the file needs |
| 403 | `code: ENTERPRISE_ONLY`: the key belongs to an account without API access |
| 404 | Unknown watermark, or its output expired (1 hour after completion) |
| 409 | On download: not ready yet. On submit: `code: IDEMPOTENCY_IN_PROGRESS`, retry after `Retry-After` |
| 411 | The request has no `Content-Length` |
| 413 | Too large: file size, page count, image dimensions or complexity; the message names the limit |
| 503 | Queue full; retry after `Retry-After` seconds |

## Configuration

### Client Options

```typescript
const client = new SaferLayer({
  // API key (required, unless SAFERLAYER_API_KEY is set)
  apiKey: 'sk_...',

  // Request timeout in ms (default: 300000 / 5 minutes)
  timeout: 300_000,

  // Max retries for 503/5xx errors (default: 3)
  maxRetries: 3,

  // Custom API URL (or use SAFERLAYER_API_URL env var)
  apiUrl: 'https://api.saferlayer.com',
});
```

### Per-call Options

```typescript
await client.watermarks.create(
  { watermarks },
  {
    timeout: 600_000,  // How long each input may take to finish, in ms
    signal,            // AbortSignal to cancel the batch
  }
);
```

Without a `timeout`, each image may take up to 5 minutes and each PDF up to 15 minutes, since a 50-page PDF takes minutes.
An input that runs out of time fails on its own; the rest of the batch still finishes.

Uploads are retried on network errors, 5xx and 503 responses, with an idempotency key so a retry never creates a duplicate job.

## Error Handling

`create()` validates every input before uploading anything, and throws a `ValidationError` if one is invalid.
After that, failures are per input and arrive in a `PartialFailureError` (see [Partial Failures](#partial-failures)), each with one of these errors:

| Error | When |
|---|---|
| `AuthenticationError` | Invalid or missing API key (401) |
| `ValidationError` | Invalid input (400); `error.field` names the field when known |
| `QuotaExceededError` | Not enough watermarks left (402); `error.trialQuota` remaining, `error.required` needed |
| `PayloadTooLargeError` | File, page count, dimensions or complexity over the limit (413) |
| `NotFoundError` | Unknown watermark, or its output expired (404) |
| `ServiceUnavailableError` | Service overloaded (503) after all retries; `error.retryAfter` in seconds |
| `TimeoutError` | The input did not finish in time; `error.timeoutMs` |
| `MaxRetriesExceededError` | Network failures outlasted all retries; `error.attempts` |
| `SaferLayerError` | Base class of all of the above; `error.status` is the HTTP status and `error.code` the API's error code, e.g. `ENTERPRISE_ONLY` on a 403 |

```typescript
import SaferLayer, {
  PartialFailureError,
  QuotaExceededError,
  PayloadTooLargeError,
  SaferLayerError,
  ValidationError,
} from '@saferlayer/client';

try {
  await client.watermarks.create({ watermarks });
} catch (error) {
  if (error instanceof ValidationError) {
    // Nothing was uploaded
    console.log(`Invalid input: ${error.message}`);
  } else if (error instanceof PartialFailureError) {
    for (const { index, error: cause } of error.failures) {
      if (cause instanceof QuotaExceededError) {
        console.log(`Input ${index} needs ${cause.required} watermarks, ${cause.trialQuota} left`);
      } else if (cause instanceof PayloadTooLargeError) {
        console.log(`Input ${index} is too large: ${cause.message}`);
      } else if (cause instanceof SaferLayerError && cause.code === 'ENTERPRISE_ONLY') {
        console.log('This API key needs an Enterprise account');
      } else {
        console.log(`Input ${index} failed: ${cause.message}`);
      }
    }
  } else {
    throw error;
  }
}
```

## Filters

The watermarking process applies visual filters. You can optionally skip them:

| Filter | Description |
|--------|-------------|
| `isoline` | Black & white topographic/contour line effect |
| `bulge` | Bulge distortion effect on text |

```typescript
await client.watermarks.create({
  watermarks: [
    {
      image: file,
      text: 'TEXT',
      skipFilters: ['isoline', 'bulge'], // Skip all filters
    },
  ],
});
```

## TypeScript

Full type definitions included:

```typescript
import SaferLayer, {
  type WatermarkInput,
  type PdfWatermarkInput,
  type WatermarkOptions,
  type WatermarkResult,
  type PdfWatermarkResult,
  type WatermarkStatus,
  type FilterName,
} from '@saferlayer/client';

const input: WatermarkInput = {
  image: buffer,
  text: 'TYPED',
  skipFilters: ['isoline'] satisfies FilterName[],
};

const results: WatermarkResult[] = await client.watermarks.create({
  watermarks: [input],
});

const pdfInput: PdfWatermarkInput = { pdf: './contract.pdf', text: 'TYPED' };
const pdfResults: PdfWatermarkResult[] = await client.watermarks.create({
  watermarks: [pdfInput],
});
```

## License

MIT © [Bytelantic](https://bytelantic.com)
