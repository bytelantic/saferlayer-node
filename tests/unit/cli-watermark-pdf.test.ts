import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import logUpdateModule from 'log-update';
import { SaferLayerClient } from '../../src/client.js';
import { watermarkCommand as command } from '../../src/cli/commands/watermark.js';
import {
  PartialFailureError,
  PayloadTooLargeError,
  QuotaExceededError,
  SaferLayerError,
  TimeoutError,
  ValidationError,
} from '../../src/errors/index.js';
import type { BatchFailure, BatchSuccess } from '../../src/errors/index.js';
import type {
  PdfWatermarkInput,
  PdfWatermarkResult,
  WatermarkInput,
  WatermarkOptions,
  WatermarkResult,
} from '../../src/types/index.js';
import { MINIMAL_PNG_BUFFER } from '../helpers/test-image.js';
import { TWO_PAGE_PDF_BUFFER, createScratchDir } from '../helpers/test-pdf.js';

// Only the API client and the terminal are faked: input files are real,
// detected by their real content, and outputs are really written.
vi.mock('../../src/client.js', () => ({
  SaferLayerClient: vi.fn(),
}));

vi.mock('log-update', () => ({
  default: Object.assign(vi.fn(), { done: vi.fn() }),
}));

type AnyInput = WatermarkInput | PdfWatermarkInput;
type AnyResult = WatermarkResult | PdfWatermarkResult;
type CreateOptions = WatermarkOptions<AnyInput>;

const WATERMARKED_PDF = Buffer.from('%PDF-1.4 watermarked');
const WATERMARKED_PNG = Buffer.from('watermarked png');

const METADATA = {
  originalSize: { width: 800, height: 600 },
  watermarkedSize: { width: 1000, height: 750 },
  processingTime: 1234,
};

function resultFor(input: AnyInput, index: number, pageCount = 2): AnyResult {
  return 'pdf' in input
    ? { fileType: 'pdf', watermarkId: `wm_${index}`, pdf: WATERMARKED_PDF, metadata: { ...METADATA, pageCount } }
    : { fileType: 'image', watermarkId: `wm_${index}`, image: WATERMARKED_PNG, metadata: METADATA };
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

describe('CLI watermark command with PDFs', () => {
  let scratch: Awaited<ReturnType<typeof createScratchDir>>;
  let outputDir: string;
  let create: ReturnType<typeof vi.fn>;
  const logUpdate = logUpdateModule as unknown as ReturnType<typeof vi.fn>;
  let mockExit: MockInstance<typeof process.exit>;
  let mockConsoleError: MockInstance<typeof console.error>;
  let mockConsoleLog: MockInstance<typeof console.log>;

  /** Run the command with real files and a create() that behaves like the SDK. */
  async function run(
    files: Record<string, Buffer>,
    behave: (options: CreateOptions) => Promise<AnyResult[]>
  ): Promise<void> {
    const paths = await Promise.all(
      Object.entries(files).map(([name, content]) => scratch.write(name, content))
    );
    create.mockImplementation(behave);
    await command.parseAsync(
      [...paths, '-t', 'For ACME Realty only', '-o', outputDir, '--api-key', 'sk_test'],
      { from: 'user' }
    );
  }

  /** The SDK's happy path: every input completes, callbacks fire, results resolve. */
  async function succeedAll(options: CreateOptions, pageCount = 2): Promise<AnyResult[]> {
    const results: AnyResult[] = [];
    for (const [index, input] of options.watermarks.entries()) {
      const result = resultFor(input, index, pageCount);
      await options.onComplete?.(result.watermarkId, result, index);
      results.push(result);
    }
    return results;
  }

  /** The SDK when a write in onComplete fails: it keeps that output on the input's failure. */
  async function failWhereWriteFails(options: CreateOptions): Promise<AnyResult[]> {
    const results: BatchSuccess[] = [];
    const failures: BatchFailure[] = [];
    for (const [index, input] of options.watermarks.entries()) {
      const result = resultFor(input, index, 50);
      try {
        await options.onComplete?.(result.watermarkId, result, index);
        results.push({ index, result });
      } catch (error) {
        options.onError?.(result.watermarkId, error as Error, index);
        failures.push({ index, watermarkId: result.watermarkId, error: error as Error, result });
      }
    }
    throw new PartialFailureError(failures, results);
  }

  /** Whether stdout is a terminal, which decides between the live block and plain lines. */
  function setStdoutIsTTY(isTTY: boolean | undefined): void {
    Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true, writable: true });
  }
  const stdoutIsTTY = process.stdout.isTTY;

  const logged = () => mockConsoleLog.mock.calls.map(args => stripAnsi(args.join(' '))).join('\n');
  const errored = () => mockConsoleError.mock.calls.map(args => stripAnsi(args.join(' '))).join('\n');

  beforeEach(async () => {
    scratch = await createScratchDir();
    outputDir = join(scratch.dir, 'out');

    create = vi.fn();
    vi.mocked(SaferLayerClient).mockImplementation(() => ({ watermarks: { create } }) as never);
    logUpdate.mockClear();
    // On a terminal unless a test says otherwise, so status lines are live frames
    setStdoutIsTTY(true);

    mockExit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    setStdoutIsTTY(stdoutIsTTY);
    mockExit.mockRestore();
    mockConsoleError.mockRestore();
    mockConsoleLog.mockRestore();
    await scratch.cleanup();
  });

  it('describes itself in terms of files, images and PDFs', () => {
    const help = command.helpInformation();
    expect(help).toContain('Watermark one or more files (images or PDFs)');
    expect(help).toContain('Image or PDF files (PDFs are detected by content)');
  });

  it('sends PDFs as pdf inputs by content, not by extension', async () => {
    await run(
      {
        'scan.jpg': TWO_PAGE_PDF_BUFFER,
        'photo.pdf': MINIMAL_PNG_BUFFER,
        'contract': TWO_PAGE_PDF_BUFFER,
      },
      succeedAll
    );

    const { watermarks } = create.mock.calls[0][0] as CreateOptions;
    expect(watermarks.map(input => ('pdf' in input ? 'pdf' : 'image'))).toEqual(['pdf', 'image', 'pdf']);
    expect(watermarks[0]).toEqual({
      pdf: join(scratch.dir, 'scan.jpg'),
      text: 'For ACME Realty only',
      skipFilters: undefined,
    });
  });

  it('writes <name>_watermarked.pdf for PDFs and .png for images', async () => {
    await run({ 'contract.pdf': TWO_PAGE_PDF_BUFFER, 'id.png': MINIMAL_PNG_BUFFER }, succeedAll);

    expect((await readdir(outputDir)).sort()).toEqual(['contract_watermarked.pdf', 'id_watermarked.png']);
    expect(await readFile(join(outputDir, 'contract_watermarked.pdf'))).toEqual(WATERMARKED_PDF);
    expect(await readFile(join(outputDir, 'id_watermarked.png'))).toEqual(WATERMARKED_PNG);
    expect(mockExit).not.toHaveBeenCalled();
  });

  it('gives same-named files distinct outputs even when they finish together', async () => {
    // Three PDFs that all map to doc_watermarked.pdf, completed concurrently.
    const paths = [
      await scratch.write('doc.pdf', TWO_PAGE_PDF_BUFFER),
      await scratch.write('nested/doc.pdf', TWO_PAGE_PDF_BUFFER),
      await scratch.write('nested/doc', TWO_PAGE_PDF_BUFFER),
    ];

    create.mockImplementation(async (options: CreateOptions) => {
      const results = options.watermarks.map((input, index) => resultFor(input, index));
      await Promise.all(results.map((result, index) => options.onComplete?.(result.watermarkId, result, index)));
      return results;
    });
    await command.parseAsync(
      [...paths, '-t', 'x', '-o', outputDir, '--api-key', 'sk_test'],
      { from: 'user' }
    );

    expect((await readdir(outputDir)).sort()).toEqual([
      'doc_watermarked.pdf',
      'doc_watermarked_1.pdf',
      'doc_watermarked_2.pdf',
    ]);
  });

  // On macOS and Windows, Doc_watermarked.pdf and doc_watermarked.pdf are
  // one file: the second output would overwrite the first.
  it('gives files whose names differ only in case distinct outputs', async () => {
    await run({ 'Doc.pdf': TWO_PAGE_PDF_BUFFER, 'nested/doc.pdf': TWO_PAGE_PDF_BUFFER }, succeedAll);

    expect((await readdir(outputDir)).sort()).toEqual(['Doc_watermarked.pdf', 'doc_watermarked_1.pdf']);
  });

  it('shows page progress on the status line', async () => {
    await run({ 'contract.pdf': TWO_PAGE_PDF_BUFFER }, async (options) => {
      options.onStatusChange?.('wm_0', {
        success: true,
        watermarkId: 'wm_0',
        status: 'processing',
        fileType: 'pdf',
        pages: { completed: 12, total: 50, failed: 0 },
      }, 0);
      return succeedAll(options, 50);
    });

    const frames = logUpdate.mock.calls.map(([frame]) => stripAnsi(String(frame)));
    expect(frames).toContainEqual(expect.stringContaining('contract.pdf (wm_0) processing 12/50 pages'));
    expect(frames[0]).toContain('Processing 0/1 file(s)...');
  });

  it('summarizes files and the watermarks used, one per image and per PDF page', async () => {
    await run(
      { 'contract.pdf': TWO_PAGE_PDF_BUFFER, 'id-front.png': MINIMAL_PNG_BUFFER },
      options => succeedAll(options, 50)
    );

    expect(logged()).toContain('✓ Completed 2 file(s)');
    expect(logged()).toContain('Successful: 2');
    expect(logged()).toContain('Watermarks used: 51 (50 PDF pages + 1 image)');
    expect(logged()).not.toContain('Failed:');
  });

  it('writes every success, lists every failure, and exits non-zero on a partial failure', async () => {
    await run(
      {
        'contract.pdf': TWO_PAGE_PDF_BUFFER,
        'annex.pdf': TWO_PAGE_PDF_BUFFER,
        'huge.pdf': TWO_PAGE_PDF_BUFFER,
        'id.png': MINIMAL_PNG_BUFFER,
      },
      async (options) => {
        const contract = resultFor(options.watermarks[0], 0, 50);
        const id = resultFor(options.watermarks[3], 3);
        await options.onComplete?.('wm_0', contract, 0);
        await options.onComplete?.('wm_3', id, 3);

        const quota = new QuotaExceededError('Trial quota exceeded', 12, 50);
        const tooComplex = new PayloadTooLargeError('Page 3: Page is too complex to watermark');
        options.onSubmitError?.(quota, 1);
        // Like the SDK, which reports the API's 'failed' status first
        options.onStatusChange?.('wm_2', { success: true, watermarkId: 'wm_2', status: 'failed', fileType: 'pdf' }, 2);
        options.onError?.('wm_2', tooComplex, 2);
        throw new PartialFailureError(
          [{ index: 1, error: quota }, { index: 2, watermarkId: 'wm_2', error: tooComplex }],
          [{ index: 0, result: contract }, { index: 3, result: id }]
        );
      }
    );

    expect((await readdir(outputDir)).sort()).toEqual(['contract_watermarked.pdf', 'id_watermarked.png']);

    expect(logged()).toContain('✗ 2 of 4 file(s) failed');
    expect(logged()).toContain('Successful: 2');
    expect(logged()).toContain('Failed: 2');
    expect(logged()).toContain('Watermarks used: 51 (50 PDF pages + 1 image)');

    // Named as on the command line, with the watermark ID once there is one
    expect(errored()).toContain(`✗ ${join(scratch.dir, 'annex.pdf')}: Quota exceeded: needs 50 watermarks, 12 remaining`);
    expect(errored()).toContain(`✗ ${join(scratch.dir, 'huge.pdf')} (wm_2): Page 3: Page is too complex to watermark`);
    // The API failed that job, so it will not complete
    expect(errored()).not.toContain('may still complete');
    expect(mockExit).toHaveBeenCalledWith(1);

    const lastFrame = stripAnsi(String(logUpdate.mock.calls.at(-1)![0]));
    expect(lastFrame).toContain('Processing 4/4 file(s)...');
    expect(lastFrame).toContain('annex.pdf Quota exceeded: needs 50 watermarks, 12 remaining');
  });

  // The SDK keeps an output whose write failed in onComplete on its failure;
  // it is billed, so the CLI writes it again under the next free name.
  it('writes an output again under the next free name when its first write fails', async () => {
    // A directory left at the output name makes the first write fail
    await mkdir(join(outputDir, 'contract_watermarked.pdf'), { recursive: true });

    await run(
      { 'contract.pdf': TWO_PAGE_PDF_BUFFER, 'id.png': MINIMAL_PNG_BUFFER },
      failWhereWriteFails
    );

    expect(await readFile(join(outputDir, 'contract_watermarked_1.pdf'))).toEqual(WATERMARKED_PDF);
    expect(await readFile(join(outputDir, 'id_watermarked.png'))).toEqual(WATERMARKED_PNG);

    expect(logged()).toContain('! Completed 2 file(s), 1 of them written under another name');
    expect(logged()).toContain('Successful: 2');
    expect(logged()).toContain('Watermarks used: 51 (50 PDF pages + 1 image)');
    expect(errored()).toContain(`! ${join(scratch.dir, 'contract.pdf')} (wm_0): EISDIR`);
    expect(errored()).toContain(
      `written to ${join(outputDir, 'contract_watermarked_1.pdf')} instead, ` +
      `so ${join(outputDir, 'contract_watermarked.pdf')} does not hold this run's output`
    );
    // A script must not read the usual name as this run's output
    expect(mockExit).toHaveBeenCalledWith(1);

    const lastFrame = stripAnsi(String(logUpdate.mock.calls.at(-1)![0]));
    expect(lastFrame).toContain(`contract.pdf done → ${join(outputDir, 'contract_watermarked_1.pdf')}`);
  });

  // log-update would hard-wrap at 80 columns and write cursor codes into a
  // pipe or CI log, splitting the output path a script reads.
  it('prints each finished file on one plain line when stdout is not a terminal', async () => {
    setStdoutIsTTY(undefined);
    const longName = `${'quarterly-board-minutes-'.repeat(4)}final.pdf`;
    await mkdir(join(outputDir, `${longName.slice(0, -4)}_watermarked.pdf`), { recursive: true });

    await run({ [longName]: TWO_PAGE_PDF_BUFFER, 'id.png': MINIMAL_PNG_BUFFER }, failWhereWriteFails);

    expect(logUpdate).not.toHaveBeenCalled();
    const lines = mockConsoleLog.mock.calls.map(args => stripAnsi(args.join(' ')));
    expect(lines[0]).toBe('Processing 2 file(s)...');
    // The failed first write, then the retry that succeeded, each once
    const pdfLines = lines.filter(line => line.includes(longName));
    expect(pdfLines).toHaveLength(2);
    expect(pdfLines[0]).toMatch(new RegExp(`^  ✗ ${join(scratch.dir, longName)} EISDIR`));
    expect(pdfLines[1]).toBe(
      `  ✓ ${join(scratch.dir, longName)} done → ${join(outputDir, `${longName.slice(0, -4)}_watermarked_1.pdf`)}`
    );
    expect(lines.filter(line => line.includes(`done → ${join(outputDir, 'id_watermarked.png')}`))).toHaveLength(1);
  });

  it('says that an accepted file which timed out may still complete and be billed', async () => {
    await run({ 'contract.pdf': TWO_PAGE_PDF_BUFFER }, async (options) => {
      options.onStatusChange?.('wm_0', { success: true, watermarkId: 'wm_0', status: 'processing', fileType: 'pdf' }, 0);
      const timeout = new TimeoutError('Timed out after 900000ms waiting for watermark wm_0', 900000);
      options.onError?.('wm_0', timeout, 0);
      throw new PartialFailureError([{ index: 0, watermarkId: 'wm_0', error: timeout }], []);
    });

    expect(errored()).toContain(`✗ ${join(scratch.dir, 'contract.pdf')} (wm_0): Timed out after 900000ms`);
    expect(errored()).toContain(
      'The API accepted it, and it may still complete and be billed: check GET /api/watermarks/wm_0 before running it again'
    );
    expect(logged()).toContain('Watermarks used: 0');
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it('says a file whose download failed after its job completed is billed, and until when to download it', async () => {
    // The job completes at 13:03, local time
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 0, 1, 13, 3));
    try {
      await run({ 'contract.pdf': TWO_PAGE_PDF_BUFFER }, async (options) => {
        options.onStatusChange?.('wm_0', { success: true, watermarkId: 'wm_0', status: 'completed', fileType: 'pdf' }, 0);
        options.onStatusChange?.('wm_0', { success: true, watermarkId: 'wm_0', status: 'downloading', fileType: 'pdf' }, 0);
        vi.setSystemTime(new Date(2026, 0, 1, 13, 4));
        const revoked = new SaferLayerError('Invalid API key', 401);
        options.onError?.('wm_0', revoked, 0);
        throw new PartialFailureError([{ index: 0, watermarkId: 'wm_0', error: revoked }], []);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(errored()).toContain(
      'It completed and is billed, but downloading it failed. Download it before 14:03, 1 hour after it completed, ' +
      'with GET /api/watermarks/wm_0/download and your X-Api-Key header'
    );
    expect(errored()).not.toContain('may still complete');
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it('says the key needs an Enterprise account on a 403 ENTERPRISE_ONLY', async () => {
    await run({ 'contract.pdf': TWO_PAGE_PDF_BUFFER }, async (options) => {
      const forbidden = new SaferLayerError('Enterprise only', 403, undefined, 'ENTERPRISE_ONLY');
      options.onSubmitError?.(forbidden, 0);
      throw new PartialFailureError([{ index: 0, error: forbidden }], []);
    });

    expect(errored()).toContain('contract.pdf: This API key needs an Enterprise account');
    expect(logged()).toContain('Watermarks used: 0');
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it('reports an error that is not a partial failure and exits non-zero', async () => {
    await run({ 'contract.pdf': TWO_PAGE_PDF_BUFFER }, async () => {
      throw new ValidationError('Watermark text cannot exceed 100 characters', 'text');
    });

    expect(errored()).toContain('Error: Watermark text cannot exceed 100 characters');
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it('fails before calling the API when a file does not exist', async () => {
    await command.parseAsync(
      [join(scratch.dir, 'missing.pdf'), '-t', 'x', '-o', outputDir, '--api-key', 'sk_test'],
      { from: 'user' }
    );

    expect(create).not.toHaveBeenCalled();
    expect(errored()).toMatch(/Error: ENOENT: no such file or directory/);
    expect(mockExit).toHaveBeenCalledWith(1);
  });
});
