import { Command } from 'commander';
import { constants } from 'node:fs';
import { open, unlink, mkdir, access } from 'node:fs/promises';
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
  /** The last status the API reported for the file's job, not the SDK's own 'downloading' */
  apiStatus?: WatermarkJobStatus;
  watermarkId?: string;
  pages?: WatermarkPageProgress;
  error?: string;
  outputPath?: string;
  /** The output name first tried; outputPath differs when that write failed */
  firstOutputPath?: string;
  /** When the job was first seen completed, within one poll of the API's own time */
  completedAt?: number;
}

/** How many input files are opened at once to detect their type. */
const MAX_OPEN_FILES = 20;

/** How long the API keeps a completed job's output. */
const OUTPUT_RETENTION_MS = 60 * 60 * 1000;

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
 * Render one file's status line
 */
function renderLine(s: FileStatus): string {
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
}

/**
 * Render all file statuses as multi-line output
 */
function renderStatus(statuses: FileStatus[], total: number): string {
  const lines = statuses.map(renderLine);

  const completed = statuses.filter(s => s.status === 'completed').length;
  const failed = statuses.filter(s => s.status === 'failed').length;
  const header = pc.dim(`Processing ${completed + failed}/${total} file(s)...\n`);

  return header + lines.join('\n');
}

function outputBytes(result: WatermarkResult | PdfWatermarkResult): Buffer {
  return result.fileType === 'pdf' ? result.pdf : result.image;
}

/**
 * Write a file, and remove it again if the write fails once it is open, so
 * that no partial output is left under an output name. A file that could not
 * be opened is left as it was.
 */
async function writeWhole(path: string, data: Buffer): Promise<void> {
  const handle = await open(path, 'w');
  try {
    await handle.writeFile(data);
    await handle.close();
  } catch (error) {
    await handle.close(); // does nothing if it was already closed
    await unlink(path);
    throw error;
  }
}

/** A local time as HH:MM. */
function clockTime(time: number): string {
  return new Date(time).toTimeString().slice(0, 5);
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

      // log-update redraws the block in place with cursor codes and hard-wraps
      // it at the terminal's width, 80 columns when there is no terminal. In a
      // pipe, a file or a CI log that garbles the output and splits long
      // paths, so there each file's line is printed when it finishes, and
      // again if that changes (a failed write that is retried).
      const live = process.stdout.isTTY === true;
      const printed = new Map<number, FileStatus['status']>();
      const render = () => {
        if (live) {
          logUpdate(renderStatus(fileStatuses, files.length));
          return;
        }
        fileStatuses.forEach((s, index) => {
          if ((s.status === 'completed' || s.status === 'failed') && printed.get(index) !== s.status) {
            printed.set(index, s.status);
            console.log(renderLine(s));
          }
        });
      };
      const markFailed = (index: number, error: Error) => {
        fileStatuses[index].status = 'failed';
        fileStatuses[index].error = describeFailure(error);
        render();
      };

      // Track claimed output filenames to avoid collisions
      const claimedPaths = new Set<string>();

      // Write a file's output under its next free output name
      const writeOutput = async (index: number, result: WatermarkResult | PdfWatermarkResult) => {
        const entry = fileStatuses[index];
        const baseName = basename(entry.file, extname(entry.file));
        const outputPath = await claimOutputPath(
          outputDir,
          baseName,
          OUTPUT_EXTENSIONS[result.fileType],
          claimedPaths
        );
        entry.firstOutputPath ??= outputPath;

        await writeWhole(outputPath, outputBytes(result));
        entry.status = 'completed';
        entry.outputPath = outputPath;
        render();
      };

      const startTime = Date.now();

      // Initial render
      if (!live) {
        console.log(pc.dim(`Processing ${files.length} file(s)...`));
      }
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
            if (status.status !== 'downloading') {
              entry.apiStatus = status.status;
            }
            if (status.status === 'completed') {
              entry.completedAt ??= Date.now();
            }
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
      if (failures.length > 0) {
        console.log(pc.red(`✗ ${failures.length} of ${files.length} file(s) failed`));
      } else if (rewritten.length > 0) {
        console.log(pc.yellow(
          `! Completed ${results.length} file(s), ${rewritten.length} of them written under another name`
        ));
      } else {
        console.log(pc.green(`✓ Completed ${results.length} file(s)`));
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
          const { label, outputPath, firstOutputPath } = fileStatuses[failure.index];
          console.error(pc.yellow(
            `  ! ${label} (${failure.watermarkId}): ${describeFailure(failure.error)}; ` +
            `written to ${outputPath} instead, so ${firstOutputPath} does not hold this run's output`
          ));
        }
      }

      if (failures.length > 0) {
        console.error();
        for (const failure of failures) {
          const { label, apiStatus, completedAt } = fileStatuses[failure.index];
          const id = failure.watermarkId ? ` (${failure.watermarkId})` : '';
          console.error(pc.red(`  ✗ ${label}${id}: ${describeFailure(failure.error)}`));
          const rewriteError = rewriteErrors.get(failure.index);
          // The SDK reports 'completed' before it downloads, so a job with
          // an output, or whose download failed, has completedAt set.
          const downloadHint = () =>
            `Download it before ${clockTime(completedAt! + OUTPUT_RETENTION_MS)}, 1 hour after it completed, ` +
            `with GET /api/watermarks/${failure.watermarkId}/download and your X-Api-Key header`;
          if (rewriteError !== undefined) {
            console.error(pc.red(
              `    Its output is billed, and writing it again failed too (${rewriteError.message}). ${downloadHint()}`
            ));
          } else if (failure.watermarkId !== undefined && failure.result === undefined && completedAt !== undefined) {
            // The job completed, and is billed, but its download failed.
            console.error(pc.red(`    It completed and is billed, but downloading it failed. ${downloadHint()}`));
          } else if (failure.watermarkId !== undefined && failure.result === undefined && apiStatus !== 'failed') {
            // Accepted, not failed by the API and not seen completed: a
            // timeout or an error while polling. The job may still complete.
            console.error(pc.red(
              `    The API accepted it, and it may still complete and be billed: check ` +
              `GET /api/watermarks/${failure.watermarkId} before running it again`
            ));
          }
        }
      }

      // A file written under another name did not fail, but a script that
      // reads the usual name must not take what is there for this run's output.
      if (failures.length > 0 || rewritten.length > 0) {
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
