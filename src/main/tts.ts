import * as ort from 'onnxruntime-node'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WaveFile } from 'wavefile'

/**
 * F5-TTS (Indonesian) inference in the Electron MAIN process via
 * onnxruntime-node (native CPU). Running here (instead of the renderer's WASM
 * backend) avoids Electron's cross-origin-isolation / SharedArrayBuffer /
 * WebWorker constraints entirely, and is faster.
 *
 * The pipeline mirrors Inference_F5_TTS_ONNX.py: preprocess -> NFE-step denoise
 * loop -> Vocos decode. I/O is classified generically by tensor name so it
 * adapts to the exported graph.
 */

export interface SynthesizeResult {
  samples: Float32Array
  sampleRate: number
}

interface ModelManifest {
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
}

export interface SynthesizeOptions {
  speed?: number
  nfeSteps?: number
  refWav?: string
  refText?: string
  onStatus?: (message: string) => void
}

export class TtsEngine {
  private preprocess: ort.InferenceSession | null = null
  private transformer: ort.InferenceSession | null = null
  private decode: ort.InferenceSession | null = null
  private vocab: Map<string, number> | null = null
  private manifest: ModelManifest | null = null
  private readonly modelDir: string

  constructor(modelDir: string) {
    this.modelDir = modelDir
  }

  private async ensureLoaded(onStatus: (m: string) => void): Promise<void> {
    if (this.preprocess && this.transformer && this.decode && this.vocab) return
    onStatus('Loading TTS engine…')
    this.manifest = JSON.parse(
      readFileSync(join(this.modelDir, 'tts-manifest.json'), 'utf-8')
    ) as ModelManifest
    this.vocab = this.loadVocab(join(this.modelDir, 'vocab.txt'))
    const [pre, tf, dec] = await Promise.all([
      ort.InferenceSession.create(join(this.modelDir, this.manifest.model_file_name_preprocess), {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all'
      }),
      ort.InferenceSession.create(join(this.modelDir, this.manifest.model_file_name_transformer), {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all'
      }),
      ort.InferenceSession.create(join(this.modelDir, this.manifest.model_file_name_decode), {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all'
      })
    ])
    this.preprocess = pre
    this.transformer = tf
    this.decode = dec
    onStatus('TTS engine ready.')
  }

  private loadVocab(path: string): Map<string, number> {
    const map = new Map<string, number>()
    const lines = readFileSync(path, 'utf-8').split('\n')
    for (let i = 0; i < lines.length; i++) {
      const ch = lines[i].slice(0, -1)
      if (!map.has(ch)) map.set(ch, i)
    }
    return map
  }

  async synthesize(text: string, opts: SynthesizeOptions = {}): Promise<SynthesizeResult> {
    const onStatus = opts.onStatus ?? (() => {})
    await this.ensureLoaded(onStatus)
    const manifest = this.manifest as ModelManifest
    const vocab = this.vocab as Map<string, number>
    const pre = this.preprocess as ort.InferenceSession
    const tf = this.transformer as ort.InferenceSession
    const dec = this.decode as ort.InferenceSession
    const speed = opts.speed && opts.speed > 0 ? opts.speed : 1.0

    onStatus('Preparing reference voice…')
    const refWav = opts.refWav ?? join(this.modelDir, 'ref_id.wav')
    const refTextRaw =
      opts.refText ?? readFileSync(join(this.modelDir, 'ref_id.txt'), 'utf-8').trim()
    const refPcm = this.loadAudioMono(refWav, manifest.in_sample_rate)
    const audio = floatToPcm16(refPcm)
    const audioLen = audio.length

    let refText = refTextRaw
    if (refText.length > 0 && refText.charCodeAt(refText.length - 1) < 256) refText += ' '
    const refTextBytes = utf8ByteLength(refText)
    const genText = text.trim().length > 0 ? text : ' '
    let localSpeed = speed
    if (utf8ByteLength(genText) < 10) localSpeed = 0.3

    const combined = refText + genText
    const chars = tokenizeLatin(combined)
    const textIds = new Int32Array(chars.length)
    for (let i = 0; i < chars.length; i++) textIds[i] = vocab.get(chars[i]) ?? 0
    const seqLen = chars.length

    const modelAudioLen = Math.floor((audioLen * manifest.sample_rate) / manifest.in_sample_rate)
    const refAudioLen = Math.floor(modelAudioLen / manifest.hop_length)
    const condSignalLen = refAudioLen + 1
    const genTextBytes = utf8ByteLength(genText)
    const duration =
      refAudioLen + Math.floor((refAudioLen / Math.max(refTextBytes, 1)) * (genTextBytes / localSpeed))
    const maxDuration = Math.max(Math.max(seqLen, condSignalLen) + 1, duration)
    if (maxDuration > manifest.max_signal_length) {
      throw new Error(
        `Requested length ${maxDuration} exceeds exported max_signal_length ${manifest.max_signal_length}.`
      )
    }

    onStatus('Acoustic preprocessing…')
    const preOut = await pre.run({
      [pre.inputNames[0]]: new ort.Tensor('int16', audio, [1, 1, audioLen]),
      [pre.inputNames[1]]: new ort.Tensor('int32', textIds, [1, seqLen]),
      [pre.inputNames[2]]: new ort.Tensor('int64', BigInt64Array.from([BigInt(maxDuration)]), [1])
    })

    const preOutNames = new Set(pre.outputNames)
    const tInputs = tf.inputNames
    const tOutName = tf.outputNames[0]
    const stepInput = tInputs.find((n) => !preOutNames.has(n))
    if (!stepInput) throw new Error('Transformer step input not found.')
    const tConstantNames = tInputs.filter((n) => preOutNames.has(n))
    const dInputs = dec.inputNames
    const decodeStateInput = dInputs.find((n) => !preOutNames.has(n))
    if (!decodeStateInput) throw new Error('Decode state input not found.')

    const nfe =
      opts.nfeSteps && opts.nfeSteps > 0
        ? Math.min(opts.nfeSteps, manifest.nfe_step)
        : manifest.nfe_step
    onStatus(`Generating speech (${nfe} steps)…`)

    const tFeeds: Record<string, ort.Tensor> = {}
    for (const n of tConstantNames) tFeeds[n] = preOut[n]
    tFeeds[stepInput] = stepTensor(0)
    let out = await tf.run(tFeeds)
    let state = out[tOutName]
    const stateInput = tConstantNames.find((n) => dimsEqual(preOut[n].dims, state.dims))
    if (!stateInput) throw new Error('Could not identify transformer state input.')

    const progressEvery = Math.max(1, Math.floor(nfe / 5))
    for (let s = 1; s < nfe; s++) {
      const feeds = { ...tFeeds }
      feeds[stepInput] = stepTensor(s)
      feeds[stateInput] = state
      out = await tf.run(feeds)
      state = out[tOutName]
      if (s % progressEvery === 0 || s === nfe - 1) {
        onStatus(`Generating speech… ${s + 1}/${nfe}`)
      }
    }

    onStatus('Decoding waveform…')
    const dFeeds: Record<string, ort.Tensor> = {}
    for (const n of dInputs) dFeeds[n] = n === decodeStateInput ? state : preOut[n]
    const decOut = await dec.run(dFeeds)
    const raw = decOut[dec.outputNames[0]].data as Float32Array
    const samples = ensureFloat32(raw)

    onStatus('Speech ready.')
    return { samples, sampleRate: manifest.out_sample_rate }
  }

  private loadAudioMono(url: string, targetRate: number): Float32Array {
    const wav = new WaveFile(readFileSync(url))
    wav.toBitDepth('32f')
    const samples = wav.getSamples() as Float64Array | Float64Array[]
    const sr = (wav.fmt as { sampleRate: number }).sampleRate
    let data: Float32Array
    if (Array.isArray(samples)) {
      const channels = samples.length
      data = new Float32Array(samples[0].length)
      for (let i = 0; i < data.length; i++) {
        let s = 0
        for (let c = 0; c < channels; c++) s += (samples[c] as Float64Array)[i]
        data[i] = s / channels
      }
    } else {
      data = Float32Array.from(samples)
    }
    if (sr !== targetRate) data = resample(data, sr, targetRate)
    return data
  }
}

function stepTensor(step: number): ort.Tensor {
  return new ort.Tensor('int64', BigInt64Array.from([BigInt(step)]), [])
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
  return data instanceof Float32Array ? data : Float32Array.from(data)
}

function dimsEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).length
}

function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  const frames = Math.max(1, Math.ceil((samples.length * toRate) / fromRate))
  const out = new Float32Array(frames)
  const ratio = fromRate / toRate
  for (let i = 0; i < frames; i++) {
    const idx = i * ratio
    const i0 = Math.floor(idx)
    const i1 = Math.min(samples.length - 1, i0 + 1)
    const frac = idx - i0
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac
  }
  return out
}

/** Latin-script tokenization: per-character with a space between words. */
function tokenizeLatin(text: string): string[] {
  const chars: string[] = []
  const words = text.trim().split(/\s+/).filter((w) => w.length > 0)
  for (let i = 0; i < words.length; i++) {
    if (i > 0) chars.push(' ')
    for (const c of words[i]) chars.push(c)
  }
  return chars
}
