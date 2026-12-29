import {
  CompressionError,
  MAX_IMAGE_DPI,
  MAX_INPUT_BYTES,
  MAX_JPEG_QUALITY,
  MIN_IMAGE_DPI,
  MIN_MANUAL_JPEG_QUALITY,
} from './types';

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d];
const HEADER_SEARCH_LIMIT = 1024;

export function hasPdfHeader(bytes: Uint8Array): boolean {
  const searchEnd = Math.min(bytes.length, HEADER_SEARCH_LIMIT);

  for (let offset = 0; offset <= searchEnd - PDF_HEADER.length; offset += 1) {
    if (PDF_HEADER.every((value, index) => bytes[offset + index] === value)) {
      return true;
    }
  }

  return false;
}

export function validatePdfInput(input: Uint8Array): void {
  if (input.byteLength > MAX_INPUT_BYTES) {
    throw new CompressionError(
      'FILE_TOO_LARGE',
      'Ukuran PDF melebihi batas maksimum 100 MB.',
    );
  }

  if (!hasPdfHeader(input)) {
    throw new CompressionError('NOT_PDF', 'File yang dipilih bukan PDF yang valid.');
  }
}

export function validateCompressionRequest(
  input: Uint8Array,
  targetMegabytes: number,
): number {
  validatePdfInput(input);

  if (
    !Number.isFinite(targetMegabytes) ||
    targetMegabytes <= 0 ||
    targetMegabytes * 1024 * 1024 >= input.byteLength
  ) {
    throw new CompressionError(
      'INVALID_TARGET',
      'Target harus lebih dari 0 MB dan lebih kecil dari ukuran file asli.',
    );
  }

  return Math.floor(targetMegabytes * 1024 * 1024);
}

export function validateImageDpi(targetDpi: number): void {
  if (
    !Number.isInteger(targetDpi) ||
    targetDpi < MIN_IMAGE_DPI ||
    targetDpi > MAX_IMAGE_DPI
  ) {
    throw new CompressionError(
      'INVALID_DPI',
      `DPI harus berupa angka bulat antara ${MIN_IMAGE_DPI} dan ${MAX_IMAGE_DPI}.`,
    );
  }
}

export function validateImageQuality(jpegQuality: number): void {
  if (
    !Number.isInteger(jpegQuality) ||
    jpegQuality < MIN_MANUAL_JPEG_QUALITY ||
    jpegQuality > MAX_JPEG_QUALITY
  ) {
    throw new CompressionError(
      'INVALID_QUALITY',
      `Kualitas gambar harus berupa angka bulat antara ${MIN_MANUAL_JPEG_QUALITY}% dan ${MAX_JPEG_QUALITY}%.`,
    );
  }
}
