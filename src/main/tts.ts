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
  /** Kept so the job can be re-sent to a fresh child after a crash. */
  request: { id: number; text: string; opts: Omit<SynthesizeOptions, 'onStatus'> }
  attempts: number
}

/**
 * The worker occasionally dies mid-job (observed: exit 133 / SIGTRAP) when the
 * machine is under heavy combined load — camera segmentation, Live2D and the
 * docked chat page all competing with a multi-threaded CPU inference pass. The
 * failure is transient: a fresh child normally completes the same text, so each
 * job gets one retry before the caller sees an error. Without this a crash
 * silently drops a chat reply.
 */
const MAX_ATTEMPTS = 2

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
      this.child = null
      if (code === 0) return
      this.recover(new Error(`TTS engine exited with code ${code}`))
    })
    this.child = child
    return child
  }

  /** Re-runs jobs that still have an attempt left; fails the rest. */
  private recover(err: Error): void {
    const jobs = [...this.pending.values()]
    this.pending.clear()
    for (const job of jobs) {
      if (job.attempts >= MAX_ATTEMPTS) {
        job.reject(err)
        continue
      }
      job.attempts += 1
      job.onStatus?.('Speech engine restarted, retrying\u2026')
      this.pending.set(job.request.id, job)
      try {
        this.ensureChild().postMessage(job.request)
      } catch (spawnErr) {
        this.pending.delete(job.request.id)
        job.reject(spawnErr instanceof Error ? spawnErr : new Error(String(spawnErr)))
      }
    }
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
    const request = { id, text, opts: forwarded }
    return new Promise<SynthesizeResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onStatus, request, attempts: 1 })
      this.ensureChild().postMessage(request)
    })
  }

  dispose(): void {
    this.failAll(new Error('TTS engine disposed'))
    this.child?.kill()
    this.child = null
  }
}
