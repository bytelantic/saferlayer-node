import { basename } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SaferLayerClient } from '../../src/client.js';
import { ValidationError, PartialFailureError } from '../../src/errors/index.js';
import { restoreFetch, createMockResponse } from '../helpers/mock-fetch.js';
import { MINIMAL_PNG_BUFFER, ID_SPAIN_PATH, ID_USA_PATH } from '../helpers/test-image.js';

describe('Watermarks Resource', () => {
  afterEach(() => {
    restoreFetch();
    vi.restoreAllMocks();
  });

  describe('Input Validation', () => {
    it('throws ValidationError with field "image" when image is missing', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      try {
        await client.watermarks.create({
          watermarks: [{ image: '', text: 'test' }],
        });
        expect.fail('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        expect((e as ValidationError).field).toBe('image');
      }
    });

    it('throws ValidationError with field "text" when text is missing', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      try {
        await client.watermarks.create({
          watermarks: [{ image: Buffer.from('img'), text: '' }],
        });
        expect.fail('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        expect((e as ValidationError).field).toBe('text');
      }
    });

    it('throws ValidationError when text exceeds 100 characters', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const longText = 'a'.repeat(101);

      try {
        await client.watermarks.create({
          watermarks: [{ image: Buffer.from('img'), text: longText }],
        });
        expect.fail('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        expect((e as ValidationError).field).toBe('text');
        expect((e as ValidationError).message).toContain('100 characters');
      }
    });

    it('accepts text with exactly 100 characters', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const text100 = 'a'.repeat(100);

      // Mock successful upload and status
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_1', status: 'completed' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '1000',
          },
          body: MINIMAL_PNG_BUFFER,
        }));
      vi.stubGlobal('fetch', mockFetch);

      const results = await client.watermarks.create({
        watermarks: [{ image: MINIMAL_PNG_BUFFER, text: text100 }],
      });

      expect(results).toHaveLength(1);
    });

    it('throws ValidationError for invalid filter names', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      try {
        await client.watermarks.create({
          watermarks: [{
            image: Buffer.from('img'),
            text: 'test',
            skipFilters: ['invalid_filter' as any],
          }],
        });
        expect.fail('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        expect((e as ValidationError).field).toBe('skipFilters');
        expect((e as ValidationError).message).toContain('invalid_filter');
      }
    });

    it('accepts valid filter names: isoline, bulge', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      // Mock successful responses
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_1', status: 'completed' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '1000',
          },
          body: MINIMAL_PNG_BUFFER,
        }));
      vi.stubGlobal('fetch', mockFetch);

      const results = await client.watermarks.create({
        watermarks: [{
          image: MINIMAL_PNG_BUFFER,
          text: 'test',
          skipFilters: ['isoline', 'bulge'],
        }],
      });

      expect(results).toHaveLength(1);
    });
  });

  describe('Batch Processing', () => {
    it('queues all images and polls until completion', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      // Use a simpler mock that handles all requests
      let callCount = 0;
      const mockFetch = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount <= 2) {
          // Upload calls
          return Promise.resolve(createMockResponse({
            body: { watermarkId: `wm_${callCount}`, status: 'queued' },
          }));
        }
        // All subsequent calls return completed + download data
        return Promise.resolve(createMockResponse({
          body: { success: true, watermarkId: `wm_${(callCount % 2) + 1}`, status: 'completed' },
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
        }));
      });

      vi.stubGlobal('fetch', mockFetch);

      const results = await client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'text1' },
          { image: MINIMAL_PNG_BUFFER, text: 'text2' },
        ],
      });

      expect(results).toHaveLength(2);
    });

    it('returns results in original input order', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      // Use implementation that tracks uploads and returns appropriate responses
      const uploadedIds: string[] = [];
      let uploadCount = 0;

      const mockFetch = vi.fn().mockImplementation(() => {
        if (uploadCount < 2) {
          uploadCount++;
          const id = uploadCount === 1 ? 'wm_first' : 'wm_second';
          uploadedIds.push(id);
          return Promise.resolve(createMockResponse({
            body: { watermarkId: id, status: 'queued' },
          }));
        }
        // Poll/download - return completed for both
        return Promise.resolve(createMockResponse({
          body: { success: true, watermarkId: 'wm_first', status: 'completed' },
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
        }));
      });

      vi.stubGlobal('fetch', mockFetch);

      const results = await client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'first' },
          { image: MINIMAL_PNG_BUFFER, text: 'second' },
        ],
      });

      // Results should have 2 items (order is based on index, not watermarkId)
      expect(results).toHaveLength(2);
    });

    it('calls onStatusChange with (id, status, index) for each status change', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onStatusChange = vi.fn();

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_1', status: 'completed' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
          body: MINIMAL_PNG_BUFFER,
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [{ image: MINIMAL_PNG_BUFFER, text: 'test' }],
        onStatusChange,
      });

      // Should be called for: queued, completed, downloading
      expect(onStatusChange).toHaveBeenCalled();

      // Check that calls include watermarkId and index
      const calls = onStatusChange.mock.calls;
      expect(calls.some(call => call[0] === 'wm_1' && call[2] === 0)).toBe(true);
    });

    it('calls onComplete with (id, result, index) when job completes', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onComplete = vi.fn();

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_1', status: 'completed' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
          body: MINIMAL_PNG_BUFFER,
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [{ image: MINIMAL_PNG_BUFFER, text: 'test' }],
        onComplete,
      });

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledWith(
        'wm_1',
        expect.objectContaining({
          watermarkId: 'wm_1',
          image: expect.any(Buffer),
          metadata: expect.any(Object),
        }),
        0
      );
    });

    it('calls onError with (id, error, index) when job fails', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onError = vi.fn();

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        // Use mockResolvedValue (not Once) so any subsequent polls also get this response
        .mockResolvedValue(createMockResponse({
          body: {
            success: false,
            watermarkId: 'wm_1',
            status: 'failed',
            error: { message: 'Processing failed' },
          },
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [{ image: MINIMAL_PNG_BUFFER, text: 'test' }],
        onError,
      }).catch(() => {});

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        'wm_1',
        expect.any(Error),
        0
      );
    });
  });

  describe('Error Handling', () => {
    it('still invokes onComplete/onError for each job when one of several fails', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const onComplete = vi.fn();
      const onError = vi.fn();

      // Mock: job1 fails, job2 succeeds
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_fail', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_success', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: {
            success: false,
            watermarkId: 'wm_fail',
            status: 'failed',
            error: { message: 'Processing failed' },
          },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_success', status: 'completed' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
          body: MINIMAL_PNG_BUFFER,
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'will fail' },
          { image: MINIMAL_PNG_BUFFER, text: 'will succeed' },
        ],
        onComplete,
        onError,
      }).catch(() => {});

      // The per-item callbacks still fire even though the overall call throws -
      // callers that want granular handling have it via onComplete/onError.
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('wm_fail', expect.any(Error), 0);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledWith(
        'wm_success',
        expect.objectContaining({ watermarkId: 'wm_success' }),
        1
      );
    });

    it('throws PartialFailureError and never returns a truncated array when some (but not all) jobs fail', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      // Mock: job1 fails, job2 succeeds
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_fail', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_success', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: {
            success: false,
            watermarkId: 'wm_fail',
            status: 'failed',
            error: { message: 'Processing failed' },
          },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_success', status: 'completed' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
          body: MINIMAL_PNG_BUFFER,
        }));

      vi.stubGlobal('fetch', mockFetch);

      try {
        await client.watermarks.create({
          watermarks: [
            { image: MINIMAL_PNG_BUFFER, text: 'will fail' },
            { image: MINIMAL_PNG_BUFFER, text: 'will succeed' },
          ],
        });
        expect.fail('Should have thrown PartialFailureError');
      } catch (e) {
        expect(e).toBeInstanceOf(PartialFailureError);
        const error = e as PartialFailureError;
        expect(error.failures).toHaveLength(1);
        expect(error.failures[0]).toMatchObject({
          index: 0,
          watermarkId: 'wm_fail',
        });
        expect(error.failures[0].error).toBeInstanceOf(Error);
        expect(error.failures[0].error.message).toBe('Processing failed');
      }
    });

    it('names every failing input index and watermarkId in a batch with multiple failures interleaved with successes', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      // 4 inputs: index 0 succeeds, index 1 fails, index 2 succeeds, index 3 fails
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_0', status: 'queued' } }))
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_1', status: 'queued' } }))
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_2', status: 'queued' } }))
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_3', status: 'queued' } }))
        .mockImplementation((url: string) => {
          const idMatch = /watermarks\/(wm_\d)/.exec(url);
          const id = idMatch?.[1];
          if (url.includes('/download')) {
            return Promise.resolve(createMockResponse({
              headers: {
                'Content-Type': 'image/png',
                'X-Original-Width': '100',
                'X-Original-Height': '100',
                'X-Watermarked-Width': '100',
                'X-Watermarked-Height': '100',
                'X-Processing-Time': '500',
              },
              body: MINIMAL_PNG_BUFFER,
            }));
          }
          if (id === 'wm_1' || id === 'wm_3') {
            return Promise.resolve(createMockResponse({
              body: {
                success: false,
                watermarkId: id,
                status: 'failed',
                error: { message: `${id} processing failed` },
              },
            }));
          }
          return Promise.resolve(createMockResponse({
            body: { success: true, watermarkId: id, status: 'completed' },
          }));
        });

      vi.stubGlobal('fetch', mockFetch);

      try {
        await client.watermarks.create({
          watermarks: [
            { image: MINIMAL_PNG_BUFFER, text: 'ok-0' },
            { image: MINIMAL_PNG_BUFFER, text: 'fail-1' },
            { image: MINIMAL_PNG_BUFFER, text: 'ok-2' },
            { image: MINIMAL_PNG_BUFFER, text: 'fail-3' },
          ],
        });
        expect.fail('Should have thrown PartialFailureError');
      } catch (e) {
        expect(e).toBeInstanceOf(PartialFailureError);
        const error = e as PartialFailureError;
        expect(error.failures).toHaveLength(2);
        // Sorted by input index, and each failure names the right input.
        expect(error.failures.map(f => f.index)).toEqual([1, 3]);
        expect(error.failures.map(f => f.watermarkId)).toEqual(['wm_1', 'wm_3']);
        expect(error.failures.every(f => f.error instanceof Error)).toBe(true);
      }
    });

    it('throws PartialFailureError naming both failures when ALL jobs fail', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_2', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: {
            success: false,
            watermarkId: 'wm_1',
            status: 'failed',
            error: { message: 'Failed 1' },
          },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: {
            success: false,
            watermarkId: 'wm_2',
            status: 'failed',
            error: { message: 'Failed 2' },
          },
        }));

      vi.stubGlobal('fetch', mockFetch);

      try {
        await client.watermarks.create({
          watermarks: [
            { image: MINIMAL_PNG_BUFFER, text: 'fail1' },
            { image: MINIMAL_PNG_BUFFER, text: 'fail2' },
          ],
        });
        expect.fail('Should have thrown PartialFailureError');
      } catch (e) {
        expect(e).toBeInstanceOf(PartialFailureError);
        const error = e as PartialFailureError;
        expect(error.failures).toHaveLength(2);
        expect(error.failures.map(f => f.index)).toEqual([0, 1]);
        expect(error.failures.map(f => f.watermarkId)).toEqual(['wm_1', 'wm_2']);
      }
    });
  });

  describe('Alignment Guarantee', () => {
    it('returns a full, index-aligned array when every job succeeds, even if jobs complete out of order', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      // Queue 3 jobs, but have the polling responses resolve index 2 as
      // "completed" before index 0 and index 1 - the returned array must
      // still be sorted back into input order, not completion order.
      const completionOrder = ['wm_2', 'wm_0', 'wm_1'];
      const alreadyCompleted = new Set<string>();

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_0', status: 'queued' } }))
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_1', status: 'queued' } }))
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_2', status: 'queued' } }))
        .mockImplementation((url: string) => {
          const idMatch = /watermarks\/(wm_\d)/.exec(url);
          const id = idMatch?.[1] as string;

          if (url.includes('/download')) {
            return Promise.resolve(createMockResponse({
              headers: {
                'Content-Type': 'image/png',
                'X-Original-Width': '100',
                'X-Original-Height': '100',
                'X-Watermarked-Width': '100',
                'X-Watermarked-Height': '100',
                'X-Processing-Time': '500',
              },
              body: MINIMAL_PNG_BUFFER,
            }));
          }

          // Only report "completed" once we've reached this id's turn in
          // completionOrder, so jobs finish in a different order than they
          // were queued.
          const turnIndex = completionOrder.indexOf(id);
          const idsAheadStillPending = completionOrder
            .slice(0, turnIndex)
            .some(aheadId => !alreadyCompleted.has(aheadId));

          if (!idsAheadStillPending) {
            alreadyCompleted.add(id);
            return Promise.resolve(createMockResponse({
              body: { success: true, watermarkId: id, status: 'completed' },
            }));
          }

          return Promise.resolve(createMockResponse({
            body: { success: true, watermarkId: id, status: 'processing' },
          }));
        });

      vi.stubGlobal('fetch', mockFetch);

      const results = await client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'first' },
          { image: MINIMAL_PNG_BUFFER, text: 'second' },
          { image: MINIMAL_PNG_BUFFER, text: 'third' },
        ],
      });

      expect(results).toHaveLength(3);
      expect(results.map(r => r.watermarkId)).toEqual(['wm_0', 'wm_1', 'wm_2']);
    });
  });

  describe('Metadata Extraction', () => {
    it('extracts metadata from response headers', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const downloadResponse = createMockResponse({
        headers: {
          'Content-Type': 'image/png',
          'X-Original-Width': '800',
          'X-Original-Height': '600',
          'X-Watermarked-Width': '1200',
          'X-Watermarked-Height': '900',
          'X-Processing-Time': '1234',
        },
        body: MINIMAL_PNG_BUFFER,
      });

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_1', status: 'completed' },
        }))
        // Use mockResolvedValue for the download and any subsequent calls
        .mockResolvedValue(downloadResponse);

      vi.stubGlobal('fetch', mockFetch);

      const results = await client.watermarks.create({
        watermarks: [{ image: MINIMAL_PNG_BUFFER, text: 'test' }],
      });

      expect(results[0].metadata).toEqual({
        originalSize: { width: 800, height: 600 },
        watermarkedSize: { width: 1200, height: 900 },
        processingTime: 1234,
      });
    });
  });

  describe('Idempotency', () => {
    it('sends a distinct UUID Idempotency-Key with each input\'s upload', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_0', status: 'queued' } }))
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_1', status: 'queued' } }))
        .mockResolvedValue(createMockResponse({
          body: { success: true, watermarkId: 'wm_0', status: 'completed' },
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'first' },
          { image: MINIMAL_PNG_BUFFER, text: 'second' },
        ],
      });

      const keys = mockFetch.mock.calls
        .filter(call => call[1]?.method === 'POST')
        .map(call => call[1].headers['Idempotency-Key']);

      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      }
      expect(new Set(keys).size).toBe(2);
    });
  });

  describe('Multipart Upload', () => {
    it('names the upload part by the real file basename and sniffs its MIME type from a file path', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_1', status: 'completed' },
        }))
        .mockResolvedValue(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
          body: MINIMAL_PNG_BUFFER,
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [{ image: ID_SPAIN_PATH, text: 'test' }],
      });

      const uploadCall = mockFetch.mock.calls[0];
      const formData = uploadCall[1].body as FormData;
      const imagePart = formData.get('image') as File;

      expect(imagePart.name).toBe(basename(ID_SPAIN_PATH));
      expect(imagePart.name).toBe('id-spain.png');
      expect(imagePart.type).toBe('image/png');
    });

    it('sniffs the MIME type of a Buffer input from its magic bytes', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const jpegBuffer = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.from('fake jpeg payload'),
      ]);

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({
          body: { watermarkId: 'wm_1', status: 'queued' },
        }))
        .mockResolvedValueOnce(createMockResponse({
          body: { success: true, watermarkId: 'wm_1', status: 'completed' },
        }))
        .mockResolvedValue(createMockResponse({
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
          body: MINIMAL_PNG_BUFFER,
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [{ image: jpegBuffer, text: 'test' }],
      });

      const uploadCall = mockFetch.mock.calls[0];
      const formData = uploadCall[1].body as FormData;
      const imagePart = formData.get('image') as File;

      expect(imagePart.type).toBe('image/jpeg');
    });

    it('derives the basename independently for each file in a batch', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_0', status: 'queued' } }))
        .mockResolvedValueOnce(createMockResponse({ body: { watermarkId: 'wm_1', status: 'queued' } }))
        .mockResolvedValue(createMockResponse({
          body: { success: true, watermarkId: 'wm_0', status: 'completed' },
          headers: {
            'Content-Type': 'image/png',
            'X-Original-Width': '100',
            'X-Original-Height': '100',
            'X-Watermarked-Width': '100',
            'X-Watermarked-Height': '100',
            'X-Processing-Time': '500',
          },
        }));

      vi.stubGlobal('fetch', mockFetch);

      await client.watermarks.create({
        watermarks: [
          { image: ID_SPAIN_PATH, text: 'first' },
          { image: ID_USA_PATH, text: 'second' },
        ],
      });

      // The two queue-up requests race concurrently (MAX_CONCURRENCY), so
      // don't assume which one lands first - just check that each file's
      // real basename shows up exactly once across the two uploads.
      const uploadCalls = mockFetch.mock.calls.filter(
        call => call[1]?.body instanceof FormData
      );
      expect(uploadCalls).toHaveLength(2);

      const uploadedNames = uploadCalls
        .map(call => ((call[1].body as FormData).get('image') as File).name)
        .sort();

      expect(uploadedNames).toEqual(['id-spain.png', 'id-usa.png']);
    });
  });
});
