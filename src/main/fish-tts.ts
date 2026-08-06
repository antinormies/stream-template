import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Fish Audio TTS client (`s2.1-pro-free`, free unlimited under Fair Use).
 * Runs in the MAIN process like the LLM client: the renderer CSP only allows
 * `app://` and localhost, and keeping HTTP here keeps the pipeline independent
 * of renderer origin rules. Remote inference means the app holds no speech
 * model in memory (~zero CPU/RAM) at the cost of needing internet + an API key.
 *
 * The API key comes from `FISH_AUDIO_KEY` / `fish_audio_key` in `.env` (repo
 * root, gitignored) or the process environment. Returns a PCM WAV that is
 * decoded here into `{ samples, sampleRate }` — the same contract the local
 * F5 worker produces, so renderer playback and lip-sync are unchanged.
 */

export interface FishSynthesizeResult {
  samples: Float32Array
  sampleRate: number
}

export interface FishSynthesizeOptions {
  speed?: number
  onStatus?: (message: string) => void
}

const FISH_URL = 'https://api.fish.audio/v1/tts'
const DEFAULT_FISH_MODEL = 's2.1-pro-free'
const REQUEST_TIMEOUT_MS = 90_000

/** Parses `.env` from the app working directory into a flat map. */
function readEnvFile(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    const envPath = join(process.cwd(), '.env')
    if (!existsSync(envPath)) return out
    for (const raw of readFileSync(envPath, 'utf-8').split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq < 0) continue
      out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')
    }
  } catch {
    /* unreadable .env — online TTS simply unavailable */
  }
  return out
}

export function loadFishApiKey(): string | null {
  const file = readEnvFile()
  const fromEnv = process.env.FISH_AUDIO_KEY || process.env.fish_audio_key
  const fromFile = file['fish_audio_key'] ?? file['FISH_AUDIO_KEY']
  const value = fromEnv?.trim() || fromFile
  return value || null
}

/** Fish model id (header `model`), e.g. `s2.1-pro-free` or a custom model. */
export function loadFishModelId(): string {
  const file = readEnvFile()
  const fromEnv = process.env.FISH_AUDIO_MODEL_ID || process.env.fish_audio_model_id
  const fromFile = file['fish_audio_model_id'] ?? file['FISH_AUDIO_MODEL_ID']
  return fromEnv?.trim() || fromFile?.trim() || DEFAULT_FISH_MODEL
}

export class FishTts {
  private readonly apiKey: string
  private readonly modelId: string

  constructor(apiKey: string, modelId: string = loadFishModelId()) {
    this.apiKey = apiKey
    this.modelId = modelId
  }

  async synthesize(
    text: string,
    opts: FishSynthesizeOptions = {}
  ): Promise<FishSynthesizeResult> {
    const onStatus = opts.onStatus ?? (() => {})
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      onStatus('Sending to Fish Audio\u2026')
      const res = await fetch(FISH_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          model: this.modelId
        },
        body: JSON.stringify({ text, format: 'wav' }),
        signal: controller.signal
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw new Error(
          res.status === 401
            ? 'Fish Audio rejected the API key (401). Check fish_audio_key in .env.'
            : `Fish Audio ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`
        )
      }
      onStatus('Receiving audio\u2026')
      const wav = decodeWav(Buffer.from(await res.arrayBuffer()))
      const speed = opts.speed && opts.speed > 0 ? opts.speed : 1
      onStatus('Speech ready (Fish).')
      // Apply the speed slider by shifting the playback rate instead of
      // resampling: the renderer creates an AudioBuffer at this sampleRate,
      // so 44100 / speed plays faster/slower with unchanged pitch-correcting
      // the tempo just like the local engine's duration scaling.
      return {
        samples: wav.samples,
        sampleRate: Math.max(8000, Math.round(wav.sampleRate / speed))
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('Fish Audio request timed out.')
      }
      if (/fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|network/i.test(message)) {
        throw new Error('Cannot reach Fish Audio. Check the internet connection.')
      }
      throw err
    } finally {
      clearTimeout(timeout)
    }
  }
}

interface WavFmt {
  format: number
  channels: number
  sampleRate: number
  bitDepth: number
}

/** Parses the PCM WAV returned by Fish Audio into mono Float32 samples. */
function decodeWav(buf: Buffer): { samples: Float32Array; sampleRate: number } {
  if (buf.subarray(0, 4).toString('latin1') !== 'RIFF') {
    throw new Error('Fish Audio returned a non-WAV response.')
  }
  let offset = 12
  let fmt: WavFmt | null = null
  let data: Buffer | null = null
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('latin1')
    const size = buf.readUInt32LE(offset + 4)
    const bodyStart = offset + 8
    const body = buf.subarray(bodyStart, bodyStart + size)
    if (id === 'fmt ') {
      fmt = {
        format: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        bitDepth: body.readUInt16LE(14)
      }
    } else if (id === 'data') {
      data = body
    }
    offset = bodyStart + size + (size % 2)
  }
  if (!fmt || !data) throw new Error('Incomplete WAV response from Fish Audio.')

  const { format, channels, sampleRate, bitDepth } = fmt
  const bytesPerSample = Math.max(1, bitDepth / 8)
  const frameCount = Math.floor(data.length / (bytesPerSample * channels))
  const out = new Float32Array(frameCount)
  for (let f = 0; f < frameCount; f++) {
    let sum = 0
    for (let c = 0; c < channels; c++) {
      const byteOff = (f * channels + c) * bytesPerSample
      let s = 0
      if (format === 3) {
        s = bitDepth === 64 ? data.readDoubleLE(byteOff) : data.readFloatLE(byteOff)
      } else if (bitDepth === 8) {
        s = (data[byteOff] - 128) / 128
      } else if (bitDepth === 16) {
        s = data.readInt16LE(byteOff) / 32768
      } else if (bitDepth === 24) {
        const i = (data[byteOff] | (data[byteOff + 1] << 8) | (data[byteOff + 2] << 16)) << 8 >> 8
        s = i / 8388608
      } else if (bitDepth === 32) {
        s = data.readInt32LE(byteOff) / 2147483648
      }
      sum += s
    }
    out[f] = sum / channels
  }
  return { samples: out, sampleRate }
}
