/**
 * Example: Watermarking PDFs
 *
 * Watermark a PDF and an image in one batch, following the PDF's page
 * progress, and keep whatever finished even if something failed.
 *
 * Run with:
 *   SAFERLAYER_API_KEY=sk_... npx tsx examples/pdf.ts
 */
import { writeFile } from 'node:fs/promises';
import SaferLayer, {
  PartialFailureError,
  type PdfWatermarkResult,
  type WatermarkResult,
} from '../src/index.js';

async function save(result: WatermarkResult | PdfWatermarkResult): Promise<void> {
  if (result.fileType === 'pdf') {
    await writeFile(`${result.watermarkId}.pdf`, result.pdf);
    console.log(`Saved ${result.watermarkId}.pdf (${result.metadata.pageCount} pages)`);
  } else {
    await writeFile(`${result.watermarkId}.png`, result.image);
    console.log(`Saved ${result.watermarkId}.png`);
  }
}

async function main() {
  const client = new SaferLayer();
  const text = 'Submitted by Jane Doe for ACME Realty only';

  try {
    const results = await client.watermarks.create({
      watermarks: [
        { pdf: './contract.pdf', text }, // Replace with your PDF path
        { image: './id-front.jpg', text }, // Replace with your image path
      ],
      onStatusChange: (id, status, index) => {
        const pages = status.pages
          ? ` ${status.pages.completed}/${status.pages.total} pages`
          : '';
        console.log(`  [${index}] ${id}: ${status.status}${pages}`);
      },
    });

    for (const result of results) {
      await save(result);
    }
  } catch (error) {
    if (!(error instanceof PartialFailureError)) {
      throw error;
    }

    // The inputs that finished are already billed: keep them.
    for (const { result } of error.results) {
      await save(result);
    }
    for (const failure of error.failures) {
      console.error(`Input ${failure.index} failed: ${failure.error.message}`);
    }
    process.exitCode = 1;
  }
}

main().catch(console.error);
