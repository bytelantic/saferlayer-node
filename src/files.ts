import { open, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { WatermarkFileType } from './types/index.js';

/** A file input: a path (Node.js only), a Buffer, or a Blob/File. */
export type FileInput = Buffer | Blob | string;

/**
 * How far into a file its `%PDF-` header may start. PDF readers accept the
 * header anywhere in the first 1024 bytes, so sniffing does too.
 */
export const PDF_HEADER_WINDOW = 1024;

const PDF_MIME_TYPE = 'application/pdf';

/**
 * Known image magic byte signatures, used to give uploads a real
 * Content-Type instead of application/octet-stream.
 */
const MIME_SIGNATURES: Array<{ mime: string; matches: (buf: Buffer) => boolean }> = [
  {
    mime: 'image/jpeg',
    matches: buf => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  },
  {
    mime: 'image/png',
    matches: buf => buf.length >= 8 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a,
  },
  {
    mime: 'image/gif',
    matches: buf => buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8',
  },
  {
    mime: 'image/webp',
    matches: buf => buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP',
  },
];

/**
 * Sniff an image buffer's magic bytes to determine its MIME type.
 * Returns undefined when the bytes match none of the known signatures -
 * callers should still send the request and let the server decide.
 */
export function sniffImageMimeType(buffer: Buffer): string | undefined {
  return MIME_SIGNATURES.find(signature => signature.matches(buffer))?.mime;
}

/**
 * Whether the start of a file holds a `%PDF-` header. A file that starts
 * with an image signature is an image even then (a JPEG whose metadata
 * holds the text `%PDF-`, say), since the API checks those signatures first.
 */
export function isPdf(head: Buffer): boolean {
  return sniffImageMimeType(head) === undefined &&
    head.subarray(0, PDF_HEADER_WINDOW).includes('%PDF-');
}

/**
 * Read the first `PDF_HEADER_WINDOW` bytes of a file input: enough to tell
 * a PDF from an image without loading the whole file.
 */
export async function readHead(file: FileInput): Promise<Buffer> {
  if (typeof file === 'string') {
    const handle = await open(file, 'r');
    try {
      const head = Buffer.alloc(PDF_HEADER_WINDOW);
      const { bytesRead } = await handle.read(head, 0, PDF_HEADER_WINDOW, 0);
      return head.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  if (Buffer.isBuffer(file)) {
    return file.subarray(0, PDF_HEADER_WINDOW);
  }

  return Buffer.from(await file.slice(0, PDF_HEADER_WINDOW).arrayBuffer());
}

/**
 * Tell a PDF from an image by its content, never by its name.
 */
export async function detectFileType(file: FileInput): Promise<WatermarkFileType> {
  return isPdf(await readHead(file)) ? 'pdf' : 'image';
}

/** A file input ready to append to a multipart upload. */
export interface PreparedFile {
  blob: Blob;
  filename: string;
}

/**
 * Prepare a file input for multipart upload as an image or a PDF.
 *
 * File paths are read from disk and named by their basename. Images get
 * their MIME type sniffed from their magic bytes so the upload is
 * self-describing in logs and network traces; a Blob or File the caller
 * built is passed through unchanged, preserving whatever type/name they set.
 *
 * PDFs are always typed `application/pdf` and named `*.pdf`, as the API
 * requires: `document.pdf` when there is no name to keep, and a `.pdf`
 * extension added or lowercased otherwise, since PDFs are recognized by
 * content and a path need not end in `.pdf`.
 */
export async function prepareFile(
  file: FileInput,
  fileType: WatermarkFileType
): Promise<PreparedFile> {
  if (typeof file === 'string') {
    const buffer = await readFile(file);
    const name = basename(file);
    return {
      blob: bufferToBlob(buffer, fileType),
      filename: fileType === 'pdf' ? pdfFilename(name) : name,
    };
  }

  if (Buffer.isBuffer(file)) {
    return {
      blob: bufferToBlob(file, fileType),
      filename: fileType === 'pdf' ? 'document.pdf' : 'image',
    };
  }

  // A Blob, or a File (which extends Blob and has a name)
  const suppliedName = (file as Blob & { name?: unknown }).name;
  const name = typeof suppliedName === 'string' && suppliedName !== '' ? suppliedName : undefined;

  if (fileType === 'image') {
    return { blob: file, filename: name ?? 'image' };
  }

  return {
    blob: file.type === PDF_MIME_TYPE ? file : new Blob([file], { type: PDF_MIME_TYPE }),
    filename: name === undefined ? 'document.pdf' : pdfFilename(name),
  };
}

function bufferToBlob(buffer: Buffer, fileType: WatermarkFileType): Blob {
  const type = fileType === 'pdf' ? PDF_MIME_TYPE : sniffImageMimeType(buffer);
  return new Blob([buffer], type ? { type } : undefined);
}

function pdfFilename(name: string): string {
  return /\.pdf$/i.test(name) ? `${name.slice(0, -'.pdf'.length)}.pdf` : `${name}.pdf`;
}
