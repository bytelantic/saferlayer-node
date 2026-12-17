import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  sniffImageMimeType,
  isPdf,
  readHead,
  detectFileType,
  prepareFile,
  PDF_HEADER_WINDOW,
} from '../../src/files.js';
import { ID_SPAIN_PATH, MINIMAL_PNG_BUFFER } from '../helpers/test-image.js';
import { TWO_PAGE_PDF_BUFFER, TWO_PAGE_PDF_PATH, createScratchDir } from '../helpers/test-pdf.js';

/** A PDF whose header starts after `offset` bytes of leading junk. */
function pdfWithHeaderAt(offset: number): Buffer {
  return Buffer.concat([Buffer.alloc(offset, 0x20), TWO_PAGE_PDF_BUFFER]);
}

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

describe('isPdf', () => {
  it('recognizes a PDF header at the start', () => {
    expect(isPdf(TWO_PAGE_PDF_BUFFER)).toBe(true);
  });

  it('recognizes a PDF header that starts within the first 1024 bytes', () => {
    expect(isPdf(pdfWithHeaderAt(PDF_HEADER_WINDOW - '%PDF-'.length))).toBe(true);
  });

  it('ignores a PDF header that does not fit in the first 1024 bytes', () => {
    expect(isPdf(pdfWithHeaderAt(PDF_HEADER_WINDOW - '%PDF-'.length + 1))).toBe(false);
  });

  it('does not take an image for a PDF', () => {
    expect(isPdf(MINIMAL_PNG_BUFFER)).toBe(false);
    expect(isPdf(Buffer.alloc(0))).toBe(false);
  });

  // As the API does: it checks the image signatures before looking for %PDF-.
  it('takes an image whose first bytes also hold %PDF- for an image', () => {
    const pdfText = Buffer.from('copied from %PDF-1.7 source', 'latin1');
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x1d]), pdfText]);
    const png = Buffer.concat([MINIMAL_PNG_BUFFER.subarray(0, 8), pdfText]);
    const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), pdfText]);
    const webp = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), pdfText]);

    for (const image of [jpeg, png, gif, webp]) {
      expect(image.subarray(0, PDF_HEADER_WINDOW).includes('%PDF-')).toBe(true);
      expect(isPdf(image)).toBe(false);
    }
  });
});

describe('readHead and detectFileType', () => {
  let scratch: Awaited<ReturnType<typeof createScratchDir>>;

  beforeAll(async () => {
    scratch = await createScratchDir();
  });

  afterAll(async () => {
    await scratch.cleanup();
  });

  it('reads only the first 1024 bytes of a path, a Buffer and a Blob', async () => {
    const big = pdfWithHeaderAt(5000);
    const path = await scratch.write('big.bin', big);

    for (const file of [path, big, new Blob([big])]) {
      const head = await readHead(file);
      expect(head).toEqual(big.subarray(0, PDF_HEADER_WINDOW));
    }
  });

  it('reads a file shorter than 1024 bytes whole', async () => {
    const path = await scratch.write('tiny.png', MINIMAL_PNG_BUFFER);
    expect(await readHead(path)).toEqual(MINIMAL_PNG_BUFFER);
  });

  it('detects PDFs by content, whatever the name says', async () => {
    const pdfNamedAsImage = await scratch.write('scan.jpg', TWO_PAGE_PDF_BUFFER);
    const imageNamedAsPdf = await scratch.write('photo.pdf', MINIMAL_PNG_BUFFER);

    expect(await detectFileType(pdfNamedAsImage)).toBe('pdf');
    expect(await detectFileType(imageNamedAsPdf)).toBe('image');
    expect(await detectFileType(TWO_PAGE_PDF_PATH)).toBe('pdf');
    expect(await detectFileType(ID_SPAIN_PATH)).toBe('image');
    expect(await detectFileType(new Blob([TWO_PAGE_PDF_BUFFER]))).toBe('pdf');
  });

  it('fails on a path that does not exist', async () => {
    await expect(readHead(`${scratch.dir}/missing.pdf`)).rejects.toThrow(/ENOENT/);
  });
});

describe('prepareFile as an image', () => {
  it('converts a Buffer to a Blob and sniffs its MIME type from magic bytes', async () => {
    const { blob, filename } = await prepareFile(MINIMAL_PNG_BUFFER, 'image');

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('image/png');
    // No path is available for a Buffer input, so the filename stays generic.
    expect(filename).toBe('image');
  });

  it('still uploads a Buffer whose bytes match no known signature (no client-side rejection)', async () => {
    const buffer = Buffer.from('raw image bytes');
    const { blob, filename } = await prepareFile(buffer, 'image');

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('');
    expect(await blob.text()).toBe('raw image bytes');
    expect(filename).toBe('image');
  });

  it('passes a caller-supplied Blob through unchanged, preserving its type', async () => {
    const original = new Blob(['blob data'], { type: 'image/custom' });
    const { blob, filename } = await prepareFile(original, 'image');

    expect(blob).toBe(original);
    expect(blob.type).toBe('image/custom');
    expect(filename).toBe('image');
  });

  it('preserves a caller-supplied File\'s own name instead of overwriting it', async () => {
    const file = new File(['blob data'], 'passport-scan.png', { type: 'image/png' });
    const { blob, filename } = await prepareFile(file, 'image');

    expect(blob).toBe(file);
    expect(filename).toBe('passport-scan.png');
  });

  it('reads a file from a path, derives the basename, and sniffs its MIME type', async () => {
    const { blob, filename } = await prepareFile(ID_SPAIN_PATH, 'image');

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('image/png');
    expect(filename).toBe('id-spain.png');
  });
});

describe('prepareFile as a PDF', () => {
  let scratch: Awaited<ReturnType<typeof createScratchDir>>;

  beforeAll(async () => {
    scratch = await createScratchDir();
  });

  afterAll(async () => {
    await scratch.cleanup();
  });

  it('names a Buffer document.pdf and types it application/pdf', async () => {
    const { blob, filename } = await prepareFile(TWO_PAGE_PDF_BUFFER, 'pdf');

    expect(filename).toBe('document.pdf');
    expect(blob.type).toBe('application/pdf');
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(TWO_PAGE_PDF_BUFFER);
  });

  it('keeps the basename of a path ending in .pdf', async () => {
    const { blob, filename } = await prepareFile(TWO_PAGE_PDF_PATH, 'pdf');

    expect(filename).toBe('two-pages.pdf');
    expect(blob.type).toBe('application/pdf');
  });

  it('adds .pdf to a path that lacks it, since PDFs are recognized by content', async () => {
    const path = await scratch.write('contract-scan', TWO_PAGE_PDF_BUFFER);
    const { filename } = await prepareFile(path, 'pdf');

    expect(filename).toBe('contract-scan.pdf');
  });

  it('lowercases an upper-case .PDF extension', async () => {
    const path = await scratch.write('CONTRACT.PDF', TWO_PAGE_PDF_BUFFER);
    const { filename } = await prepareFile(path, 'pdf');

    expect(filename).toBe('CONTRACT.pdf');
  });

  it('retypes a Blob as application/pdf and names it document.pdf', async () => {
    const { blob, filename } = await prepareFile(new Blob([TWO_PAGE_PDF_BUFFER]), 'pdf');

    expect(blob.type).toBe('application/pdf');
    expect(filename).toBe('document.pdf');
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(TWO_PAGE_PDF_BUFFER);
  });

  it('passes an application/pdf File through, keeping its name', async () => {
    const file = new File([TWO_PAGE_PDF_BUFFER], 'nda.pdf', { type: 'application/pdf' });
    const { blob, filename } = await prepareFile(file, 'pdf');

    expect(blob).toBe(file);
    expect(filename).toBe('nda.pdf');
  });

  it('gives a File without a .pdf name the extension', async () => {
    const file = new File([TWO_PAGE_PDF_BUFFER], 'nda', { type: '' });
    const { blob, filename } = await prepareFile(file, 'pdf');

    expect(blob.type).toBe('application/pdf');
    expect(filename).toBe('nda.pdf');
  });
});
