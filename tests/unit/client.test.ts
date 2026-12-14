import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getEventListeners } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SaferLayerClient } from '../../src/client.js';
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
    // A timer left pending keeps Node running until it fires: a script whose
    // request failed on a network error would hang for the whole timeout.
    it('leaves no timer behind when fetch throws', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
      const client = new SaferLayerClient({ apiKey: 'key', maxRetries: 0, timeout: 300_000 });

      await expect(client.request('GET', '/test')).rejects.toBeInstanceOf(MaxRetriesExceededError);

      expect(vi.getTimerCount()).toBe(0);
    });

    // Polling sends a request a second with the caller's one signal; every
    // request used to leave a listener on it for good.
    it("removes its listener from the caller's signal", async () => {
      mockFetchResponse({ ok: true, status: 200, body: { success: true } });
      const client = new SaferLayerClient({ apiKey: 'key' });
      const shutdown = new AbortController();

      for (let i = 0; i < 3; i++) {
        await client.request('GET', '/test', { signal: shutdown.signal });
      }

      expect(getEventListeners(shutdown.signal, 'abort')).toHaveLength(0);
    });

    it('leaves no timer behind after a response', async () => {
      mockFetchResponse({ ok: true, status: 200, body: { success: true } });
      const client = new SaferLayerClient({ apiKey: 'key', timeout: 300_000 });

      await client.request('GET', '/test');

      expect(vi.getTimerCount()).toBe(0);
    });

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


  // Timeouts over a real connection: a mocked fetch cannot show how fetch's
  // own stream behaves when the request is aborted mid-body, and one that
  // rejects on its own hides whether the client aborts a request whose
  // response headers never come.
  describe('request() - Response bodies over a real connection', () => {
    let server: Server;
    let apiUrl: string;

    beforeEach(async () => {
      vi.useRealTimers();
      server = createServer((req, res) => {
        if (req.url === '/silent') {
          // Accepts the request and never answers, not even with headers
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        if (req.url === '/stall') {
          // One chunk, then nothing, and the response never ends
          res.write(Buffer.alloc(1024));
          return;
        }
        // Ten 1 KB chunks, 100 ms apart: the body takes about a second
        let sent = 0;
        const timer = setInterval(() => {
          res.write(Buffer.alloc(1024, sent));
          sent++;
          if (sent === 10) {
            clearInterval(timer);
            res.end();
          }
        }, 100);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });

    it('completes a body that keeps arriving for longer than the timeout', async () => {
      const client = new SaferLayerClient({ apiKey: 'key', apiUrl, timeout: 400, maxRetries: 0 });

      const response = await client.request<Response>('GET', '/slow', { parseJson: false });

      const body = Buffer.from(await response.arrayBuffer());
      expect(body).toEqual(Buffer.concat(Array.from({ length: 10 }, (_, i) => Buffer.alloc(1024, i))));
    });

    it('times out a body that stops arriving', async () => {
      const client = new SaferLayerClient({ apiKey: 'key', apiUrl, timeout: 400, maxRetries: 0 });

      await expect(client.request('GET', '/stall', { parseJson: false }))
        .rejects.toBeInstanceOf(TimeoutError);
    });

    it('times out a server that never sends response headers', async () => {
      const client = new SaferLayerClient({ apiKey: 'key', apiUrl, timeout: 400, maxRetries: 0 });
      const started = Date.now();

      const error = await client.request('GET', '/silent').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(TimeoutError);
      expect((error as TimeoutError).message).toBe('Request timed out after 400ms');
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(390);
      expect(elapsed).toBeLessThan(2000);
    }, 5000);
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

    // A 4xx would say the API refused the upload, while the attempt that
    // holds the key may still create, and bill, a job.
    it('gives up on IDEMPOTENCY_IN_PROGRESS after the request timeout with a TimeoutError', async () => {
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
      const error = await outcome as TimeoutError;

      expect(error).toBeInstanceOf(TimeoutError);
      expect(error.message).toBe(
        'An earlier attempt with this Idempotency-Key was still being submitted after 3000ms; it may still create (and bill) a job'
      );
      expect(error.timeoutMs).toBe(3000);
      expect(error.status).toBeUndefined();
      expect(error.cause).toBeInstanceOf(SaferLayerError);
      expect(error.cause).not.toBeInstanceOf(NotReadyError);
      expect(error.cause).toMatchObject({ status: 409, code: 'IDEMPOTENCY_IN_PROGRESS' });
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
