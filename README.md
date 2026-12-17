# @saferlayer/client

Official Node.js client for the [SaferLayer Watermark API](https://saferlayer.com).

Apply secure watermarks to images and PDFs with a simple API.

## Installation

```bash
npm install @saferlayer/client
```

Requires Node.js 20 or higher.
The API is available to Enterprise accounts.

Upgrading from 1.x? See [Migrating from 1.x](#migrating-from-1x).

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

PDFs are recognized by their content (a `%PDF-` header in the first 1024 bytes of a file that does not start like a JPEG, PNG, GIF or WEBP image), not by their file name.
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
    // A job the API accepted failed (processing, timeout, download)
    console.log(`[${index}] ${id}: Failed: ${error.message}`);
  },
  onSubmitError: (error, index) => {
    // The upload failed before a watermark ID came back (see below)
    console.log(`[${index}] Not accepted: ${error.message}`);
  },
});
```

Every callback receives the index of the input in `watermarks`.
If `onComplete` throws, that input counts as failed, and its entry in `PartialFailureError.failures` keeps the downloaded `result`, which is already billed.
If `onStatusChange` throws, or the promise it returns rejects, polling goes on and the output is still downloaded; the input then fails the same way, with the first error the callback threw, and `onComplete` is not called for it.
A promise `onStatusChange` returns is awaited before polling goes on, so a wait while polling counts against the input's `timeout`.
A promise that never settles keeps the input, and `create()`, from finishing: neither the `timeout` nor the `signal` ends that wait, as with `onComplete`.
If the job fails or times out anyway, the input fails with that error instead.

`onSubmitError` means no watermark ID was received for the input.
If the API answered the upload with a 4xx (such as a 400, 402 or 413), no job exists and nothing was billed.
If the upload ended in a `TimeoutError`, a network failure, a 5xx, a cancellation, or a 2xx answer without a watermark ID, the API may still have created, and billed, a job.
That includes a retry of the upload that found an earlier attempt still being submitted when time ran out: it fails with a `TimeoutError`, not the API's 409.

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
    // watermarkId is undefined when no ID came back for the upload (see Callbacks)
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
| Image dimensions | 200 megapixels (125 for a progressive or multi-scan JPEG, 50 for WEBP; a GIF's frames count together), checked while processing. An image inside a PDF: 100 megapixels at 8 bits per component; a 16-bit colour image that large can run out of memory, and its page then fails with `PayloadTooLargeError` |
| Watermark text | 100 characters |

1 watermark = 1 image or 1 PDF page.
A 12-page PDF uses 12 watermarks.

Watermarked outputs can be downloaded for 1 hour after they complete.
The SDK and CLI download each output as soon as it is ready; the window matters if you use the REST API directly, or to recover the output of an input that failed after the API accepted it (see [Error Handling](#error-handling)).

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
On a terminal, each file has a live status line, and while PDFs process it shows their pages, e.g. `contract.pdf processing 12/50 pages`.
When the output is not a terminal (a pipe, a file, a CI log), each file gets one plain line when it finishes, e.g. `✓ contract.pdf (<watermark ID>) done → /home/me/out/contract_watermarked.pdf`.
The summary reports the watermarks used, e.g. `Watermarks used: 51 (50 PDF pages + 1 image)`.

If some files fail, the others are still written, each failure is listed with its reason, and the command exits with code 1.
If writing a finished file's output fails, the CLI tries once more under the next free name, such as `contract_watermarked_1.pdf`, and exits with code 1 too: the usual name may hold an older file, not this run's output.
A write that fails leaves no partial file behind.
If the second write fails too, the output still counts in `Watermarks used`, since it is billed, and the CLI prints the time until which it can be downloaded, 1 hour after it completed.
A file the API accepted but that failed later without the job failing, on a timeout for example, may still complete and be billed: the CLI says so, with the request that checks it.
If the job had already completed and only its download failed, the CLI says it is billed and prints the time until which it can be downloaded.

#### health

Check API status:

```bash
saferlayer health
```

## REST API

Other languages can call the API directly.
Every request sends the API key in the `X-Api-Key` header.
This watermarks a PDF with `curl` and `jq`:

Save it as `watermark-pdf.sh` and run it with `bash watermark-pdf.sh`: it exits on the first error, which would also close a terminal it was pasted into.

```bash
#!/usr/bin/env bash
set -euo pipefail
API=https://api.saferlayer.com

# 1. Submit the PDF. Send the same Idempotency-Key on any retry of this
#    upload, so a retry never creates (and bills) a second job.
KEY=$(uuidgen)
SUBMITTED=$(curl -sS --fail-with-body "$API/api/watermarks/pdf" \
  -H "X-Api-Key: $SAFERLAYER_API_KEY" \
  -H "Idempotency-Key: $KEY" \
  -F "pdf=@contract.pdf;type=application/pdf" \
  --form-string "watermarkText=Submitted by Jane Doe for ACME Realty") \
  || { echo "$SUBMITTED" >&2; exit 1; }
# Response: { "success": true, "watermarkId": "...", "status": "queued",
#             "fileType": "pdf", "pageCount": 12 }
ID=$(echo "$SUBMITTED" | jq -r .watermarkId)
if [ -z "$ID" ] || [ "$ID" = null ]; then
  echo "No watermarkId in the response: $SUBMITTED" >&2
  exit 1
fi

# 2. Poll until it completes
while :; do
  STATUS=$(curl -sS --fail-with-body "$API/api/watermarks/$ID" \
    -H "X-Api-Key: $SAFERLAYER_API_KEY") \
    || { echo "$STATUS" >&2; exit 1; }
  echo "$STATUS" | jq -c '{status, pages}'
  case $(echo "$STATUS" | jq -r .status) in
    completed) break ;;
    failed) echo "$STATUS" | jq .error >&2; exit 1 ;;
    queued|processing) sleep 2 ;;
    *) echo "Unexpected status: $STATUS" >&2; exit 1 ;;
  esac
done

# 3. Download within 1 hour of completion. --fail writes no file on an
#    error, such as the 404 of an expired output.
curl -sS --fail -o contract_watermarked.pdf "$API/api/watermarks/$ID/download" \
  -H "X-Api-Key: $SAFERLAYER_API_KEY"
```

The script stops at the first error: an HTTP error answer, a response without a watermark ID, or a status it does not know.
A client meant to run unattended should also retry network errors and 5xx answers, and a 503 after its `Retry-After`, sending the same `Idempotency-Key` on a retried submit.

Images work the same way through `POST /api/watermarks` with the file in an `image` field; the download is a PNG.
Both endpoints also take an optional `skipFilters` field (`isoline`, `bulge`, comma-separated).

The status response has `status` (`queued`, `processing`, `completed` or `failed`), `fileType`, and for PDFs `pages: { completed, total, failed }`.
A failed job has `error: { message, statusCode, page? }`, where `page` is the 1-based page that failed.
Limits found while processing fail the job this way: a `statusCode` of 413 for image dimensions or a PDF page too complex to watermark, 400 for an image the API cannot read.
The download carries `X-Original-Width`, `X-Original-Height`, `X-Watermarked-Width`, `X-Watermarked-Height`, `X-Processing-Time` and, for PDFs, `X-Page-Count` headers.
For a PDF, the sizes are those of page 1.

Error responses from the API are JSON with `success: false` and an `error` message.
The one exception is a request body over the size limit (30 MB for an image, 55 MB for a PDF request): the proxy in front of the API refuses it with an HTML 413 page.

| Status | Meaning |
|---|---|
| 400 | Invalid request (missing field, wrong file type, text too long, a PDF over 50 MB) |
| 401 | Missing, invalid or expired API key |
| 402 | `code: QUOTA_EXCEEDED`: not enough watermarks left; `trialQuota` is what remains, `required` what the file needs |
| 403 | `code: ENTERPRISE_ONLY`: the key belongs to an account without API access |
| 404 | Unknown watermark, or its output expired (1 hour after completion) |
| 409 | On download: not ready yet. On submit: `code: IDEMPOTENCY_IN_PROGRESS`, retry after `Retry-After` |
| 411 | The request has no `Content-Length` |
| 413 | Too large: the request body (HTML, from the proxy), or a PDF's page count or structure; the message names the limit |
| 503 | Queue full; retry after `Retry-After` seconds |

## Configuration

### Client Options

```typescript
const client = new SaferLayer({
  // API key (required, unless SAFERLAYER_API_KEY is set)
  apiKey: 'sk_...',

  // Request timeout in ms (default: 300000 / 5 minutes): how long a request
  // may wait for its response to start, and how long a download may go
  // without receiving data. A large download that keeps arriving is not cut off.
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
| `ValidationError` | Invalid input (400), including a PDF over 50 MB and an image the API cannot read; `error.field` names the field when known |
| `QuotaExceededError` | Not enough watermarks left (402); `error.trialQuota` remaining, `error.required` needed |
| `PayloadTooLargeError` | Over a limit (413): the request size, a PDF's page count, image dimensions, or a PDF page too complex to watermark (the message names the page). A request over the size limit is refused before it reaches the API, so its message names no limit |
| `NotFoundError` | Unknown watermark, or its output expired (404) |
| `ServiceUnavailableError` | Service overloaded (503) after all retries; `error.retryAfter` in seconds |
| `TimeoutError` | The input did not finish in time; `error.timeoutMs`. If the API kept answering with an error until then, such as a 500, the message names the last one, which is also `error.cause`. With a `watermarkId`, the job may still complete and be billed (see below) |
| `MaxRetriesExceededError` | Network failures outlasted all retries; `error.attempts` |
| `SaferLayerError` | Base class of all of the above; `error.status` is the HTTP status and `error.code` the API's error code, e.g. `ENTERPRISE_ONLY` on a 403 |

A failure with a `watermarkId` is an input the API accepted.
Unless the job itself failed, it may still complete on the API, or may already have, and be billed: after a `TimeoutError`, an error while polling (such as a 401) or a failed download, for example.
Before submitting such an input again, which would bill it again, check the job with `client.watermarks.getStatus(watermarkId)`.
Once its `status` is `completed`, its output can be downloaded, for 1 hour after it completed, with `GET /api/watermarks/<watermarkId>/download` and the `X-Api-Key` header (see [REST API](#rest-api)).
A failure whose `onComplete` or `onStatusChange` threw already has the output in `result`.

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

## Migrating from 1.x

2.0 changes how `create()` reports failures, so code that catches its errors needs updating.

- **Per-input failures arrive in a `PartialFailureError`.**
  In 1.x, a 401, 402 or 503 at upload rejected `create()` with that error itself, such as an `AuthenticationError`.
  Now every input runs to its end, and if any failed, `create()` rejects with a `PartialFailureError`, even for a one-input batch.
  Look at each `error.failures[i].error` instead of the error `create()` threw:

  ```typescript
  // 1.x
  catch (error) {
    if (error instanceof AuthenticationError) rotateKey();
  }

  // 2.0
  catch (error) {
    if (error instanceof PartialFailureError &&
        error.failures.some(f => f.error instanceof AuthenticationError)) {
      rotateKey();
    }
  }
  ```

  `PartialFailureError` has no `status` of its own; each failure's `error.status` has it.
- **A batch with some failures rejects.**
  In 1.x, a batch whose jobs partly failed during processing resolved with the successful results, and reported the failures only through `onError`.
  Now it rejects, and the successful results are in `error.results`, tagged with their input index, already downloaded and billed.
- **A callback that throws fails its input.**
  In 1.x, an error thrown by `onComplete` was ignored and the result still returned, and one thrown by `onStatusChange` while polling was ignored and the job polled again.
  Now the input still runs to its end, then fails with that error, which `onError` receives (see [Callbacks](#callbacks)).
  Its downloaded result, already billed, is in `error.failures[i].result`, not in `error.results`.
- **A promise `onStatusChange` returns is awaited.**
  In 1.x it was dropped, and polling went on at once.
  Now polling waits for it, and a wait while polling counts against the input's `timeout`.
- **The per-call `timeout` bounds each input, not the whole batch.**
  In 1.x it was one deadline for polling the whole batch, counted once every upload was done, and `create()` itself rejected with a `TimeoutError`.
  Now each input has its own deadline, counted from its own upload, so a batch can run longer than `timeout` in all.
  An input that runs out of time fails on its own, with a `TimeoutError` in `error.failures`, while the others finish.
  Without a `timeout`, each image gets 5 minutes and each PDF 15, where 1.x gave the whole batch 5 minutes.
- **`ValidationError` from `create()` itself still means nothing was uploaded.**
  Inside `failures`, a `ValidationError` or `PayloadTooLargeError` is an input the API refused, at upload or while processing.
- **The new `onSubmitError` callback** reports inputs that failed before a watermark ID came back; `onError` still reports jobs the API accepted.
- **`WatermarkResult` and `WatermarkStatus` have a `fileType` field**, which code that builds them by hand, in tests for example, must now set.
- **Inputs typed `any` give results typed `WatermarkResult | PdfWatermarkResult`**, since an `any` input could be a PDF, so reading `result.image` no longer compiles.
  Type the inputs as `WatermarkInput[]` to get `WatermarkResult[]` back, or narrow each result by `result.fileType`.
- **The CLI exits with code 1 when any file fails**, after writing every file that succeeded, and when any output was written under another name than `{original-name}_watermarked{ext}` because writing that name failed.
  In 1.x it exited with 0 if at least one file succeeded.
- **The CLI's summary changed.**
  It reads `✓ Completed N file(s)` (1.x: `image(s)`, even when some failed), `! Completed N file(s), R of them written under another name`, or `✗ F of N file(s) failed`, and adds a `Watermarks used` line.
  Each failed file is also listed with its reason on stderr; in 1.x a file that failed while others succeeded showed only in its status line on stdout.
- **Node.js 20 or higher** is required.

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
