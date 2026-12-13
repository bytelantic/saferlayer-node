import { randomUUID } from 'node:crypto';
import pLimit, { type LimitFunction } from 'p-limit';
import type {
  WatermarkInput,
  WatermarkOptions,
  WatermarkResult,
  WatermarkStatus,
  WatermarkMetadata,
  RequestOptions,
} from '../types/index.js';
import { VALID_FILTER_NAMES } from '../types/index.js';
import {
  ValidationError,
  TimeoutError,
  SaferLayerError,
  MaxRetriesExceededError,
  PartialFailureError,
} from '../errors/index.js';
import type { BatchFailure, BatchSuccess } from '../errors/index.js';
import type { SaferLayerClient } from '../client.js';
import { prepareImage } from '../client.js';
import { sleep } from '../utils.js';

const POLL_INTERVAL = 1000; // 1 second
const DEFAULT_TIMEOUT = 300_000; // 5 minutes
const MAX_CONCURRENCY = 20;

/** What every input of one `create()` call shares while it runs. */
interface BatchContext {
  limit: LimitFunction;
  timeout: number;
  requestOptions?: RequestOptions;
}

/** An input's failure, with its watermark ID once the API accepted it. */
class InputFailure {
  constructor(readonly error: Error, readonly watermarkId?: string) {}
}

/**
 * Resource for creating watermarks.
 */
export class Watermarks {
  constructor(private readonly client: SaferLayerClient) {}

  /**
   * Watermark one or more images.
   *
   * Queues all images for processing, polls for completion,
   * and returns all results when done.
   *
   * Every input runs to its end independently: when some inputs fail (at
   * submission or during processing), the others are still polled and
   * downloaded, and the call rejects with a `PartialFailureError` carrying
   * both the finished `results` and the `failures`, each with its input index.
   *
   * @example
   * ```typescript
   * const results = await client.watermarks.create({
   *   watermarks: [
   *     { image: './id-front.jpg', text: 'Provided by John Smith for ID verification only' },
   *     { image: './id-back.jpg', text: 'Provided by John Smith for ID verification only' },
   *   ],
   *   onComplete: (id, result) => console.log(`Done: ${id}`),
   * });
   * ```
   */
  async create(
    options: WatermarkOptions,
    requestOptions?: RequestOptions
  ): Promise<WatermarkResult[]> {
    const { watermarks } = options;

    // Validate all inputs first, so a malformed batch sends nothing
    for (const input of watermarks) {
      this.validateInput(input);
    }

    const context: BatchContext = {
      limit: pLimit(MAX_CONCURRENCY),
      timeout: requestOptions?.timeout ?? DEFAULT_TIMEOUT,
      requestOptions,
    };

    // Each input is submitted, polled and downloaded on its own, so one
    // rejected or failed input never discards the others, which the API
    // may already have accepted and billed.
    const outcomes = await Promise.allSettled(
      watermarks.map((input, index) => this.process(input, index, options, context))
    );

    const results: BatchSuccess[] = [];
    const failures: BatchFailure[] = [];
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        results.push({ index, result: outcome.value });
        return;
      }
      if (!(outcome.reason instanceof InputFailure)) {
        throw outcome.reason;
      }
      failures.push({
        index,
        watermarkId: outcome.reason.watermarkId,
        error: outcome.reason.error,
      });
    });

    if (failures.length > 0) {
      throw new PartialFailureError(failures, results);
    }

    return results.map(r => r.result);
  }

  /**
   * Get the status of a watermark job.
   */
  async getStatus(
    watermarkId: string,
    requestOptions?: RequestOptions
  ): Promise<WatermarkStatus> {
    return await this.client.request<WatermarkStatus>(
      'GET',
      `/api/watermarks/${watermarkId}`,
      requestOptions
    );
  }

  /**
   * Run one input to its end: submit, poll, download, report.
   * Rejects only with an InputFailure.
   */
  private async process(
    input: WatermarkInput,
    index: number,
    callbacks: WatermarkOptions,
    context: BatchContext
  ): Promise<WatermarkResult> {
    let watermarkId: string | undefined;

    try {
      const submittedId = await context.limit(() => this.submit(input, context.requestOptions));
      watermarkId = submittedId;

      callbacks.onStatusChange?.(submittedId, {
        success: true,
        watermarkId: submittedId,
        status: 'queued',
      }, index);

      const result = await this.waitForResult(submittedId, index, callbacks, context);
      await callbacks.onComplete?.(submittedId, result, index);
      return result;
    } catch (error) {
      const failure = toError(error);
      try {
        if (watermarkId === undefined) {
          callbacks.onSubmitError?.(failure, index);
        } else {
          callbacks.onError?.(watermarkId, failure, index);
        }
      } catch (callbackError) {
        throw new InputFailure(toError(callbackError), watermarkId);
      }
      throw new InputFailure(failure, watermarkId);
    }
  }

  /**
   * Upload one input and return the ID of the job the API created for it.
   */
  private async submit(
    input: WatermarkInput,
    requestOptions?: RequestOptions
  ): Promise<string> {
    const formData = await this.buildFormData(input);

    // One key per input, reused by every retry of its upload, so a retry
    // after a lost response cannot create (and bill) a second job.
    const response = await this.client.uploadFile(
      '/api/watermarks',
      formData,
      { ...requestOptions, headers: { 'Idempotency-Key': randomUUID() } }
    );

    const data = await response.json() as { watermarkId?: unknown };
    if (typeof data.watermarkId !== 'string' || data.watermarkId === '') {
      throw new SaferLayerError('The API accepted the upload but returned no watermarkId');
    }
    return data.watermarkId;
  }

  /**
   * Poll a job until it completes, then download it.
   */
  private async waitForResult(
    watermarkId: string,
    index: number,
    callbacks: WatermarkOptions,
    context: BatchContext
  ): Promise<WatermarkResult> {
    const { limit, timeout, requestOptions } = context;
    const startTime = Date.now();

    while (true) {
      if (Date.now() - startTime > timeout) {
        throw new TimeoutError(
          `Timed out after ${timeout}ms waiting for watermark ${watermarkId}`,
          timeout
        );
      }

      await sleep(POLL_INTERVAL);

      let status: WatermarkStatus;
      try {
        status = await limit(() => this.getStatus(watermarkId, requestOptions));
      } catch (error) {
        if (isTransient(error)) {
          continue;
        }
        throw error;
      }

      callbacks.onStatusChange?.(watermarkId, status, index);

      if (status.status === 'failed') {
        if (!status.error) {
          throw new SaferLayerError(
            `Watermark ${watermarkId} failed but the API sent no error details`
          );
        }
        throw new SaferLayerError(status.error.message, status.error.statusCode);
      }

      if (status.status !== 'completed') {
        continue;
      }

      callbacks.onStatusChange?.(watermarkId, { ...status, status: 'downloading' }, index);
      try {
        return await limit(() => this.download(watermarkId, requestOptions));
      } catch (error) {
        if (isTransient(error)) {
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Download a completed watermark.
   */
  private async download(
    watermarkId: string,
    requestOptions?: RequestOptions
  ): Promise<WatermarkResult> {
    const response = await this.client.request<Response>(
      'GET',
      `/api/watermarks/${watermarkId}/download`,
      { ...requestOptions, parseJson: false }
    );

    const imageBuffer = Buffer.from(await response.arrayBuffer());
    const header = (name: string) => requireNumericHeader(response, name, watermarkId);

    const metadata: WatermarkMetadata = {
      originalSize: {
        width: header('X-Original-Width'),
        height: header('X-Original-Height'),
      },
      watermarkedSize: {
        width: header('X-Watermarked-Width'),
        height: header('X-Watermarked-Height'),
      },
      processingTime: header('X-Processing-Time'),
    };

    return {
      watermarkId,
      image: imageBuffer,
      metadata,
    };
  }

  /**
   * Validate a watermark input.
   */
  private validateInput(input: WatermarkInput): void {
    if (!input.image) {
      throw new ValidationError('Image is required', 'image');
    }

    if (!input.text) {
      throw new ValidationError('Watermark text is required', 'text');
    }

    if (input.text.length > 100) {
      throw new ValidationError(
        'Watermark text cannot exceed 100 characters',
        'text'
      );
    }

    if (input.skipFilters) {
      const invalidFilters = input.skipFilters.filter(
        f => !VALID_FILTER_NAMES.includes(f)
      );

      if (invalidFilters.length > 0) {
        throw new ValidationError(
          `Invalid filter name(s): ${invalidFilters.join(', ')}. Valid filters: ${VALID_FILTER_NAMES.join(', ')}`,
          'skipFilters'
        );
      }
    }
  }

  /**
   * Build FormData for watermark request.
   */
  private async buildFormData(input: WatermarkInput): Promise<FormData> {
    const formData = new FormData();

    const { blob, filename } = await prepareImage(input.image);
    formData.append('image', blob, filename);
    formData.append('watermarkText', input.text);

    if (input.skipFilters && input.skipFilters.length > 0) {
      formData.append('skipFilters', input.skipFilters.join(','));
    }

    return formData;
  }
}

/**
 * Whether a polling or download error should be retried on the next poll:
 * network failures that outlasted the request's own retries, a single
 * request timing out, and 5xx responses. Anything else - a 4xx such as the
 * 404 of an expired output or the 401 of a revoked key, a cancellation, a
 * malformed response - fails the input rather than polling until timeout.
 */
function isTransient(error: unknown): boolean {
  if (error instanceof MaxRetriesExceededError || error instanceof TimeoutError) {
    return true;
  }
  return error instanceof SaferLayerError && error.status !== undefined && error.status >= 500;
}

/**
 * Read a numeric metadata header the API always sends with a download.
 * A missing or malformed one means the response cannot be trusted, so it
 * fails the download instead of becoming 0.
 */
function requireNumericHeader(response: Response, name: string, watermarkId: string): number {
  const value = response.headers.get(name);
  if (value === null) {
    throw new SaferLayerError(`The download of watermark ${watermarkId} is missing the ${name} header`);
  }
  const parsed = Number(value);
  if (value.trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
    throw new SaferLayerError(
      `The download of watermark ${watermarkId} has a malformed ${name} header: ${JSON.stringify(value)}`
    );
  }
  return parsed;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
