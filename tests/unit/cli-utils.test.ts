import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  formatDuration,
  formatBytes,
  getApiKey,
  plural,
  formatWatermarkUsage,
  describeFailure,
} from '../../src/cli/utils.js';
import {
  PayloadTooLargeError,
  QuotaExceededError,
  SaferLayerError,
} from '../../src/errors/index.js';
import type { PdfWatermarkResult, WatermarkResult } from '../../src/types/index.js';

const METADATA = {
  originalSize: { width: 1, height: 1 },
  watermarkedSize: { width: 1, height: 1 },
  processingTime: 1,
};

const image = (): WatermarkResult => ({
  fileType: 'image',
  watermarkId: 'wm_image',
  image: Buffer.from('png'),
  metadata: METADATA,
});

const pdf = (pageCount: number): PdfWatermarkResult => ({
  fileType: 'pdf',
  watermarkId: 'wm_pdf',
  pdf: Buffer.from('%PDF-'),
  metadata: { ...METADATA, pageCount },
});

describe('CLI Utils', () => {
  describe('formatDuration', () => {
    it('formats milliseconds for values < 1000ms', () => {
      expect(formatDuration(0)).toBe('0ms');
      expect(formatDuration(1)).toBe('1ms');
      expect(formatDuration(500)).toBe('500ms');
      expect(formatDuration(999)).toBe('999ms');
    });

    it('formats seconds for values < 60000ms', () => {
      expect(formatDuration(1000)).toBe('1.00s');
      expect(formatDuration(1500)).toBe('1.50s');
      expect(formatDuration(5000)).toBe('5.00s');
      expect(formatDuration(59999)).toBe('60.00s');
    });

    it('formats minutes and seconds for values >= 60000ms', () => {
      expect(formatDuration(60000)).toBe('1m 0.0s');
      expect(formatDuration(90000)).toBe('1m 30.0s');
      expect(formatDuration(125000)).toBe('2m 5.0s');
      expect(formatDuration(3600000)).toBe('60m 0.0s');
    });
  });

  describe('formatBytes', () => {
    it('formats bytes for values < 1024', () => {
      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(1)).toBe('1 B');
      expect(formatBytes(512)).toBe('512 B');
      expect(formatBytes(1023)).toBe('1023 B');
    });

    it('formats KB for values < 1MB', () => {
      expect(formatBytes(1024)).toBe('1.00 KB');
      expect(formatBytes(1536)).toBe('1.50 KB');
      expect(formatBytes(10240)).toBe('10.00 KB');
      expect(formatBytes(1048575)).toBe('1024.00 KB');
    });

    it('formats MB for values >= 1MB', () => {
      expect(formatBytes(1048576)).toBe('1.00 MB');
      expect(formatBytes(5242880)).toBe('5.00 MB');
      expect(formatBytes(10485760)).toBe('10.00 MB');
    });
  });

  describe('getApiKey', () => {
    const originalEnv = process.env.SAFERLAYER_API_KEY;

    beforeEach(() => {
      delete process.env.SAFERLAYER_API_KEY;
    });

    afterEach(() => {
      if (originalEnv !== undefined) {
        process.env.SAFERLAYER_API_KEY = originalEnv;
      } else {
        delete process.env.SAFERLAYER_API_KEY;
      }
    });

    it('returns option value when provided', () => {
      expect(getApiKey('sl_option_key')).toBe('sl_option_key');
    });

    it('returns option value even when env var is set', () => {
      process.env.SAFERLAYER_API_KEY = 'sl_env_key';
      expect(getApiKey('sl_option_key')).toBe('sl_option_key');
    });

    it('falls back to SAFERLAYER_API_KEY env var', () => {
      process.env.SAFERLAYER_API_KEY = 'sl_env_key';
      expect(getApiKey()).toBe('sl_env_key');
    });

    it('returns undefined when neither provided', () => {
      expect(getApiKey()).toBeUndefined();
    });

    it('returns undefined when option is undefined and env is not set', () => {
      expect(getApiKey(undefined)).toBeUndefined();
    });
  });

  describe('plural', () => {
    it('pluralizes every count but one', () => {
      expect(plural(0, 'image')).toBe('0 images');
      expect(plural(1, 'image')).toBe('1 image');
      expect(plural(50, 'PDF page')).toBe('50 PDF pages');
    });
  });

  describe('formatWatermarkUsage', () => {
    it('counts one watermark per image and per PDF page', () => {
      expect(formatWatermarkUsage([pdf(50), image()])).toBe('51 (50 PDF pages + 1 image)');
    });

    it('lists only the kinds present', () => {
      expect(formatWatermarkUsage([image(), image()])).toBe('2 (2 images)');
      expect(formatWatermarkUsage([pdf(1)])).toBe('1 (1 PDF page)');
      expect(formatWatermarkUsage([pdf(3), pdf(4)])).toBe('7 (7 PDF pages)');
    });

    it('reports 0 when nothing succeeded', () => {
      expect(formatWatermarkUsage([])).toBe('0');
    });
  });

  describe('describeFailure', () => {
    it('gives the required and remaining units of a quota error', () => {
      expect(describeFailure(new QuotaExceededError('Trial quota exceeded', 12, 50)))
        .toBe('Quota exceeded: needs 50 watermarks, 12 remaining');
      expect(describeFailure(new QuotaExceededError('Trial quota exceeded', 0, 1)))
        .toBe('Quota exceeded: needs 1 watermark, 0 remaining');
    });

    it('says an ENTERPRISE_ONLY key needs an Enterprise account', () => {
      expect(describeFailure(new SaferLayerError('Forbidden', 403, undefined, 'ENTERPRISE_ONLY')))
        .toBe('This API key needs an Enterprise account');
    });

    it('passes the limit message of a 413 and any other message through', () => {
      expect(describeFailure(new PayloadTooLargeError('PDF exceeds the 50 MB limit')))
        .toBe('PDF exceeds the 50 MB limit');
      expect(describeFailure(new SaferLayerError('Forbidden', 403, undefined, 'OTHER'))).toBe('Forbidden');
      expect(describeFailure(new Error('ENOSPC: no space left on device')))
        .toBe('ENOSPC: no space left on device');
    });
  });
});
