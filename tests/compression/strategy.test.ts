import { describe, expect, it } from 'vitest';
import {
  compressImagesToTarget,
  compressLossless,
  compressWithManualSettings,
} from '../../src/compression/strategy';
import {
  COMPRESSION_PRESETS,
  type CompressionEngine,
} from '../../src/compression/types';
import {
  hasPdfHeader,
  validateImageDpi,
  validateImageQuality,
  validateCompressionRequest,
} from '../../src/compression/validation';

function bytes(length: number): Uint8Array {
  return new Uint8Array(length);
}

function validPdf(size: number): Uint8Array {
  const input = bytes(size);
  input.set([0x25, 0x50, 0x44, 0x46, 0x2d], 0);
  return input;
}

function engineWith(
  optimizeLossless: (input: Uint8Array) => Uint8Array,
  optimizeImages: (input: Uint8Array, quality: number) => Uint8Array,
): CompressionEngine {
  return {
    inspect: async () => 2,
    optimizeLossless: async (input) => optimizeLossless(input),
    downsampleImages: async (input) => ({
      bytes: input,
      imagesDownsampled: 0,
      imagesSkipped: 0,
    }),
    optimizeImages: async (input, quality) => optimizeImages(input, quality),
  };
}

describe('PDF request validation', () => {
  it('accepts a PDF header within the first 1024 bytes', () => {
    const input = bytes(1028);
    input.set([0x25, 0x50, 0x44, 0x46, 0x2d], 1000);

    expect(hasPdfHeader(input)).toBe(true);
  });

  it('rejects a missing PDF header', () => {
    expect(() => validateCompressionRequest(bytes(100), 0.00001)).toThrow(
      'bukan PDF',
    );
  });

  it('rejects zero, non-finite, and too-large targets', () => {
    const input = validPdf(2 * 1024 * 1024);

    expect(() => validateCompressionRequest(input, 0)).toThrow('Target harus');
    expect(() => validateCompressionRequest(input, Number.NaN)).toThrow('Target harus');
    expect(() => validateCompressionRequest(input, 3)).toThrow('Target harus');
  });

  it('accepts only whole-number DPI values in the supported range', () => {
    expect(() => validateImageDpi(36)).not.toThrow();
    expect(() => validateImageDpi(600)).not.toThrow();
    expect(() => validateImageDpi(35)).toThrow('DPI');
    expect(() => validateImageDpi(600.5)).toThrow('DPI');
  });
});

describe('lossless compression strategy', () => {
  it('returns the optimized output when it is smaller and meets the target', async () => {
    const input = validPdf(2 * 1024 * 1024);
    const optimized = bytes(700 * 1024);
    const engine = engineWith(() => optimized, () => bytes(1));

    const result = await compressLossless(engine, input, 1);

    expect(result.pageCount).toBe(2);
    expect(result.result.bytes).toBe(optimized);
    expect(result.result.targetReached).toBe(true);
    expect(result.result.sourceRetained).toBe(false);
  });

  it('keeps the original when lossless output is not smaller', async () => {
    const input = validPdf(2 * 1024 * 1024);
    const engine = engineWith(() => bytes(input.byteLength + 1), () => bytes(1));

    const result = await compressLossless(engine, input, 1);

    expect(result.result.bytes).toBe(input);
    expect(result.result.sourceRetained).toBe(true);
    expect(result.result.targetReached).toBe(false);
  });
});

describe('lossy JPEG quality search', () => {
  it('lowers applied DPI when the requested DPI cannot meet the size target', async () => {
    const baseline = bytes(2000);
    const engine = engineWith(
      (input) => input,
      (input, quality) => bytes(input.byteLength - 100 + (quality - 50) * 2),
    );
    engine.downsampleImages = async (_input, dpi) => ({
      bytes: bytes(500 + dpi * 10),
      imagesDownsampled: 1,
      imagesSkipped: 0,
    });

    const result = await compressImagesToTarget(engine, baseline, 1000, 150);

    expect(result.requestedDpi).toBe(150);
    expect(result.targetDpi).toBe(60);
    expect(result.targetReached).toBe(true);
    expect(result.bytes.byteLength).toBe(1000);
    expect(result.imagesDownsampled).toBe(1);
  });

  it('applies the selected DPI before searching for a size that fits the target', async () => {
    const baseline = bytes(2000);
    const downsampled = bytes(1500);
    const seenInputs: Uint8Array[] = [];
    const engine = engineWith(
      (input) => input,
      (input, quality) => {
        seenInputs.push(input);
        return bytes(1500 - (100 - quality) * 10);
      },
    );
    engine.downsampleImages = async (input, dpi) => {
      expect(input).toBe(baseline);
      expect(dpi).toBe(120);
      return { bytes: downsampled, imagesDownsampled: 2, imagesSkipped: 1 };
    };

    const result = await compressImagesToTarget(engine, baseline, 1400, 120);

    expect(result.bytes.byteLength).toBe(1400);
    expect(result.targetReached).toBe(true);
    expect(result.targetDpi).toBe(120);
    expect(result.imagesDownsampled).toBe(2);
    expect(result.imagesSkipped).toBe(1);
    expect(seenInputs.every((input) => input === downsampled)).toBe(true);
  });

  it('returns the highest quality that satisfies the target', async () => {
    const baseline = bytes(1200);
    const targetBytes = 800;
    const seenQualities: number[] = [];
    const engine = engineWith(
      (input) => input,
      (_input, quality) => {
        seenQualities.push(quality);
        return bytes(1200 - (100 - quality) * 10);
      },
    );

    const result = await compressImagesToTarget(engine, baseline, targetBytes, 150);

    expect(result.jpegQuality).toBe(60);
    expect(result.bytes.byteLength).toBe(800);
    expect(result.targetReached).toBe(true);
    expect(result.targetDpi).toBe(150);
    expect(seenQualities[0]).toBe(50);
  });

  it('returns the smallest available candidate when the target is impossible', async () => {
    const baseline = bytes(2000);
    const engine = engineWith(
      (input) => input,
      (_input, quality) => bytes(1000 + quality),
    );

    const result = await compressImagesToTarget(engine, baseline, 500, 150);

    expect(result.jpegQuality).toBe(50);
    expect(result.bytes.byteLength).toBe(1050);
    expect(result.targetReached).toBe(false);
  });

  it('keeps lossless output if every lossy candidate is larger', async () => {
    const baseline = bytes(1000);
    const engine = engineWith(
      (input) => input,
      (_input) => bytes(1100),
    );

    const result = await compressImagesToTarget(engine, baseline, 500, 150);

    expect(result.bytes).toBe(baseline);
    expect(result.sourceRetained).toBe(true);
  });
});

describe('manual compression mode and presets', () => {
  it('validates manual JPEG quality values from 1 to 100', () => {
    expect(() => validateImageQuality(1)).not.toThrow();
    expect(() => validateImageQuality(75)).not.toThrow();
    expect(() => validateImageQuality(100)).not.toThrow();
    expect(() => validateImageQuality(0)).toThrow('Kualitas gambar');
    expect(() => validateImageQuality(101)).toThrow('Kualitas gambar');
    expect(() => validateImageQuality(75.5)).toThrow('Kualitas gambar');
  });

  it('defines high, medium (144 DPI / 75%), and low presets', () => {
    const medium = COMPRESSION_PRESETS.find((preset) => preset.id === 'medium');
    expect(COMPRESSION_PRESETS.map((preset) => preset.id)).toEqual(['high', 'medium', 'low']);
    expect(medium?.dpi).toBe(144);
    expect(medium?.quality).toBe(75);
  });

  it('applies exact DPI, quality, and grayscale options in manual mode', async () => {
    const input = validPdf(2000);
    const downsampled = bytes(1500);
    const optimized = bytes(1200);
    let receivedDpi = 0;
    let receivedQuality = 0;
    let receivedDownsampleQuality: number | undefined;
    let receivedGrayscale: boolean | undefined;

    const engine = engineWith(
      (source) => source,
      (source, quality) => {
        expect(source).toBe(downsampled);
        receivedQuality = quality;
        return optimized;
      },
    );
    engine.downsampleImages = async (_source, dpi, _onProgress, options) => {
      receivedDpi = dpi;
      receivedGrayscale = options?.grayscale;
      receivedDownsampleQuality = options?.jpegQuality;
      return {
        bytes: downsampled,
        imagesDownsampled: 2,
        imagesSkipped: 1,
        imagesGrayscaled: 2,
        imagesRecompressed: 2,
      };
    };

    const { pageCount, result } = await compressWithManualSettings(engine, input, {
      targetDpi: 144,
      jpegQuality: 30,
      grayscale: true,
    });

    expect(pageCount).toBe(2);
    expect(receivedDpi).toBe(144);
    expect(receivedDownsampleQuality).toBe(30);
    expect(receivedQuality).toBe(30);
    expect(receivedGrayscale).toBe(true);
    expect(result.bytes).toBe(optimized);
    expect(result.targetReached).toBe(true);
    expect(result.sourceRetained).toBe(false);
    expect(result.imagesDownsampled).toBe(2);
    expect(result.imagesGrayscaled).toBe(2);
    expect(result.imagesRecompressed).toBe(2);
    expect(result.imagesSkipped).toBe(1);
    expect(result.grayscale).toBe(true);
  });
});
