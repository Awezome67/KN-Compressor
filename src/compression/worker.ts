import { QpdfCompressionEngine } from './qpdf-engine';
import {
  compressImagesToTarget,
  compressLossless,
  compressWithManualSettings,
} from './strategy';
import {
  COMPRESSION_TIMEOUT_MS,
  CompressionError,
  type CompressionProgress,
  type LosslessResult,
  type LossyResult,
} from './types';

type StartMessage = {
  type: 'start';
  id: string;
  input: ArrayBuffer;
  targetMegabytes: number;
  targetDpi: number;
  grayscale?: boolean;
};

type StartManualMessage = {
  type: 'start-manual';
  id: string;
  input: ArrayBuffer;
  targetDpi: number;
  jpegQuality: number;
  grayscale: boolean;
};

type ContinueMessage = {
  type: 'approve-lossy' | 'download-lossless';
  id: string;
};

type CancelMessage = {
  type: 'cancel';
  id: string;
};

type IncomingMessage = StartMessage | StartManualMessage | ContinueMessage | CancelMessage;

interface Job {
  id: string;
  input: Uint8Array;
  targetBytes: number;
  targetDpi: number;
  grayscale: boolean;
  pageCount: number;
  lossless: LosslessResult;
  engine: QpdfCompressionEngine;
  state: 'awaiting-choice' | 'processing';
  timeout?: ReturnType<typeof setTimeout>;
}

const workerScope = self as DedicatedWorkerGlobalScope;
let currentJob: Job | undefined;
let activeJobId: string | undefined;
let activeEngine: QpdfCompressionEngine | undefined;
let activeInput: Uint8Array | undefined;

function postError(id: string, error: unknown): void {
  const compressionError =
    error instanceof CompressionError
      ? error
      : new CompressionError('ENGINE_FAILED', 'Terjadi kesalahan saat memproses PDF.', {
          cause: error,
        });
  workerScope.postMessage({
    type: 'error',
    id,
    code: compressionError.code,
    message: compressionError.message,
  });
}

function postProgress(id: string, progress: CompressionProgress): void {
  workerScope.postMessage({ type: 'progress', id, progress });
}

async function releaseJob(): Promise<void> {
  if (!currentJob) {
    return;
  }

  const job = currentJob;
  currentJob = undefined;
  if (activeJobId === job.id) {
    activeJobId = undefined;
  }
  if (activeEngine === job.engine) {
    activeEngine = undefined;
    activeInput = undefined;
  }
  clearTimeout(job.timeout);
  job.input.fill(0);
  await job.engine.destroy();
}

async function finishWithBytes(
  id: string,
  result: LosslessResult | LossyResult,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const job = currentJob;
  if (!job || job.id !== id) {
    return;
  }

  const output =
    result.bytes.buffer === job.input.buffer
      ? result.bytes.slice()
      : result.bytes;
  await releaseJob();
  workerScope.postMessage(
    {
      type: 'complete',
      id,
      output: output.buffer,
      sizeBytes: output.byteLength,
      sourceRetained: result.sourceRetained,
      targetReached: result.targetReached,
      ...extra,
    },
    [output.buffer],
  );
}

function clearTimedOutJob(
  id: string,
  input: Uint8Array,
  engine: QpdfCompressionEngine,
): void {
  if (currentJob?.id === id) {
    const job = currentJob;
    currentJob = undefined;
    clearTimeout(job.timeout);
    job.input.fill(0);
    if (activeEngine === job.engine) {
      activeEngine = undefined;
      activeInput = undefined;
    }
    void job.engine.destroy().then(
      () => {
        if (activeJobId === id) {
          activeJobId = undefined;
        }
        postError(
          id,
          new CompressionError('TIMEOUT', 'Proses kompresi melewati batas waktu 5 menit.'),
        );
      },
      (error: unknown) => {
        if (activeJobId === id) {
          activeJobId = undefined;
        }
        postError(id, error);
      },
    );
  } else {
    input.fill(0);
    if (activeEngine === engine) {
      activeEngine = undefined;
      activeInput = undefined;
    }
    void engine.destroy().then(
      () => {
        if (activeJobId === id) {
          activeJobId = undefined;
        }
        postError(
          id,
          new CompressionError('TIMEOUT', 'Proses kompresi melewati batas waktu 5 menit.'),
        );
      },
      (error: unknown) => {
        if (activeJobId === id) {
          activeJobId = undefined;
        }
        postError(id, error);
      },
    );
  }
}

async function startJob(message: StartMessage): Promise<void> {
  if (activeJobId) {
    postError(
      message.id,
      new CompressionError('ENGINE_FAILED', 'Masih ada proses kompresi yang berjalan.'),
    );
    return;
  }

  activeJobId = message.id;
  const input = new Uint8Array(message.input);
  const engine = new QpdfCompressionEngine();
  activeInput = input;
  activeEngine = engine;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    timeout = setTimeout(
      () => {
        timedOut = true;
        clearTimedOutJob(message.id, input, engine);
      },
      COMPRESSION_TIMEOUT_MS,
    );
    const { pageCount, result, targetBytes } = await compressLossless(
      engine,
      input,
      message.targetMegabytes,
      (progress) => postProgress(message.id, progress),
    );
    if (timedOut) {
      return;
    }

    currentJob = {
      id: message.id,
      input,
      targetBytes,
      targetDpi: message.targetDpi,
      grayscale: Boolean(message.grayscale),
      pageCount,
      lossless: result,
      engine,
      state: 'awaiting-choice',
      timeout,
    };

    workerScope.postMessage({
      type: 'lossless-ready',
      id: message.id,
      pageCount,
      originalSizeBytes: input.byteLength,
      losslessSizeBytes: result.bytes.byteLength,
      targetReached: result.targetReached,
      sourceRetained: result.sourceRetained,
    });

  } catch (error) {
    if (timedOut) {
      return;
    }
    if (timeout) {
      clearTimeout(timeout);
    }
    if (currentJob?.id === message.id) {
      await releaseJob();
    } else {
      if (activeJobId === message.id) {
        activeJobId = undefined;
      }
      if (activeEngine === engine) {
        activeEngine = undefined;
        activeInput = undefined;
      }
      input.fill(0);
      await engine.destroy();
    }
    postError(message.id, error);
  }
}

async function startManualJob(message: StartManualMessage): Promise<void> {
  if (activeJobId) {
    postError(
      message.id,
      new CompressionError('ENGINE_FAILED', 'Masih ada proses kompresi yang berjalan.'),
    );
    return;
  }

  activeJobId = message.id;
  const input = new Uint8Array(message.input);
  const engine = new QpdfCompressionEngine();
  activeInput = input;
  activeEngine = engine;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    timeout = setTimeout(
      () => {
        timedOut = true;
        clearTimedOutJob(message.id, input, engine);
      },
      COMPRESSION_TIMEOUT_MS,
    );
    const { pageCount, result } = await compressWithManualSettings(
      engine,
      input,
      {
        targetDpi: message.targetDpi,
        jpegQuality: message.jpegQuality,
        grayscale: message.grayscale,
      },
      (progress) => postProgress(message.id, progress),
    );
    if (timedOut) {
      return;
    }

    clearTimeout(timeout);
    if (activeJobId === message.id) {
      activeJobId = undefined;
    }
    if (activeEngine === engine) {
      activeEngine = undefined;
      activeInput = undefined;
    }
    const output =
      result.bytes.buffer === input.buffer
        ? result.bytes.slice()
        : result.bytes;
    input.fill(0);
    await engine.destroy();
    workerScope.postMessage(
      {
        type: 'complete',
        id: message.id,
        output: output.buffer,
        sizeBytes: output.byteLength,
        sourceRetained: result.sourceRetained,
        targetReached: true,
        stage: 'manual',
        pageCount,
        jpegQuality: result.jpegQuality,
        requestedDpi: result.requestedDpi,
        targetDpi: result.targetDpi,
        imagesDownsampled: result.imagesDownsampled,
        imagesSkipped: result.imagesSkipped,
        imagesGrayscaled: result.imagesGrayscaled,
        imagesRecompressed: result.imagesRecompressed,
        skipReasons: result.skipReasons,
        grayscale: result.grayscale,
      },
      [output.buffer],
    );
  } catch (error) {
    if (timedOut) {
      return;
    }
    if (timeout) {
      clearTimeout(timeout);
    }
    if (activeJobId === message.id) {
      activeJobId = undefined;
    }
    if (activeEngine === engine) {
      activeEngine = undefined;
      activeInput = undefined;
    }
    input.fill(0);
    await engine.destroy();
    postError(message.id, error);
  }
}

async function continueJob(message: ContinueMessage): Promise<void> {
  const job = currentJob;
  if (!job || job.id !== message.id) {
    postError(
      message.id,
      new CompressionError('ENGINE_FAILED', 'Proses kompresi ini sudah berakhir.'),
    );
    return;
  }

  if (job.state !== 'awaiting-choice') {
    postError(
      message.id,
      new CompressionError('ENGINE_FAILED', 'Pilihan kompresi untuk proses ini sudah diterima.'),
    );
    return;
  }

  if (message.type === 'download-lossless') {
    await finishWithBytes(message.id, job.lossless, { stage: 'lossless' });
    return;
  }

  job.state = 'processing';
  clearTimeout(job.timeout);
  job.timeout = setTimeout(
    () => clearTimedOutJob(job.id, job.input, job.engine),
    COMPRESSION_TIMEOUT_MS,
  );
  try {
    const result = await compressImagesToTarget(
      job.engine,
      job.lossless.bytes,
      job.targetBytes,
      job.targetDpi,
      (progress) => postProgress(message.id, progress),
      job.grayscale,
    );
    if (currentJob !== job) {
      return;
    }
    await finishWithBytes(message.id, result, {
      stage: 'lossy-quality-dpi',
      jpegQuality: result.jpegQuality,
      requestedDpi: result.requestedDpi,
      targetDpi: result.targetDpi,
      imagesDownsampled: result.imagesDownsampled,
      imagesSkipped: result.imagesSkipped,
      imagesGrayscaled: result.imagesGrayscaled,
      imagesRecompressed: result.imagesRecompressed,
      skipReasons: result.skipReasons,
      grayscale: result.grayscale,
    });
  } catch (error) {
    if (currentJob?.id === message.id) {
      await releaseJob();
      postError(message.id, error);
    }
  }
}

async function cancelJob(message: CancelMessage): Promise<void> {
  if (activeJobId !== message.id || !activeEngine) {
    return;
  }

  const engine = activeEngine;
  const input = currentJob?.input ?? activeInput;
  const timeout = currentJob?.timeout;
  currentJob = undefined;
  activeJobId = undefined;
  activeEngine = undefined;
  activeInput = undefined;
  clearTimeout(timeout);
  input?.fill(0);
  await engine.destroy();
  workerScope.postMessage({ type: 'cancelled', id: message.id });
  workerScope.close();
}

workerScope.addEventListener('message', (event: MessageEvent<IncomingMessage>) => {
  const message = event.data;
  if (message.type === 'start') {
    void startJob(message);
  } else if (message.type === 'start-manual') {
    void startManualJob(message);
  } else if (message.type === 'cancel') {
    void cancelJob(message);
  } else {
    void continueJob(message);
  }
});

workerScope.addEventListener('messageerror', () => {
  if (currentJob) {
    void releaseJob();
  }
});

export {};
