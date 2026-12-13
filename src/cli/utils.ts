import { QuotaExceededError, SaferLayerError } from '../errors/index.js';
import type { PdfWatermarkResult, WatermarkResult } from '../types/index.js';

/**
 * Get API key from options or environment variable.
 */
export function getApiKey(optionKey?: string): string | undefined {
  return optionKey ?? process.env.SAFERLAYER_API_KEY;
}

/**
 * Format duration in milliseconds to human-readable string.
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = ((ms % 60_000) / 1000).toFixed(1);
  return `${minutes}m ${seconds}s`;
}

/**
 * Format bytes to human-readable string.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(2)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Format a count with its noun, pluralized: `1 image`, `50 PDF pages`.
 */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Summarize the watermarks a batch used, from its successful results: one
 * per image and one per PDF page, e.g. `51 (50 PDF pages + 1 image)`.
 */
export function formatWatermarkUsage(
  results: ReadonlyArray<WatermarkResult | PdfWatermarkResult>
): string {
  let pdfPages = 0;
  let images = 0;
  for (const result of results) {
    if (result.fileType === 'pdf') {
      pdfPages += result.metadata.pageCount;
    } else {
      images += 1;
    }
  }

  const parts: string[] = [];
  if (pdfPages > 0) {
    parts.push(plural(pdfPages, 'PDF page'));
  }
  if (images > 0) {
    parts.push(plural(images, 'image'));
  }

  const total = pdfPages + images;
  return parts.length === 0 ? '0' : `${total} (${parts.join(' + ')})`;
}

/**
 * Explain why a file failed, in terms a CLI user can act on.
 */
export function describeFailure(error: Error): string {
  if (error instanceof QuotaExceededError) {
    return `Quota exceeded: needs ${plural(error.required, 'watermark')}, ${error.trialQuota} remaining`;
  }
  if (error instanceof SaferLayerError && error.status === 403 && error.code === 'ENTERPRISE_ONLY') {
    return 'This API key needs an Enterprise account';
  }
  // Everything else, a 413 included, carries a message that names the problem or the limit.
  return error.message;
}
