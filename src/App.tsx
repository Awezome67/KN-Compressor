import { useEffect, useRef, useState, type DragEvent } from 'react';
import { hasPdfHeader } from './compression/validation';
import {
  COMPRESSION_PRESETS,
  DEFAULT_IMAGE_DPI,
  DEFAULT_MANUAL_JPEG_QUALITY,
  MAX_IMAGE_DPI,
  MAX_INPUT_BYTES,
  MAX_JPEG_QUALITY,
  MIN_IMAGE_DPI,
  MIN_MANUAL_JPEG_QUALITY,
  type CompressionMode,
  type CompressionPresetId,
  type CompressionProgress,
} from './compression/types';

type PdfJsLibrary = typeof import('pdfjs-dist');

class PdfLibraryLoadError extends Error {
  constructor(cause: unknown) {
    super('Komponen PDF lokal gagal dimuat. Muat ulang halaman lalu coba kembali.', { cause });
    this.name = 'PdfLibraryLoadError';
  }
}

let pdfJsPromise: Promise<PdfJsLibrary> | undefined;

function loadPdfJs(): Promise<PdfJsLibrary> {
  if (!pdfJsPromise) {
    pdfJsPromise = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ])
      .then(([pdfjs, worker]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        return pdfjs;
      })
      .catch((error: unknown) => {
        pdfJsPromise = undefined;
        throw new PdfLibraryLoadError(error);
      });
  }
  return pdfJsPromise;
}

type Phase =
  | 'empty'
  | 'reading'
  | 'ready'
  | 'lossless'
  | 'awaiting-lossy'
  | 'lossy'
  | 'cancelling'
  | 'complete'
  | 'target-unmet';

type WorkerMessage =
  | {
      type: 'progress';
      id: string;
      progress: CompressionProgress;
    }
  | {
      type: 'lossless-ready';
      id: string;
      pageCount: number;
      originalSizeBytes: number;
      losslessSizeBytes: number;
      targetReached: boolean;
      sourceRetained: boolean;
    }
  | {
      type: 'complete';
      id: string;
      output: ArrayBuffer;
      sizeBytes: number;
      sourceRetained: boolean;
      targetReached: boolean;
      stage: 'lossless' | 'lossy-quality-dpi' | 'manual';
      pageCount?: number;
      jpegQuality?: number;
      requestedDpi?: number;
      targetDpi?: number;
      imagesDownsampled?: number;
      imagesSkipped?: number;
      imagesGrayscaled?: number;
      imagesRecompressed?: number;
      skipReasons?: Record<string, number>;
      grayscale?: boolean;
    }
  | {
      type: 'error';
      id: string;
      code: string;
      message: string;
    }
  | {
      type: 'cancelled';
      id: string;
    };

interface CompressionResult {
  bytes: ArrayBuffer;
  sourceRetained: boolean;
  targetReached: boolean;
  stage: 'lossless' | 'lossy-quality-dpi' | 'manual';
  jpegQuality?: number;
  requestedDpi?: number;
  targetDpi?: number;
  imagesDownsampled?: number;
  imagesSkipped?: number;
  imagesGrayscaled?: number;
  imagesRecompressed?: number;
  skipReasons?: Record<string, number>;
  grayscale?: boolean;
}

function formatSkipReasons(skipReasons?: Record<string, number>): string {
  if (!skipReasons) {
    return '';
  }
  const entries = Object.entries(skipReasons)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) {
    return '';
  }
  return ` (${entries.map(([reason, count]) => `${reason}: ${count}`).join(', ')})`;
}

function getActivePreset(dpi: number, quality: number): CompressionPresetId {
  const matched = COMPRESSION_PRESETS.find((preset) => preset.dpi === dpi && preset.quality === quality);
  return matched ? matched.id : 'custom';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} byte`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadFilename(originalName: string): string {
  const basename = originalName.split(/[\\/]/).pop() ?? '';
  const withoutExtension = basename.replace(/\.pdf$/i, '');
  const safeName = withoutExtension
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .trim();
  return `${safeName || 'dokumen'}_KN-Compressor.pdf`;
}

function describePdfError(error: unknown): string {
  if (error instanceof PdfLibraryLoadError) {
    return error.message;
  }
  if (error instanceof Error && /password/i.test(`${error.name} ${error.message}`)) {
    return 'PDF ini dilindungi kata sandi dan tidak dapat diproses.';
  }
  if (
    error instanceof Error &&
    /memory|allocation|array buffer/i.test(`${error.name} ${error.message}`)
  ) {
    return 'Perangkat kehabisan memori saat membaca PDF. Coba file yang lebih kecil.';
  }
  return 'PDF rusak atau strukturnya tidak dapat dibaca. Periksa file lalu coba lagi.';
}

async function inspectPdf(bytes: Uint8Array): Promise<number> {
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    standardFontDataUrl: '/pdfjs-standard-fonts/',
    enableXfa: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    stopAtErrors: true,
  });
  try {
    const pdf = await loadingTask.promise;
    return pdf.numPages;
  } finally {
    await loadingTask.destroy();
  }
}

function PdfPreview({
  bytes,
  label,
}: {
  bytes: ArrayBuffer | null;
  label: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [previewStatus, setPreviewStatus] = useState<'empty' | 'loading' | 'ready' | 'error'>(
    bytes ? 'loading' : 'empty',
  );

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<PdfJsLibrary['getDocument']> | undefined;
    let cancelRender: (() => void) | undefined;
    let loadingTaskDestroyed = false;

    const destroyLoadingTask = () => {
      if (loadingTask && !loadingTaskDestroyed) {
        loadingTaskDestroyed = true;
        void loadingTask.destroy();
      }
    };

    if (!bytes || !canvasRef.current) {
      setPreviewStatus('empty');
      return;
    }

    const canvas = canvasRef.current;
    setPreviewStatus('loading');

    const render = async () => {
      try {
        const pdfjs = await loadPdfJs();
        loadingTask = pdfjs.getDocument({
          data: new Uint8Array(bytes).slice(),
          standardFontDataUrl: '/pdfjs-standard-fonts/',
          enableXfa: false,
          useSystemFonts: false,
          useWorkerFetch: false,
          useWasm: false,
          stopAtErrors: true,
        });
        const pdf = await loadingTask.promise;
        if (cancelled) {
          return;
        }
        const page = await pdf.getPage(1);
        const initialViewport = page.getViewport({ scale: 1 });
        const scale = Math.min(1.15, 390 / initialViewport.width, 470 / initialViewport.height);
        const viewport = page.getViewport({ scale });
        const context = canvas.getContext('2d', { alpha: false });
        if (!context) {
          throw new Error('Canvas tidak tersedia.');
        }
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const task = page.render({
          canvas,
          canvasContext: context,
          viewport,
        });
        cancelRender = () => task.cancel();
        await task.promise;
        if (!cancelled) {
          setPreviewStatus('ready');
        }
      } catch {
        if (!cancelled) {
          setPreviewStatus('error');
        }
      } finally {
        destroyLoadingTask();
      }
    };

    void render();
    return () => {
      cancelled = true;
      cancelRender?.();
      destroyLoadingTask();
    };
  }, [bytes]);

  return (
    <div className="preview-paper" aria-label={label}>
      <canvas ref={canvasRef} aria-label={`${label}, halaman pertama`} />
      {previewStatus !== 'ready' && (
        <p className="preview-message">
          {previewStatus === 'loading' && 'Menyiapkan pratinjau…'}
          {previewStatus === 'empty' && 'Pratinjau akan muncul di sini'}
          {previewStatus === 'error' && 'Pratinjau halaman tidak tersedia'}
        </p>
      )}
    </div>
  );
}

function App() {
  const inputRef = useRef<HTMLInputElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const jobIdRef = useRef<string | null>(null);
  const selectionVersionRef = useRef(0);
  const [file, setFile] = useState<File | null>(null);
  const [sourceBytes, setSourceBytes] = useState<ArrayBuffer | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [mode, setMode] = useState<CompressionMode>('manual');
  const [targetMb, setTargetMb] = useState('');
  const [targetDpi, setTargetDpi] = useState(String(DEFAULT_IMAGE_DPI));
  const [jpegQuality, setJpegQuality] = useState(String(DEFAULT_MANUAL_JPEG_QUALITY));
  const [grayscale, setGrayscale] = useState(false);
  const [phase, setPhase] = useState<Phase>('empty');
  const [progress, setProgress] = useState<CompressionProgress | null>(null);
  const [losslessSize, setLosslessSize] = useState<number | null>(null);
  const [losslessRetained, setLosslessRetained] = useState(false);
  const [losslessTargetReached, setLosslessTargetReached] = useState(false);
  const [result, setResult] = useState<CompressionResult | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [dragging, setDragging] = useState(false);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);

  const isBusy =
    phase === 'reading' ||
    phase === 'lossless' ||
    phase === 'lossy' ||
    phase === 'cancelling';
  const sizeMb = file ? file.size / (1024 * 1024) : 0;
  const targetValue = Number(targetMb);
  const targetDpiValue = Number(targetDpi);
  const jpegQualityValue = Number(jpegQuality);
  const targetValid =
    Number.isFinite(targetValue) &&
    targetValue > 0 &&
    file !== null &&
    targetValue * 1024 * 1024 < file.size;
  const dpiValid =
    Number.isInteger(targetDpiValue) &&
    targetDpiValue >= MIN_IMAGE_DPI &&
    targetDpiValue <= MAX_IMAGE_DPI;
  const qualityValid =
    Number.isInteger(jpegQualityValue) &&
    jpegQualityValue >= MIN_MANUAL_JPEG_QUALITY &&
    jpegQualityValue <= MAX_JPEG_QUALITY;
  const canCompress =
    mode === 'manual' ? dpiValid && qualityValid : targetValid && dpiValid;
  const activePreset = getActivePreset(targetDpiValue, jpegQualityValue);
  useEffect(() => {
    if (!result?.targetReached) {
      setDownloadUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([result.bytes], { type: 'application/pdf' }));
    setDownloadUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [result]);

  useEffect(() => () => {
    workerRef.current?.terminate();
  }, []);

  function stopWorker() {
    if (workerRef.current) {
      workerRef.current.onmessage = null;
      workerRef.current.onerror = null;
      workerRef.current.terminate();
    }
    workerRef.current = null;
    jobIdRef.current = null;
  }

  function reset() {
    selectionVersionRef.current += 1;
    stopWorker();
    setFile(null);
    setSourceBytes(null);
    setPageCount(0);
    setTargetMb('');
    setTargetDpi(String(DEFAULT_IMAGE_DPI));
    setJpegQuality(String(DEFAULT_MANUAL_JPEG_QUALITY));
    setGrayscale(false);
    setPhase('empty');
    setProgress(null);
    setLosslessSize(null);
    setLosslessRetained(false);
    setLosslessTargetReached(false);
    setResult(null);
    setErrorMessage('');
    if (inputRef.current) {
      inputRef.current.value = '';
    }
  }

  async function acceptFile(candidate: File | undefined) {
    if (!candidate) {
      return;
    }
    if (isBusy) {
      setErrorMessage('Batalkan proses yang berjalan sebelum memilih file lain.');
      return;
    }

    reset();
    const selectionVersion = selectionVersionRef.current;

    if (candidate.size > MAX_INPUT_BYTES) {
      setErrorMessage('Ukuran PDF melebihi batas maksimum 100 MB.');
      return;
    }
    if (candidate.size === 0) {
      setErrorMessage('File kosong. Pilih PDF yang berisi halaman.');
      return;
    }

    setPhase('reading');
    try {
      const bytes = new Uint8Array(await candidate.arrayBuffer());
      if (selectionVersion !== selectionVersionRef.current) {
        return;
      }
      if (!hasPdfHeader(bytes)) {
        throw new Error('File yang dipilih bukan PDF yang valid.');
      }
      const pages = await inspectPdf(bytes);
      if (selectionVersion !== selectionVersionRef.current) {
        return;
      }
      if (pages < 1) {
        throw new Error('PDF rusak atau tidak memiliki halaman.');
      }
      setFile(candidate);
      setSourceBytes(bytes.buffer);
      setPageCount(pages);
      setTargetMb(String(Number((sizeMbForFile(candidate) * 0.7).toPrecision(6))));
      setPhase('ready');
      setProgress(null);
    } catch (error) {
      if (selectionVersion === selectionVersionRef.current) {
        setPhase('empty');
        setErrorMessage(
          error instanceof Error && error.message === 'File yang dipilih bukan PDF yang valid.'
            ? error.message
            : describePdfError(error),
        );
      }
    }
  }

  function handleDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragging(false);
    void acceptFile(event.dataTransfer.files[0]);
  }

  function applyPreset(dpi: number, quality: number) {
    setTargetDpi(String(dpi));
    setJpegQuality(String(quality));
    if (mode !== 'manual') {
      setMode('manual');
    }
    setErrorMessage('');
  }

  function startCompression() {
    if (!file || !sourceBytes || !canCompress) {
      setErrorMessage(
        mode === 'manual'
          ? `Masukkan DPI bulat ${MIN_IMAGE_DPI}–${MAX_IMAGE_DPI} dan kualitas gambar ${MIN_MANUAL_JPEG_QUALITY}%–${MAX_JPEG_QUALITY}%.`
          : `Masukkan target ukuran yang valid dan DPI bulat ${MIN_IMAGE_DPI}–${MAX_IMAGE_DPI}.`,
      );
      return;
    }
    setErrorMessage('');
    setResult(null);
    setLosslessSize(null);
    setLosslessRetained(false);
    setLosslessTargetReached(false);
    setProgress({ stage: 'validation', completed: 0, total: 1 });
    setPhase('lossless');

    try {
      const worker = new Worker(new URL('./compression/worker.ts', import.meta.url), {
        type: 'module',
      });
      const id = crypto.randomUUID();
      workerRef.current = worker;
      jobIdRef.current = id;
      worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
        const message = event.data;
        if (message.id !== jobIdRef.current) {
          return;
        }
        if (message.type === 'progress') {
          setProgress(message.progress);
          setPhase(
            message.progress.stage === 'lossy' || message.progress.stage === 'dpi'
              ? 'lossy'
              : 'lossless',
          );
        } else if (message.type === 'lossless-ready') {
          setPageCount(message.pageCount);
          setLosslessSize(message.losslessSizeBytes);
          setLosslessRetained(message.sourceRetained);
          setLosslessTargetReached(message.targetReached);
          setPhase('awaiting-lossy');
        } else if (message.type === 'complete') {
          stopWorker();
          if (message.pageCount) {
            setPageCount(message.pageCount);
          }
          setResult({
            bytes: message.output,
            sourceRetained: message.sourceRetained,
            targetReached: message.targetReached,
            stage: message.stage,
            jpegQuality: message.jpegQuality,
            requestedDpi: message.requestedDpi,
            targetDpi: message.targetDpi,
            imagesDownsampled: message.imagesDownsampled,
            imagesSkipped: message.imagesSkipped,
            imagesGrayscaled: message.imagesGrayscaled,
            imagesRecompressed: message.imagesRecompressed,
            skipReasons: message.skipReasons,
            grayscale: message.grayscale,
          });
          setPhase(message.targetReached ? 'complete' : 'target-unmet');
          setProgress(null);
        } else if (message.type === 'cancelled') {
          stopWorker();
          setPhase(file ? 'ready' : 'empty');
          setProgress(null);
          setLosslessSize(null);
          setErrorMessage('Proses kompresi dibatalkan. File asli tetap tersedia di perangkat ini.');
        } else {
          stopWorker();
          setPhase(file ? 'ready' : 'empty');
          setProgress(null);
          setErrorMessage(message.message);
        }
      };
      worker.onerror = () => {
        stopWorker();
        setPhase(file ? 'ready' : 'empty');
        setProgress(null);
        setErrorMessage('Worker kompresi berhenti secara tidak terduga. Coba lagi dengan PDF lain.');
      };
      const input = sourceBytes.slice(0);
      if (mode === 'manual') {
        worker.postMessage(
          {
            type: 'start-manual',
            id,
            input,
            targetDpi: targetDpiValue,
            jpegQuality: jpegQualityValue,
            grayscale,
          },
          [input],
        );
      } else {
        worker.postMessage(
          {
            type: 'start',
            id,
            input,
            targetMegabytes: targetValue,
            targetDpi: targetDpiValue,
            grayscale,
          },
          [input],
        );
      }
    } catch {
      stopWorker();
      setPhase('ready');
      setProgress(null);
      setErrorMessage('Worker kompresi tidak dapat dimulai di browser ini.');
    }
  }

  function continueLossyCompression() {
    const worker = workerRef.current;
    const id = jobIdRef.current;
    if (!worker || !id) {
      setErrorMessage('Proses kompresi sudah berakhir. Mulai kembali untuk mencoba lagi.');
      setPhase(file ? 'ready' : 'empty');
      return;
    }
    setPhase('lossy');
    worker.postMessage({ type: 'approve-lossy', id });
  }

  function keepLosslessResult() {
    const worker = workerRef.current;
    const id = jobIdRef.current;
    if (!worker || !id) {
      setErrorMessage('Hasil lossless tidak lagi tersedia. Mulai kembali untuk mencoba lagi.');
      setPhase(file ? 'ready' : 'empty');
      return;
    }
    worker.postMessage({ type: 'download-lossless', id });
  }

  function cancelCompression() {
    const worker = workerRef.current;
    const id = jobIdRef.current;
    if (!worker || !id) {
      stopWorker();
      setPhase(file ? 'ready' : 'empty');
      setProgress(null);
      setLosslessSize(null);
      setErrorMessage('Proses kompresi dibatalkan. File asli tetap tersedia di perangkat ini.');
      return;
    }

    setPhase('cancelling');
    setProgress({ stage: 'validation', completed: 0, total: 1 });
    setErrorMessage('');
    worker.postMessage({ type: 'cancel', id });
    window.setTimeout(() => {
      if (workerRef.current === worker) {
        stopWorker();
        setPhase(file ? 'ready' : 'empty');
        setProgress(null);
        setLosslessSize(null);
        setErrorMessage('Proses kompresi dibatalkan. File asli tetap tersedia di perangkat ini.');
      }
    }, 1500);
  }

  function retryWithAdjustedSettings() {
    setResult(null);
    setLosslessSize(null);
    setLosslessRetained(false);
    setLosslessTargetReached(false);
    setProgress(null);
    setErrorMessage('');
    setPhase('ready');
  }

  const overallProgress = progress
    ? progress.stage === 'validation'
      ? progress.completed * 5
      : progress.stage === 'lossless'
        ? 5 + (progress.completed / progress.total) * 35
        : 40 + (progress.completed / progress.total) * 60
    : 0;
  const progressLabel = progress
    ? phase === 'cancelling'
      ? 'Menghentikan proses dengan aman'
      : progress.stage === 'validation'
        ? 'Memeriksa struktur PDF'
        : progress.stage === 'lossless'
          ? 'Mengoptimalkan struktur PDF (lossless)'
          : progress.stage === 'dpi'
            ? `Memproses gambar${progress.dpi ? ` · ${progress.dpi} DPI` : ''}${progress.grayscale ? ' · Grayscale' : ''}`
            : `Mengompres gambar JPEG${progress.dpi ? ` · ${progress.dpi} DPI` : ''}${progress.quality ? ` · ${progress.quality}%` : ''}`
    : '';
  const reduction = file && result
    ? Math.max(0, ((file.size - result.bytes.byteLength) / file.size) * 100)
    : 0;

  return (
    <div className="app-shell">
      <header className="site-header">
        <a className="brand" href="/" aria-label="KN-Compressor, beranda">
          <span className="brand-mark" aria-hidden="true">KN</span>
          <span className="brand-name">KN-Compressor</span>
        </a>
        <div className="local-badge">
          <span className="status-dot" aria-hidden="true" />
          Diproses di perangkatmu
        </div>
      </header>

      <main>
        <section className="hero" aria-labelledby="page-title">
          <h1 id="page-title">Kompres PDF</h1>
          <p className="hero-description">
            Perkecil ukuran file PDF langsung di browser. File tidak diunggah ke server.
          </p>
        </section>

        <section className="workspace-card" aria-label="Alat kompres PDF">
          {!file && (
            <label
              className={`dropzone ${dragging ? 'dropzone-active' : ''} ${phase === 'reading' ? 'dropzone-busy' : ''}`}
              htmlFor="pdf-file"
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
            >
              <input
                ref={inputRef}
                id="pdf-file"
                className="visually-hidden"
                type="file"
                accept="application/pdf,.pdf"
                aria-label="Pilih satu file PDF"
                disabled={phase === 'reading'}
                onChange={(event) => {
                  void acceptFile(event.currentTarget.files?.[0]);
                  event.currentTarget.value = '';
                }}
              />
              <span className="upload-icon" aria-hidden="true"><PdfIcon /></span>
              <span className="dropzone-title">
                {phase === 'reading' ? 'Memeriksa PDF…' : 'Tarik dan lepas PDF di sini'}
              </span>
              <span className="dropzone-copy">atau pilih file dari perangkatmu</span>
              <span className="button button-primary upload-button">
                {phase === 'reading' ? 'Mohon tunggu' : 'Pilih file PDF'}
              </span>
              <span className="dropzone-limit">Maksimal 100 MB · Satu file PDF</span>
            </label>
          )}

          {file && (
            <div className="file-panel">
              <div className="file-heading">
                <div className="file-identity">
                  <span className="file-icon" aria-hidden="true"><PdfIcon /></span>
                  <div className="file-copy">
                    <strong title={file.name}>{file.name}</strong>
                    <span>{formatBytes(file.size)} <span className="dot-separator">·</span> {pageCount} halaman</span>
                  </div>
                </div>
                {!isBusy && phase !== 'awaiting-lossy' && (
                  <button className="button button-quiet" type="button" onClick={reset}>
                    Ganti file
                  </button>
                )}
              </div>

              {phase !== 'complete' && (
                <div className="settings-panel">
                  <div className="mode-tabs" role="tablist" aria-label="Mode kompresi">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'manual'}
                      className={`mode-tab ${mode === 'manual' ? 'mode-tab-active' : ''}`}
                      disabled={isBusy || phase === 'awaiting-lossy'}
                      onClick={() => {
                        setMode('manual');
                        setErrorMessage('');
                      }}
                    >
                      Kualitas &amp; DPI Manual
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'target'}
                      className={`mode-tab ${mode === 'target' ? 'mode-tab-active' : ''}`}
                      disabled={isBusy || phase === 'awaiting-lossy'}
                      onClick={() => {
                        setMode('target');
                        setErrorMessage('');
                      }}
                    >
                      Target Ukuran (MB)
                    </button>
                  </div>

                  {mode === 'manual' && (
                    <div className="preset-group">
                      <div className="preset-header">
                        <span className="control-label">Preset kompresi</span>
                        {activePreset === 'custom' && (
                          <span className="preset-custom-badge">Kustom</span>
                        )}
                      </div>
                      <div className="preset-grid" role="group" aria-label="Preset kompresi">
                        {COMPRESSION_PRESETS.map((preset) => {
                          const isActive = activePreset === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              className={`preset-card ${isActive ? 'preset-card-active' : ''}`}
                              disabled={isBusy || phase === 'awaiting-lossy'}
                              onClick={() => applyPreset(preset.dpi, preset.quality)}
                            >
                              <strong>{preset.label}</strong>
                              <span className="preset-desc">{preset.description}</span>
                              <span className="preset-meta">
                                {preset.dpi} DPI · {preset.quality}%
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="controls-grid">
                    {mode === 'target' && (
                      <div className="target-field">
                        <label htmlFor="target-size">Batas ukuran maksimum</label>
                        <div className="target-input-wrap">
                          <input
                            id="target-size"
                            type="number"
                            inputMode="decimal"
                            min="0"
                            max={sizeMb}
                            step="any"
                            value={targetMb}
                            disabled={isBusy || phase === 'awaiting-lossy'}
                            onChange={(event) => setTargetMb(event.target.value)}
                            aria-describedby="target-help"
                          />
                          <span>MB</span>
                        </div>
                        <small id="target-help">
                          Lebih kecil dari ukuran asli ({formatBytes(file.size)})
                        </small>
                      </div>
                    )}

                    <div className="target-field">
                      <div className="slider-label-row">
                        <label htmlFor="target-dpi">
                          {mode === 'manual' ? 'DPI (Resolusi gambar)' : 'Maksimum DPI gambar'}
                        </label>
                        <div className="target-input-wrap compact-input-wrap">
                          <input
                            id="target-dpi"
                            type="number"
                            inputMode="numeric"
                            min={MIN_IMAGE_DPI}
                            max={MAX_IMAGE_DPI}
                            step="1"
                            value={targetDpi}
                            disabled={isBusy || phase === 'awaiting-lossy'}
                            onChange={(event) => setTargetDpi(event.target.value)}
                            aria-describedby="dpi-help"
                          />
                          <span>DPI</span>
                        </div>
                      </div>
                      <input
                        className="range-slider"
                        type="range"
                        aria-label="Geser nilai DPI"
                        min={MIN_IMAGE_DPI}
                        max={300}
                        step="1"
                        value={Math.min(300, Math.max(MIN_IMAGE_DPI, Number.isFinite(targetDpiValue) ? targetDpiValue : DEFAULT_IMAGE_DPI))}
                        disabled={isBusy || phase === 'awaiting-lossy'}
                        onChange={(event) => setTargetDpi(event.target.value)}
                      />
                      <small id="dpi-help">
                        {mode === 'manual'
                          ? `${MIN_IMAGE_DPI}–${MAX_IMAGE_DPI} DPI (standar PDF24: 144 DPI)`
                          : `${MIN_IMAGE_DPI}–${MAX_IMAGE_DPI} DPI; dapat turun otomatis mengejar target`}
                      </small>
                    </div>

                    {mode === 'manual' && (
                      <div className="target-field">
                        <div className="slider-label-row">
                          <label htmlFor="jpeg-quality">Kualitas gambar</label>
                          <div className="target-input-wrap compact-input-wrap">
                            <input
                              id="jpeg-quality"
                              type="number"
                              inputMode="numeric"
                              min={MIN_MANUAL_JPEG_QUALITY}
                              max={MAX_JPEG_QUALITY}
                              step="1"
                              value={jpegQuality}
                              disabled={isBusy || phase === 'awaiting-lossy'}
                              onChange={(event) => setJpegQuality(event.target.value)}
                              aria-describedby="quality-help"
                            />
                            <span>%</span>
                          </div>
                        </div>
                        <input
                          className="range-slider"
                          type="range"
                          aria-label="Geser kualitas gambar"
                          min={MIN_MANUAL_JPEG_QUALITY}
                          max={MAX_JPEG_QUALITY}
                          step="1"
                          value={Math.min(MAX_JPEG_QUALITY, Math.max(MIN_MANUAL_JPEG_QUALITY, Number.isFinite(jpegQualityValue) ? jpegQualityValue : DEFAULT_MANUAL_JPEG_QUALITY))}
                          disabled={isBusy || phase === 'awaiting-lossy'}
                          onChange={(event) => setJpegQuality(event.target.value)}
                        />
                        <small id="quality-help">
                          1%–100% (makin kecil, ukuran file makin ringan)
                        </small>
                      </div>
                    )}
                  </div>

                  <div className="options-footer">
                    <div className="color-toggle-group" role="group" aria-label="Mode warna">
                      <span className="control-label">Warna gambar</span>
                      <div className="segmented-control">
                        <button
                          type="button"
                          className={`segment-btn ${!grayscale ? 'segment-btn-active' : ''}`}
                          disabled={isBusy || phase === 'awaiting-lossy'}
                          onClick={() => setGrayscale(false)}
                        >
                          Warna (Asli)
                        </button>
                        <button
                          type="button"
                          className={`segment-btn ${grayscale ? 'segment-btn-active' : ''}`}
                          disabled={isBusy || phase === 'awaiting-lossy'}
                          onClick={() => setGrayscale(true)}
                        >
                          Abu-abu (Grayscale)
                        </button>
                      </div>
                    </div>

                    <div className="action-slot">
                      {(phase === 'ready' || phase === 'target-unmet') && (
                        <button
                          className="button button-primary compress-button"
                          type="button"
                          disabled={!canCompress}
                          onClick={startCompression}
                        >
                          {phase === 'target-unmet' ? 'Coba lagi' : 'Kompres PDF'} <ArrowIcon />
                        </button>
                      )}
                      {isBusy && phase !== 'cancelling' && (
                        <button
                          className="button button-outline cancel-button"
                          type="button"
                          onClick={cancelCompression}
                        >
                          Batalkan
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              <div className="signature-note">
                <span aria-hidden="true"><ShieldIcon /></span>
                <p><strong>Catatan:</strong> kompresi dapat membuat tanda tangan digital pada PDF menjadi tidak valid.</p>
              </div>
            </div>
          )}

          {errorMessage && (
            <div className="alert alert-error" role="alert">
              <span aria-hidden="true"><AlertIcon /></span>
              <p>{errorMessage}</p>
              {file && !isBusy && (
                <button className="alert-dismiss" type="button" onClick={() => setErrorMessage('')} aria-label="Tutup pesan">
                  ×
                </button>
              )}
            </div>
          )}

          {isBusy && (
            <div className="progress-panel" aria-live="polite">
              <div className="progress-heading">
                <span>{progressLabel || 'Menyiapkan proses…'}</span>
                <span>{Math.round(overallProgress)}%</span>
              </div>
              <progress max="100" value={overallProgress} aria-label={progressLabel}>
                {Math.round(overallProgress)}%
              </progress>
              <p>File tetap berada di perangkatmu. Jangan tutup tab ini sampai selesai.</p>
            </div>
          )}

          {phase === 'awaiting-lossy' && (
            <div className="consent-panel" role="region" aria-labelledby="consent-title">
              <div className="consent-icon" aria-hidden="true"><CheckIcon /></div>
              <div className="consent-content">
                <h2 id="consent-title">Hasil lossless siap</h2>
                <p>
                  Optimasi tanpa kehilangan kualitas menghasilkan <strong>{formatBytes(losslessSize ?? 0)}</strong>
                  {losslessTargetReached ? ', sudah sesuai batas ukuran.' : ', masih di atas batas ukuran.'}
                  {' '}Jika dilanjutkan, gambar yang didukung akan diturunkan hingga maksimum{' '}
                  <strong>{targetDpiValue} DPI</strong>; DPI dapat turun otomatis hingga {MIN_IMAGE_DPI} bila perlu.
                  {' '}Kualitas JPEG disesuaikan untuk mengejar target{' '}
                  <strong>{formatBytes(Math.floor(targetValue * 1024 * 1024))}</strong>.
                </p>
                {losslessRetained && (
                  <p className="subtle-note">Hasil lossless lebih besar, jadi file asli yang dipertahankan.</p>
                )}
                <p className="subtle-note">
                  Teks dan vektor tetap utuh. Gambar dengan transparansi, color space kompleks, atau filter yang tidak didukung
                  akan dibiarkan tanpa perubahan. Unduhan hanya tersedia jika batas ukuran tercapai.
                </p>
                <div className="consent-actions">
                  <button className="button button-primary" type="button" onClick={continueLossyCompression}>
                    Terapkan DPI dan ukuran target <ArrowIcon />
                  </button>
                  {losslessTargetReached && (
                    <button className="button button-outline" type="button" onClick={keepLosslessResult}>
                      Gunakan hasil lossless
                    </button>
                  )}
                  <button className="button button-quiet" type="button" onClick={cancelCompression}>
                    Batalkan
                  </button>
                </div>
              </div>
            </div>
          )}

          {(phase === 'complete' || phase === 'target-unmet') && result && file && (
            <div className="result-panel" aria-live="polite">
              <div className={`result-banner ${result.targetReached ? 'result-success' : 'result-partial'}`}>
                <span aria-hidden="true">
                  {result.targetReached ? <CheckIcon /> : <AlertIcon />}
                </span>
                <div>
                  <strong>{result.targetReached ? 'PDF siap diunduh' : 'Target ukuran tidak tercapai'}</strong>
                  <p>
                    {result.targetReached
                      ? result.stage === 'manual'
                        ? 'Kompresi selesai dengan pengaturan pilihanmu.'
                        : 'Target ukuran berhasil dicapai.'
                      : `Batas ${formatBytes(Math.floor(targetValue * 1024 * 1024))}; hasil terbaik ${formatBytes(result.bytes.byteLength)}. Unduhan dinonaktifkan karena batas tidak tercapai.`}
                  </p>
                </div>
              </div>
              <div className="result-stats">
                <div><span>Ukuran asli</span><strong>{formatBytes(file.size)}</strong></div>
                <span className="stats-arrow" aria-hidden="true">→</span>
                <div><span>Ukuran hasil</span><strong>{formatBytes(result.bytes.byteLength)}</strong></div>
                <div className="reduction-stat">
                  <span>Pengurangan</span>
                  <strong>{reduction.toFixed(1)}%</strong>
                </div>
              </div>
              {result.sourceRetained && (
                <p className="subtle-note retained-note">
                  Optimasi akan membuat file lebih besar, jadi file asli dipertahankan.
                </p>
              )}
              {(result.stage === 'lossy-quality-dpi' || result.stage === 'manual') && (
                <p className="subtle-note quality-note">
                  DPI: {result.targetDpi}
                  {result.requestedDpi !== undefined && result.requestedDpi !== result.targetDpi
                    ? ` (diminta ${result.requestedDpi})`
                    : ''}
                  {result.jpegQuality !== undefined && ` · Kualitas JPEG: ${result.jpegQuality}%`}
                  {result.grayscale ? ' · Mode warna: Abu-abu (Grayscale)' : ' · Mode warna: Warna'}
                  {` · Gambar di-resize: ${result.imagesDownsampled ?? 0}`}
                  {(result.imagesRecompressed ?? 0) > 0 &&
                    ` · Dikompres ulang: ${result.imagesRecompressed}`}
                  {(result.imagesGrayscaled ?? 0) > 0 &&
                    ` · Diubah ke grayscale: ${result.imagesGrayscaled}`}
                  {(result.imagesSkipped ?? 0) > 0 &&
                    ` · Dilewati: ${result.imagesSkipped}${formatSkipReasons(result.skipReasons)}`}
                </p>
              )}
              {result.targetReached ? (
                <div className="result-actions">
                  <a
                    className="button button-primary download-button"
                    href={downloadUrl ?? undefined}
                    download={downloadFilename(file.name)}
                    aria-disabled={!downloadUrl}
                  >
                    Unduh {downloadFilename(file.name)} <DownloadIcon />
                  </a>
                  <div className="result-secondary-actions">
                    <button
                      className="button button-outline"
                      type="button"
                      onClick={retryWithAdjustedSettings}
                    >
                      Ubah pengaturan
                    </button>
                    <button className="button button-outline" type="button" onClick={reset}>
                      Kompres file lain
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <button
                    className="button button-outline another-button"
                    type="button"
                    onClick={retryWithAdjustedSettings}
                  >
                    Ubah target/DPI dan coba lagi
                  </button>
                  <button className="button button-outline another-button" type="button" onClick={reset}>
                    Kompres file lain
                  </button>
                </>
              )}
            </div>
          )}
        </section>

        {file && (
          <section className="comparison" aria-labelledby="comparison-title">
            <div className="section-heading">
              <div>
                <span className="section-kicker">PRATINJAU</span>
                <h2 id="comparison-title">Bandingkan halaman</h2>
              </div>
              <span className="page-chip">Halaman 1 dari {pageCount}</span>
            </div>
            <div className="preview-grid">
              <article className="preview-card">
                <div className="preview-card-heading">
                  <div><span className="preview-dot original-dot" /><h3>Asli</h3></div>
                  <span>{formatBytes(file.size)}</span>
                </div>
                <PdfPreview bytes={sourceBytes} label="Pratinjau PDF asli" />
              </article>
              <article className="preview-card">
                <div className="preview-card-heading">
                  <div><span className={`preview-dot ${result ? 'result-dot' : 'pending-dot'}`} /><h3>Hasil kompresi</h3></div>
                  <span>{result ? formatBytes(result.bytes.byteLength) : 'Menunggu kompresi'}</span>
                </div>
                <PdfPreview bytes={result?.bytes ?? null} label="Pratinjau PDF hasil kompresi" />
              </article>
            </div>
          </section>
        )}

        <section className="privacy-strip" aria-label="Privasi">
          <span className="privacy-icon" aria-hidden="true"><ShieldIcon /></span>
          <div>
            <strong>File tidak pernah meninggalkan perangkatmu.</strong>
            <p>Seluruh proses berlangsung lokal di browser. Tidak ada unggahan, akun, atau pelacak.</p>
          </div>
          <span className="privacy-check" aria-hidden="true"><CheckIcon /></span>
        </section>
      </main>

      <footer className="site-footer">
        <a className="footer-brand" href="/" aria-label="KN-Compressor, beranda">KN-Compressor</a>
        <span>Kompres PDF langsung di perangkatmu, file tidak diunggah.</span>
        <a className="footer-licenses" href="/licenses.html">Lisensi dan atribusi</a>
        <span className="footer-local"><span className="status-dot" aria-hidden="true" /> Pemrosesan lokal</span>
      </footer>
    </div>
  );
}

function sizeMbForFile(file: File): number {
  return file.size / (1024 * 1024);
}

function PdfIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6 3.75h8l4.25 4.5v12H6z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M14 4v4.5h4.25M8.5 15.5h7M8.5 12.5h7M8.5 18.5h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 3.5 19 6v5.2c0 4.5-2.9 7.7-7 9.3-4.1-1.6-7-4.8-7-9.3V6z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="m9 12 2 2 4-4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M4 10h11m-4-4 4 4-4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="m4.5 10.2 3.4 3.4 7.6-7.7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M10 3.5v9m0 0 3.3-3.3M10 12.5l-3.3-3.3M4 15v1.5h12V15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function AlertIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M10 3 18 17H2z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M10 7v4m0 2.5v.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

export default App;
