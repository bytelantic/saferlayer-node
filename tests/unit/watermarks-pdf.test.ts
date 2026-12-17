import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { SaferLayerClient } from '../../src/client.js';
import {
  PartialFailureError,
  PayloadTooLargeError,
  TimeoutError,
  ValidationError,
} from '../../src/errors/index.js';
import type { PdfWatermarkResult, WatermarkResult, WatermarkStatus } from '../../src/types/index.js';
import { restoreFetch } from '../helpers/mock-fetch.js';
import {
  mockFetchRoutes,
  watermarkIdOf,
  queued,
  status,
  imageDownload,
  settle,
  settleRejection,
  DOWNLOAD_HEADERS,
  type FakeRequest,
  type FakeAnswer,
} from '../helpers/fake-api.js';
import { MINIMAL_PNG_BUFFER } from '../helpers/test-image.js';
import { TWO_PAGE_PDF_BUFFER, TWO_PAGE_PDF_PATH, createScratchDir } from '../helpers/test-pdf.js';

const WATERMARKED_PDF = Buffer.concat([TWO_PAGE_PDF_BUFFER, Buffer.from('% watermarked\n')]);

function pdfDownload(pageCount = 2, headers: Record<string, string> = {}) {
  return {
    headers: {
      'Content-Type': 'application/pdf',
      ...DOWNLOAD_HEADERS,
      'X-Page-Count': String(pageCount),
      ...headers,
    },
    body: WATERMARKED_PDF,
  };
}

function pdfStatus(watermarkId: string, jobStatus: 'queued' | 'processing' | 'completed' | 'failed', extra: Record<string, unknown> = {}) {
  return status(watermarkId, jobStatus, { fileType: 'pdf', ...extra });
}

/**
 * A fake API that accepts every upload, naming the job after its watermark
 * text, and completes it on the first poll.
 */
function completingApi(overrides: (request: FakeRequest) => FakeAnswer | undefined = () => undefined) {
  return mockFetchRoutes((request) => {
    const override = overrides(request);
    if (override) return override;

    const { method, path, form } = request;
    if (method === 'POST') {
      const id = form!.get('watermarkText') as string;
      return path === '/api/watermarks/pdf' ? queued(id, 'pdf', 2) : queued(id);
    }
    const id = watermarkIdOf(path)!;
    const isPdfJob = id.startsWith('pdf_');
    if (path.endsWith('/download')) return isPdfJob ? pdfDownload() : imageDownload();
    return isPdfJob ? pdfStatus(id, 'completed') : status(id, 'completed');
  });
}

function uploads(mockFetch: ReturnType<typeof mockFetchRoutes>) {
  return mockFetch.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      headers: init!.headers as Record<string, string>,
      form: init!.body as FormData,
    }));
}

describe('Watermarks.create() with PDFs', () => {
  let scratch: Awaited<ReturnType<typeof createScratchDir>>;

  beforeAll(async () => {
    scratch = await createScratchDir();
  });

  afterAll(async () => {
    await scratch.cleanup();
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreFetch();
  });

  describe('upload', () => {
    it('posts a PDF Buffer to /api/watermarks/pdf as field pdf, named document.pdf', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();

      await settle(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0', skipFilters: ['bulge'] }],
      }));

      const [upload] = uploads(mockFetch);
      expect(upload.path).toBe('/api/watermarks/pdf');
      expect(upload.form.get('image')).toBeNull();

      const part = upload.form.get('pdf') as File;
      expect(part.name).toBe('document.pdf');
      expect(part.type).toBe('application/pdf');
      expect(Buffer.from(await part.arrayBuffer())).toEqual(TWO_PAGE_PDF_BUFFER);
      expect(upload.form.get('watermarkText')).toBe('pdf_0');
      expect(upload.form.get('skipFilters')).toBe('bulge');
      expect(upload.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('names a path upload by its basename, adding .pdf when the name lacks it', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const unnamed = await scratch.write('scan-0042', TWO_PAGE_PDF_BUFFER);
      const mockFetch = completingApi();

      await settle(client.watermarks.create({
        watermarks: [
          { pdf: TWO_PAGE_PDF_PATH, text: 'pdf_named' },
          { pdf: unnamed, text: 'pdf_unnamed' },
        ],
      }));

      const names = uploads(mockFetch)
        .map(upload => (upload.form.get('pdf') as File).name)
        .sort();
      expect(names).toEqual(['scan-0042.pdf', 'two-pages.pdf']);
    });

    it('retypes a PDF Blob as application/pdf', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();

      await settle(client.watermarks.create({
        watermarks: [{ pdf: new Blob([TWO_PAGE_PDF_BUFFER], { type: 'application/octet-stream' }), text: 'pdf_0' }],
      }));

      const part = uploads(mockFetch)[0].form.get('pdf') as File;
      expect(part.type).toBe('application/pdf');
      expect(part.name).toBe('document.pdf');
    });
  });

  describe('results', () => {
    it('returns the downloaded PDF with its page count', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      completingApi();

      const [result] = await settle(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      }));

      expect(result).toEqual({
        fileType: 'pdf',
        watermarkId: 'pdf_0',
        pdf: WATERMARKED_PDF,
        metadata: {
          originalSize: { width: 800, height: 600 },
          watermarkedSize: { width: 1000, height: 750 },
          processingTime: 1234,
          pageCount: 2,
        },
      });
    });

    it('returns a mixed batch in input order, each result tagged with its fileType', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();

      const results = await settle(client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'img_0' },
          { pdf: TWO_PAGE_PDF_PATH, text: 'pdf_1' },
          { image: MINIMAL_PNG_BUFFER, text: 'img_2' },
        ],
      }));

      expect(results.map(r => [r.fileType, r.watermarkId])).toEqual([
        ['image', 'img_0'],
        ['pdf', 'pdf_1'],
        ['image', 'img_2'],
      ]);
      expect((results[0] as WatermarkResult).image).toEqual(MINIMAL_PNG_BUFFER);
      expect((results[1] as PdfWatermarkResult).pdf).toEqual(WATERMARKED_PDF);
      expect(uploads(mockFetch).map(u => u.path).sort()).toEqual([
        '/api/watermarks',
        '/api/watermarks',
        '/api/watermarks/pdf',
      ]);
    });

    it('tags image results with fileType image', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      completingApi();

      const [result] = await settle(client.watermarks.create({
        watermarks: [{ image: MINIMAL_PNG_BUFFER, text: 'img_0' }],
      }));

      expect(result.fileType).toBe('image');
      expect(result.image).toEqual(MINIMAL_PNG_BUFFER);
    });

    it('accepts a Content-Type with parameters', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      completingApi(({ path }) => path.endsWith('/download')
        ? pdfDownload(2, { 'Content-Type': 'application/pdf; qs=0.001' })
        : undefined);

      const [result] = await settle(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      }));

      expect(result.fileType).toBe('pdf');
    });

    it('fails the input when a PDF download lacks X-Page-Count', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const download = pdfDownload();
      delete (download.headers as Record<string, string>)['X-Page-Count'];
      completingApi(({ path }) => path.endsWith('/download') ? download : undefined);

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      })) as PartialFailureError;

      expect(error.failures[0].error.message).toBe(
        'The download of watermark pdf_0 is missing the X-Page-Count header'
      );
    });

    it('fails the input when the download is not the type that was submitted', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      completingApi(({ path }) => path.endsWith('/download') ? imageDownload() : undefined);

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      })) as PartialFailureError;

      expect(error.failures[0].error.message).toBe(
        'Watermark pdf_0 was submitted as a PDF but downloaded as image/png'
      );
    });

    it('fails the input when the download has neither an image nor a PDF Content-Type', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      completingApi(({ path }) => path.endsWith('/download')
        ? pdfDownload(2, { 'Content-Type': 'text/html' })
        : undefined);

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      })) as PartialFailureError;

      expect(error.failures[0].error.message).toBe(
        'The download of watermark pdf_0 has an unexpected Content-Type: text/html'
      );
    });
  });

  describe('validation before anything is sent', () => {
    it('rejects a pdf input that is not a PDF', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: Buffer.from('plain text, no header'), text: 'pdf_0' }],
      }));

      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({
        field: 'pdf',
        message: 'watermarks[0].pdf is not a PDF: no %PDF- header in its first 1024 bytes',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects a pdf input that is an image, even with %PDF- in its first bytes', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();
      const pngWithPdfText = Buffer.concat([MINIMAL_PNG_BUFFER, Buffer.from('%PDF-1.7')]);

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: pngWithPdfText, text: 'pdf_0' }],
      }));

      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({
        field: 'pdf',
        message: 'watermarks[0].pdf is not a PDF but an image (image/png); pass it as image instead',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects an image input that is a PDF, read from a path', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const disguised = await scratch.write('photo.jpg', TWO_PAGE_PDF_BUFFER);
      const mockFetch = completingApi();

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ image: disguised, text: 'img_0' }],
      }));

      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({
        field: 'image',
        message: 'watermarks[0].image is a PDF; pass it as pdf instead',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('sends nothing at all when any input of a batch is mismatched', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();

      const error = await settleRejection(client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'img_0' },
          { pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_1' },
          { image: TWO_PAGE_PDF_BUFFER, text: 'img_2' },
        ],
      }));

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toContain('watermarks[2].image is a PDF');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects an input with both image and pdf', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();
      const both = { image: MINIMAL_PNG_BUFFER, pdf: TWO_PAGE_PDF_BUFFER, text: 'x' };

      const error = await settleRejection(client.watermarks.create({ watermarks: [both] }));

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe('watermarks[0] has both image and pdf; pass exactly one');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects an input with neither image nor pdf', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();
      const neither = { text: 'x' } as unknown as { image: Buffer; text: string };

      const error = await settleRejection(client.watermarks.create({ watermarks: [neither] }));

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe('watermarks[0] needs an image or a pdf');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects an empty pdf', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: '', text: 'x' }],
      }));

      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({ field: 'pdf', message: 'PDF is required' });
    });

    it('rejects a missing file before sending anything', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const mockFetch = completingApi();

      const error = await settleRejection(client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'img_0' },
          { pdf: `${scratch.dir}/missing.pdf`, text: 'pdf_1' },
        ],
      }));

      expect((error as Error).message).toMatch(/ENOENT/);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('progress and failures', () => {
    it('reports page progress through onStatusChange', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      const statuses: WatermarkStatus[] = [];
      const polls = [
        pdfStatus('pdf_0', 'processing', { pages: { completed: 0, total: 2, failed: 0 } }),
        pdfStatus('pdf_0', 'processing', { pages: { completed: 1, total: 2, failed: 0 } }),
        pdfStatus('pdf_0', 'completed', { pages: { completed: 2, total: 2, failed: 0 } }),
      ];
      completingApi(({ method, path }) =>
        method === 'GET' && !path.endsWith('/download') ? polls.shift() : undefined);

      await settle(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
        onStatusChange: (_id, s) => statuses.push(s),
      }));

      expect(statuses.map(s => [s.status, s.fileType, s.pages?.completed])).toEqual([
        ['queued', 'pdf', undefined],
        ['processing', 'pdf', 0],
        ['processing', 'pdf', 1],
        ['completed', 'pdf', 2],
        ['downloading', 'pdf', 2],
      ]);
    });

    it('names the failing page of a failed PDF', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      completingApi(({ method, path }) => method === 'GET' && !path.endsWith('/download')
        ? pdfStatus('pdf_0', 'failed', {
          pages: { completed: 2, total: 50, failed: 1 },
          error: { message: 'Page is too complex to watermark', statusCode: 413, page: 3 },
        })
        : undefined);

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      })) as PartialFailureError;

      expect(error.failures[0].error).toBeInstanceOf(PayloadTooLargeError);
      expect(error.failures[0].error).toMatchObject({
        message: 'Page 3: Page is too complex to watermark',
        status: 413,
      });
    });
  });

  describe('default timeouts', () => {
    /** An API whose jobs complete only after `ms` of fake time. */
    function slowApi(ms: number) {
      const start = Date.now();
      return completingApi(({ method, path }) => {
        if (method !== 'GET' || path.endsWith('/download')) return undefined;
        const id = watermarkIdOf(path)!;
        if (Date.now() - start >= ms) return undefined;
        return id.startsWith('pdf_') ? pdfStatus(id, 'processing') : status(id, 'processing');
      });
    }

    it('gives a PDF 15 minutes when the caller sets no timeout', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      slowApi(14 * 60_000);

      const [result] = await settle(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      }), 10_000);

      expect(result.fileType).toBe('pdf');
    });

    it('times a PDF out after 15 minutes', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      slowApi(Infinity);

      const error = await settleRejection(client.watermarks.create({
        watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }],
      })) as PartialFailureError;

      expect(error.failures[0].error).toBeInstanceOf(TimeoutError);
      expect((error.failures[0].error as TimeoutError).timeoutMs).toBe(900_000);
    });

    it('keeps 5 minutes for an image in the same batch', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      slowApi(6 * 60_000);

      const error = await settleRejection(client.watermarks.create({
        watermarks: [
          { image: MINIMAL_PNG_BUFFER, text: 'img_0' },
          { pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_1' },
        ],
      })) as PartialFailureError;

      expect(error.results.map(r => r.result.watermarkId)).toEqual(['pdf_1']);
      expect(error.failures[0].index).toBe(0);
      expect((error.failures[0].error as TimeoutError).timeoutMs).toBe(300_000);
    });

    it('applies the caller\'s timeout to PDFs too', async () => {
      const client = new SaferLayerClient({ apiKey: 'key' });
      slowApi(Infinity);

      const error = await settleRejection(client.watermarks.create(
        { watermarks: [{ pdf: TWO_PAGE_PDF_BUFFER, text: 'pdf_0' }] },
        { timeout: 60_000 }
      )) as PartialFailureError;

      expect((error.failures[0].error as TimeoutError).timeoutMs).toBe(60_000);
    });
  });
});
