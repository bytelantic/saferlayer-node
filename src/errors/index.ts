import type { WatermarkResult, PdfWatermarkResult } from '../types/index.js';

/**
 * Base error class for all SaferLayer errors.
 */
export class SaferLayerError extends Error {
  /** HTTP status code if applicable */
  readonly status?: number;
  /** Original error if wrapped */
  readonly cause?: Error;
  /**
   * Machine-readable error code from the API response body, when it sent
   * one, e.g. `'ENTERPRISE_ONLY'` on a 403 or `'QUOTA_EXCEEDED'` on a 402.
   */
  readonly code?: string;

  constructor(message: string, status?: number, cause?: Error, code?: string) {
    super(message);
    this.name = 'SaferLayerError';
    this.status = status;
    this.cause = cause;
    this.code = code;
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * Error thrown when authentication fails (401).
 * Usually means the API key is missing, invalid, or expired.
 */
export class AuthenticationError extends SaferLayerError {
  constructor(message: string = 'Invalid or missing API key') {
    super(message, 401);
    this.name = 'AuthenticationError';
  }
}

/**
 * Error thrown when request validation fails (400).
 * Check the message for specific validation issues.
 */
export class ValidationError extends SaferLayerError {
  /** Field that caused the validation error, if known */
  readonly field?: string;

  constructor(message: string, field?: string) {
    super(message, 400);
    this.name = 'ValidationError';
    this.field = field;
  }
}

/**
 * Error thrown when a resource is not found (404).
 */
export class NotFoundError extends SaferLayerError {
  /** Resource type that was not found */
  readonly resource?: string;
  /** ID of the resource that was not found */
  readonly resourceId?: string;

  constructor(message: string, resource?: string, resourceId?: string) {
    super(message, 404);
    this.name = 'NotFoundError';
    this.resource = resource;
    this.resourceId = resourceId;
  }
}

/**
 * Error thrown when the account has no watermarks left for the request (402
 * with code `QUOTA_EXCEEDED`). One watermark is one image or one PDF page.
 */
export class QuotaExceededError extends SaferLayerError {
  /** Watermarks still available on the account's trial */
  readonly trialQuota: number;
  /** Watermarks the rejected request needed: 1 for an image, the page count for a PDF */
  readonly required: number;

  constructor(message: string, trialQuota: number, required: number) {
    super(message, 402, undefined, 'QUOTA_EXCEEDED');
    this.name = 'QuotaExceededError';
    this.trialQuota = trialQuota;
    this.required = required;
  }
}

/**
 * Error for an input over a limit (413). At submission: the request body
 * size, or a PDF's page count or structure. During processing: image
 * dimensions, or a PDF page too complex to watermark. The API's message
 * names the limit, except for a body over the size limit, which a proxy in
 * front of the API refuses before the API sees it, without details.
 */
export class PayloadTooLargeError extends SaferLayerError {
  constructor(message: string) {
    super(message, 413);
    this.name = 'PayloadTooLargeError';
  }
}

/**
 * Error thrown when the service is temporarily unavailable (503).
 * Contains retry information from the Retry-After header.
 */
export class ServiceUnavailableError extends SaferLayerError {
  /** Seconds to wait before retrying */
  readonly retryAfter: number;

  constructor(message: string = 'Service is temporarily overloaded', retryAfter: number = 30) {
    super(message, 503);
    this.name = 'ServiceUnavailableError';
    this.retryAfter = retryAfter;
  }
}

/**
 * Error thrown when a watermark job is not ready for download (409).
 */
export class NotReadyError extends SaferLayerError {
  /** Current status of the watermark job */
  readonly currentStatus: string;

  constructor(message: string = 'Watermark not ready yet', currentStatus: string = 'processing') {
    super(message, 409);
    this.name = 'NotReadyError';
    this.currentStatus = currentStatus;
  }
}

/**
 * Error thrown when a request times out.
 */
export class TimeoutError extends SaferLayerError {
  /** Timeout duration in milliseconds */
  readonly timeoutMs: number;

  constructor(message: string = 'Request timed out', timeoutMs: number, cause?: Error) {
    super(message, undefined, cause);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Error thrown when max retries are exceeded.
 */
export class MaxRetriesExceededError extends SaferLayerError {
  /** Number of retries attempted */
  readonly attempts: number;

  constructor(message: string = 'Max retries exceeded', attempts: number) {
    super(message);
    this.name = 'MaxRetriesExceededError';
    this.attempts = attempts;
  }
}

/**
 * An input that failed within a batch `watermarks.create()` call.
 */
export interface BatchFailure {
  /** Index of the input in the original `watermarks` array passed to `create()` */
  index: number;
  /**
   * The watermark job ID, or undefined when no ID was received for the
   * input. If the upload got a 4xx answer (for example a 400, 402 or 413),
   * no job exists and nothing was billed. If it ended in a `TimeoutError`
   * (which is also what an earlier attempt of the upload still being
   * submitted when time ran out gives), a network failure, a 5xx, a
   * cancellation, or a 2xx answer without a watermark ID, the API may still
   * have created, and billed, a job.
   *
   * When it is set, the API accepted the input. Unless the job itself
   * failed, it may still complete and be billed, after a `TimeoutError`
   * for one: check `watermarks.getStatus(watermarkId)` before submitting
   * the input again. A completed job's output can be downloaded for 1 hour
   * after it completes with `GET /api/watermarks/<watermarkId>/download`.
   */
  watermarkId?: string;
  /** The underlying error reported for this input */
  error: Error;
  /**
   * The finished watermark, when it was downloaded but `onComplete` or
   * `onStatusChange` threw. It is already billed, so use it rather than
   * submitting the input again.
   */
  result?: WatermarkResult | PdfWatermarkResult;
}

/**
 * An input that succeeded within a batch `watermarks.create()` call that
 * also had failures.
 */
export interface BatchSuccess {
  /** Index of the input in the original `watermarks` array passed to `create()` */
  index: number;
  /** The finished watermark, already downloaded; narrow it by `result.fileType` */
  result: WatermarkResult | PdfWatermarkResult;
}

/**
 * Error thrown when one or more inputs of a batch `watermarks.create()` call
 * fail, at submission or during processing.
 *
 * Every input still runs to its end first, so inputs the API accepted (and
 * billed) are polled and downloaded even when others failed. `results` holds
 * those finished watermarks and `failures` the rest, both tagged with their
 * input index: there is no positional array whose entries could shift onto
 * the wrong input. In a product where the watermark text names the intended
 * recipient, a shifted result would mean a document going out watermarked
 * for the wrong person.
 *
 * The same outcomes are reported as they happen through the `onComplete`,
 * `onError` and `onSubmitError` callbacks, which also receive the index.
 */
export class PartialFailureError extends SaferLayerError {
  /** Every input that failed, sorted by input index */
  readonly failures: BatchFailure[];
  /** Every input that succeeded, sorted by input index */
  readonly results: BatchSuccess[];

  constructor(failures: BatchFailure[], results: BatchSuccess[]) {
    const sortedFailures = [...failures].sort((a, b) => a.index - b.index);
    const sortedResults = [...results].sort((a, b) => a.index - b.index);
    const total = sortedFailures.length + sortedResults.length;
    const summary = sortedFailures
      .map(f => `index ${f.index} (${f.watermarkId ?? 'no watermark ID'}): ${f.error.message}`)
      .join('; ');
    super(`${sortedFailures.length} of ${total} watermark input(s) failed - ${summary}`);
    this.name = 'PartialFailureError';
    this.failures = sortedFailures;
    this.results = sortedResults;
  }
}

/** Error code of a 409 sent while a request with the same Idempotency-Key is still being submitted. */
export const IDEMPOTENCY_IN_PROGRESS = 'IDEMPOTENCY_IN_PROGRESS';

/** The JSON body the API sends with an error response. */
export interface ErrorBody {
  error?: string;
  message?: string;
  code?: string;
  trialQuota?: number;
  required?: number;
}

/**
 * Read an error response's JSON body, or undefined when it is not JSON.
 */
export async function readErrorBody(response: Response): Promise<ErrorBody | undefined> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return undefined;
  }
  return typeof body === 'object' && body !== null ? body as ErrorBody : undefined;
}

/**
 * Build the error matching an HTTP error response and its parsed body.
 */
export function errorFromResponse(
  response: Response,
  body: ErrorBody | undefined,
  retryAfter?: number
): SaferLayerError {
  const message = body?.error || body?.message || response.statusText || 'Unknown error';
  const code = typeof body?.code === 'string' ? body.code : undefined;

  switch (response.status) {
    case 400:
      return new ValidationError(message);
    case 401:
      return new AuthenticationError(message);
    case 402:
      if (code === 'QUOTA_EXCEEDED') {
        if (typeof body?.trialQuota !== 'number' || typeof body.required !== 'number') {
          return new SaferLayerError(
            `${message} (the 402 QUOTA_EXCEEDED response is missing numeric trialQuota and required fields)`,
            402,
            undefined,
            code
          );
        }
        return new QuotaExceededError(message, body.trialQuota, body.required);
      }
      break;
    case 404:
      return new NotFoundError(message);
    case 409:
      if (code !== IDEMPOTENCY_IN_PROGRESS) {
        return new NotReadyError(message);
      }
      break;
    case 413:
      // Without a JSON body, the 413 came from the proxy in front of the
      // API, whose status text names no limit.
      return new PayloadTooLargeError(
        body === undefined ? 'The upload is over the size limit the API accepts' : message
      );
    case 503:
      return new ServiceUnavailableError(message, retryAfter ?? 30);
  }

  return new SaferLayerError(message, response.status, undefined, code);
}

/**
 * Parse an HTTP response and throw the appropriate error.
 */
export async function parseErrorResponse(
  response: Response,
  retryAfter?: number
): Promise<never> {
  throw errorFromResponse(response, await readErrorBody(response), retryAfter);
}
