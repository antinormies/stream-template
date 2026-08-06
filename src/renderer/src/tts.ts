import * as ort from 'onnxruntime-web'

/**
 * Offline Bahasa Indonesia TTS via F5-TTS (ONNX, onnxruntime-web / WASM).
 *
 * The model is the DakeQQ/F5-TTS-ONNX export (F5_Preprocess.onnx,
 * F5_Transformer.onnx, F5_Decode.onnx) of an Indonesian fine-tune. Inference,
 * playback and lip-sync all run in the renderer so no audio IPC is needed.
 *
 * Pipeline (mirrors Inference_F5_TTS_ONNX.py):
 *   preprocess(audio[int16], text_ids[int32], max_duration[int64])
 *     -> { noise, rope_cos, rope_sin, cat_mel_text, cat_mel_text_drop,
 *          ref_signal_len, rms_scale, ref_mel_tail }
 *   transformer.denoise_loop(state, step, constants...) x NFE steps
 *   decode(state, ref_signal_len, rms_scale, ref_mel_tail) -> waveform
 *
 * Licensing: F5 base weights and Indo fine-tunes are CC-BY-NC. Personal use
 * only, not commercial. See resources/tts/f5-id/README.md.
 */

const MODEL_DIR = 'app://resources/tts/f5-id'

// Default fallback geometry (overridden by tts-manifest.json at load time).
const DEFAULT_MANIFEST = {
  model_series: 'indo',
  sample_rate: 24000,
  in_sample_rate: 24000,
  out_sample_rate: 24000,
  hop_length: 256,
  nfe_step: 32,
  max_signal_length: 4096,
  model_file_name_preprocess: 'F5_Preprocess.onnx',
  model_file_name_transformer: 'F5_Transformer.onnx',
  model_file_name_decode: 'F5_Decode.onnx'
}

interface TtsManifest {
  model_series: string
  sample_rate: number
  in_sample_rate: number
  out_sample_rate: number
  hop_length: number
  nfe_step: number
  max_signal_length: number
  model_file_name_preprocess: string
  model_file_name_transformer: string
  model_file_name_decode: string
  voices: { id: string; label: string; ref_wav: string; ref_text: string }[]
}

export interface SpeakOptions {
  refWavUrl?: string
  refText?: string
  speed?: number
  nfeSteps?: number
  onStatus?: (message: string) => void
}

export interface TtsAudio {
  samples: Float32Array
  sampleRate: number
}

export interface VoiceInfo {
  id: string
  label: string
}

type StatusHandler = (message: string) => void

interface LoadedModel {
  manifest: TtsManifest
  vocab: Map<string, number>
  preprocess: ort.InferenceSession
  transformer: ort.InferenceSession
  decode: ort.InferenceSession
}

class TtsEngine {
  private model: LoadedModel | null = null
  private loading: Promise<LoadedModel> | null = null
  private statusHandlers = new Set<StatusHandler>()
  private decoderCtx: AudioContext | null = null

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler)
    return () => this.statusHandlers.delete(handler)
  }

  private emit(message: string): void {
    for (const h of this.statusHandlers) h(message)
  }

  get manifest(): TtsManifest | null {
    return this.model?.manifest ?? null
  }

  listVoices(): VoiceInfo[] {
    return this.model?.manifest.voices ?? []
  }

  async load(): Promise<LoadedModel> {
    if (this.model) return this.model
    if (this.loading) return this.loading

    this.loading = (async () => {
      this.emit('Loading TTS engine…')
      // Vite bundles onnxruntime-web's wasm as a normal asset, so no manual
      // wasm path setup is needed. Single-threaded keeps it simple/portable.
      ort.env.wasm.numThreads = 1
      ort.env.wasm.simd = true

      const manifest = await this.loadManifest()
      this.emit('Reading vocabulary…')
      const vocab = await this.loadVocab(`${MODEL_DIR}/vocab.txt`)

      this.emit('Loading ONNX graphs…')
      const [preprocess, transformer, decode] = await Promise.all([
        this.createSession(`${MODEL_DIR}/${manifest.model_file_name_preprocess}`),
        this.createSession(`${MODEL_DIR}/${manifest.model_file_name_transformer}`),
        this.createSession(`${MODEL_DIR}/${manifest.model_file_name_decode}`)
      ])

      const loaded: LoadedModel = { manifest, vocab, preprocess, transformer, decode }
      this.model = loaded
      this.emit('TTS engine ready.')
      return loaded
    })()

    return this.loading
  }

  private async loadManifest(): Promise<TtsManifest> {
    try {
      const res = await fetch(`${MODEL_DIR}/tts-manifest.json`)
      if (!res.ok) throw new Error(`manifest HTTP ${res.status}`)
      const json = (await res.json()) as Partial<TtsManifest>
      return {
        ...DEFAULT_MANIFEST,
        ...json,
        voices:
          json.voices && json.voices.length > 0
            ? json.voices
            : [
                {
                  id: 'default',
                  label: 'Default (Indonesian)',
                  ref_wav: `${MODEL_DIR}/ref_id.wav`,
                  ref_text: `${MODEL_DIR}/ref_id.txt`
                }
              ]
      }
    } catch (err) {
      throw new Error(
        `Could not load tts-manifest.json from ${MODEL_DIR}. ` +
          `Export the F5 ONNX model and drop tts-manifest.json + vocab.txt + ` +
          `ref_id.wav/ref_id.txt into resources/tts/f5-id/. (${(err as Error).message})`
      )
    }
  }

  private async loadVocab(url: string): Promise<Map<string, number>> {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`vocab.txt HTTP ${res.status}`)
    const text = await res.text()
    const map = new Map<string, number>()
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      // Mirror Python's char[:-1] (drop trailing newline).
      const ch = lines[i].slice(0, -1)
      if (!map.has(ch)) map.set(ch, i)
    }
    if (map.size === 0) throw new Error('vocab.txt is empty')
    return map
  }

  private async createSession(url: string): Promise<ort.InferenceSession> {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url} HTTP ${res.status}`)
    const buf = await res.arrayBuffer()
    return ort.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    })
  }

  async speak(text: string, opts: SpeakOptions = {}): Promise<TtsAudio> {
    const model = await this.load()
    const { manifest, vocab } = model
    const onStatus = opts.onStatus ?? ((m) => this.emit(m))

    const refWavUrl = opts.refWavUrl ?? model.manifest.voices[0]?.ref_wav
    const refTextRaw = opts.refText ?? (await this.loadRefText(model.manifest.voices[0]?.ref_text))
    if (!refWavUrl || refTextRaw === undefined) {
      throw new Error('No reference voice configured for TTS.')
    }

    const speed = opts.speed && opts.speed > 0 ? opts.speed : 1.0

    // ---- reference audio ----
    onStatus('Preparing reference voice…')
    const refPcm = await this.loadAudioMono(refWavUrl, manifest.in_sample_rate)
    const audio = floatToPcm16(refPcm)
    const audioLen = audio.length

    // ---- text tokenization (Latin / Indonesian) ----
    let refText = refTextRaw
    if (refText.length > 0 && refText.charCodeAt(refText.length - 1) < 256) {
      refText += ' '
    }
    const refTextBytes = utf8ByteLength(refText)
    const genText = text.trim().length > 0 ? text : ' '

    let localSpeed = speed
    if (utf8ByteLength(genText) < 10) localSpeed = 0.3

    const combined = refText + genText
    const chars = tokenizeLatin(combined)
    const textIds = new Int32Array(chars.length)
    for (let i = 0; i < chars.length; i++) {
      textIds[i] = vocab.get(chars[i]) ?? 0
    }
    const seqLen = chars.length

    // ---- duration / length geometry ----
    const modelAudioLen = Math.floor((audioLen * manifest.sample_rate) / manifest.in_sample_rate)
    const refAudioLen = Math.floor(modelAudioLen / manifest.hop_length)
    const condSignalLen = refAudioLen + 1
    const genTextBytes = utf8ByteLength(genText)
    const duration =
      refAudioLen +
      Math.floor((refAudioLen / Math.max(refTextBytes, 1)) * (genTextBytes / localSpeed))
    const maxDuration = Math.max(Math.max(seqLen, condSignalLen) + 1, duration)

    if (maxDuration > manifest.max_signal_length) {
      throw new Error(
        `Requested length ${maxDuration} exceeds exported max_signal_length ` +
          `${manifest.max_signal_length}. Use shorter text/audio or re-export.`
      )
    }

    // ---- preprocess ----
    onStatus('Acoustic preprocessing…')
    const audioTensor = new ort.Tensor('int16', audio, [audioLen])
    const textTensor = new ort.Tensor('int32', textIds, [1, seqLen])
    const durTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(maxDuration)]), [])
    const pre = await model.preprocess.run({
      [model.preprocess.inputNames[0]]: audioTensor,
      [model.preprocess.inputNames[1]]: textTensor,
      [model.preprocess.inputNames[2]]: durTensor
    })

    // Classify transformer / decode inputs against preprocess outputs (by name).
    const preOutNames = new Set(model.preprocess.outputNames)
    const tInputs = model.transformer.inputNames
    const tOutName = model.transformer.outputNames[0]
    const stepInput = tInputs.find((n) => !preOutNames.has(n))
    const tConstantNames = tInputs.filter((n) => preOutNames.has(n))
    if (!stepInput) throw new Error('Transformer step input not found.')

    const dInputs = model.decode.inputNames
    const decodeStateInput = dInputs.find((n) => !preOutNames.has(n))
    if (!decodeStateInput) throw new Error('Decode state input not found.')

    // ---- denoise loop ----
    const nfe = opts.nfeSteps && opts.nfeSteps > 0 ? Math.min(opts.nfeSteps, manifest.nfe_step) : manifest.nfe_step
    onStatus(`Generating speech (${nfe} steps)…`)

    const tFeeds: Record<string, ort.Tensor> = {}
    for (const n of tConstantNames) tFeeds[n] = pre[n]
    tFeeds[stepInput] = this.stepTensor(0)

    let out = await model.transformer.run(tFeeds)
    let state = out[tOutName]

    // Identify the recurrent state input (shape matches transformer output).
    const stateInput = tConstantNames.find((n) => dimsEqual(pre[n].dims, state.dims))
    if (!stateInput) throw new Error('Could not identify transformer state input.')

    const progressEvery = Math.max(1, Math.floor(nfe / 5))
    for (let s = 1; s < nfe; s++) {
      const feeds = { ...tFeeds }
      feeds[stepInput] = this.stepTensor(s)
      feeds[stateInput] = state
      out = await model.transformer.run(feeds)
      state = out[tOutName]
      if (s % progressEvery === 0 || s === nfe - 1) {
        onStatus(`Generating speech… ${s + 1}/${nfe}`)
      }
    }

    // ---- decode to waveform ----
    onStatus('Decoding waveform…')
    const dFeeds: Record<string, ort.Tensor> = {}
    for (const n of dInputs) {
      dFeeds[n] = n === decodeStateInput ? state : pre[n]
    }
    const dec = await model.decode.run(dFeeds)
    const decOutName = model.decode.outputNames[0]
    const raw = dec[decOutName].data as Float32Array | Float32Array
    const samples = ensureFloat32(raw)

    onStatus('Speech ready.')
    return { samples, sampleRate: manifest.out_sample_rate }
  }

  private stepTensor(step: number): ort.Tensor {
    return new ort.Tensor('int64', BigInt64Array.from([BigInt(step)]), [])
  }

  private async loadRefText(url: string | undefined): Promise<string> {
    if (!url) return ''
    const res = await fetch(url)
    if (!res.ok) return ''
    return (await res.text()).trim()
  }

  private async loadAudioMono(url: string, targetRate: number): Promise<Float32Array> {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`reference audio HTTP ${res.status}`)
    const buf = await res.arrayBuffer()
    if (!this.decoderCtx) this.decoderCtx = new AudioContext()
    const decoded = await this.decoderCtx.decodeAudioData(buf.slice(0))
    const channels = decoded.numberOfChannels
    const frames = decoded.length
    const mono = new Float32Array(frames)
    if (channels === 1) {
      mono.set(decoded.getChannelData(0))
    } else {
      for (let c = 0; c < channels; c++) {
        const data = decoded.getChannelData(c)
        for (let i = 0; i < frames; i++) mono[i] += data[i] / channels
      }
    }
    if (decoded.sampleRate === targetRate) return mono
    return await resample(mono, decoded.sampleRate, targetRate)
  }
}

function resample(samples: Float32Array, fromRate: number, toRate: number): Promise<Float32Array> {
  const frames = Math.max(1, Math.ceil((samples.length * toRate) / fromRate))
  const ctx = new OfflineAudioContext(1, frames, toRate)
  const src = ctx.createBuffer(1, samples.length, fromRate)
  src.getChannelData(0).set(samples)
  const node = ctx.createBufferSource()
  node.buffer = src
  node.connect(ctx.destination)
  node.start()
  return ctx.startRendering().then((rendered) => rendered.getChannelData(0))
}

function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out[i] = Math.round(s * 32767)
  }
  return out
}

function ensureFloat32(data: ArrayLike<number>): Float32Array {
  if (data instanceof Float32Array) return data
  return Float32Array.from(data)
}

function dimsEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).length
}

/**
 * Latin-script (Indonesian) tokenization: each character becomes a token, with
 * a space token inserted between words. Mirrors convert_char_to_pinyin() for
 * non-CJK input in the reference inference script.
 */
function tokenizeLatin(text: string): string[] {
  const chars: string[] = []
  const words = text.trim().split(/\s+/).filter((w) => w.length > 0)
  for (let i = 0; i < words.length; i++) {
    if (i > 0) chars.push(' ')
    for (const c of words[i]) chars.push(c)
  }
  return chars
}

export const tts = new TtsEngine()
