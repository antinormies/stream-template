import { Communicate, NoAudioReceived, WebSocketError } from 'edge-tts-universal'
import { MPEGDecoder } from 'mpg123-decoder'
import type { Emotion } from '../shared/chat'

/**
 * Edge TTS client (Microsoft's free unlimited neural voices over the WebSocket
 * service Edge uses for aloud). Runs in the MAIN process like the LLM client:
 * the renderer CSP only allows `app://` + localhost, and keeping the HTTP/WS
 * here keeps the pipeline independent of renderer origin rules. No API key, no
 * account, no app-held speech model (zero local CPU/RAM) — just internet.
 *
 * Returns `{ samples, sampleRate }`, the same contract the local F5 worker and
 * the old Fish client produced, so renderer playback and lip-sync are
 * unchanged. Edge emits each utterance as MP3 (24 kHz mono); it is decoded to
 * PCM float through `mpg123-decoder` (wasm inlined in JS, so it bundles cleanly
 * into the single-file main bundle).
 *
 * Language note: each Edge voice is locked to one language (unlike Fish's
 * auto-detect). Pick the voice that matches the stream language in the UI.
 */

export interface EdgeSynthesizeResult {
  samples: Float32Array
  sampleRate: number
}

export interface EdgeSynthesizeOptions {
  speed?: number
  voice?: string
  /** Drives prosody (rate/pitch/volume) so the delivery matches the emotion. */
  emotion?: Emotion
  onStatus?: (message: string) => void
}

/**
 * Emotion -> SSML prosody. Works on every Edge voice (unlike `express-as`
 * styles, which Indonesian voices lack), so the delivery matches the avatar's
 * expression without needing per-voice style support.
 */
const EMOTION_PROSODY: Record<Emotion, { rate?: string; pitch?: string; volume?: string }> = {
  neutral: {},
  happy: { rate: '+8%', pitch: '+5Hz', volume: '+0%' },
  excited: { rate: '+18%', pitch: '+10Hz', volume: '+5%' },
  sad: { rate: '-15%', pitch: '-8Hz', volume: '-5%' },
  angry: { rate: '+12%', pitch: '-6Hz', volume: '+12%' },
  surprised: { rate: '+8%', pitch: '+15Hz', volume: '+5%' },
  laughing: { rate: '+12%', pitch: '+9Hz', volume: '+0%' }
}

/** Indonesian female/male defaults — the stream language by default. */
export const EDGE_DEFAULT_VOICE = 'id-ID-GadisNeural'
export const EDGE_VOICES = [
  'id-ID-GadisNeural',
  'id-ID-ArdiNeural',
  'en-US-AriaNeural',
  'en-US-GuyNeural',
  'en-GB-SoniaNeural',
  'en-GB-RyanNeural',
  'vi-VN-HoaiMyNeural',
  'ja-JP-NanamiNeural',
  'ko-KR-SunHiNeural',
  'zh-CN-XiaoxiaoNeural'
] as const

const CONNECT_TIMEOUT_MS = 30_000

export class EdgeTts {
  constructor() {
    /* stateless — voice is per-call */
  }

  async synthesize(text: string, opts: EdgeSynthesizeOptions = {}): Promise<EdgeSynthesizeResult> {
    const onStatus = opts.onStatus ?? (() => {})
    const voice = opts.voice?.trim() || EDGE_DEFAULT_VOICE

    onStatus('Sending to Edge TTS\u2026')
    const communicate = new Communicate(text, {
      voice,
      connectionTimeout: CONNECT_TIMEOUT_MS,
      ...(EMOTION_PROSODY[opts.emotion ?? 'neutral'] ?? {})
    })

    const parts: Buffer[] = []
    try {
      for await (const chunk of communicate.stream()) {
        if (chunk.type === 'audio' && chunk.data && chunk.data.length > 0) {
          parts.push(chunk.data)
        }
      }
    } catch (err) {
      throw this.translateError(err)
    }
    if (parts.length === 0) {
      throw new Error('Edge TTS returned no audio.')
    }

    onStatus('Receiving audio\u2026')
    const pcm = await decodeMp3(Buffer.concat(parts))
    const speed = opts.speed && opts.speed > 0 ? opts.speed : 1
    onStatus('Speech ready (Edge TTS).')
    // Shift the sampleRate like the other engines so the renderer's AudioBuffer
    // plays faster/slower with pitch-corrected tempo.
    return {
      samples: pcm.samples,
      sampleRate: Math.max(8000, Math.round(pcm.sampleRate / speed))
    }
  }

  private translateError(err: unknown): Error {    if (err instanceof NoAudioReceived) {
      return new Error('Edge TTS returned no audio.')
    }
    if (err instanceof WebSocketError) {
      return new Error('Cannot reach Edge TTS. Check the internet connection.')
    }
    const message = err instanceof Error ? err.message : String(err)
    if (/network|getaddrinfo|ECONNREFUSED|ENOTFOUND|timeout/i.test(message)) {
      return new Error('Cannot reach Edge TTS. Check the internet connection.')
    }
    return new Error(message)
  }
}

/** Decodes a full MP3 utterance to mono PCM float. */
async function decodeMp3(mp3: Buffer): Promise<{ samples: Float32Array; sampleRate: number }> {
  const decoder = new MPEGDecoder()
  try {
    await decoder.ready
    const { channelData, sampleRate } = decoder.decode(mp3)
    const samples =
      channelData.length > 1
        ? downmix(channelData)
        : (channelData[0] ?? new Float32Array(0))
    return { samples, sampleRate }
  } finally {
    decoder.free()
  }
}

function downmix(channelData: Float32Array[]): Float32Array {
  const len = Math.min(...channelData.map((c) => c.length))
  const out = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    let sum = 0
    for (const channel of channelData) sum += channel[i]
    out[i] = sum / channelData.length
  }
  return out
}