export const MAX_INPUT_BYTES = 100 * 1024 * 1024;
export const MIN_JPEG_QUALITY = 50;
export const MIN_MANUAL_JPEG_QUALITY = 1;
export const MAX_JPEG_QUALITY = 100;
export const DEFAULT_MANUAL_JPEG_QUALITY = 75;
export const MIN_IMAGE_DPI = 36;
export const MAX_IMAGE_DPI = 600;
export const DEFAULT_IMAGE_DPI = 144;
export const COMPRESSION_TIMEOUT_MS = 5 * 60 * 1000;

export type CompressionMode = 'manual' | 'target';

export type CompressionPresetId = 'high' | 'medium' | 'low' | 'custom';

export interface CompressionPreset {
  id: Exclude<CompressionPresetId, 'custom'>;
  label: string;
  description: string;
  dpi: number;
  quality: number;
}

export const COMPRESSION_PRESETS: readonly CompressionPreset[] = [
  {
    id: 'high',
    label: 'Tinggi',
    description: 'Ukuran paling kecil',
    dpi: 96,
    quality: 60,
  },
  {
    id: 'medium',
    label: 'Sedang',
    description: 'Seimbang (standar PDF24)',
    dpi: 144,
    quality: 75,
  },
  {
    id: 'low',
    label: 'Rendah',
    description: 'Kualitas paling tajam',
    dpi: 200,
    quality: 90,
  },
] as const;

export type CompressionErrorCode =
  | 'NOT_PDF'
  | 'PDF_CORRUPT'
  | 'PDF_PASSWORD_PROTECTED'
  | 'FILE_TOO_LARGE'
  | 'INVALID_TARGET'
  | 'INVALID_DPI'
  | 'INVALID_QUALITY'
  | 'TIMEOUT'
  | 'OUT_OF_MEMORY'
  | 'ENGINE_FAILED'
  | 'CANCELLED';

export class CompressionError extends Error {
  constructor(
    public readonly code: CompressionErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'CompressionError';
  }
}

export interface CompressionProgress {
  stage: 'validation' | 'lossless' | 'dpi' | 'lossy';
  completed: number;
  total: number;
  quality?: number;
  dpi?: number;
  grayscale?: boolean;
}

export interface DownsampleOptions {
  grayscale?: boolean;
  jpegQuality?: number;
}

export interface DownsampleResult {
  bytes: Uint8Array;
  imagesDownsampled: number;
  imagesSkipped: number;
  imagesGrayscaled?: number;
  imagesRecompressed?: number;
  skipReasons?: Record<string, number>;
}

export interface CompressionEngine {
  inspect(input: Uint8Array): Promise<number>;
  optimizeLossless(
    input: Uint8Array,
    onProgress?: (percent: number) => void,
  ): Promise<Uint8Array>;
  downsampleImages(
    input: Uint8Array,
    targetDpi: number,
    onProgress?: (percent: number) => void,
    options?: DownsampleOptions,
  ): Promise<DownsampleResult>;
  optimizeImages(
    input: Uint8Array,
    jpegQuality: number,
    onProgress?: (percent: number) => void,
  ): Promise<Uint8Array>;
}

export interface LosslessResult {
  bytes: Uint8Array;
  sourceRetained: boolean;
  targetReached: boolean;
}

export interface LossyResult extends LosslessResult {
  jpegQuality?: number;
  targetReached: boolean;
  requestedDpi: number;
  targetDpi: number;
  imagesDownsampled: number;
  imagesSkipped: number;
  imagesGrayscaled?: number;
  imagesRecompressed?: number;
  skipReasons?: Record<string, number>;
  grayscale?: boolean;
}

export interface ManualCompressionOptions {
  targetDpi: number;
  jpegQuality: number;
  grayscale: boolean;
}
