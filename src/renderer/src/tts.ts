/**
 * Renderer-side TTS client. Actual inference runs in the Electron MAIN process
 * (src/main/tts.ts, onnxruntime-node) because onnxruntime-web's WASM backend
 * can't initialize inside Electron's renderer (no SharedArrayBuffer / workers).
 * Here we just send text over IPC and play the returned audio buffer.
 */

export interface TtsAudio {
  samples: Float32Array
  sampleRate: number
}

export interface VoiceInfo {
  id: string
  label: string
}

export interface SpeakOptions {
  speed?: number
  nfeSteps?: number
  refWav?: string
  refText?: string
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

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler)
    return () => this.statusHandlers.delete(handler)
  }

  private emit(message: string): void {
    for (const h of this.statusHandlers) h(message)
  }

  listVoices(): VoiceInfo[] {
    return this.manifest?.voices ?? []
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
    const onStatus = opts.onStatus ?? ((m) => this.emit(m))
    if (!this.manifest) await this.loadManifest()
    onStatus('Requesting speech…')
    const res = await window.api.ttsSpeak({
      text,
      speed: opts.speed,
      nfeSteps: opts.nfeSteps,
      refWav: opts.refWav,
      refText: opts.refText
    })
    return {
      samples: new Float32Array(res.samples),
      sampleRate: res.sampleRate
    }
  }
}

export const tts = new TtsEngine()
