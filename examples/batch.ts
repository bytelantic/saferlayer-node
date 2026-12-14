/**
 * Example: Batch processing
 * 
 * Watermark multiple images with progress tracking.
 * 
 * Run with:
 *   SAFERLAYER_API_KEY=sk_... npx tsx examples/batch.ts
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import SaferLayer, { PartialFailureError, type WatermarkResult } from '../src/index.js';

async function main() {
  const client = new SaferLayer();

  // Ensure output directory exists
  await mkdir('./output', { recursive: true });

  console.log('Watermarking multiple images...\n');

  // When some inputs fail, create() rejects, but the ones that finished
  // (and were billed) are in the error: save those too.
  let results: WatermarkResult[];
  try {
    results = await client.watermarks.create({
      watermarks: [
        { image: './id-front.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
        { image: './id-back.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
        { image: './proof-of-address.jpg', text: 'Submitted by Jane Doe for ACME Realty' },
      ],
      onStatusChange: (id, status, index) => {
        console.log(`  [${index}] ${id}: ${status.status}`);
      },
      onComplete: (id, result, index) => {
        console.log(`  [${index}] ${id}: ✓ Completed in ${result.metadata.processingTime}ms`);
      },
      onError: (id, error, index) => {
        console.log(`  [${index}] ${id}: ✗ Failed: ${error.message}`);
      },
      onSubmitError: (error, index) => {
        console.log(`  [${index}] ✗ Not accepted: ${error.message}`);
      },
    });
  } catch (error) {
    if (!(error instanceof PartialFailureError)) {
      throw error;
    }
    console.log(`\n${error.failures.length} image(s) failed`);
    results = error.results.map(r => r.result as WatermarkResult);
  }

  // Save every finished result
  for (const result of results) {
    await writeFile(join('./output', `${result.watermarkId}.png`), result.image);
  }

  console.log(`\nSaved ${results.length} watermarked images to ./output`);
}

main().catch(console.error);
