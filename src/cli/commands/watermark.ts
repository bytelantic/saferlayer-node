import { Command } from 'commander';
import { constants } from 'node:fs';
import { writeFile, mkdir, access } from 'node:fs/promises';
import { resolve, basename, extname, join } from 'node:path';
import logUpdate from 'log-update';
import pLimit from 'p-limit';
import pc from 'picocolors';
import { SaferLayerClient } from '../../client.js';
import { detectFileType } from '../../files.js';
import { PartialFailureError } from '../../errors/index.js';
import type { BatchFailure } from '../../errors/index.js';
import type {
  FilterName,
  PdfWatermarkInput,
  PdfWatermarkResult,
  WatermarkFileType,
  WatermarkInput,
  WatermarkJobStatus,
  WatermarkPageProgress,
  WatermarkResult,
} from '../../types/index.js';
import {
  getApiKey,
  formatDuration,
  formatBytes,
  formatWatermarkUsage,
  describeFailure,
} from '../utils.js';

interface FileStatus {
  /** The file's absolute path */
  file: string;
  /** The file as named on the command line, to show to the user */
  label: string;
  status: WatermarkJobStatus | 'pending';
  watermarkId?: string;
  pages?: WatermarkPageProgress;
  error?: string;
  outputPath?: string;
}

/** How many input files are opened at once to detect their type. */
const MAX_OPEN_FILES = 20;

/** Extension of the watermarked output: the API returns PNGs for images. */
const OUTPUT_EXTENSIONS: Record<WatermarkFileType, string> = {
  image: '.png',
  pdf: '.pdf',
};

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick the output path for a file: `{name}_watermarked{ext}`, or, when an
 * earlier file of this run already took that name, the first
 * `{name}_watermarked_N{ext}` that is free on disk. Paths are claimed
 * before awaiting the disk check, so files finishing at the same moment
 * never pick the same name. Claims ignore case, since on the default
 * filesystems of macOS and Windows `Doc` and `doc` name the same file.
 */
async function claimOutputPath(
  outputDir: string,
  baseName: string,
  ext: string,
  claimed: Set<string>
): Promise<string> {
  const preferred = join(outputDir, `${baseName}_watermarked${ext}`);
  if (!claimed.has(preferred.toLowerCase())) {
    claimed.add(preferred.toLowerCase());
    return preferred;
  }

  for (let counter = 1; ; counter++) {
    const candidate = join(outputDir, `${baseName}_watermarked_${counter}${ext}`);
    if (claimed.has(candidate.toLowerCase())) {
      continue;
    }
    claimed.add(candidate.toLowerCase());
    if (!(await exists(candidate))) {
      return candidate;
    }
  }
}

function pagesPart(pages: WatermarkPageProgress | undefined): string {
  return pages ? ` ${pages.completed}/${pages.total} pages` : '';
}

/**
 * Render all file statuses as multi-line output
 */
function renderStatus(statuses: FileStatus[], total: number): string {
  const lines = statuses.map((s) => {
    const fileName = s.label;
    const idPart = s.watermarkId ? pc.dim(` (${s.watermarkId})`) : '';

    switch (s.status) {
      case 'pending':
        return `  ${pc.dim('○')} ${fileName}${idPart} ${pc.dim('pending')}`;
      case 'queued':
        return `  ${pc.blue('○')} ${fileName}${idPart} ${pc.blue('queued')}`;
      case 'processing':
        return `  ${pc.yellow('◐')} ${fileName}${idPart} ${pc.yellow(`processing${pagesPart(s.pages)}`)}`;
      case 'downloading':
        return `  ${pc.cyan('◐')} ${fileName}${idPart} ${pc.cyan('downloading')}`;
      case 'completed':
        return `  ${pc.green('✓')} ${fileName}${idPart} ${pc.green('done')} ${pc.dim('→')} ${s.outputPath}`;
      case 'failed':
        return `  ${pc.red('✗')} ${fileName}${idPart} ${pc.red(s.error ?? 'failed')}`;
    }
  });

  const completed = statuses.filter(s => s.status === 'completed').length;
  const failed = statuses.filter(s => s.status === 'failed').length;
  const header = pc.dim(`Processing ${completed + failed}/${total} file(s)...\n`);

  return header + lines.join('\n');
}

function outputBytes(result: WatermarkResult | PdfWatermarkResult): Buffer {
  return result.fileType === 'pdf' ? result.pdf : result.image;
}

export const watermarkCommand = new Command('watermark')
  .description('Watermark one or more files (images or PDFs)')
  .requiredOption('-t, --text <text>', 'Watermark text')
  .option('-o, --output <directory>', 'Output directory (default: current directory)')
  .option('--skip-filters <filters>', 'Comma-separated filters to skip (isoline, bulge)')
  .option('--api-key <key>', 'API key (or set SAFERLAYER_API_KEY env var)')
  .option('--api-url <url>', 'API URL (or set SAFERLAYER_API_URL env var)')
  .argument('<files...>', 'Image or PDF files (PDFs are detected by content)')
  .action(async (files: string[], options) => {
    try {
      const apiKey = getApiKey(options.apiKey);
      if (!apiKey) {
        console.error(pc.red('Error: API key is required. Set SAFERLAYER_API_KEY or use --api-key'));
        process.exit(1);
      }

      const client = new SaferLayerClient({
        apiKey,
        apiUrl: options.apiUrl,
      });

      const outputDir = options.output ? resolve(options.output) : process.cwd();
      if (options.output) {
        await mkdir(outputDir, { recursive: true });
      }
      // Outputs are written only once processed, and billed: an output
      // directory that cannot be written would lose every one of them.
      await access(outputDir, constants.W_OK);

      const skipFilters = options.skipFilters
        ? options.skipFilters.split(',').map((f: string) => f.trim()) as FilterName[]
        : undefined;

      // PDFs are told apart by content, so a scan named .jpg or a file
      // without an extension still goes to the right endpoint.
      const paths = files.map(file => resolve(file));
      const openFile = pLimit(MAX_OPEN_FILES);
      const fileTypes = await Promise.all(
        paths.map(path => openFile(() => detectFileType(path)))
      );

      // Initialize status for each file
      const fileStatuses: FileStatus[] = paths.map((file, index) => ({
        file,
        label: files[index],
        status: 'pending',
      }));

      // Build inputs
      const inputs: Array<WatermarkInput | PdfWatermarkInput> = paths.map((file, index) =>
        fileTypes[index] === 'pdf'
          ? { pdf: file, text: options.text, skipFilters }
          : { image: file, text: options.text, skipFilters }
      );

      const render = () => logUpdate(renderStatus(fileStatuses, files.length));
      const markFailed = (index: number, error: Error) => {
        fileStatuses[index].status = 'failed';
        fileStatuses[index].error = describeFailure(error);
        render();
      };

      // Track claimed output filenames to avoid collisions
      const claimedPaths = new Set<string>();

      // Write a file's output under its next free output name
      const writeOutput = async (index: number, result: WatermarkResult | PdfWatermarkResult) => {
        const originalFile = fileStatuses[index].file;
        const baseName = basename(originalFile, extname(originalFile));
        const outputPath = await claimOutputPath(
          outputDir,
          baseName,
          OUTPUT_EXTENSIONS[result.fileType],
          claimedPaths
        );

        await writeFile(outputPath, outputBytes(result));
        fileStatuses[index].status = 'completed';
        fileStatuses[index].outputPath = outputPath;
        render();
      };

      const startTime = Date.now();

      // Initial render
      render();

      let results: Array<WatermarkResult | PdfWatermarkResult>;
      const failures: BatchFailure[] = [];
      // Outputs whose write failed in onComplete but succeeded on the retry
      const rewritten: BatchFailure[] = [];
      // Why the retry failed, for billed outputs that could not be written
      const rewriteErrors = new Map<number, Error>();
      try {
        results = await client.watermarks.create({
          watermarks: inputs,
          onStatusChange: (id, status, index) => {
            const entry = fileStatuses[index];
            entry.watermarkId = id;
            if (status.pages) {
              entry.pages = status.pages;
            }
            // 'completed' is followed at once by 'downloading'; a line
            // turns 'done' only once its output is written (onComplete).
            if (status.status !== 'completed') {
              entry.status = status.status;
            }
            render();
          },
          onComplete: (_id, result, index) => writeOutput(index, result),
          onError: (_id, error, index) => markFailed(index, error),
          onSubmitError: (error, index) => markFailed(index, error),
        });
      } catch (error) {
        if (!(error instanceof PartialFailureError)) {
          throw error;
        }
        // Every file that succeeded was already written by onComplete.
        results = error.results.map(r => r.result);
        for (const failure of error.failures) {
          // The output was downloaded, and billed, but writing it failed:
          // try once more, under the next free name, before giving it up.
          if (failure.result !== undefined) {
            try {
              await writeOutput(failure.index, failure.result);
              results.push(failure.result);
              rewritten.push(failure);
              continue;
            } catch (writeError) {
              rewriteErrors.set(
                failure.index,
                writeError instanceof Error ? writeError : new Error(String(writeError))
              );
            }
          }
          failures.push(failure);
          fileStatuses[failure.index].status = 'failed';
          fileStatuses[failure.index].error = describeFailure(failure.error);
        }
      }

      const totalTime = Date.now() - startTime;

      // Final render and persist
      render();
      logUpdate.done();

      console.log();
      if (failures.length === 0) {
        console.log(pc.green(`✓ Completed ${results.length} file(s)`));
      } else {
        console.log(pc.red(`✗ ${failures.length} of ${files.length} file(s) failed`));
      }
      console.log();
      console.log(pc.dim('  Successful:'), pc.green(results.length.toString()));
      if (failures.length > 0) {
        console.log(pc.dim('  Failed:'), pc.red(failures.length.toString()));
      }
      // Outputs that were billed but could not be written were used too
      const unwritten = failures.flatMap(f => (f.result === undefined ? [] : [f.result]));
      console.log(pc.dim('  Watermarks used:'), formatWatermarkUsage([...results, ...unwritten]));
      console.log(pc.dim('  Total time:'), formatDuration(totalTime));

      const totalBytes = results.reduce((sum, r) => sum + outputBytes(r).length, 0);
      console.log(pc.dim('  Total size:'), formatBytes(totalBytes));

      if (rewritten.length > 0) {
        console.error();
        for (const failure of rewritten) {
          const { label, outputPath } = fileStatuses[failure.index];
          console.error(pc.yellow(
            `  ! ${label} (${failure.watermarkId}): ${describeFailure(failure.error)}; written to ${outputPath} instead`
          ));
        }
      }

      if (failures.length > 0) {
        console.error();
        for (const failure of failures) {
          const { label } = fileStatuses[failure.index];
          const id = failure.watermarkId ? ` (${failure.watermarkId})` : '';
          console.error(pc.red(`  ✗ ${label}${id}: ${describeFailure(failure.error)}`));
          const rewriteError = rewriteErrors.get(failure.index);
          if (rewriteError !== undefined) {
            console.error(pc.red(
              `    Its output is billed, and writing it again failed too (${rewriteError.message}). ` +
              `Download it within 1 hour with GET /api/watermarks/${failure.watermarkId}/download`
            ));
          }
        }
        process.exit(1);
      }

    } catch (error) {
      logUpdate.done();

      if (error instanceof Error) {
        console.error(pc.red(`\nError: ${error.message}`));
      }

      process.exit(1);
    }
  });
