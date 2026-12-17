import { vi, type Mock } from 'vitest';
import { createMockResponse, type MockResponseOptions } from './mock-fetch.js';
import { MINIMAL_PNG_BUFFER } from './test-image.js';

/** A request the code under test sent to the mocked fetch. */
export interface FakeRequest {
  method: string;
  /** URL path, e.g. /api/watermarks/wm_1/download */
  path: string;
  headers: Record<string, string>;
  /** The multipart body of an upload */
  form?: FormData;
}

/** What a route answers: a response, or an error fetch rejects with. */
export type FakeAnswer = MockResponseOptions | Error;

/**
 * Stub fetch with a router, so a test answers by what was asked rather than
 * by call order (inputs run concurrently, so call order is not part of the
 * contract). Returns the mock for assertions on the calls.
 */
export function mockFetchRoutes(route: (request: FakeRequest) => FakeAnswer): Mock {
  const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
    const answer = route({
      method: init?.method ?? 'GET',
      path: new URL(url).pathname,
      headers: (init?.headers ?? {}) as Record<string, string>,
      form: init?.body instanceof FormData ? init.body : undefined,
    });
    if (answer instanceof Error) {
      throw answer;
    }
    return createMockResponse(answer);
  });
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/** The watermark ID in a status or download path, if any. */
export function watermarkIdOf(path: string): string | undefined {
  return /^\/api\/watermarks\/([^/]+)/.exec(path)?.[1];
}

export function queued(watermarkId: string, fileType: 'image' | 'pdf' = 'image', pageCount?: number): MockResponseOptions {
  return {
    body: {
      success: true,
      watermarkId,
      status: 'queued',
      fileType,
      ...(pageCount === undefined ? {} : { pageCount }),
    },
  };
}

export function status(
  watermarkId: string,
  jobStatus: 'queued' | 'processing' | 'completed' | 'failed',
  extra: Record<string, unknown> = {}
): MockResponseOptions {
  return {
    body: {
      success: true,
      watermarkId,
      status: jobStatus,
      state: jobStatus,
      fileType: 'image',
      ...extra,
    },
  };
}

export function errorResponse(statusCode: number, body: Record<string, unknown>, headers: Record<string, string> = {}): MockResponseOptions {
  return { ok: false, status: statusCode, statusText: 'Error', headers, body: { success: false, ...body } };
}

export const DOWNLOAD_HEADERS = {
  'X-Original-Width': '800',
  'X-Original-Height': '600',
  'X-Watermarked-Width': '1000',
  'X-Watermarked-Height': '750',
  'X-Processing-Time': '1234',
} as const;

export function imageDownload(body: Buffer = MINIMAL_PNG_BUFFER, headers: Record<string, string> = {}): MockResponseOptions {
  return {
    headers: { 'Content-Type': 'image/png', ...DOWNLOAD_HEADERS, ...headers },
    body,
  };
}

/**
 * Advance fake timers until the promise settles, then return it. Real I/O
 * (reading fixture files) still progresses between steps.
 */
export async function settle<T>(promise: Promise<T>, stepMs = 1000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let steps = 0; !settled; steps++) {
    if (steps > 100_000) {
      throw new Error('The promise did not settle');
    }
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  return promise;
}

/** Settle a promise expected to reject, and return what it rejected with. */
export async function settleRejection(promise: Promise<unknown>): Promise<unknown> {
  return await settle(promise.then(
    () => { throw new Error('Expected a rejection'); },
    (error: unknown) => error
  ));
}
