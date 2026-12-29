import {
  CompressionError,
  MIN_IMAGE_DPI,
  MAX_JPEG_QUALITY,
  MIN_JPEG_QUALITY,
  type CompressionEngine,
  type CompressionProgress,
  type LosslessResult,
  type LossyResult,
  type ManualCompressionOptions,
} from './types';
import {
  validateCompressionRequest,
  validateImageDpi,
  validateImageQuality,
  validatePdfInput,
} from './validation';

export async function compressLossless(
  engine: CompressionEngine,
  input: Uint8Array,
  targetMegabytes: number,
  onProgress?: (progress: CompressionProgress) => void,
): Promise<{ pageCount: number; result: LosslessResult; targetBytes: number }> {
  const targetBytes = validateCompressionRequest(input, targetMegabytes);

  onProgress?.({ stage: 'validation', completed: 0, total: 1 });
  const pageCount = await engine.inspect(input);
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new CompressionError('PDF_CORRUPT', 'Struktur PDF rusak atau tidak memiliki halaman.');
  }
  onProgress?.({ stage: 'validation', completed: 1, total: 1 });

  onProgress?.({ stage: 'lossless', completed: 0, total: 100 });
  const optimized = await engine.optimizeLossless(input, (percent) => {
    onProgress?.({ stage: 'lossless', completed: percent, total: 100 });
  });
  onProgress?.({ stage: 'lossless', completed: 100, total: 100 });

  const sourceRetained = optimized.byteLength >= input.byteLength;
  const bytes = sourceRetained ? input : optimized;

  return {
    pageCount,
    targetBytes,
    result: {
      bytes,
      sourceRetained,
      targetReached: bytes.byteLength <= targetBytes,
    },
  };
}

async function compressAtDpi(
  engine: CompressionEngine,
  losslessBytes: Uint8Array,
  targetBytes: number,
  targetDpi: number,
  onProgress?: (progress: CompressionProgress) => void,
  searchQuality = true,
  grayscale = false,
): Promise<LossyResult> {
  validateImageDpi(targetDpi);
  onProgress?.({ stage: 'dpi', completed: 0, total: 1, dpi: targetDpi, grayscale });
  const downsampled = await engine.downsampleImages(
    losslessBytes,
    targetDpi,
    (percent) => {
      onProgress?.({
        stage: 'dpi',
        completed: Math.max(0, Math.min(1, percent / 100)),
        total: 1,
        dpi: targetDpi,
        grayscale,
      });
    },
    grayscale ? { grayscale: true } : undefined,
  );
  onProgress?.({ stage: 'dpi', completed: 1, total: 1, dpi: targetDpi, grayscale });

  const baselineBytes = downsampled.bytes;
  let bestBytes = losslessBytes;
  let bestQuality: number | undefined;
  let completed = 0;
  const total = 1 + Math.ceil(Math.log2(MAX_JPEG_QUALITY - MIN_JPEG_QUALITY + 1));

  const tryQuality = async (jpegQuality: number): Promise<Uint8Array> => {
    completed += 1;
    onProgress?.({
      stage: 'lossy',
      completed: ((completed - 1) / total) * 100,
      total: 100,
      quality: jpegQuality,
      dpi: targetDpi,
    });
    const output = await engine.optimizeImages(
      baselineBytes,
      jpegQuality,
      (percent) => {
        const progress = Math.max(0, Math.min(100, percent));
        onProgress?.({
          stage: 'lossy',
          completed: ((completed - 1 + progress / 100) / total) * 100,
          total: 100,
          quality: jpegQuality,
          dpi: targetDpi,
        });
      },
    );
    onProgress?.({
      stage: 'lossy',
      completed: (completed / total) * 100,
      total: 100,
      quality: jpegQuality,
      dpi: targetDpi,
    });
    return output;
  };

  const lowestQualityBytes = await tryQuality(MIN_JPEG_QUALITY);
  if (baselineBytes.byteLength < bestBytes.byteLength) {
    bestBytes = baselineBytes;
  }
  if (lowestQualityBytes.byteLength < bestBytes.byteLength) {
    bestBytes = lowestQualityBytes;
    bestQuality = MIN_JPEG_QUALITY;
  }

  if (bestBytes.byteLength > targetBytes || !searchQuality) {
    return {
      bytes: bestBytes,
      sourceRetained: bestBytes === losslessBytes,
      targetReached: bestBytes.byteLength <= targetBytes,
      requestedDpi: targetDpi,
      jpegQuality: bestQuality,
      targetDpi,
      imagesDownsampled: bestBytes === losslessBytes ? 0 : downsampled.imagesDownsampled,
      imagesSkipped: downsampled.imagesSkipped,
    };
  }

  let low = MIN_JPEG_QUALITY;
  let high = MAX_JPEG_QUALITY;

  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    const candidate = await tryQuality(midpoint);

    if (candidate.byteLength <= targetBytes) {
      if (
        candidate.byteLength <= bestBytes.byteLength ||
        bestQuality === undefined ||
        midpoint > bestQuality
      ) {
        bestBytes = candidate;
        bestQuality = midpoint;
      }
      low = midpoint;
    } else {
      high = midpoint - 1;
    }
  }

  if (bestBytes.byteLength >= losslessBytes.byteLength) {
    bestBytes = losslessBytes;
    bestQuality = undefined;
  }

  return {
    bytes: bestBytes,
    sourceRetained: bestBytes === losslessBytes,
    targetReached: bestBytes.byteLength <= targetBytes,
    requestedDpi: targetDpi,
    jpegQuality: bestQuality,
    targetDpi,
    imagesDownsampled: bestBytes === losslessBytes ? 0 : downsampled.imagesDownsampled,
    imagesSkipped: downsampled.imagesSkipped,
    imagesGrayscaled: bestBytes === losslessBytes ? 0 : (downsampled.imagesGrayscaled ?? 0),
    skipReasons: downsampled.skipReasons,
    grayscale,
  };
}

export async function compressWithManualSettings(
  engine: CompressionEngine,
  input: Uint8Array,
  options: ManualCompressionOptions,
  onProgress?: (progress: CompressionProgress) => void,
): Promise<{ pageCount: number; result: LossyResult }> {
  validatePdfInput(input);
  validateImageDpi(options.targetDpi);
  validateImageQuality(options.jpegQuality);

  onProgress?.({ stage: 'validation', completed: 0, total: 1 });
  const pageCount = await engine.inspect(input);
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new CompressionError('PDF_CORRUPT', 'Struktur PDF rusak atau tidak memiliki halaman.');
  }
  onProgress?.({ stage: 'validation', completed: 1, total: 1 });

  onProgress?.({ stage: 'lossless', completed: 0, total: 100 });
  const losslessCandidate = await engine.optimizeLossless(input, (percent) => {
    onProgress?.({ stage: 'lossless', completed: percent, total: 100 });
  });
  onProgress?.({ stage: 'lossless', completed: 100, total: 100 });
  const losslessBytes = losslessCandidate.byteLength < input.byteLength ? losslessCandidate : input;

  onProgress?.({
    stage: 'dpi',
    completed: 0,
    total: 100,
    dpi: options.targetDpi,
    grayscale: options.grayscale,
  });
  const downsampled = await engine.downsampleImages(
    losslessBytes,
    options.targetDpi,
    (percent) => {
      onProgress?.({
        stage: 'dpi',
        completed: Math.max(0, Math.min(100, percent)),
        total: 100,
        dpi: options.targetDpi,
        quality: options.jpegQuality,
        grayscale: options.grayscale,
      });
    },
    {
      grayscale: options.grayscale,
      jpegQuality: options.jpegQuality,
    },
  );
  onProgress?.({
    stage: 'dpi',
    completed: 100,
    total: 100,
    dpi: options.targetDpi,
    grayscale: options.grayscale,
  });

  onProgress?.({
    stage: 'lossy',
    completed: 0,
    total: 100,
    dpi: options.targetDpi,
    quality: options.jpegQuality,
    grayscale: options.grayscale,
  });
  const optimized = await engine.optimizeImages(
    downsampled.bytes,
    options.jpegQuality,
    (percent) => {
      onProgress?.({
        stage: 'lossy',
        completed: Math.max(0, Math.min(100, percent)),
        total: 100,
        dpi: options.targetDpi,
        quality: options.jpegQuality,
        grayscale: options.grayscale,
      });
    },
  );
  onProgress?.({
    stage: 'lossy',
    completed: 100,
    total: 100,
    dpi: options.targetDpi,
    quality: options.jpegQuality,
    grayscale: options.grayscale,
  });

  const grayscaledCount = downsampled.imagesGrayscaled ?? 0;
  const recompressedCount = downsampled.imagesRecompressed ?? 0;
  const preserveGrayscaleOutput = options.grayscale && grayscaledCount > 0;

  let bestBytes = optimized.byteLength <= downsampled.bytes.byteLength ? optimized : downsampled.bytes;
  let appliedQuality: number | undefined =
    optimized.byteLength <= downsampled.bytes.byteLength || recompressedCount > 0
      ? options.jpegQuality
      : undefined;
  let sourceRetained = false;

  if (!preserveGrayscaleOutput && bestBytes.byteLength >= input.byteLength) {
    bestBytes = losslessBytes;
    appliedQuality = undefined;
    sourceRetained = losslessBytes === input;
  }

  return {
    pageCount,
    result: {
      bytes: bestBytes,
      sourceRetained,
      targetReached: true,
      requestedDpi: options.targetDpi,
      targetDpi: options.targetDpi,
      jpegQuality: appliedQuality,
      imagesDownsampled: sourceRetained ? 0 : downsampled.imagesDownsampled,
      imagesSkipped: downsampled.imagesSkipped,
      imagesGrayscaled: sourceRetained ? 0 : grayscaledCount,
      imagesRecompressed: sourceRetained ? 0 : recompressedCount,
      skipReasons: downsampled.skipReasons,
      grayscale: options.grayscale,
    },
  };
}

export async function compressImagesToTarget(
  engine: CompressionEngine,
  losslessBytes: Uint8Array,
  targetBytes: number,
  targetDpi: number,
  onProgress?: (progress: CompressionProgress) => void,
  grayscale = false,
): Promise<LossyResult> {
  validateImageDpi(targetDpi);
  const searchIterations =
    targetDpi > MIN_IMAGE_DPI
      ? Math.ceil(Math.log2(targetDpi - MIN_IMAGE_DPI + 1))
      : 0;
  const totalAttempts = 1 + searchIterations + (targetDpi > MIN_IMAGE_DPI ? 1 : 0);
  let attempts = 0;
  const evaluateAtDpi = async (dpi: number, searchQuality: boolean): Promise<LossyResult> => {
    const attempt = attempts;
    attempts += 1;
    return compressAtDpi(
      engine,
      losslessBytes,
      targetBytes,
      dpi,
      (progress) => {
        const withinAttempt =
          progress.stage === 'dpi'
            ? 0.4 * (progress.completed / progress.total)
            : 0.4 + 0.6 * (progress.completed / progress.total);
        onProgress?.({
          ...progress,
          completed: ((attempt + withinAttempt) / totalAttempts) * 100,
          total: 100,
        });
      },
      searchQuality,
      grayscale,
    );
  };

  let best = await evaluateAtDpi(targetDpi, true);
  if (best.targetReached || targetDpi === MIN_IMAGE_DPI) {
    onProgress?.({ stage: 'lossy', completed: 100, total: 100, dpi: best.targetDpi });
    return { ...best, requestedDpi: targetDpi };
  }

  let low = MIN_IMAGE_DPI;
  let high = targetDpi - 1;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const candidate = await evaluateAtDpi(midpoint, false);

    if (candidate.targetReached) {
      if (!best.targetReached || candidate.targetDpi > best.targetDpi) {
        best = candidate;
      }
      low = midpoint + 1;
    } else {
      if (!best.targetReached && candidate.bytes.byteLength < best.bytes.byteLength) {
        best = candidate;
      }
      high = midpoint - 1;
    }
  }

  if (best.targetReached && best.targetDpi < targetDpi) {
    best = await evaluateAtDpi(best.targetDpi, true);
  }
  onProgress?.({ stage: 'lossy', completed: 100, total: 100, dpi: best.targetDpi });
  return { ...best, requestedDpi: targetDpi };
}
