/**
 * Example: Error handling
 *
 * Demonstrates how to handle different error types.
 *
 * create() validates every input before uploading anything (ValidationError).
 * After that, failures are per input: they arrive together in a
 * PartialFailureError, next to the inputs that did finish.
 *
 * Run with:
 *   SAFERLAYER_API_KEY=sk_... npx tsx examples/error-handling.ts
 */
import SaferLayer, {
  AuthenticationError,
  ValidationError,
  QuotaExceededError,
  PayloadTooLargeError,
  ServiceUnavailableError,
  TimeoutError,
  MaxRetriesExceededError,
  PartialFailureError,
  SaferLayerError,
} from '../src/index.js';

function explain(error: Error): string {
  if (error instanceof AuthenticationError) {
    // Invalid or missing API key (401)
    return `Authentication failed: ${error.message}`;
  }
  if (error instanceof QuotaExceededError) {
    // Not enough watermarks left (402)
    return `Needs ${error.required} watermark(s), ${error.trialQuota} left`;
  }
  if (error instanceof PayloadTooLargeError) {
    // Over a limit (413), at upload or while processing: a PDF's page count,
    // image dimensions, a page too complex to watermark. The message names
    // the limit, except for a request over the size limit, which the proxy
    // in front of the API refuses without details.
    return `Too large: ${error.message}`;
  }
  if (error instanceof ServiceUnavailableError) {
    // Service overloaded (503) - auto-retried, but still failing
    return `Service busy, retry after ${error.retryAfter} seconds`;
  }
  if (error instanceof TimeoutError) {
    // Did not finish in time (5 min for images, 15 min for PDFs by default)
    return `Timed out after ${error.timeoutMs}ms`;
  }
  if (error instanceof MaxRetriesExceededError) {
    // Network failures outlasted all retries
    return `Max retries exceeded: ${error.attempts}`;
  }
  if (error instanceof SaferLayerError && error.code === 'ENTERPRISE_ONLY') {
    // The key belongs to an account without API access (403)
    return 'This API key needs an Enterprise account';
  }
  if (error instanceof SaferLayerError) {
    // Other API errors
    return `API error: ${error.message} (${error.status})`;
  }
  return `Unexpected error: ${error.message}`;
}

async function main() {
  const client = new SaferLayer();

  try {
    await client.watermarks.create({
      watermarks: [
        {
          image: './test-image.jpg',
          text: 'Submitted by John Smith for ID verification only',
        },
        {
          pdf: './contract.pdf',
          text: 'Submitted by John Smith for ID verification only',
        },
      ],
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      // Invalid input; nothing was uploaded
      console.log('Validation failed:', error.message);
      console.log('Field:', error.field);
    } else if (error instanceof PartialFailureError) {
      console.log(`${error.results.length} input(s) finished`);
      for (const failure of error.failures) {
        console.log(`Input ${failure.index}: ${explain(failure.error)}`);
      }
    } else {
      // Unexpected error
      throw error;
    }
  }
}

main().catch(console.error);
