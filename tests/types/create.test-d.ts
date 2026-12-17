/**
 * Type-level tests for the public API. Nothing here runs: `npm run
 * typecheck` compiles this file, and every expectTypeOf below fails the
 * compilation when a type drifts. The calls sit inside functions so they
 * are type-checked without executing.
 */
import { describe, it, expectTypeOf } from 'vitest';
import SaferLayer, {
  type PdfWatermarkInput,
  type PdfWatermarkResult,
  type ResultFor,
  type WatermarkInput,
  type WatermarkOptions,
  type WatermarkResult,
  type WatermarkStatus,
  type WatermarkPageProgress,
  type BatchSuccess,
  PartialFailureError,
} from '../../src/index.js';

declare const client: SaferLayer;
declare const buffer: Buffer;

describe('watermarks.create() result types', () => {
  it('types an image-only batch as WatermarkResult[], as before PDFs existed', async () => {
    const results = await client.watermarks.create({
      watermarks: [
        { image: './id-front.jpg', text: 'For ACME Realty only' },
        { image: buffer, text: 'For ACME Realty only', skipFilters: ['isoline'] },
      ],
    });

    expectTypeOf(results).toEqualTypeOf<WatermarkResult[]>();
    expectTypeOf(results[0].image).toEqualTypeOf<Buffer>();
    expectTypeOf(results[0].fileType).toEqualTypeOf<'image'>();
  });

  it('keeps existing call sites typed: WatermarkInput[] variables and WatermarkOptions objects', async () => {
    const inputs: WatermarkInput[] = [{ image: buffer, text: 'For ACME Realty only' }];
    expectTypeOf(await client.watermarks.create({ watermarks: inputs })).toEqualTypeOf<WatermarkResult[]>();

    const options: WatermarkOptions = {
      watermarks: inputs,
      onComplete: (_id, result, _index) => {
        expectTypeOf(result).toEqualTypeOf<WatermarkResult>();
        expectTypeOf(result.image).toEqualTypeOf<Buffer>();
      },
    };
    expectTypeOf(await client.watermarks.create(options)).toEqualTypeOf<WatermarkResult[]>();

    // A callback annotated with the pre-1.2 result type still fits.
    await client.watermarks.create({
      watermarks: inputs,
      onComplete: (_id: string, result: WatermarkResult) => {
        expectTypeOf(result.image).toEqualTypeOf<Buffer>();
      },
    });
  });

  it('types a PDF-only batch as PdfWatermarkResult[]', async () => {
    const results = await client.watermarks.create({
      watermarks: [{ pdf: './contract.pdf', text: 'For ACME Realty only' }],
      onComplete: (_id, result) => {
        expectTypeOf(result).toEqualTypeOf<PdfWatermarkResult>();
      },
    });

    expectTypeOf(results).toEqualTypeOf<PdfWatermarkResult[]>();
    expectTypeOf(results[0].pdf).toEqualTypeOf<Buffer>();
    expectTypeOf(results[0].metadata.pageCount).toEqualTypeOf<number>();

    const inputs: PdfWatermarkInput[] = [{ pdf: buffer, text: 'x' }];
    expectTypeOf(await client.watermarks.create({ watermarks: inputs })).toEqualTypeOf<PdfWatermarkResult[]>();
  });

  it('types a mixed batch as the union, narrowed by fileType', async () => {
    const results = await client.watermarks.create({
      watermarks: [
        { image: './id-front.jpg', text: 'For ACME Realty only' },
        { pdf: './contract.pdf', text: 'For ACME Realty only' },
      ],
    });

    expectTypeOf(results).toEqualTypeOf<Array<WatermarkResult | PdfWatermarkResult>>();

    const [first] = results;
    // @ts-expect-error - a mixed result must be narrowed before reading image
    void first.image;

    if (first.fileType === 'pdf') {
      expectTypeOf(first).toEqualTypeOf<PdfWatermarkResult>();
    } else {
      expectTypeOf(first).toEqualTypeOf<WatermarkResult>();
    }
  });

  it('does not offer pdf on an image result or image on a PDF result', async () => {
    const [image] = await client.watermarks.create({ watermarks: [{ image: buffer, text: 'x' }] });
    const [pdf] = await client.watermarks.create({ watermarks: [{ pdf: buffer, text: 'x' }] });

    // @ts-expect-error - image results have no pdf
    void image.pdf;
    // @ts-expect-error - PDF results have no image
    void pdf.image;
  });

  it('rejects inputs that are not images or PDFs', async () => {
    // @ts-expect-error - an input needs image or pdf
    await client.watermarks.create({ watermarks: [{ text: 'x' }] });
    // @ts-expect-error - skipFilters only takes known filter names
    await client.watermarks.create({ watermarks: [{ image: buffer, text: 'x', skipFilters: ['blur'] }] });
  });

  it('types results from any-typed inputs as the union, since any input could be a PDF', async () => {
    const inputs: any[] = [];
    expectTypeOf(await client.watermarks.create({ watermarks: inputs }))
      .toEqualTypeOf<(WatermarkResult | PdfWatermarkResult)[]>();
  });

  it('maps input types to result types with ResultFor', () => {
    expectTypeOf<ResultFor<WatermarkInput>>().toEqualTypeOf<WatermarkResult>();
    expectTypeOf<ResultFor<PdfWatermarkInput>>().toEqualTypeOf<PdfWatermarkResult>();
    expectTypeOf<ResultFor<WatermarkInput | PdfWatermarkInput>>()
      .toEqualTypeOf<WatermarkResult | PdfWatermarkResult>();
  });
});

describe('status and error types', () => {
  it('exposes PDF page progress and the failing page on the status', () => {
    expectTypeOf<WatermarkStatus['fileType']>().toEqualTypeOf<'image' | 'pdf'>();
    expectTypeOf<WatermarkStatus['pages']>().toEqualTypeOf<WatermarkPageProgress | undefined>();
    expectTypeOf<NonNullable<WatermarkStatus['error']>['page']>().toEqualTypeOf<number | undefined>();
  });

  it('carries index-tagged results and failures on PartialFailureError', () => {
    expectTypeOf<PartialFailureError['results']>().toEqualTypeOf<BatchSuccess[]>();
    expectTypeOf<BatchSuccess['result']>().toEqualTypeOf<WatermarkResult | PdfWatermarkResult>();
    expectTypeOf<PartialFailureError['failures'][number]['watermarkId']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PartialFailureError['failures'][number]['result']>()
      .toEqualTypeOf<WatermarkResult | PdfWatermarkResult | undefined>();
  });
});
