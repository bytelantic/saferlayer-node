/**
 * Filter names that can be skipped during watermarking.
 */
export type FilterName = 'isoline' | 'bulge';

/**
 * Valid filter names array for validation.
 */
export const VALID_FILTER_NAMES: readonly FilterName[] = ['isoline', 'bulge'] as const;

/**
 * The kinds of file the API watermarks.
 */
export type WatermarkFileType = 'image' | 'pdf';

/**
 * Image dimensions.
 */
export interface ImageSize {
  width: number;
  height: number;
}

/**
 * Metadata returned after watermarking an image.
 */
export interface WatermarkMetadata {
  /** Original image dimensions */
  originalSize: ImageSize;
  /** Watermarked image dimensions */
  watermarkedSize: ImageSize;
  /** Processing time in milliseconds */
  processingTime: number;
}

/**
 * Metadata returned after watermarking a PDF. `originalSize` and
 * `watermarkedSize` are those of page 1, since pages can differ in size;
 * `processingTime` covers the whole document, from when its pages were
 * queued to the assembled PDF.
 */
export interface PdfWatermarkMetadata extends WatermarkMetadata {
  /** Number of pages watermarked; each page uses one watermark */
  pageCount: number;
}

/**
 * Options for a single image to watermark.
 */
export interface WatermarkInput {
  /**
   * Image file to watermark.
   * Can be a Buffer, File, Blob, or a path string (Node.js only).
   */
  image: Buffer | Blob | string;
  
  /**
   * Text to display as watermark.
   * @maxLength 100
   */
  text: string;
  
  /**
   * Filters to skip during processing.
   * @example ['isoline'] or ['isoline', 'bulge']
   */
  skipFilters?: FilterName[];
}

/**
 * Options for a single PDF to watermark.
 * Limits: 50 MB, 50 pages, not encrypted. Each page uses one watermark.
 */
export interface PdfWatermarkInput {
  /**
   * PDF file to watermark.
   * Can be a Buffer, File, Blob, or a path string (Node.js only).
   * It is recognized by its content (a `%PDF-` header), not its name.
   */
  pdf: Buffer | Blob | string;

  /**
   * Text to display as watermark on every page.
   * @maxLength 100
   */
  text: string;

  /**
   * Filters to skip during processing.
   * @example ['isoline'] or ['isoline', 'bulge']
   */
  skipFilters?: FilterName[];
}

/**
 * The result type `watermarks.create()` returns for an input type: a
 * `PdfWatermarkResult` for a `PdfWatermarkInput`, a `WatermarkResult` for a
 * `WatermarkInput`, and the union of both for a mixed batch.
 */
export type ResultFor<I extends WatermarkInput | PdfWatermarkInput> =
  I extends PdfWatermarkInput ? PdfWatermarkResult : WatermarkResult;

/**
 * Options for watermark batch processing.
 */
export interface WatermarkOptions<I extends WatermarkInput | PdfWatermarkInput = WatermarkInput> {
  /**
   * Array of watermarks to create: images, PDFs, or a mix of both.
   */
  watermarks: I[];
  
  /**
   * Callback fired when a job's status changes. For a PDF, `status.pages`
   * reports how many pages are done. A promise it returns is awaited
   * before polling goes on, so a wait while polling counts against the
   * input's `timeout`. A promise that never settles keeps the input, and `create()`,
   * from finishing: neither the `timeout` nor the `signal` ends that wait,
   * as with `onComplete`.
   * If it throws (or its promise rejects), polling goes on, since the job
   * will still complete and be billed: its output is downloaded, then the
   * input counts as failed with the first error it threw, as when
   * `onComplete` throws. `onError`
   * fires with that error instead of `onComplete`, and the downloaded result
   * is kept on the input's entry in `PartialFailureError.failures`. If the
   * job fails or times out anyway, the input fails with that error instead.
   * @param watermarkId - The watermark job ID
   * @param status - The current status
   * @param index - The index of the image in the input array
   */
  onStatusChange?: (watermarkId: string, status: WatermarkStatus, index: number) => unknown;
  
  /**
   * Callback fired when a job completes and its output is downloaded.
   * If it throws (or its promise rejects), the input counts as failed:
   * `onError` fires with that error, and the downloaded result is kept on the
   * input's entry in `PartialFailureError.failures`, not in the results.
   * @param watermarkId - The watermark job ID
   * @param result - The completed watermark result
   * @param index - The index of the image in the input array
   */
  onComplete?: (watermarkId: string, result: ResultFor<I>, index: number) => void | Promise<void>;
  
  /**
   * Callback fired when a job the API accepted fails: processing failed,
   * it timed out, polling or the download hit a non-retryable error, or
   * `onComplete` or `onStatusChange` threw.
   *
   * Unless the job itself failed, it may still complete on the API and be
   * billed, so check `watermarks.getStatus(watermarkId)` before submitting
   * the input again. A completed job's output can be downloaded for 1 hour
   * after it completes with `GET /api/watermarks/<watermarkId>/download`
   * (see the README's REST API section). When a callback threw after the
   * download, the output is already on the failure's `result`.
   * @param watermarkId - The watermark job ID
   * @param error - The error that occurred
   * @param index - The index of the image in the input array
   */
  onError?: (watermarkId: string, error: Error, index: number) => void;

  /**
   * Callback fired when an input fails before its watermark ID is received.
   * If the upload got a 4xx answer (for example a 400, 402 or 413), no job
   * exists and nothing was billed. If it ended in a `TimeoutError` (which is
   * also what an earlier attempt of the upload still being submitted when
   * time ran out gives), a network failure, a 5xx, a cancellation, or a 2xx
   * answer without a watermark ID, the API may still have created, and
   * billed, a job. Inputs that fail after their ID arrived are reported to
   * `onError` instead.
   * @param error - The error that occurred
   * @param index - The index of the input in the input array
   */
  onSubmitError?: (error: Error, index: number) => void;
}

/**
 * Watermark job status values.
 */
export type WatermarkJobStatus = 'queued' | 'processing' | 'completed' | 'downloading' | 'failed';

/**
 * Page progress of a PDF job.
 */
export interface WatermarkPageProgress {
  /** Pages watermarked so far */
  completed: number;
  /** Pages in the document */
  total: number;
  /** Pages that failed; any failed page fails the whole PDF */
  failed: number;
}

/**
 * Status response from the async watermark endpoint.
 */
export interface WatermarkStatus {
  /** Whether the request was successful */
  success: boolean;
  /** Unique identifier for the watermark job */
  watermarkId: string;
  /** Current status of the job */
  status: WatermarkJobStatus;
  /** Internal job state */
  state?: string;
  /** Whether the job watermarks an image or a PDF */
  fileType: WatermarkFileType;
  /** Page progress (PDF jobs only) */
  pages?: WatermarkPageProgress;
  /** Result data (only present when status is 'completed') */
  result?: {
    outputObjectKey: string;
    fileType: WatermarkFileType;
    metadata: WatermarkMetadata & { pageCount?: number };
  };
  /** Error info (only present when status is 'failed') */
  error?: {
    message: string;
    statusCode: number;
    /** The 1-based page that failed (PDF jobs only) */
    page?: number;
  };
}

/**
 * Result from a successful image watermark operation.
 */
export interface WatermarkResult {
  /** Discriminates image results from PDF results in a mixed batch */
  fileType: 'image';
  /** Unique identifier for the watermark job */
  watermarkId: string;
  /** Watermarked image as a Buffer */
  image: Buffer;
  /** Image metadata */
  metadata: WatermarkMetadata;
}

/**
 * Result from a successful PDF watermark operation.
 */
export interface PdfWatermarkResult {
  /** Discriminates PDF results from image results in a mixed batch */
  fileType: 'pdf';
  /** Unique identifier for the watermark job */
  watermarkId: string;
  /** Watermarked PDF as a Buffer */
  pdf: Buffer;
  /** PDF metadata, including the page count */
  metadata: PdfWatermarkMetadata;
}

/**
 * Response from the health check endpoint.
 */
export interface HealthCheckResponse {
  success: boolean;
  data: {
    status: 'healthy' | 'unhealthy';
    timestamp: string;
    apiVersion: string;
    saferlayerVersion: string;
    service: string;
  };
}

/**
 * Client configuration options.
 */
export interface SaferLayerClientOptions {
  /**
   * API key for authentication.
   * Format: sk_ followed by 32 hexadecimal characters
   * @default process.env.SAFERLAYER_API_KEY
   */
  apiKey?: string;

  /**
   * API URL to connect to.
   * @default process.env.SAFERLAYER_API_URL || 'https://api.saferlayer.com'
   */
  apiUrl?: string;

  /**
   * Request timeout in milliseconds.
   * @default 300000 (5 minutes)
   */
  timeout?: number;

  /**
   * Maximum number of retries for failed requests.
   * Applies to 503 and 5xx errors.
   * @default 3
   */
  maxRetries?: number;
}

/**
 * Options for individual requests (overrides client defaults).
 */
export interface RequestOptions {
  /** Override max retries for this request */
  maxRetries?: number;
  /**
   * Override timeout for this request, in milliseconds. For
   * `watermarks.create()` it also bounds how long each input may take to
   * finish; when unset there, images get 5 minutes and PDFs 15 minutes.
   */
  timeout?: number;
  /** AbortSignal for request cancellation */
  signal?: AbortSignal;
}
