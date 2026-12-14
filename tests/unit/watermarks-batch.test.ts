import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SaferLayerClient } from '../../src/client.js';
import {
  AuthenticationError,
  NotFoundError,
  PartialFailureError,
  PayloadTooLargeError,
  QuotaExceededError,
  TimeoutError,
  ValidationError,
} from '../../src/errors/index.js';
import { restoreFetch } from '../helpers/mock-fetch.js';
import {
  mockFetchRoutes,
  watermarkIdOf,
  queued,
  status,
  errorResponse,
  imageDownload,
  settle,
  settleRejection,
  DOWNLOAD_HEADERS,
} from '../helpers/fake-api.js';
import { MINIMAL_PNG_BUFFER } from '../helpers/test-image.js';

const quotaExceeded = errorResponse(402, {
  code: 'QUOTA_EXCEEDED',
  error: 'Trial quota exceeded',
  trialQuota: 0,
  required: 1,
});

/** Inputs whose text doubles as the watermark ID the fake API assigns. */
function inputs(...ids: string[]) {
  return ids.map(id => ({ image: MINIMAL_PNG_BUFFER, text: id }));
}

describe('Watermarks.create() batch outcomes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreFetch();
  });

  describe('submit failures', () => {
    it('finishes the accepted inputs and reports both results and the rejected input', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onComplete = vi.fn();
      const onError = vi.fn();
      const onSubmitError = vi.fn();

      const mockFetch = mockFetchRoutes(({ method, path, form }) => {
        if (method === 'POST') {
          const id = form!.get('watermarkText') as string;
          return id === 'wm_1' ? quotaExceeded : queued(id);
        }
        const id = watermarkIdOf(path)!;
        return path.endsWith('/download') ? imageDownload() : status(id, 'completed');
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0', 'wm_1', 'wm_2'),
        onComplete,
        onError,
        onSubmitError,
      }));

      expect(error).toBeInstanceOf(PartialFailureError);
      const partial = error as PartialFailureError;

      // The accepted (and billed) inputs were polled and downloaded anyway.
      expect(partial.results.map(r => r.index)).toEqual([0, 2]);
      expect(partial.results.map(r => r.result.watermarkId)).toEqual(['wm_0', 'wm_2']);
      expect(partial.results[0].result).toMatchObject({ fileType: 'image', image: MINIMAL_PNG_BUFFER });

      expect(partial.failures).toHaveLength(1);
      expect(partial.failures[0].index).toBe(1);
      expect(partial.failures[0].watermarkId).toBeUndefined();
      expect(partial.failures[0].error).toBeInstanceOf(QuotaExceededError);
      expect(partial.message).toBe(
        '1 of 3 watermark input(s) failed - index 1 (no watermark ID): Trial quota exceeded'
      );

      expect(onSubmitError).toHaveBeenCalledTimes(1);
      expect(onSubmitError).toHaveBeenCalledWith(expect.any(QuotaExceededError), 1);
      expect(onError).not.toHaveBeenCalled();
      expect(onComplete).toHaveBeenCalledTimes(2);
      expect(onComplete).toHaveBeenCalledWith('wm_0', expect.objectContaining({ watermarkId: 'wm_0' }), 0);
      expect(onComplete).toHaveBeenCalledWith('wm_2', expect.objectContaining({ watermarkId: 'wm_2' }), 2);

      const downloads = mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/download'));
      expect(downloads).toHaveLength(2);
    });

    it('reports a 413 at submission as PayloadTooLargeError with the limit message', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(({ method, path, form }) => {
        if (method === 'POST') {
          const id = form!.get('watermarkText') as string;
          return id === 'wm_big'
            ? errorResponse(413, { error: 'Image exceeds the 30 MB limit' })
            : queued(id);
        }
        const id = watermarkIdOf(path)!;
        return path.endsWith('/download') ? imageDownload() : status(id, 'completed');
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_big', 'wm_ok'),
      })) as PartialFailureError;

      expect(error).toBeInstanceOf(PartialFailureError);
      expect(error.results.map(r => r.index)).toEqual([1]);
      expect(error.failures[0].error).toBeInstanceOf(PayloadTooLargeError);
      expect(error.failures[0].error.message).toBe('Image exceeds the 30 MB limit');
    });

    it('rejects with every input failed and no results when the key is refused, without polling', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const mockFetch = mockFetchRoutes(() => errorResponse(401, { error: 'Invalid or expired API key' }));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0', 'wm_1'),
      })) as PartialFailureError;

      expect(error).toBeInstanceOf(PartialFailureError);
      expect(error.results).toEqual([]);
      expect(error.failures.map(f => f.index)).toEqual([0, 1]);
      expect(error.failures.every(f => f.error instanceof AuthenticationError)).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('fails an input whose upload succeeds without a watermarkId', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(() => ({ body: { success: true, status: 'queued' } }));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error.message).toBe(
        'The API accepted the upload but returned no watermarkId'
      );
    });
  });

  describe('polling', () => {
    it('keeps polling through 5xx responses and network errors', async () => {
      // maxRetries: 0 hands every failure straight to the polling loop.
      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 0 });
      const onError = vi.fn();
      const polls = [
        errorResponse(503, { error: 'Overloaded' }),
        errorResponse(500, { error: 'Internal error' }),
        new TypeError('fetch failed'),
        status('wm_0', 'processing'),
        status('wm_0', 'completed'),
      ];

      mockFetchRoutes(({ method, path }) => {
        if (method === 'POST') return queued('wm_0');
        if (path.endsWith('/download')) return imageDownload();
        return polls.shift()!;
      });

      const results = await settle(client.watermarks.create({
        watermarks: inputs('wm_0'),
        onError,
      }));

      expect(polls).toHaveLength(0);
      expect(results.map(r => r.watermarkId)).toEqual(['wm_0']);
      expect(onError).not.toHaveBeenCalled();
    });

    it('fails an input on a 404 status at once instead of polling until the timeout', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const mockFetch = mockFetchRoutes(({ method }) => method === 'POST'
        ? queued('wm_0')
        : errorResponse(404, { error: 'Watermark not found' }));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0]).toMatchObject({ index: 0, watermarkId: 'wm_0' });
      expect(error.failures[0].error).toBeInstanceOf(NotFoundError);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('fails an input on a 401 status', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(({ method }) => method === 'POST'
        ? queued('wm_0')
        : errorResponse(401, { error: 'Invalid or expired API key' }));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error).toBeInstanceOf(AuthenticationError);
    });

    it('stops polling when the caller aborts', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const controller = new AbortController();

      mockFetchRoutes(({ method }) => {
        if (method === 'POST') return queued('wm_0');
        controller.abort();
        const abort = new Error('This operation was aborted');
        abort.name = 'AbortError';
        return abort;
      });

      const error = await settleRejection(client.watermarks.create(
        { watermarks: inputs('wm_0') },
        { signal: controller.signal }
      )) as PartialFailureError;

      expect(error.failures[0].error.message).toBe('Request was cancelled');
    });

    it('times out one slow input while still returning the finished ones', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onError = vi.fn();

      mockFetchRoutes(({ method, path, form }) => {
        if (method === 'POST') return queued(form!.get('watermarkText') as string);
        const id = watermarkIdOf(path)!;
        if (path.endsWith('/download')) return imageDownload();
        return status(id, id === 'wm_slow' ? 'processing' : 'completed');
      });

      const error = await settleRejection(client.watermarks.create(
        { watermarks: inputs('wm_fast', 'wm_slow'), onError },
        { timeout: 10_000 }
      )) as PartialFailureError;

      expect(error.results.map(r => r.result.watermarkId)).toEqual(['wm_fast']);
      expect(error.failures).toHaveLength(1);
      expect(error.failures[0]).toMatchObject({ index: 1, watermarkId: 'wm_slow' });
      expect(error.failures[0].error).toBeInstanceOf(TimeoutError);
      expect((error.failures[0].error as TimeoutError).timeoutMs).toBe(10_000);
      expect(onError).toHaveBeenCalledWith('wm_slow', expect.any(TimeoutError), 1);
    });

    it('names the error the server kept answering when an input times out', async () => {
      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 0 });
      const internalError = errorResponse(500, { error: 'Internal error: watermark job completed without a result' });
      let slowPolls = 0;

      mockFetchRoutes(({ method, path, form }) => {
        if (method === 'POST') return queued(form!.get('watermarkText') as string);
        const id = watermarkIdOf(path)!;
        if (id === 'wm_broken') return internalError;
        // A 500 the next poll recovers from is not why this one timed out
        return slowPolls++ === 0 ? internalError : status(id, 'processing');
      });

      const error = await settleRejection(client.watermarks.create(
        { watermarks: inputs('wm_broken', 'wm_slow') },
        { timeout: 10_000 }
      )) as PartialFailureError;

      const [broken, slow] = error.failures.map(f => f.error as TimeoutError);
      expect(broken).toBeInstanceOf(TimeoutError);
      expect(broken.message).toBe(
        'Timed out after 10000ms waiting for watermark wm_broken; last error: 500 Internal error: watermark job completed without a result'
      );
      expect(broken.cause).toMatchObject({ status: 500, message: 'Internal error: watermark job completed without a result' });
      expect(slow).toBeInstanceOf(TimeoutError);
      expect(slow.message).toBe('Timed out after 10000ms waiting for watermark wm_slow');
      expect(slow.cause).toBeUndefined();
    });

    it('reports a failed job with its API error and status code', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(({ method }) => method === 'POST'
        ? queued('wm_0')
        : status('wm_0', 'failed', { error: { message: 'Image is too complex', statusCode: 413 } }));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error).toBeInstanceOf(PayloadTooLargeError);
      expect(error.failures[0].error).toMatchObject({ message: 'Image is too complex', status: 413 });
    });

    it('reports a job the API found invalid while processing as a ValidationError', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(({ method }) => method === 'POST'
        ? queued('wm_0')
        : status('wm_0', 'failed', { error: { message: 'Invalid image format', statusCode: 400 } }));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error).toBeInstanceOf(ValidationError);
      expect(error.failures[0].error).toMatchObject({ message: 'Invalid image format', status: 400 });
    });

    it('fails loudly when a failed job comes without error details', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(({ method }) => method === 'POST' ? queued('wm_0') : status('wm_0', 'failed'));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error.message).toBe(
        'Watermark wm_0 failed but the API sent no error details'
      );
    });
  });

  describe('download', () => {
    it('fails an input whose output expired (404) instead of retrying', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const mockFetch = mockFetchRoutes(({ method, path }) => {
        if (method === 'POST') return queued('wm_0');
        if (path.endsWith('/download')) return errorResponse(404, { error: 'Watermark not found' });
        return status('wm_0', 'completed');
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error).toBeInstanceOf(NotFoundError);
      const downloads = mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/download'));
      expect(downloads).toHaveLength(1);
    });

    it('retries a download that hit a 5xx on the next poll', async () => {
      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 0 });
      const downloads = [errorResponse(502, { error: 'Bad gateway' }), imageDownload()];

      mockFetchRoutes(({ method, path }) => {
        if (method === 'POST') return queued('wm_0');
        if (path.endsWith('/download')) return downloads.shift()!;
        return status('wm_0', 'completed');
      });

      const results = await settle(client.watermarks.create({ watermarks: inputs('wm_0') }));

      expect(downloads).toHaveLength(0);
      expect(results[0].metadata).toEqual({
        originalSize: { width: 800, height: 600 },
        watermarkedSize: { width: 1000, height: 750 },
        processingTime: 1234,
      });
    });

    it.each(Object.keys(DOWNLOAD_HEADERS))('fails the input when the download lacks %s', async (header) => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const download = imageDownload();
      delete (download.headers as Record<string, string>)[header];

      mockFetchRoutes(({ method, path }) => {
        if (method === 'POST') return queued('wm_0');
        if (path.endsWith('/download')) return download;
        return status('wm_0', 'completed');
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error.message).toBe(
        `The download of watermark wm_0 is missing the ${header} header`
      );
    });

    it('fails the input when a metadata header is not a number', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(({ method, path }) => {
        if (method === 'POST') return queued('wm_0');
        if (path.endsWith('/download')) return imageDownload(undefined, { 'X-Original-Width': 'wide' });
        return status('wm_0', 'completed');
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
      })) as PartialFailureError;

      expect(error.failures[0].error.message).toBe(
        'The download of watermark wm_0 has a malformed X-Original-Width header: "wide"'
      );
    });
  });

  describe('callbacks', () => {
    it('counts an input as failed when onComplete throws, and reports it to onError', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onError = vi.fn();
      const diskFull = new Error('ENOSPC: no space left on device');

      mockFetchRoutes(({ method, path, form }) => {
        if (method === 'POST') return queued(form!.get('watermarkText') as string);
        const id = watermarkIdOf(path)!;
        return path.endsWith('/download') ? imageDownload() : status(id, 'completed');
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0', 'wm_1'),
        onComplete: async (id) => {
          if (id === 'wm_1') throw diskFull;
        },
        onError,
      })) as PartialFailureError;

      expect(error.results.map(r => r.index)).toEqual([0]);
      expect(error.failures).toEqual([{ index: 1, watermarkId: 'wm_1', error: diskFull, result: expect.anything() }]);
      expect(onError).toHaveBeenCalledWith('wm_1', diskFull, 1);
      // The output was downloaded and billed before onComplete threw, so it is kept
      const kept = error.failures[0].result!;
      expect(kept.fileType).toBe('image');
      expect(kept.watermarkId).toBe('wm_1');
      expect(kept.fileType === 'image' && Buffer.isBuffer(kept.image)).toBe(true);
    });

    it('keeps polling and downloads when onStatusChange throws, then fails the input with its first error', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onComplete = vi.fn();
      const onError = vi.fn();
      const polls: Record<string, Array<'processing' | 'completed'>> = {
        wm_0: ['processing', 'completed'],
        wm_1: ['processing', 'completed'],
      };

      const mockFetch = mockFetchRoutes(({ method, path, form }) => {
        if (method === 'POST') return queued(form!.get('watermarkText') as string);
        const id = watermarkIdOf(path)!;
        return path.endsWith('/download') ? imageDownload() : status(id, polls[id].shift()!);
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0', 'wm_1'),
        onStatusChange: (id, { status: jobStatus }) => {
          if (id === 'wm_1' && jobStatus !== 'queued') {
            throw new Error(`socket closed while showing ${jobStatus}`);
          }
        },
        onComplete,
        onError,
      })) as PartialFailureError;

      expect(error.results.map(r => r.index)).toEqual([0]);
      expect(error.failures).toHaveLength(1);
      expect(error.failures[0]).toMatchObject({ index: 1, watermarkId: 'wm_1' });
      expect(error.failures[0].error.message).toBe('socket closed while showing processing');
      expect(onError).toHaveBeenCalledWith('wm_1', error.failures[0].error, 1);
      expect(onComplete.mock.calls.map(([id]) => id)).toEqual(['wm_0']);

      // Polling went on past the throw, and the billed output was downloaded and kept
      expect(polls.wm_1).toHaveLength(0);
      const paths = mockFetch.mock.calls.map(([url]) => new URL(url as string).pathname);
      expect(paths).toContain('/api/watermarks/wm_1/download');
      const kept = error.failures[0].result!;
      expect(kept.watermarkId).toBe('wm_1');
      expect(kept.fileType === 'image' && Buffer.isBuffer(kept.image)).toBe(true);
    });

    it('treats an async onStatusChange that rejects like one that throws', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onComplete = vi.fn();
      const onError = vi.fn();
      const polls: Array<'processing' | 'completed'> = ['processing', 'completed'];

      mockFetchRoutes(({ method, path }) => {
        if (method === 'POST') return queued('wm_0');
        return path.endsWith('/download') ? imageDownload() : status('wm_0', polls.shift()!);
      });

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
        onStatusChange: async (_id, { status: jobStatus }) => {
          if (jobStatus === 'processing') {
            throw new Error('socket closed while sending progress');
          }
        },
        onComplete,
        onError,
      })) as PartialFailureError;

      // No unhandled rejection: the input fails with the callback's error,
      // after the billed output was downloaded and kept.
      expect(error.failures).toHaveLength(1);
      expect(error.failures[0].error.message).toBe('socket closed while sending progress');
      expect(error.failures[0].result?.watermarkId).toBe('wm_0');
      expect(onError).toHaveBeenCalledWith('wm_0', error.failures[0].error, 0);
      expect(onComplete).not.toHaveBeenCalled();
      expect(polls).toHaveLength(0);
    });

    it('waits for the promise onStatusChange returns before polling again', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const polls: Array<'processing' | 'completed'> = ['processing', 'completed'];
      const pollTimes: number[] = [];

      mockFetchRoutes(({ method, path }) => {
        if (method === 'POST') return queued('wm_0');
        if (path.endsWith('/download')) return imageDownload();
        pollTimes.push(Date.now());
        return status('wm_0', polls.shift()!);
      });

      let progressSavedAt = 0;
      const results = await settle(client.watermarks.create({
        watermarks: inputs('wm_0'),
        onStatusChange: async (_id, { status: jobStatus }) => {
          if (jobStatus === 'processing') {
            await new Promise(resolve => setTimeout(resolve, 5000));
            progressSavedAt = Date.now();
          }
        },
      }));

      expect(results.map(r => r.watermarkId)).toEqual(['wm_0']);
      expect(pollTimes).toHaveLength(2);
      // The next poll came only after the callback's promise had settled
      expect(progressSavedAt).toBeGreaterThan(0);
      expect(pollTimes[1]).toBeGreaterThan(progressSavedAt);
    });

    it('reports the callback\'s own error when onError throws', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const callbackBug = new Error('bug in onError');

      mockFetchRoutes(({ method }) => method === 'POST'
        ? queued('wm_0')
        : errorResponse(404, { error: 'Watermark not found' }));

      const error = await settleRejection(client.watermarks.create({
        watermarks: inputs('wm_0'),
        onError: () => { throw callbackBug; },
      })) as PartialFailureError;

      expect(error.failures).toEqual([{ index: 0, watermarkId: 'wm_0', error: callbackBug }]);
    });

    it('resolves with every result in input order when nothing fails', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      mockFetchRoutes(({ method, path, form }) => {
        if (method === 'POST') return queued(form!.get('watermarkText') as string);
        const id = watermarkIdOf(path)!;
        return path.endsWith('/download') ? imageDownload() : status(id, 'completed');
      });

      const results = await settle(client.watermarks.create({
        watermarks: inputs('wm_0', 'wm_1', 'wm_2'),
      }));

      expect(results.map(r => r.watermarkId)).toEqual(['wm_0', 'wm_1', 'wm_2']);
    });
  });
});
