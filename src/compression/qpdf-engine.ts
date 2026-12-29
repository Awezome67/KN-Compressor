import { createQpdf, QpdfError, type Qpdf } from '@mssio/qpdf-wasm';
import {
  CompressionError,
  MAX_JPEG_QUALITY,
  MIN_MANUAL_JPEG_QUALITY,
  type DownsampleOptions,
  type DownsampleResult,
  type CompressionEngine,
} from './types';
import { downsamplePdfImages } from './image-dpi';

const INPUT_NAME = 'source.pdf';
const OUTPUT_NAME = 'optimized.pdf';

function isMemoryError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /out of memory|allocation failed|memory access out of bounds|maximum memory size/i.test(
      error.message,
    )
  );
}

function isPasswordErrorText(text: string): boolean {
  return /password|encrypted|encryption key/i.test(text);
}

function qpdfErrorMessage(error: unknown): string {
  if (error instanceof QpdfError) {
    return error.stderr || error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export class QpdfCompressionEngine implements CompressionEngine {
  private qpdfPromise: Promise<Qpdf> | undefined;
  private qpdf: Qpdf | undefined;
  private destroyed = false;

  async inspect(input: Uint8Array): Promise<number> {
    try {
      const qpdf = await this.getQpdf();
      const info = await qpdf.info(input.slice());

      if (info.encrypted) {
        throw new CompressionError(
          'PDF_PASSWORD_PROTECTED',
          'PDF ini dilindungi kata sandi dan tidak dapat diproses.',
        );
      }
      if (info.warnings.length > 0) {
        throw new CompressionError(
          'PDF_CORRUPT',
          'PDF memiliki peringatan struktur dan ditolak demi keamanan.',
        );
      }

      const check = await qpdf.run(
        ['--suppress-recovery', '--check', INPUT_NAME],
        { files: { [INPUT_NAME]: input.slice() } },
      );
      if (check.exitCode !== 0) {
        const detail = check.stderr || check.stdout;
        if (isPasswordErrorText(detail)) {
          throw new CompressionError(
            'PDF_PASSWORD_PROTECTED',
            'PDF ini dilindungi kata sandi dan tidak dapat diproses.',
          );
        }
        throw new CompressionError(
          'PDF_CORRUPT',
          'PDF rusak atau strukturnya tidak dapat dibaca dengan aman.',
        );
      }

      return info.pageCount;
    } catch (error) {
      if (error instanceof CompressionError) {
        throw error;
      }
      if (isMemoryError(error)) {
        throw new CompressionError(
          'OUT_OF_MEMORY',
          'Perangkat kehabisan memori saat membaca PDF. Coba file yang lebih kecil.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'INVALID_PASSWORD') {
        throw new CompressionError(
          'PDF_PASSWORD_PROTECTED',
          'PDF ini dilindungi kata sandi dan tidak dapat diproses.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'INVALID_PDF') {
        throw new CompressionError(
          'PDF_CORRUPT',
          'PDF rusak atau strukturnya tidak dapat dibaca dengan aman.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'TERMINATED') {
        throw new CompressionError(
          'CANCELLED',
          'Proses pemeriksaan PDF dibatalkan.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'FAILED') {
        throw new CompressionError(
          'ENGINE_FAILED',
          `Engine PDF gagal dijalankan: ${qpdfErrorMessage(error)}`,
          { cause: error },
        );
      }
      throw new CompressionError(
        'PDF_CORRUPT',
        `PDF rusak atau tidak didukung: ${qpdfErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  async optimizeLossless(
    input: Uint8Array,
    onProgress?: (percent: number) => void,
  ): Promise<Uint8Array> {
    return this.runOptimization(
      input,
      [
        '--suppress-recovery',
        '--object-streams=generate',
        '--compress-streams=y',
        '--recompress-flate',
        '--compression-level=9',
        '--',
        INPUT_NAME,
        OUTPUT_NAME,
      ],
      onProgress,
    );
  }

  async optimizeImages(
    input: Uint8Array,
    jpegQuality: number,
    onProgress?: (percent: number) => void,
  ): Promise<Uint8Array> {
    if (
      !Number.isInteger(jpegQuality) ||
      jpegQuality < MIN_MANUAL_JPEG_QUALITY ||
      jpegQuality > MAX_JPEG_QUALITY
    ) {
      throw new CompressionError(
        'ENGINE_FAILED',
        'Kualitas JPEG di luar batas yang diizinkan.',
      );
    }

    return this.runOptimization(
      input,
      [
        '--suppress-recovery',
        '--object-streams=generate',
        '--compress-streams=y',
        '--recompress-flate',
        '--compression-level=9',
        '--optimize-images',
        `--jpeg-quality=${jpegQuality}`,
        '--',
        INPUT_NAME,
        OUTPUT_NAME,
      ],
      onProgress,
    );
  }

  async downsampleImages(
    input: Uint8Array,
    targetDpi: number,
    onProgress?: (percent: number) => void,
    options?: DownsampleOptions,
  ): Promise<DownsampleResult> {
    try {
      const qpdf = await this.getQpdf();
      return await downsamplePdfImages(qpdf, input, targetDpi, onProgress, options);
    } catch (error) {
      if (error instanceof CompressionError) {
        throw error;
      }
      if (isMemoryError(error)) {
        throw new CompressionError(
          'OUT_OF_MEMORY',
          'Perangkat kehabisan memori saat menurunkan DPI gambar PDF.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'TERMINATED') {
        throw new CompressionError(
          'CANCELLED',
          'Proses penurunan DPI dibatalkan.',
          { cause: error },
        );
      }
      throw new CompressionError(
        'ENGINE_FAILED',
        `Penurunan DPI gambar gagal: ${qpdfErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.qpdf?.terminate();
    this.qpdf = undefined;
  }

  private async runOptimization(
    input: Uint8Array,
    args: string[],
    onProgress?: (percent: number) => void,
  ): Promise<Uint8Array> {
    try {
      const qpdf = await this.getQpdf();
      const result = await qpdf.run(args, {
        files: { [INPUT_NAME]: input.slice() },
        onProgress,
      });

      if (result.exitCode !== 0) {
        const detail = result.stderr || result.stdout;
        if (isPasswordErrorText(detail)) {
          throw new CompressionError(
            'PDF_PASSWORD_PROTECTED',
            'PDF ini dilindungi kata sandi dan tidak dapat diproses.',
          );
        }
        throw new CompressionError(
          'PDF_CORRUPT',
          'PDF rusak atau qpdf menolak struktur file.',
        );
      }

      const output = result.files[OUTPUT_NAME];
      if (!output) {
        throw new CompressionError(
          'ENGINE_FAILED',
          'Engine tidak menghasilkan file PDF keluaran.',
        );
      }
      return output;
    } catch (error) {
      if (error instanceof CompressionError) {
        throw error;
      }
      if (isMemoryError(error)) {
        throw new CompressionError(
          'OUT_OF_MEMORY',
          'Perangkat kehabisan memori saat mengompres PDF.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'INVALID_PASSWORD') {
        throw new CompressionError(
          'PDF_PASSWORD_PROTECTED',
          'PDF ini dilindungi kata sandi dan tidak dapat diproses.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'INVALID_PDF') {
        throw new CompressionError(
          'PDF_CORRUPT',
          'PDF rusak atau strukturnya tidak dapat diproses dengan aman.',
          { cause: error },
        );
      }
      if (error instanceof QpdfError && error.code === 'TERMINATED') {
        throw new CompressionError(
          'CANCELLED',
          'Proses kompresi dibatalkan.',
          { cause: error },
        );
      }
      throw new CompressionError(
        'ENGINE_FAILED',
        `Kompresi PDF gagal: ${qpdfErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  private getQpdf(): Promise<Qpdf> {
    if (this.destroyed) {
      throw new CompressionError('CANCELLED', 'Proses kompresi sudah dihentikan.');
    }
    if (!this.qpdfPromise) {
      this.qpdfPromise = createQpdf({ inline: false, workers: 1 }).then((qpdf) => {
        if (this.destroyed) {
          qpdf.terminate();
          throw new CompressionError('CANCELLED', 'Proses kompresi sudah dihentikan.');
        }
        this.qpdf = qpdf;
        return qpdf;
      });
    }
    return this.qpdfPromise;
  }
}
