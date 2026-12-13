import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SaferLayerClient, prepareImage, sniffImageMimeType } from '../../src/client.js';
import {
  MaxRetriesExceededError,
  SaferLayerError,
  AuthenticationError,
  NotReadyError,
  QuotaExceededError,
  PayloadTooLargeError,
  TimeoutError,
} from '../../src/errors/index.js';
import {
  mockFetchResponse,
  mockFetchSequence,
  mockFetchErrorThenSuccess,
  restoreFetch,
} from '../helpers/mock-fetch.js';

describe('SaferLayerClient', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.SAFERLAYER_API_KEY;
    delete process.env.SAFERLAYER_API_URL;
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreFetch();
    process.env = { ...originalEnv };
  });

  describe('API Key Handling', () => {
    it('uses apiKey from options when provided', () => {
      const client = new SaferLayerClient({ apiKey: 'sl_test_key' });
      expect(client.hasApiKey()).toBe(true);
    });

    it('falls back to SAFERLAYER_API_KEY env var', () => {
      process.env.SAFERLAYER_API_KEY = 'sl_env_key';
      const client = new SaferLayerClient();
      expect(client.hasApiKey()).toBe(true);
    });

    it('hasApiKey() returns false when no key configured', () => {
      const client = new SaferLayerClient();
      expect(client.hasApiKey()).toBe(false);
    });

    it('prefers options apiKey over env var', () => {
      process.env.SAFERLAYER_API_KEY = 'sl_env_key';
      const client = new SaferLayerClient({ apiKey: 'sl_option_key' });

      const mockFetch = mockFetchResponse({ body: { success: true } });

      client.request('GET', '/test');

      vi.runAllTimersAsync();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Api-Key': 'sl_option_key',
          }),
        })
      );
    });
  });

  describe('API URL Handling', () => {
    it('uses default URL when none provided', async () => {
      const mockFetch = mockFetchResponse({ body: { success: true } });
      const client = new SaferLayerClient({ apiKey: 'test_key' });

      await client.request('GET', '/api/test');

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.saferlayer.com/api/test',
        expect.any(Object)
      );
    });

    it('uses apiUrl from options', async () => {
      const mockFetch = mockFetchResponse({ body: { success: true } });
      const client = new SaferLayerClient({
        apiKey: 'test_key',
        apiUrl: 'https://custom.api.com',
      });

      await client.request('GET', '/api/test');

      expect(mockFetch).toHaveBeenCalledWith(
        'https://custom.api.com/api/test',
        expect.any(Object)
      );
    });

    it('falls back to SAFERLAYER_API_URL env var', async () => {
      process.env.SAFERLAYER_API_URL = 'https://env.api.com';
      const mockFetch = mockFetchResponse({ body: { success: true } });
      const client = new SaferLayerClient({ apiKey: 'test_key' });

      await client.request('GET', '/api/test');

      expect(mockFetch).toHaveBeenCalledWith(
        'https://env.api.com/api/test',
        expect.any(Object)
      );
    });
  });

  describe('request() - Authentication', () => {
    it('sends API key via X-Api-Key header', async () => {
      const mockFetch = mockFetchResponse({ body: { data: 'test' } });
      const client = new SaferLayerClient({ apiKey: 'sl_test_123' });

      await client.request('GET', '/api/test');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Api-Key': 'sl_test_123',
          }),
        })
      );
    });
  });

  describe('request() - Retry Logic', () => {
    it('retries on 503 status', async () => {
      const mockFetch = mockFetchSequence([
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: true, status: 200, body: { success: true } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 1 });
      const promise = client.request('GET', '/test');

      // First call happens immediately
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // After retry delay (1000ms), second call
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      const result = await promise;
      expect(result).toEqual({ success: true });
    });

    it('retries on 5xx errors (500, 502, 504)', async () => {
      const mockFetch = mockFetchSequence([
        { ok: false, status: 500, body: { error: 'Internal error' } },
        { ok: true, status: 200, body: { success: true } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 1 });
      const promise = client.request('GET', '/test');

      await vi.advanceTimersByTimeAsync(1000);
      const result = await promise;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ success: true });
    });

    it('does NOT retry on 4xx errors (400, 401, 404)', async () => {
      const mockFetch = mockFetchSequence([
        { ok: false, status: 401, body: { error: 'Unauthorized' } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 3 });

      await expect(client.request('GET', '/test')).rejects.toThrow(AuthenticationError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('applies exponential backoff: delay = 1000 * 2^attempt', async () => {
      const mockFetch = mockFetchSequence([
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: true, status: 200, body: { success: true } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 3 });
      const promise = client.request('GET', '/test');

      // First attempt immediate
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // After 1000ms (1000 * 2^0), second attempt
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // After 2000ms (1000 * 2^1), third attempt
      await vi.advanceTimersByTimeAsync(2000);
      expect(mockFetch).toHaveBeenCalledTimes(3);

      // After 4000ms (1000 * 2^2), fourth attempt
      await vi.advanceTimersByTimeAsync(4000);
      expect(mockFetch).toHaveBeenCalledTimes(4);

      const result = await promise;
      expect(result).toEqual({ success: true });
    });

    it('respects Retry-After header when present', async () => {
      const mockFetch = mockFetchSequence([
        {
          ok: false,
          status: 503,
          headers: { 'Retry-After': '5' },
          body: { error: 'Overloaded' },
        },
        { ok: true, status: 200, body: { success: true } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 1 });
      const promise = client.request('GET', '/test');

      // First attempt
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Should wait 5000ms (Retry-After * 1000), not default 1000ms
      await vi.advanceTimersByTimeAsync(4999);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      await promise;
    });

    it('throws ServiceUnavailableError after all HTTP retries exhausted', async () => {
      // For HTTP errors, the actual HTTP error is thrown after all retries
      mockFetchSequence([
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: false, status: 503, body: { error: 'Overloaded' } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 2 });

      // Start the request - attach empty catch to prevent unhandled rejection warning
      const promise = client.request('GET', '/test');
      promise.catch(() => {}); // Prevent unhandled rejection warning

      // Run through all retries
      await vi.advanceTimersByTimeAsync(10000);

      await expect(promise).rejects.toThrow('Overloaded');
    });

    it('throws MaxRetriesExceededError after all network retries exhausted', async () => {
      // For network errors, MaxRetriesExceededError is thrown
      const mockFetch = vi.fn()
        .mockRejectedValueOnce(new Error('ECONNREFUSED'))
        .mockRejectedValueOnce(new Error('ECONNREFUSED'))
        .mockRejectedValueOnce(new Error('ECONNREFUSED'));

      vi.stubGlobal('fetch', mockFetch);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 2 });

      // Start the request - attach empty catch to prevent unhandled rejection warning
      const promise = client.request('GET', '/test');
      promise.catch(() => {}); // Prevent unhandled rejection warning

      // Run through all retries
      await vi.advanceTimersByTimeAsync(10000);

      try {
        await promise;
        expect.fail('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(MaxRetriesExceededError);
        expect((e as MaxRetriesExceededError).attempts).toBe(3); // Initial + 2 retries
      }
    });

    it('retries on network errors', async () => {
      const mockFetch = mockFetchErrorThenSuccess(
        new Error('ECONNREFUSED'),
        { ok: true, status: 200, body: { success: true } }
      );

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 1 });
      const promise = client.request('GET', '/test');

      await vi.advanceTimersByTimeAsync(1000);
      const result = await promise;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ success: true });
    });
  });

  describe('request() - Timeout Handling', () => {
    it('throws error when request exceeds timeout', async () => {
      vi.useRealTimers();

      // Mock fetch that takes longer than timeout
      const mockFetch = vi.fn().mockImplementation(
        () => new Promise((_, reject) => {
          setTimeout(() => {
            const error = new Error('Aborted');
            error.name = 'AbortError';
            reject(error);
          }, 100);
        })
      );
      vi.stubGlobal('fetch', mockFetch);

      const client = new SaferLayerClient({ apiKey: 'key', timeout: 50 });

      const error = await client.request('GET', '/test').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TimeoutError);
      expect((error as TimeoutError).message).toBe('Request timed out after 50ms');
      expect((error as TimeoutError).timeoutMs).toBe(50);

      vi.useFakeTimers();
    }, 10000); // 10 second timeout for this test

    it('distinguishes user cancellation from timeout', async () => {
      const controller = new AbortController();

      vi.stubGlobal('fetch', vi.fn().mockImplementation(() => {
        const error = new Error('Aborted');
        error.name = 'AbortError';
        return Promise.reject(error);
      }));

      const client = new SaferLayerClient({ apiKey: 'key' });
      controller.abort();

      await expect(
        client.request('GET', '/test', { signal: controller.signal })
      ).rejects.toThrow('Request was cancelled');
    });
  });

  describe('requestPublic()', () => {
    it('does NOT include Authorization header', async () => {
      const mockFetch = mockFetchResponse({
        body: { status: 'healthy' },
      });

      const client = new SaferLayerClient({ apiKey: 'secret_key' });
      await client.requestPublic('GET', '/api/health');

      const callArgs = mockFetch.mock.calls[0][1];
      expect(callArgs.headers).toBeUndefined();
    });

    it('throws error on non-ok response', async () => {
      mockFetchResponse({
        ok: false,
        status: 500,
        body: { error: 'Server error' },
      });

      const client = new SaferLayerClient({ apiKey: 'key' });

      await expect(client.requestPublic('GET', '/api/health')).rejects.toThrow(SaferLayerError);
    });
  });

  describe('uploadFile()', () => {
    it('sends API key via X-Api-Key header', async () => {
      const mockFetch = mockFetchResponse({
        body: { watermarkId: 'wm_123' },
      });

      const client = new SaferLayerClient({ apiKey: 'upload_key' });
      const formData = new FormData();
      formData.append('file', new Blob(['test']));

      await client.uploadFile('/api/upload', formData);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Api-Key': 'upload_key',
          }),
        })
      );
    });

    it('retries on 503 errors', async () => {
      const mockFetch = mockFetchSequence([
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: true, status: 200, body: { watermarkId: 'wm_123' } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 1 });
      const formData = new FormData();
      const promise = client.uploadFile('/api/upload', formData);

      await vi.advanceTimersByTimeAsync(1000);

      const response = await promise;
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(response.ok).toBe(true);
    });

    it('sends caller headers such as Idempotency-Key alongside the API key', async () => {
      const mockFetch = mockFetchResponse({ body: { watermarkId: 'wm_123' } });

      const client = new SaferLayerClient({ apiKey: 'upload_key' });
      await client.uploadFile('/api/upload', new FormData(), {
        headers: { 'Idempotency-Key': 'key-1' },
      });

      expect(mockFetch.mock.calls[0][1].headers).toEqual({
        'X-Api-Key': 'upload_key',
        'Idempotency-Key': 'key-1',
      });
    });

    it('re-sends the same Idempotency-Key on every retry', async () => {
      const mockFetch = mockFetchSequence([
        { ok: false, status: 503, body: { error: 'Overloaded' } },
        { ok: false, status: 502, body: { error: 'Bad gateway' } },
        { ok: true, status: 200, body: { watermarkId: 'wm_123' } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 2 });
      const promise = client.uploadFile('/api/upload', new FormData(), {
        headers: { 'Idempotency-Key': 'key-1' },
      });

      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(2000);
      await promise;

      expect(mockFetch).toHaveBeenCalledTimes(3);
      for (const call of mockFetch.mock.calls) {
        expect(call[1].headers['Idempotency-Key']).toBe('key-1');
      }
    });

    it('waits Retry-After and replays on 409 IDEMPOTENCY_IN_PROGRESS without using up retries', async () => {
      const inProgress = {
        ok: false,
        status: 409,
        headers: { 'Retry-After': '1' },
        body: {
          success: false,
          code: 'IDEMPOTENCY_IN_PROGRESS',
          error: 'A request with this Idempotency-Key is still being submitted',
        },
      };
      const mockFetch = mockFetchSequence([
        inProgress,
        inProgress,
        { ok: true, status: 200, body: { watermarkId: 'wm_123' } },
      ]);

      // maxRetries: 0 proves the replays do not draw on the retry budget.
      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 0 });
      const promise = client.uploadFile('/api/upload', new FormData(), {
        headers: { 'Idempotency-Key': 'key-1' },
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(999);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1000);
      const response = await promise;

      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(await response.json()).toEqual({ watermarkId: 'wm_123' });
      for (const call of mockFetch.mock.calls) {
        expect(call[1].headers['Idempotency-Key']).toBe('key-1');
      }
    });

    it('gives up on IDEMPOTENCY_IN_PROGRESS after the request timeout with the code attached', async () => {
      mockFetchResponse({
        ok: false,
        status: 409,
        headers: { 'Retry-After': '1' },
        body: {
          success: false,
          code: 'IDEMPOTENCY_IN_PROGRESS',
          error: 'Still being submitted',
        },
      });

      const client = new SaferLayerClient({ apiKey: 'key', timeout: 3000 });
      const promise = client.uploadFile('/api/upload', new FormData(), {
        headers: { 'Idempotency-Key': 'key-1' },
      });
      const outcome = promise.catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(5000);
      const error = await outcome;

      expect(error).toBeInstanceOf(SaferLayerError);
      expect(error).not.toBeInstanceOf(NotReadyError);
      expect(error).toMatchObject({ status: 409, code: 'IDEMPOTENCY_IN_PROGRESS' });
    });

    it('does not retry a 409 that is not IDEMPOTENCY_IN_PROGRESS', async () => {
      const mockFetch = mockFetchResponse({
        ok: false,
        status: 409,
        body: { success: false, error: 'Conflict' },
      });

      const client = new SaferLayerClient({ apiKey: 'key' });

      await expect(client.uploadFile('/api/upload', new FormData())).rejects.toThrow(NotReadyError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('does not retry a 402 or a 413', async () => {
      const mockFetch = mockFetchSequence([
        {
          ok: false,
          status: 402,
          body: { success: false, code: 'QUOTA_EXCEEDED', error: 'Quota', trialQuota: 0, required: 1 },
        },
        { ok: false, status: 413, body: { success: false, error: 'Too large' } },
      ]);

      const client = new SaferLayerClient({ apiKey: 'key' });

      await expect(client.uploadFile('/api/upload', new FormData())).rejects.toThrow(QuotaExceededError);
      await expect(client.uploadFile('/api/upload', new FormData())).rejects.toThrow(PayloadTooLargeError);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });
});

describe('sniffImageMimeType', () => {
  it('recognizes a JPEG signature (ff d8 ff)', () => {
    const buffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(sniffImageMimeType(buffer)).toBe('image/jpeg');
  });

  it('recognizes a PNG signature (89 50 4e 47 0d 0a 1a 0a)', () => {
    const buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    expect(sniffImageMimeType(buffer)).toBe('image/png');
  });

  it('recognizes a GIF signature ("GIF8")', () => {
    const buffer = Buffer.from('GIF89a', 'ascii');
    expect(sniffImageMimeType(buffer)).toBe('image/gif');
  });

  it('recognizes a WEBP signature ("RIFF"..."WEBP")', () => {
    const buffer = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]), // chunk size, irrelevant to sniffing
      Buffer.from('WEBP', 'ascii'),
    ]);
    expect(sniffImageMimeType(buffer)).toBe('image/webp');
  });

  it('returns undefined for bytes matching no known signature', () => {
    const buffer = Buffer.from('not an image at all');
    expect(sniffImageMimeType(buffer)).toBeUndefined();
  });

  it('returns undefined for a buffer too short to match any signature', () => {
    const buffer = Buffer.from([0xff]);
    expect(sniffImageMimeType(buffer)).toBeUndefined();
  });
});

describe('prepareImage', () => {
  it('converts a Buffer to a Blob and sniffs its MIME type from magic bytes', async () => {
    const buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const { blob, filename } = await prepareImage(buffer);

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('image/png');
    // No path is available for a Buffer input, so the filename stays generic.
    expect(filename).toBe('image');
  });

  it('still uploads a Buffer whose bytes match no known signature (no client-side rejection)', async () => {
    const buffer = Buffer.from('raw image bytes');
    const { blob, filename } = await prepareImage(buffer);

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('');
    expect(await blob.text()).toBe('raw image bytes');
    expect(filename).toBe('image');
  });

  it('passes a caller-supplied Blob through unchanged, preserving its type', async () => {
    const original = new Blob(['blob data'], { type: 'image/custom' });
    const { blob, filename } = await prepareImage(original);

    expect(blob).toBe(original);
    expect(blob.type).toBe('image/custom');
    expect(filename).toBe('image');
  });

  it('preserves a caller-supplied File-like object\'s own name instead of overwriting it', async () => {
    const fileLike = Object.assign(
      new Blob(['blob data'], { type: 'image/png' }),
      { name: 'passport-scan.png' }
    );
    const { blob, filename } = await prepareImage(fileLike as unknown as Blob);

    expect(blob).toBe(fileLike);
    expect(filename).toBe('passport-scan.png');
  });

  it('reads a file from a path, derives the basename, and sniffs its MIME type', async () => {
    // Mock fs.readFile to return JPEG magic bytes
    vi.mock('node:fs/promises', () => ({
      readFile: vi.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])),
    }));

    const { prepareImage: prepareImageWithMock } = await import('../../src/client.js');
    const { blob, filename } = await prepareImageWithMock('/path/to/id-front.jpg');

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('image/jpeg');
    expect(filename).toBe('id-front.jpg');
  });
});
