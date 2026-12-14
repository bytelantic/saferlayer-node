import { randomUUID } from 'node:crypto';
import pLimit, { type LimitFunction } from 'p-limit';
import type {
  WatermarkInput,
  PdfWatermarkInput,
  WatermarkOptions,
  WatermarkResult,
  PdfWatermarkResult,
  ResultFor,
  WatermarkStatus,
  WatermarkMetadata,
  WatermarkFileType,
  FilterName,
  RequestOptions,
} from '../types/index.js';
import { VALID_FILTER_NAMES } from '../types/index.js';
import {
  ValidationError,
  TimeoutError,
  SaferLayerError,
  MaxRetriesExceededError,
  PartialFailureError,
  PayloadTooLargeError,
} from '../errors/index.js';
import type { BatchFailure, BatchSuccess } from '../errors/index.js';
import type { SaferLayerClient } from '../client.js';
import { isPdf, prepareFile, readHead, sniffImageMimeType, PDF_HEADER_WINDOW, type FileInput } from '../files.js';
import { sleep } from '../utils.js';

const POLL_INTERVAL = 1000; // 1 second
const DEFAULT_IMAGE_TIMEOUT = 300_000; // 5 minutes
const DEFAULT_PDF_TIMEOUT = 900_000; // 15 minutes: a 50-page PDF takes minutes
const MAX_CONCURRENCY = 20;

type AnyInput = WatermarkInput | PdfWatermarkInput;
type AnyResult = WatermarkResult | PdfWatermarkResult;
type Callbacks = WatermarkOptions<AnyInput>;
/** Passes a job's status on to `onStatusChange`; never throws. */
type StatusReporter = (watermarkId: string, status: WatermarkStatus) => Promise<void>;

/** One input, validated and classified, as it runs through the batch. */
interface Job {
  index: number;
  fileType: WatermarkFileType;
  file: FileInput;
  text: string;
  skipFilters?: FilterName[];
  /** How long the input may take from submission to download */
  timeout: number;
}

/** An input's failure, with its watermark ID once the API accepted it. */
class InputFailure {
  constructor(
    readonly error: Error,
    readonly watermarkId?: string,
    readonly result?: AnyResult
  ) {}
}

/**
 * Resource for creating watermarks.
 */
export class Watermarks {
  constructor(private readonly client: SaferLayerClient) {}

  /**
   * Watermark one or more images and PDFs.
   *
   * Queues every input for processing, polls for completion, and returns
   * all results, in input order, when done. Each input is either
   * `{ image, text }` or `{ pdf, text }`; the result type follows: a
   * `WatermarkResult` (with `image`) for an image, a `PdfWatermarkResult`
   * (with `pdf`) for a PDF, discriminated by `fileType` in a mixed batch.
   *
   * Every input runs to its end independently: when some inputs fail (at
   * submission or during processing), the others are still polled and
   * downloaded, and the call rejects with a `PartialFailureError` carrying
   * both the finished `results` and the `failures`, each with its input index.
   *
   * Inputs are validated before anything is sent: a `ValidationError` means
   * nothing was submitted.
   *
   * @example
   * ```typescript
   * const results = await client.watermarks.create({
   *   watermarks: [
   *     { image: './id-front.jpg', text: 'Provided by John Smith for ID verification only' },
   *     { pdf: './contract.pdf', text: 'Provided by John Smith for ID verification only' },
   *   ],
   *   onComplete: (id, result) => console.log(`Done: ${id}`),
   * });
   * ```
   */
  async create<I extends AnyInput>(
    options: WatermarkOptions<I>,
    requestOptions?: RequestOptions
  ): Promise<ResultFor<I>[]> {
    // The callbacks receive the union; the downloads are checked against
    // each input's type, which is what makes the ResultFor<I> casts sound.
    const callbacks = options as unknown as Callbacks;

    // Validate all inputs first, so a malformed batch sends nothing
    const jobs = options.watermarks.map((input, index) =>
      this.toJob(input, index, requestOptions?.timeout)
    );
    // The same limit bounds the files open at once while checking them
    const limit = pLimit(MAX_CONCURRENCY);
    await Promise.all(jobs.map(job => limit(() => this.checkContent(job))));

    // Each input is submitted, polled and downloaded on its own, so one
    // rejected or failed input never discards the others, which the API
    // may already have accepted and billed.
    const outcomes = await Promise.allSettled(
      jobs.map(job => this.process(job, callbacks, limit, requestOptions))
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
        result: outcome.reason.result,
      });
    });

    if (failures.length > 0) {
      throw new PartialFailureError(failures, results);
    }

    return results.map(r => r.result as ResultFor<I>);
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
    job: Job,
    callbacks: Callbacks,
    limit: LimitFunction,
    requestOptions?: RequestOptions
  ): Promise<AnyResult> {
    const { index, fileType } = job;
    let watermarkId: string | undefined;
    let downloaded: AnyResult | undefined;

    // An onStatusChange that throws, or whose promise rejects, must not
    // stop polling: the job will still complete and be billed. Its first
    // error fails the input once the output is downloaded, so the output is
    // kept on the failure.
    let statusCallbackError: Error | undefined;
    const reportStatus: StatusReporter = async (id, status) => {
      try {
        await callbacks.onStatusChange?.(id, status, index);
      } catch (error) {
        statusCallbackError ??= toError(error);
      }
    };

    try {
      const submittedId = await limit(() => this.submit(job, requestOptions));
      watermarkId = submittedId;

      await reportStatus(submittedId, {
        success: true,
        watermarkId: submittedId,
        status: 'queued',
        fileType,
      });

      const result = await this.waitForResult(submittedId, job, reportStatus, limit, requestOptions);
      downloaded = result;
      if (statusCallbackError !== undefined) {
        throw statusCallbackError;
      }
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
        throw new InputFailure(toError(callbackError), watermarkId, downloaded);
      }
      throw new InputFailure(failure, watermarkId, downloaded);
    }
  }

  /**
   * Upload one input and return the ID of the job the API created for it.
   */
  private async submit(job: Job, requestOptions?: RequestOptions): Promise<string> {
    const formData = await this.buildFormData(job);
    const path = job.fileType === 'pdf' ? '/api/watermarks/pdf' : '/api/watermarks';

    // One key per input, reused by every retry of its upload, so a retry
    // after a lost response cannot create (and bill) a second job.
    const response = await this.client.uploadFile(
      path,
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
    job: Job,
    reportStatus: StatusReporter,
    limit: LimitFunction,
    requestOptions?: RequestOptions
  ): Promise<AnyResult> {
    const { timeout } = job;
    const startTime = Date.now();
    // The error of the last request, while requests keep failing: a
    // timeout then names what the server kept answering, such as a 500
    // with its message, rather than only that time ran out.
    let lastError: SaferLayerError | undefined;

    while (true) {
      if (Date.now() - startTime > timeout) {
        const detail = lastError === undefined ? '' : `; last error: ${statusAndMessage(lastError)}`;
        throw new TimeoutError(
          `Timed out after ${timeout}ms waiting for watermark ${watermarkId}${detail}`,
          timeout,
          lastError
        );
      }

      await sleep(POLL_INTERVAL);

      let status: WatermarkStatus;
      try {
        status = await limit(() => this.getStatus(watermarkId, requestOptions));
      } catch (error) {
        if (isTransient(error)) {
          lastError = error;
          continue;
        }
        throw error;
      }
      lastError = undefined;

      await reportStatus(watermarkId, status);

      if (status.status === 'failed') {
        throw processingError(watermarkId, status);
      }

      if (status.status !== 'completed') {
        continue;
      }

      await reportStatus(watermarkId, { ...status, status: 'downloading' });
      try {
        return await limit(() => this.download(watermarkId, job.fileType, requestOptions));
      } catch (error) {
        if (isTransient(error)) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Download a completed watermark. Its Content-Type says whether it is an
   * image or a PDF, and must match what was submitted.
   */
  private async download(
    watermarkId: string,
    expectedFileType: WatermarkFileType,
    requestOptions?: RequestOptions
  ): Promise<AnyResult> {
    const response = await this.client.request<Response>(
      'GET',
      `/api/watermarks/${watermarkId}/download`,
      { ...requestOptions, parseJson: false }
    );

    const contentType = response.headers.get('Content-Type');
    const fileType = fileTypeOf(contentType);
    if (fileType === undefined) {
      throw new SaferLayerError(
        `The download of watermark ${watermarkId} has an unexpected Content-Type: ${contentType ?? 'none'}`
      );
    }
    if (fileType !== expectedFileType) {
      throw new SaferLayerError(
        `Watermark ${watermarkId} was submitted as ${describe(expectedFileType)} but downloaded as ${contentType}`
      );
    }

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

    if (fileType === 'pdf') {
      const pageCount = header('X-Page-Count');
      return {
        fileType,
        watermarkId,
        pdf: Buffer.from(await response.arrayBuffer()),
        metadata: { ...metadata, pageCount },
      };
    }

    return {
      fileType,
      watermarkId,
      image: Buffer.from(await response.arrayBuffer()),
      metadata,
    };
  }

  /**
   * Validate an input's shape and classify it as an image or a PDF.
   */
  private toJob(input: AnyInput, index: number, timeout: number | undefined): Job {
    // Read loosely: JavaScript callers can pass anything
    const { image, pdf } = input as { image?: unknown; pdf?: unknown };

    if (image !== undefined && pdf !== undefined) {
      throw new ValidationError(
        `watermarks[${index}] has both image and pdf; pass exactly one`
      );
    }
    if (image === undefined && pdf === undefined) {
      throw new ValidationError(`watermarks[${index}] needs an image or a pdf`);
    }

    const fileType: WatermarkFileType = pdf !== undefined ? 'pdf' : 'image';

    if (fileType === 'image' && !image) {
      throw new ValidationError('Image is required', 'image');
    }
    if (fileType === 'pdf' && !pdf) {
      throw new ValidationError('PDF is required', 'pdf');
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

    return {
      index,
      fileType,
      file: (fileType === 'pdf' ? pdf : image) as FileInput,
      text: input.text,
      skipFilters: input.skipFilters,
      timeout: timeout ?? (fileType === 'pdf' ? DEFAULT_PDF_TIMEOUT : DEFAULT_IMAGE_TIMEOUT),
    };
  }

  /**
   * Check that an input's content matches how it was passed: a `pdf` must
   * be a PDF and an `image` must not be one. Only the first bytes are read.
   */
  private async checkContent(job: Job): Promise<void> {
    const head = await readHead(job.file);
    const contentIsPdf = isPdf(head);

    if (job.fileType === 'pdf' && !contentIsPdf) {
      const imageType = sniffImageMimeType(head);
      throw new ValidationError(
        imageType === undefined
          ? `watermarks[${job.index}].pdf is not a PDF: no %PDF- header in its first ${PDF_HEADER_WINDOW} bytes`
          : `watermarks[${job.index}].pdf is not a PDF but an image (${imageType}); pass it as image instead`,
        'pdf'
      );
    }
    if (job.fileType === 'image' && contentIsPdf) {
      throw new ValidationError(
        `watermarks[${job.index}].image is a PDF; pass it as pdf instead`,
        'image'
      );
    }
  }

  /**
   * Build FormData for watermark request.
   */
  private async buildFormData(job: Job): Promise<FormData> {
    const formData = new FormData();

    const { blob, filename } = await prepareFile(job.file, job.fileType);
    formData.append(job.fileType, blob, filename);
    formData.append('watermarkText', job.text);

    if (job.skipFilters && job.skipFilters.length > 0) {
      formData.append('skipFilters', job.skipFilters.join(','));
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
function isTransient(error: unknown): error is SaferLayerError {
  if (error instanceof MaxRetriesExceededError || error instanceof TimeoutError) {
    return true;
  }
  return error instanceof SaferLayerError && error.status !== undefined && error.status >= 500;
}

/** An error as `500 Internal error`, or its message alone when it has no HTTP status. */
function statusAndMessage(error: SaferLayerError): string {
  return error.status === undefined ? error.message : `${error.status} ${error.message}`;
}

/**
 * The error a failed job reports, of the same class as a submission that
 * the API refused with that status: limits the API only finds while
 * processing (image dimensions, a PDF page's complexity) are a
 * `PayloadTooLargeError` too, and an input it only then finds invalid (an
 * unsupported image format) a `ValidationError`. For a PDF, the message
 * names the failing page.
 */
function processingError(watermarkId: string, status: WatermarkStatus): SaferLayerError {
  if (!status.error) {
    return new SaferLayerError(
      `Watermark ${watermarkId} failed but the API sent no error details`
    );
  }
  const { message, statusCode, page } = status.error;
  const text = page === undefined ? message : `Page ${page}: ${message}`;
  switch (statusCode) {
    case 400:
      return new ValidationError(text);
    case 413:
      return new PayloadTooLargeError(text);
    default:
      return new SaferLayerError(text, statusCode);
  }
}

/**
 * Classify a download by its Content-Type, or undefined if it is neither
 * an image nor a PDF.
 */
function fileTypeOf(contentType: string | null): WatermarkFileType | undefined {
  const mediaType = contentType?.split(';')[0].trim().toLowerCase();
  if (mediaType === 'application/pdf') {
    return 'pdf';
  }
  if (mediaType?.startsWith('image/')) {
    return 'image';
  }
  return undefined;
}

function describe(fileType: WatermarkFileType): string {
  return fileType === 'pdf' ? 'a PDF' : 'an image';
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
