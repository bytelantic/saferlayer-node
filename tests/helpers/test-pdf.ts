import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FIXTURES_DIR } from './test-image.js';

/**
 * Path to a valid two-page A4 PDF.
 */
export const TWO_PAGE_PDF_PATH = join(FIXTURES_DIR, 'two-pages.pdf');

/**
 * The two-page PDF's bytes.
 */
export const TWO_PAGE_PDF_BUFFER = readFileSync(TWO_PAGE_PDF_PATH);

/**
 * A scratch directory for files a test writes, removed by `cleanup()`.
 */
export async function createScratchDir(): Promise<{
  dir: string;
  write: (name: string, content: Buffer | string) => Promise<string>;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'saferlayer-test-'));
  return {
    dir,
    write: async (name, content) => {
      const path = join(dir, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
      return path;
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
