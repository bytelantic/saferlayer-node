import { basename } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { watermarkCommand } from '../../src/cli/commands/watermark.js';
import { PartialFailureError } from '../../src/errors/index.js';
import type { WatermarkOptions, WatermarkResult } from '../../src/types/index.js';

// Mock dependencies
vi.mock('../../src/client.js', () => ({
  SaferLayerClient: vi.fn().mockImplementation(() => ({
    watermarks: {
      create: vi.fn(),
    },
  })),
}));

vi.mock('log-update', () => ({
  default: Object.assign(vi.fn(), { done: vi.fn() }),
}));

// The files named on the command line do not exist; treat them all as images.
vi.mock('../../src/files.js', () => ({
  detectFileType: vi.fn().mockResolvedValue('image'),
}));

// Writes the bytes of an output, through the handle open() returns: it
// succeeds unless a test makes it fail.
const writeOutputBytes = vi.hoisted(() => vi.fn());

// No output file exists yet, and the output directory is writable.
vi.mock('node:fs/promises', () => ({
  open: vi.fn(async (path: string) => ({
    writeFile: (data: Buffer) => writeOutputBytes(path, data),
    close: vi.fn().mockResolvedValue(undefined),
  })),
  unlink: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  access: vi.fn((_path: string, mode?: number) =>
    mode === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve()
  ),
}));

describe('CLI Watermark Command', () => {
  let mockExit: MockInstance<typeof process.exit>;
  let mockConsoleError: MockInstance<typeof console.error>;
  let mockConsoleLog: MockInstance<typeof console.log>;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mockExit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    delete process.env.SAFERLAYER_API_KEY;
  });

  afterEach(() => {
    mockExit.mockRestore();
    mockConsoleError.mockRestore();
    mockConsoleLog.mockRestore();
    process.env = { ...originalEnv };
  });

  describe('Command Parsing', () => {
    it('requires -t, --text option', () => {
      const helpInfo = watermarkCommand.helpInformation();
      expect(helpInfo).toContain('-t, --text <text>');
      expect(helpInfo).toContain('Watermark text');
    });

    it('supports -o, --output option', () => {
      const helpInfo = watermarkCommand.helpInformation();
      expect(helpInfo).toContain('-o, --output <directory>');
    });

    it('supports --skip-filters option', () => {
      const helpInfo = watermarkCommand.helpInformation();
      expect(helpInfo).toContain('--skip-filters <filters>');
    });

    it('supports --api-key option', () => {
      const helpInfo = watermarkCommand.helpInformation();
      expect(helpInfo).toContain('--api-key <key>');
    });

    it('supports --api-url option', () => {
      const helpInfo = watermarkCommand.helpInformation();
      expect(helpInfo).toContain('--api-url <url>');
    });

    it('requires files argument', () => {
      const helpInfo = watermarkCommand.helpInformation();
      expect(helpInfo).toContain('<files...>');
    });
  });

  describe('API Key Handling', () => {
    it('exits with code 1 when API key is missing', async () => {
      // Create a new command instance for testing
      await watermarkCommand.parseAsync(['node', 'test', 'image.jpg', '-t', 'test'], { from: 'user' })
        .catch(() => {});

      expect(mockExit).toHaveBeenCalledWith(1);
      expect(mockConsoleError).toHaveBeenCalledWith(
        expect.stringContaining('API key is required')
      );
    });

    it('uses --api-key option when provided', async () => {
      const { SaferLayerClient } = await import('../../src/client.js');

      const mockCreate = vi.fn().mockResolvedValue([
        { fileType: 'image', watermarkId: 'wm_1', image: Buffer.from('img'), metadata: {} },
      ]);
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));

      await watermarkCommand.parseAsync(
        ['node', 'test', 'image.jpg', '-t', 'test', '--api-key', 'sl_test_key'],
        { from: 'user' }
      ).catch(() => {});

      expect(SaferLayerClient).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: 'sl_test_key' })
      );
    });

    it('uses SAFERLAYER_API_KEY env var when --api-key not provided', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_env_key';

      // Reset and re-import to get fresh mocks
      vi.resetModules();
      const { SaferLayerClient } = await import('../../src/client.js');
      const { watermarkCommand: cmd } = await import('../../src/cli/commands/watermark.js');

      const mockCreate = vi.fn().mockResolvedValue([
        { fileType: 'image', watermarkId: 'wm_1', image: Buffer.from('img'), metadata: {} },
      ]);
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));

      await cmd.parseAsync(
        ['node', 'test', 'image.jpg', '-t', 'test'],
        { from: 'user' }
      ).catch(() => {});

      expect(SaferLayerClient).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: 'sl_env_key' })
      );
    });
  });

  describe('Execution Flow', () => {
    it('calls client.watermarks.create with correct options', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_key';
      const { SaferLayerClient } = await import('../../src/client.js');

      const mockCreate = vi.fn().mockResolvedValue([
        { fileType: 'image', watermarkId: 'wm_1', image: Buffer.from('img'), metadata: {} },
      ]);
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));

      await watermarkCommand.parseAsync(
        ['node', 'test', 'image.jpg', '-t', 'My Watermark'],
        { from: 'user' }
      ).catch(() => {});

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          watermarks: expect.arrayContaining([
            expect.objectContaining({ text: 'My Watermark' }),
          ]),
        })
      );
    });

    it('passes skipFilters when --skip-filters provided', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_key';
      const { SaferLayerClient } = await import('../../src/client.js');

      const mockCreate = vi.fn().mockResolvedValue([
        { fileType: 'image', watermarkId: 'wm_1', image: Buffer.from('img'), metadata: {} },
      ]);
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));

      await watermarkCommand.parseAsync(
        ['node', 'test', 'image.jpg', '-t', 'test', '--skip-filters', 'isoline,bulge'],
        { from: 'user' }
      ).catch(() => {});

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          watermarks: expect.arrayContaining([
            expect.objectContaining({ skipFilters: ['isoline', 'bulge'] }),
          ]),
        })
      );
    });

    it('handles multiple input files', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_key';
      const { SaferLayerClient } = await import('../../src/client.js');

      const mockCreate = vi.fn().mockResolvedValue([
        { fileType: 'image', watermarkId: 'wm_1', image: Buffer.from('img1'), metadata: {} },
        { fileType: 'image', watermarkId: 'wm_2', image: Buffer.from('img2'), metadata: {} },
      ]);
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));

      await watermarkCommand.parseAsync(
        ['node', 'test', 'image1.jpg', 'image2.jpg', '-t', 'test'],
        { from: 'user' }
      ).catch(() => {});

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          watermarks: expect.arrayContaining([
            expect.objectContaining({ text: 'test' }),
            expect.objectContaining({ text: 'test' }),
          ]),
        })
      );
    });

    it('exits with code 1 on error', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_key';
      const { SaferLayerClient } = await import('../../src/client.js');

      const mockCreate = vi.fn().mockRejectedValue(new Error('API Error'));
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));

      await watermarkCommand.parseAsync(
        ['node', 'test', 'image.jpg', '-t', 'test'],
        { from: 'user' }
      ).catch(() => {});

      expect(mockExit).toHaveBeenCalledWith(1);
    });

    it('fails before uploading anything when the output directory is not writable', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_key';
      const { SaferLayerClient } = await import('../../src/client.js');
      const { access } = await import('node:fs/promises');
      const { constants } = await import('node:fs');

      const mockCreate = vi.fn();
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));
      vi.mocked(access).mockImplementationOnce((path, mode) =>
        mode === constants.W_OK
          ? Promise.reject(new Error(`EACCES: permission denied, access '${String(path)}'`))
          : Promise.resolve()
      );

      await watermarkCommand.parseAsync(
        ['node', 'test', 'image.jpg', '-t', 'test', '-o', '/read-only'],
        { from: 'user' }
      ).catch(() => {});

      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockConsoleError).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
      expect(mockExit).toHaveBeenCalledWith(1);
    });

    it('says how to download a billed output it could not write, even on a retry', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_key';
      const { SaferLayerClient } = await import('../../src/client.js');
      const { open, unlink } = await import('node:fs/promises');
      // The job completes at 13:03, local time
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 0, 1, 13, 3));

      // Like the SDK: 'completed' is reported before the download, and an
      // output whose onComplete threw is kept on its failure
      const output: WatermarkResult = {
        fileType: 'image',
        watermarkId: 'wm_1',
        image: Buffer.from('img'),
        metadata: { originalSize: { width: 1, height: 1 }, watermarkedSize: { width: 1, height: 1 }, processingTime: 1 },
      };
      const mockCreate = vi.fn(async (options: WatermarkOptions) => {
        options.onStatusChange?.('wm_1', { success: true, watermarkId: 'wm_1', status: 'completed', fileType: 'image' }, 0);
        // The download takes a while: the deadline counts from completion
        vi.setSystemTime(new Date(2026, 0, 1, 13, 5));
        options.onStatusChange?.('wm_1', { success: true, watermarkId: 'wm_1', status: 'downloading', fileType: 'image' }, 0);
        try {
          await options.onComplete?.('wm_1', output, 0);
        } catch (error) {
          options.onError?.('wm_1', error as Error, 0);
          throw new PartialFailureError([{ index: 0, watermarkId: 'wm_1', error: error as Error, result: output }], []);
        }
        return [output];
      });
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));
      writeOutputBytes
        .mockRejectedValueOnce(new Error('ENOSPC: no space left on device, write'))
        .mockRejectedValueOnce(new Error('ENOSPC: no space left on device, write'));

      try {
        await watermarkCommand.parseAsync(['image.jpg', '-t', 'test'], { from: 'user' }).catch(() => {});
      } finally {
        vi.useRealTimers();
      }

      // Written once more, under the next free name
      const names = ['image_watermarked.png', 'image_watermarked_1.png'];
      expect(vi.mocked(open).mock.calls.map(([path]) => basename(String(path)))).toEqual(names);
      // Neither partial file is left behind
      expect(vi.mocked(unlink).mock.calls.map(([path]) => basename(String(path)))).toEqual(names);

      const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');
      const logged = mockConsoleLog.mock.calls.map(args => stripAnsi(args.join(' '))).join('\n');
      const errored = mockConsoleError.mock.calls.map(args => stripAnsi(args.join(' '))).join('\n');
      expect(logged).toContain('Successful: 0');
      expect(logged).toContain('Failed: 1');
      // Billed, so counted as used
      expect(logged).toContain('Watermarks used: 1 (1 image)');
      expect(errored).toContain('✗ image.jpg (wm_1): ENOSPC: no space left on device, write');
      expect(errored).toContain(
        'Its output is billed, and writing it again failed too (ENOSPC: no space left on device, write). ' +
        'Download it before 14:03, 1 hour after it completed, ' +
        'with GET /api/watermarks/wm_1/download and your X-Api-Key header'
      );
      expect(mockExit).toHaveBeenCalledWith(1);
    });

    it('leaves a file it could not open as it was', async () => {
      process.env.SAFERLAYER_API_KEY = 'sl_key';
      const { SaferLayerClient } = await import('../../src/client.js');
      const { open, unlink } = await import('node:fs/promises');

      const output: WatermarkResult = {
        fileType: 'image',
        watermarkId: 'wm_1',
        image: Buffer.from('img'),
        metadata: { originalSize: { width: 1, height: 1 }, watermarkedSize: { width: 1, height: 1 }, processingTime: 1 },
      };
      const mockCreate = vi.fn(async (options: WatermarkOptions) => {
        try {
          await options.onComplete?.('wm_1', output, 0);
        } catch (error) {
          options.onError?.('wm_1', error as Error, 0);
          throw new PartialFailureError([{ index: 0, watermarkId: 'wm_1', error: error as Error, result: output }], []);
        }
        return [output];
      });
      (SaferLayerClient as any).mockImplementation(() => ({
        watermarks: { create: mockCreate },
      }));
      // Someone else's file, at the usual name
      vi.mocked(open).mockRejectedValueOnce(new Error("EACCES: permission denied, open 'image_watermarked.png'"));

      await watermarkCommand.parseAsync(['image.jpg', '-t', 'test'], { from: 'user' }).catch(() => {});

      expect(vi.mocked(open).mock.calls.map(([path]) => basename(String(path))))
        .toEqual(['image_watermarked.png', 'image_watermarked_1.png']);
      expect(unlink).not.toHaveBeenCalled();
      expect(writeOutputBytes).toHaveBeenCalledTimes(1);
      expect(mockExit).toHaveBeenCalledWith(1);
    });
  });
});
