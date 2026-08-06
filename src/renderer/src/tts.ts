/**
 * Renderer-side TTS client. Actual inference runs in the Electron MAIN process
 * (src/main/tts.ts, onnxruntime-node) because onnxruntime-web's WASM backend
 * can't initialize inside Electron's renderer (no SharedArrayBuffer / workers).
 * Here we just send text over IPC and play the returned audio buffer.
 *
 * Live progress arrives over the `tts:status` IPC push channel (window.api
 * .onTtsStatus); the renderer must subscribe so the status line reflects what
 * the worker is actually doing (loading → preprocessing → denoising steps →
 * decoding), not just "Requesting speech…".
 */

import type { Emotion } from '@shared/chat'

export interface TtsAudio {
  samples: Float32Array
  sampleRate: number
}

export type TtsEngineId = 'online' | 'local'

export interface VoiceInfo {
  id: string
  label: string
}

export interface SpeakOptions {
  speed?: number
  nfeSteps?: number
  refWav?: string
  refText?: string
  /** 'online' = Edge TTS (free, needs internet), 'local' = on-disk F5 ONNX. */
  engine?: TtsEngineId
  /** Edge voice (online engine only), e.g. `id-ID-GadisNeural`. */
  voice?: string
  /** Drives Edge prosody (online engine only). */
  emotion?: Emotion
  onStatus?: (message: string) => void
}

type StatusHandler = (message: string) => void

interface TtsManifest {
  voices: { id: string; label: string }[]
  out_sample_rate: number
}

class TtsEngine {
  private statusHandlers = new Set<StatusHandler>()
  private manifest: TtsManifest | null = null
  /** Routes `tts:status` pushes to the currently-active speak() call's handler. */
  private activeStatus: ((message: string) => void) | null = null
  private unsubIpcStatus: (() => void) | null = null

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler)
    return () => this.statusHandlers.delete(handler)
  }

  private emit(message: string): void {
    for (const h of this.statusHandlers) h(message)
  }

  private ensureStatusSubscription(): void {
    if (this.unsubIpcStatus) return
    this.unsubIpcStatus = window.api.onTtsStatus((message) => {
      // Route to the in-flight speak() if it provided a callback, else emit
      // globally so onStatus() subscribers still see live progress.
      if (this.activeStatus) this.activeStatus(message)
      else this.emit(message)
    })
  }

  listVoices(): VoiceInfo[] {
    return this.manifest?.voices ?? []
  }

  /** Reports which engines are usable right now (online needs the .env key). */
  engineInfo(): Promise<{ onlineAvailable: boolean }> {
    return window.api.ttsInfo()
  }

  private async loadManifest(): Promise<void> {
    try {
      const res = await fetch('app://resources/tts/f5-id/tts-manifest.json')
      if (res.ok) this.manifest = (await res.json()) as TtsManifest
    } catch {
      /* manifest is optional for synthesis */
    }
  }

  async speak(text: string, opts: SpeakOptions = {}): Promise<TtsAudio> {
    this.ensureStatusSubscription()
    const onStatus = opts.onStatus ?? ((m) => this.emit(m))
    if (!this.manifest) await this.loadManifest()
    onStatus('Requesting speech…')
    this.activeStatus = onStatus
    try {
      const res = await window.api.ttsSpeak({
        text,
        speed: opts.speed,
        nfeSteps: opts.nfeSteps,
        refWav: opts.refWav,
        refText: opts.refText,
        engine: opts.engine,
        voice: opts.voice,
        emotion: opts.emotion
      })
      return {
        samples: new Float32Array(res.samples),
        sampleRate: res.sampleRate
      }
    } finally {
      this.activeStatus = null
    }
  }
}

export const tts = new TtsEngine()
