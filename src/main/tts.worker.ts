import * as ort from 'onnxruntime-node'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { cpus } from 'node:os'
import wavefile from 'wavefile'
const { WaveFile } = wavefile

/**
 * Target speaking rate for generated speech (chars per second). F5 inherits the
 * reference clip's tempo, which is unusably fast here; decoupling the duration
 * from the ref removes the rushed/mumbled output. Lower = slower/clearer.
 */
const NATURAL_CHARS_PER_SEC = 14

/**
 * F5-TTS (Indonesian) inference run in an isolated OS process
 * (Electron `utilityProcess.fork`) so the MAIN thread and renderer stay fully
 * responsive: onnxruntime-node's `run()` blocks the calling thread synchronously
 * for the whole NFE-step denoise loop. A separate process also prevents CPU
 * thread scheduling from contending with the renderer's MediaPipe segmentation.
 *
 * The child also works under plain node `worker_threads` (for standalone
 * testing): a small channel shim abstracts the two environments.
 *
 * The pipeline mirrors Inference_F5_TTS_ONNX.py: preprocess -> NFE-step denoise
 * loop -> Vocos decode. I/O is classified generically by tensor name so it
 * adapts to the exported graph.
 */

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

interface SynthesizeOptions {
  speed?: number
  nfeSteps?: number
  refWav?: string
  refText?: string
  onStatus?: (message: string) => void
}

const modelDir: string =
  (workerData as { modelDir?: string } | undefined)?.modelDir ??
  (process.env.TTS_MODEL_DIR as string)

// Silence ORT's informational warnings at load ("Some nodes were not assigned…",
// "CleanUnusedInitializersAndNodeArgs…"). Only show real errors.
ort.env.logLevel = 'error'

let preprocess: ort.InferenceSession | null = null
let transformer: ort.InferenceSession | null = null
let decode: ort.InferenceSession | null = null
let vocab: Map<string, number> | null = null
let manifest: ModelManifest | null = null

async function ensureLoaded(onStatus: (m: string) => void): Promise<void> {
  if (preprocess && transformer && decode && vocab) return
  onStatus('Loading TTS engine…')
  manifest = JSON.parse(
    readFileSync(join(modelDir, 'tts-manifest.json'), 'utf-8')
  ) as ModelManifest
  vocab = loadVocab(join(modelDir, 'vocab.txt'))
  const [pre, tf, dec] = await createSessions()
  preprocess = pre
  transformer = tf
  decode = dec
  onStatus('TTS engine ready (cpu).')
}

/**
 * Runs on the CPU EP. The WebGPU/Vulkan path was retired: this machine's iGPU is
 * also the display GPU, and a near-saturated inference pass froze the whole
 * desktop for the duration of generation. CPU inference keeps the machine
 * smooth (the desktop renders on the iGPU, untouched), at the cost of slower
 * synthesis. Load the plain transformer — the `_webgpu` cascade variant exists
 * only for the WebGPU EP.
 */
async function createSessions(): Promise<
  [ort.InferenceSession, ort.InferenceSession, ort.InferenceSession]
> {
  const m = manifest as ModelManifest
  return Promise.all([
    ort.InferenceSession.create(
      join(modelDir, m.model_file_name_preprocess),
      sessionOptions()
    ),
    ort.InferenceSession.create(
      join(modelDir, m.model_file_name_transformer),
      sessionOptions()
    ),
    ort.InferenceSession.create(
      join(modelDir, m.model_file_name_decode),
      sessionOptions()
    )
  ])
}

/**
 * Half the physical cores for TTS. The renderer's MediaPipe segmentation needs
 * the rest to keep the video preview live; giving TTS everything reintroduces
 * the UI stutter we moved off the main thread to avoid.
 */
function sessionOptions(): ort.InferenceSession.SessionOptions {
  return {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads: Math.max(4, Math.floor(cpus().length / 2))
  }
}

/**
 * This machine only (Linux + AMD iGPU): TTS runs on the CPU EP so the shared
 * iGPU stays free for desktop/rendering (see createSessions).
 */

function loadVocab(path: string): Map<string, number> {
  const map = new Map<string, number>()
  const lines = readFileSync(path, 'utf-8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const ch = lines[i].slice(0, -1)
    if (!map.has(ch)) map.set(ch, i)
  }
  return map
}

async function synthesize(
  text: string,
  opts: SynthesizeOptions = {}
): Promise<{ samples: Float32Array; sampleRate: number }> {
  const onStatus = opts.onStatus ?? (() => {})
  await ensureLoaded(onStatus)
  const m = manifest as ModelManifest
  const v = vocab as Map<string, number>
  const pre = preprocess as ort.InferenceSession
  const tf = transformer as ort.InferenceSession
  const dec = decode as ort.InferenceSession
  const speed = opts.speed && opts.speed > 0 ? opts.speed : 1.0

  onStatus('Preparing reference voice…')
  const refWav = opts.refWav ?? join(modelDir, 'ref_id.wav')
  const refTextRaw =
    opts.refText ?? readFileSync(join(modelDir, 'ref_id.txt'), 'utf-8').trim()
  const refPcm = loadAudioMono(refWav, m.in_sample_rate)
  const audio = floatToPcm16(refPcm)
  const audioLen = audio.length

  let refText = refTextRaw
  if (refText.length > 0 && refText.charCodeAt(refText.length - 1) < 256) refText += ' '
  const genText = text.trim().length > 0 ? text : ' '
  let localSpeed = speed
  if (utf8ByteLength(genText) < 10) localSpeed = 0.3

  const combined = refText + genText
  const chars = tokenizeLatin(combined)
  const textIds = new Int32Array(chars.length)
  for (let i = 0; i < chars.length; i++) textIds[i] = v.get(chars[i]) ?? 0
  const seqLen = chars.length

  const modelAudioLen = Math.floor((audioLen * m.sample_rate) / m.in_sample_rate)
  const refAudioLen = Math.floor(modelAudioLen / m.hop_length)
  const condSignalLen = refAudioLen + 1
  const genTextBytes = utf8ByteLength(genText)
  /**
   * Official F5 paces the generated text at the reference clip's tempo
   * (`ref_frames * genChars / refChars`). The default ref speaks at ~40 cps
   * (317 chars in 8 s), which makes every output rushed and mumbled. Pace the
   * generated text at a natural speaking rate instead, then let the speed
   * slider scale it. The decode graph emits exactly `duration - refAudioLen`
   * frames of speech.
   */
  const naturalGenFrames = Math.max(
    1,
    Math.round((genTextBytes / NATURAL_CHARS_PER_SEC) * (m.sample_rate / m.hop_length) / localSpeed)
  )
  const duration = refAudioLen + naturalGenFrames
  const maxDuration = Math.max(Math.max(seqLen, condSignalLen) + 1, duration)
  if (maxDuration > m.max_signal_length) {
    throw new Error(
      `Requested length ${maxDuration} exceeds exported max_signal_length ${m.max_signal_length}.`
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
    opts.nfeSteps && opts.nfeSteps > 0 ? Math.min(opts.nfeSteps, m.nfe_step) : m.nfe_step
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
  return { samples, sampleRate: m.out_sample_rate }
}

function stepTensor(step: number): ort.Tensor {
  return new ort.Tensor('int32', Int32Array.from([step]), [1])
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

function loadAudioMono(url: string, targetRate: number): Float32Array {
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

interface Channel {
  on(cb: (message: unknown) => void): void
  post(message: unknown, transfer?: ArrayBuffer[]): void
}

/** worker_threads passes raw messages; utilityProcess wraps them in MessageEvent. */
interface ParentPortLike {
  on(event: 'message', listener: (message: unknown) => void): void
  postMessage(message: unknown, transfer?: ArrayBuffer[]): void
}

function resolveChannel(): Channel | null {
  if (parentPort) {
    const pp = parentPort
    return {
      on: (cb) => pp.on('message', cb),
      post: (msg, transfer) => pp.postMessage(msg, transfer ?? [])
    }
  }
  const procPort = (process as { parentPort?: ParentPortLike }).parentPort
  if (procPort) {
    return {
      on: (cb) => procPort.on('message', (e) => cb((e as { data: unknown }).data)),
      post: (msg, transfer) => procPort.postMessage(msg, transfer ?? [])
    }
  }
  return null
}

const channel = resolveChannel()

if (channel) {
  channel.on((raw) => {
    const msg = raw as { id: number; text: string; opts?: SynthesizeOptions }
    const post = (type: string, payload: Record<string, unknown> = {}, transfer?: ArrayBuffer[]) => {
      channel!.post({ id: msg.id, type, ...payload }, transfer)
    }
    void synthesize(msg.text, {
      ...msg.opts,
      onStatus: (message) => post('status', { message })
    })
      .then(({ samples, sampleRate }) => {
        post('result', { samples, sampleRate }, [samples.buffer as ArrayBuffer])
      })
      .catch((err: unknown) => {
        post('error', { message: err instanceof Error ? err.message : String(err) })
      })
  })
}
