import * as ort from 'onnxruntime-node'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { cpus } from 'node:os'
import wavefile from 'wavefile'
const { WaveFile } = wavefile

/**
 * Target speaking rate for generated speech (chars per second). F5 inherits the
 * reference clip's tempo, which is unusably fast here; decoupling the duration
 * from the ref removes the rushed/mumbled output. Normal speech is ~12-16 cps.
 * Do NOT lower this toward ~3: the model is asked to fill that many frames, and
 * over-requesting pads the utterance with drawn-out/repeated syllables (heard as
 * a "doubled"/stuttering reply). TTS_CPS=<n> overrides without rebuilding.
 */
const NATURAL_CHARS_PER_SEC = Number(process.env.TTS_CPS) > 0 ? Number(process.env.TTS_CPS) : 14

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
  model_file_name_transformer_int8?: string
  model_file_name_transformer_webgpu?: string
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
let activeEp: 'cpu' | 'webgpu' = 'cpu'

/**
 * Execution provider for TTS. CPU is the reliable default on this machine.
 * WebGPU (which drives the Radeon 780M via its Vulkan/Mesa-RADV driver) is
 * selectable with TTS_EP=webgpu for experiments, but on this Mesa/RADV setup
 * the Vulkan adapter reports a tiny maxStorageBuffersPerShaderStage (clamped to
 * 16), so ORT's WebGPU EP falls most of F5's matmuls back to CPU through the
 * GPU pipeline — slower than pure CPU and it pegs the iGPU (also the display),
 * lagging the desktop. Hence CPU stays the default.
 */
// WebGPU is opt-in via TTS_EP=webgpu (see note above why it's not default).
const REQUESTED_EP: 'cpu' | 'webgpu' = 'cpu'

async function ensureLoaded(onStatus: (m: string) => void): Promise<void> {
  if (preprocess && transformer && decode && vocab) return
  onStatus('Loading TTS engine…')
  manifest = JSON.parse(
    readFileSync(join(modelDir, 'tts-manifest.json'), 'utf-8')
  ) as ModelManifest
  vocab = loadVocab(join(modelDir, 'vocab.txt'))
  let ep: 'cpu' | 'webgpu' = REQUESTED_EP
  try {
    const [pre, tf, dec] = await createSessions(ep)
    preprocess = pre
    transformer = tf
    decode = dec
    activeEp = ep
  } catch (err) {
    if (ep === 'webgpu') {
      onStatus('WebGPU unavailable, falling back to CPU…')
      const [pre, tf, dec] = await createSessions('cpu')
      preprocess = pre
      transformer = tf
      decode = dec
      activeEp = 'cpu'
    } else {
      throw err
    }
  }
  onStatus(`TTS engine ready (${activeEp}).`)
}

/**
 * Creates the three inference sessions on the given EP. The transformer graph
 * is EP-specific:
 *  - webgpu: the cascade `F5_Transformer_webgpu.onnx` (its 23-way Split was
 *    rewritten into ≤8-wide splits to fit WebGPU's storage-buffer limit), with
 *    fp32 fallback if that file is absent.
 *  - cpu: the int8-quantized transformer (~4x less RAM, avoids the exit-133 OOM
 *    under memory pressure), with fp32 fallback.
 */
async function createSessions(
  ep: 'cpu' | 'webgpu'
): Promise<[ort.InferenceSession, ort.InferenceSession, ort.InferenceSession]> {
  const m = manifest as ModelManifest
  let tfName: string
  if (ep === 'webgpu') {
    tfName =
      m.model_file_name_transformer_webgpu &&
      existsSync(join(modelDir, m.model_file_name_transformer_webgpu))
        ? m.model_file_name_transformer_webgpu
        : m.model_file_name_transformer
  } else {
    tfName =
      m.model_file_name_transformer_int8 &&
      existsSync(join(modelDir, m.model_file_name_transformer_int8))
        ? m.model_file_name_transformer_int8
        : m.model_file_name_transformer
  }
  const so = sessionOptions(ep)
  return Promise.all([
    ort.InferenceSession.create(
      join(modelDir, m.model_file_name_preprocess),
      so
    ),
    ort.InferenceSession.create(join(modelDir, tfName), so),
    ort.InferenceSession.create(join(modelDir, m.model_file_name_decode), so)
  ])
}

function sessionOptions(ep: 'cpu' | 'webgpu'): ort.InferenceSession.SessionOptions {
  const opts: ort.InferenceSession.SessionOptions = {
    executionProviders: [ep],
    graphOptimizationLevel: 'all'
  }
  // Thread count only matters for the CPU EP; the GPU EP ignores it.
  if (ep === 'cpu') {
    opts.intraOpNumThreads =
      Number(process.env.TTS_THREADS) > 0
        ? Number(process.env.TTS_THREADS)
        : Math.max(4, Math.floor(cpus().length / 2))
  }
  return opts
}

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
  // Pace is now controlled solely by NATURAL_CHARS_PER_SEC (the global "pace").
  // A former short-text speed boost multiplied the generated duration and, at a
  // slow pace, turned short phrases into long sequences that overflow RAM
  // during the denoise loop (native exit 133). Removed: short text now paces at
  // the same natural rate as everything else.
  const localSpeed = speed

  const modelAudioLen = Math.floor((audioLen * m.sample_rate) / m.in_sample_rate)
  const refAudioLen = Math.floor(modelAudioLen / m.hop_length)
  const condSignalLen = refAudioLen + 1
  const nfe =
    opts.nfeSteps && opts.nfeSteps > 0 ? Math.min(opts.nfeSteps, m.nfe_step) : m.nfe_step

  /**
   * Official F5 paces the generated text at the reference clip's tempo
   * (`ref_frames * genChars / refChars`). The default ref speaks at ~40 cps
   * (317 chars in 8 s), which makes every output rushed and mumbled. Pace the
   * generated text at a natural speaking rate instead, then let the speed
   * slider scale it. The decode graph emits exactly `duration - refAudioLen`
   * frames of speech.
   */
  const chunkChars = Math.max(
    4,
    Number(process.env.TTS_CHUNK) > 0 ? Number(process.env.TTS_CHUNK) : 10
  )

  // Split the generated text into chunks and denoise each separately. A single
  // (un-chunked) pass allocates activations proportional to the whole
  // sequence; under the app's combined load (camera, segmentation, Live2D,
  // chat) that overflows RAM and kills the worker (exit 133). Chunking caps
  // per-pass memory (each chunk stays well under the crash threshold) and also
  // clears the exported max_signal_length cap. The decode graph emits only the
  // generated (non-reference) frames, so concatenating the chunks yields ONE
  // continuous sentence — a single speech, synthesized in memory-safe pieces.
  const chunks = chunkLatin(genText, chunkChars)

  const genSamples: Float32Array[] = []
  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci]
    const chunkCombined = refText + chunk
    const cchars = tokenizeLatin(chunkCombined)
    const cids = new Int32Array(cchars.length)
    for (let i = 0; i < cchars.length; i++) cids[i] = v.get(cchars[i]) ?? 0
    const cSeqLen = cchars.length
    const cBytes = utf8ByteLength(chunk)
    const cGenFrames = Math.max(
      1,
      Math.round((cBytes / NATURAL_CHARS_PER_SEC) * (m.sample_rate / m.hop_length) / localSpeed)
    )
    const cDuration = refAudioLen + cGenFrames
    const cMax = Math.max(Math.max(cSeqLen, condSignalLen) + 1, cDuration)
    if (cMax > m.max_signal_length) {
      throw new Error(
        `Chunk length ${cMax} exceeds exported max_signal_length ${m.max_signal_length}.`
      )
    }

    onStatus(`Acoustic preprocessing… (${ci + 1}/${chunks.length})`)
    const preOut = await pre.run({
      [pre.inputNames[0]]: new ort.Tensor('int16', audio, [1, 1, audioLen]),
      [pre.inputNames[1]]: new ort.Tensor('int32', cids, [1, cSeqLen]),
      [pre.inputNames[2]]: new ort.Tensor('int64', BigInt64Array.from([BigInt(cDuration)]), [1])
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

    onStatus(`Generating speech (${nfe} steps)… (${ci + 1}/${chunks.length})`)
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
        onStatus(`Generating speech… ${s + 1}/${nfe} (${ci + 1}/${chunks.length})`)
      }
    }

    onStatus('Decoding waveform…')
    const dFeeds: Record<string, ort.Tensor> = {}
    for (const n of dInputs) dFeeds[n] = n === decodeStateInput ? state : preOut[n]
    const decOut = await dec.run(dFeeds)
    const decoded = ensureFloat32(decOut[dec.outputNames[0]].data as Float32Array)
    genSamples.push(decoded)
  }

  let total = 0
  for (const s of genSamples) total += s.length
  const samples = new Float32Array(total)
  let off = 0
  for (const s of genSamples) {
    samples.set(s, off)
    off += s.length
  }

  onStatus('Speech ready.')
  return { samples: normalizeLoudness(samples), sampleRate: m.out_sample_rate }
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

interface AudioStats {
  rms: number
  peak: number
}

function audioStats(samples: Float32Array): AudioStats {
  let sumSq = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i])
    sumSq += samples[i] * samples[i]
    if (a > peak) peak = a
  }
  return { rms: Math.sqrt(sumSq / Math.max(1, samples.length)), peak }
}

/**
 * F5-TTS output is "barely audible" not because the peak is low (it already
 * peaks near full scale) but because the RMS is tiny — the waveform is a thin
 * line of speech with long near-silent gaps, so it measures ~-37 dBFS RMS.
 * Peak normalization therefore does almost nothing. Normalize by RMS to a
 * broadcast-ish level so it's clearly audible, capping the gain so a quiet/
 * clipped reference can't blow the signal up, and soft-clip residual peaks.
 */
function normalizeLoudness(samples: Float32Array, targetRms = 0.125): Float32Array {
  const { rms } = audioStats(samples)
  if (rms < 1e-6) return samples
  const gain = Math.min(20, targetRms / rms)
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i] * gain
    if (s > 0.97) s = 0.97 + Math.tanh((s - 0.97) * 2) * 0.03
    else if (s < -0.97) s = -0.97 + Math.tanh((s + 0.97) * 2) * -0.03
    out[i] = s
  }
  return out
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

/** Split generated text into word-boundary chunks of at most `maxChars`. Long
 * single words are hard-split so no chunk exceeds the per-pass frame budget. */
function chunkLatin(text: string, maxChars: number): string[] {
  const words = text.trim().split(/\s+/).filter((w) => w.length > 0)
  if (words.length === 0) return [' ']
  const chunks: string[] = []
  let cur = ''
  const pushWord = (w: string): void => {
    if (cur.length === 0) {
      cur = w
      return
    }
    if (cur.length + 1 + w.length <= maxChars) {
      cur = `${cur} ${w}`
    } else {
      chunks.push(cur)
      cur = w
    }
  }
  for (const w of words) {
    if (w.length <= maxChars) {
      pushWord(w)
    } else {
      if (cur.length > 0) {
        chunks.push(cur)
        cur = ''
      }
      let rest = w
      while (rest.length > maxChars) {
        chunks.push(rest.slice(0, maxChars))
        rest = rest.slice(maxChars)
      }
      cur = rest
    }
  }
  if (cur.length > 0) chunks.push(cur)
  return chunks.length > 0 ? chunks : [' ']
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
