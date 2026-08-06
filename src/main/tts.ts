import { utilityProcess, type UtilityProcess } from 'electron'
import { fileURLToPath } from 'node:url'

/**
 * TTS client. Owns a `utilityProcess.fork` child running the F5-TTS ONNX
 * pipeline (`tts.worker.ts`) in a SEPARATE OS process. onnxruntime-node's
 * `run()` blocks its calling thread and saturates the iGPU for the whole
 * NFE-step denoise loop, so the child must never share a process with the
 * Electron main thread or the renderer's MediaPipe segmentation.
 */

export interface SynthesizeResult {
  samples: Float32Array
  sampleRate: number
}

export interface SynthesizeOptions {
  speed?: number
  nfeSteps?: number
  refWav?: string
  refText?: string
  onStatus?: (message: string) => void
}

interface PendingJob {
  resolve: (result: SynthesizeResult) => void
  reject: (err: Error) => void
  onStatus?: (message: string) => void
}

export class TtsEngine {
  private child: UtilityProcess | null = null
  private readonly modelDir: string
  private nextId = 0
  private readonly pending = new Map<number, PendingJob>()

  constructor(modelDir: string) {
    this.modelDir = modelDir
  }

  private ensureChild(): UtilityProcess {
    if (this.child) return this.child
    const child = utilityProcess.fork(
      fileURLToPath(new URL('./tts.worker.js', import.meta.url)),
      [],
      {
        serviceName: 'f5-tts',
        env: { ...process.env, TTS_MODEL_DIR: this.modelDir },
        stdio: 'inherit'
      }
    )
    child.on('message', (msg) => {
      const m = msg as {
        id: number
        type: string
        message?: string
        samples?: Float32Array
        sampleRate?: number
      }
      const job = this.pending.get(m.id)
      if (!job) return
      if (m.type === 'status') {
        job.onStatus?.(m.message ?? '')
      } else if (m.type === 'result') {
        this.pending.delete(m.id)
        job.resolve({ samples: m.samples as Float32Array, sampleRate: m.sampleRate as number })
      } else if (m.type === 'error') {
        this.pending.delete(m.id)
        job.reject(new Error(m.message ?? 'TTS engine error'))
      }
    })
    child.on('error', (err) => {
      const message = (err as { message?: string }).message ?? String(err)
      this.failAll(new Error(`TTS engine error: ${message}`))
    })
    child.on('exit', (code) => {
      if (code !== 0) this.failAll(new Error(`TTS engine exited with code ${code}`))
      this.child = null
    })
    this.child = child
    return child
  }

  private failAll(err: Error): void {
    for (const [id, job] of this.pending) {
      this.pending.delete(id)
      job.reject(err)
    }
  }

  synthesize(text: string, opts: SynthesizeOptions = {}): Promise<SynthesizeResult> {
    const id = ++this.nextId
    const { onStatus, ...forwarded } = opts
    return new Promise<SynthesizeResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onStatus })
      this.ensureChild().postMessage({ id, text, opts: forwarded })
    })
  }

  dispose(): void {
    this.failAll(new Error('TTS engine disposed'))
    this.child?.kill()
    this.child = null
  }
}
