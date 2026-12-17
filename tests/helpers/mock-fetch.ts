import { vi, type Mock } from 'vitest';

export interface MockResponseOptions {
  ok?: boolean;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

/**
 * The bytes a mock response body reads as: binary bodies (Buffers) as is,
 * strings as UTF-8, anything else as its JSON text.
 */
function bodyBytes(body: unknown): ArrayBuffer {
  const bytes = body instanceof Uint8Array
    ? body
    : new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Create a mock Response object.
 */
export function createMockResponse(options: MockResponseOptions = {}): Response {
  const {
    ok = true,
    status = 200,
    statusText = 'OK',
    headers = {},
    body = {},
  } = options;

  const headersObj = new Headers(headers);
  const bytes = bodyBytes(body);

  return {
    ok,
    status,
    statusText,
    headers: headersObj,
    json: vi.fn().mockResolvedValue(body),
    text: vi.fn().mockResolvedValue(JSON.stringify(body)),
    arrayBuffer: vi.fn().mockResolvedValue(bytes),
    blob: vi.fn().mockResolvedValue(new Blob([JSON.stringify(body)])),
    clone: vi.fn().mockReturnThis(),
    // A fresh stream on every read, since one mock response can answer
    // many requests (the client reads the body through this stream).
    get body() {
      return new Blob([bytes]).stream();
    },
    bodyUsed: false,
    redirected: false,
    type: 'basic' as const,
    url: '',
    formData: vi.fn().mockResolvedValue(new FormData()),
    bytes: vi.fn().mockResolvedValue(new Uint8Array()),
  } as unknown as Response;
}

/**
 * Setup a mock fetch that returns responses in sequence.
 * Returns the mock function for assertions.
 */
export function mockFetchSequence(responses: MockResponseOptions[]): Mock {
  const mockFetch = vi.fn();

  responses.forEach((response) => {
    mockFetch.mockResolvedValueOnce(createMockResponse(response));
  });

  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/**
 * Setup a mock fetch that always returns the same response.
 */
export function mockFetchResponse(response: MockResponseOptions): Mock {
  const mockFetch = vi.fn().mockResolvedValue(createMockResponse(response));
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/**
 * Setup a mock fetch that rejects with an error.
 */
export function mockFetchError(error: Error): Mock {
  const mockFetch = vi.fn().mockRejectedValue(error);
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/**
 * Setup a mock fetch that rejects once then succeeds.
 */
export function mockFetchErrorThenSuccess(
  error: Error,
  successResponse: MockResponseOptions
): Mock {
  const mockFetch = vi.fn()
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce(createMockResponse(successResponse));
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/**
 * Restore the original fetch.
 */
export function restoreFetch(): void {
  vi.unstubAllGlobals();
}
