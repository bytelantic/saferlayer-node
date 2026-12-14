import type {
  SaferLayerClientOptions,
  RequestOptions,
} from './types/index.js';
import {
  SaferLayerError,
  parseErrorResponse,
  readErrorBody,
  errorFromResponse,
  IDEMPOTENCY_IN_PROGRESS,
  MaxRetriesExceededError,
  TimeoutError,
} from './errors/index.js';
import { Watermarks } from './resources/watermarks.js';
import { Health } from './resources/health.js';
import { sleep } from './utils.js';

const DEFAULT_API_URL = 'https://api.saferlayer.com';
const DEFAULT_TIMEOUT = 300_000; // 5 minutes
const DEFAULT_MAX_RETRIES = 3;

/**
 * SaferLayer API client for Node.js.
 *
 * @example
 * ```typescript
 * import SaferLayer from '@saferlayer/client';
 *
 * const client = new SaferLayer({ apiKey: 'sk_...' });
 *
 * // Watermark one or more images
 * const results = await client.watermarks.create({
 *   watermarks: [
 *     { image: './id-front.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
 *     { image: './id-back.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
 *   ],
 * });
 *
 * for (const result of results) {
 *   await fs.writeFile(`${result.watermarkId}.png`, result.image);
 * }
 * ```
 */
export class SaferLayerClient {
  private readonly apiKey: string;
  private readonly apiUrl: string;
  private readonly timeout: number;
  private readonly maxRetries: number;
  private readonly retryDelay: number = 1000; // 1 second, fixed

  /** Watermarks resource for creating and managing watermarks */
  readonly watermarks: Watermarks;

  /** Health resource for checking API status */
  readonly health: Health;

  constructor(options: SaferLayerClientOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.SAFERLAYER_API_KEY ?? '';
    this.apiUrl = options.apiUrl ?? process.env.SAFERLAYER_API_URL ?? DEFAULT_API_URL;
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

    // Initialize resources
    this.watermarks = new Watermarks(this);
    this.health = new Health(this);
  }

  /**
   * Check if API key is configured.
   */
  hasApiKey(): boolean {
    return this.apiKey.length > 0;
  }

  /**
   * Make an authenticated request to the API.
   * Handles retries with exponential backoff for 503 and 5xx errors and
   * network failures, honoring Retry-After when the server sends it.
   *
   * A 409 with code `IDEMPOTENCY_IN_PROGRESS` means the server is still
   * submitting an earlier attempt that carried the same Idempotency-Key.
   * That is not a failure, so it is retried after its Retry-After without
   * using up `maxRetries`, for at most `timeout` milliseconds. Past that,
   * it throws a `TimeoutError`, whose `cause` is the 409, since that
   * earlier attempt may still create a job.
   */
  async request<T = unknown>(
    method: string,
    path: string,
    options: RequestOptions & {
      body?: FormData | string | Buffer;
      headers?: Record<string, string>;
      parseJson?: boolean;
    } = {}
  ): Promise<T> {
    const {
      maxRetries = this.maxRetries,
      timeout = this.timeout,
      signal,
      body,
      headers = {},
      parseJson = true,
    } = options;

    const url = new URL(path, this.apiUrl).toString();
    let lastError: Error | null = null;
    let attempt = 0;
    let inProgressSince: number | undefined;

    while (true) {
      try {
        const response = await exchange(
          url,
          {
            method,
            headers: {
              'X-Api-Key': this.apiKey,
              ...headers,
            },
            body,
          },
          timeout,
          signal
        );

        // Success
        if (response.ok) {
          return (parseJson ? await response.json() : response) as T;
        }

        const retryAfterHeader = response.headers.get('Retry-After');
        const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) : undefined;

        if (response.status >= 500 && attempt < maxRetries) {
          const delay = retryAfter
            ? retryAfter * 1000
            : this.retryDelay * Math.pow(2, attempt);

          await sleep(delay);
          attempt++;
          continue;
        }

        const errorBody = await readErrorBody(response);

        if (response.status === 409 && errorBody?.code === IDEMPOTENCY_IN_PROGRESS) {
          inProgressSince ??= Date.now();
          if (Date.now() - inProgressSince < timeout) {
            await sleep(retryAfter ? retryAfter * 1000 : this.retryDelay);
            continue;
          }
          // Not the 409 itself: a 4xx says the API refused the request,
          // but the earlier attempt may still create, and bill, a job.
          throw new TimeoutError(
            `An earlier attempt with this Idempotency-Key was still being submitted after ${timeout}ms; it may still create (and bill) a job`,
            timeout,
            errorFromResponse(response, errorBody, retryAfter)
          );
        }

        // Not retryable or out of retries - throw appropriate error
        throw errorFromResponse(response, errorBody, retryAfter);

      } catch (error) {
        if (error instanceof SaferLayerError) {
          throw error;
        }

        // Handle abort/timeout
        if (error instanceof Error && error.name === 'AbortError') {
          if (signal?.aborted) {
            throw new SaferLayerError('Request was cancelled');
          }
          throw new TimeoutError(`Request timed out after ${timeout}ms`, timeout);
        }

        // Network or other error - retry if we have retries left
        lastError = error instanceof Error ? error : new Error(String(error));

        if (attempt >= maxRetries) {
          break;
        }

        await sleep(this.retryDelay * Math.pow(2, attempt));
        attempt++;
      }
    }

    throw new MaxRetriesExceededError(
      `Failed after ${maxRetries + 1} attempts: ${lastError?.message ?? 'Unknown error'}`,
      maxRetries + 1
    );
  }

  /**
   * Make an unauthenticated request (for health check).
   */
  async requestPublic<T = unknown>(
    method: string,
    path: string,
    options: RequestOptions = {}
  ): Promise<T> {
    const { timeout = this.timeout, signal } = options;

    const url = new URL(path, this.apiUrl).toString();

    try {
      const response = await exchange(url, { method }, timeout, signal);

      if (!response.ok) {
        await parseErrorResponse(response);
      }

      return await response.json() as T;
    } catch (error) {
      if (error instanceof SaferLayerError) {
        throw error;
      }

      if (error instanceof Error && error.name === 'AbortError') {
        if (signal?.aborted) {
          throw new SaferLayerError('Request was cancelled');
        }
        throw new TimeoutError(`Request timed out after ${timeout}ms`, timeout);
      }

      throw new SaferLayerError(
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * Upload a file with form data.
   * Returns the raw Response for handling binary data.
   *
   * Retries like `request()`. Every retry re-sends the same `headers`, so an
   * `Idempotency-Key` passed here covers all attempts of the upload.
   */
  async uploadFile(
    path: string,
    formData: FormData,
    options: RequestOptions & { headers?: Record<string, string> } = {}
  ): Promise<Response> {
    return await this.request<Response>('POST', path, {
      ...options,
      body: formData,
      parseJson: false,
    });
  }
}

/**
 * One HTTP exchange: send the request and read the whole response body,
 * under `timeout` and the caller's `signal`. Until the response headers
 * arrive, the exchange may take `timeout` milliseconds in all. After that,
 * the body may take as long as it keeps arriving, and times out only when
 * no data arrives for `timeout` milliseconds: a large download on a slow
 * link completes, and a stalled one does not hang.
 *
 * Returns the response with its body already read, and nothing outlives
 * the call: the timer is cleared and the listener on the caller's signal
 * removed, which a caller that reuses one signal for many requests
 * (polling does) would otherwise pile up.
 */
async function exchange(
  url: string,
  init: RequestInit,
  timeout: number,
  signal: AbortSignal | undefined
): Promise<Response> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const restartTimer = () => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => controller.abort(), timeout);
  };
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort);
  if (signal?.aborted) {
    controller.abort();
  }

  try {
    restartTimer();
    const response = await fetch(url, { ...init, signal: controller.signal });

    const chunks: Uint8Array[] = [];
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        restartTimer();
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        chunks.push(value);
      }
    }

    // Pass the chunks on as they are. Joining them here, and again when the
    // caller reads the body, would hold one more copy of every download.
    const body = chunks.length > 0
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        })
      : null;
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', abort);
  }
}

export default SaferLayerClient;
