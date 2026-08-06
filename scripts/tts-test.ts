/**
 * TTS pipeline tester (standalone). Runs F5-TTS `synthesize()` directly in this
 * process — no Electron, no camera, no chat — and measures the actual output
 * levels, so we can tell a *broken* pipeline (silence / crash) apart from a
 * *too-quiet* pipeline (valid but low-amplitude audio).
 *
 * Usage (run from repo root):
 *   node scripts/tts-test.ts "Teks pertama" "Teks kedua" [...]
 *
 * Requires TTS model assets in resources/tts/f5-id (ref_id.wav, vocab.txt, …).
 *
 * It writes, per phrase:
 *   /tmp/kilo/tts-test/<i>-raw.wav     the raw model output (as the app plays it)
 *   /tmp/kilo/tts-test/<i>-norm.wav    same, max-normalized to -3 dBFS (audible)
 * and prints RMS / peak in dBFS for each.
 */
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { WaveFile } from 'wavefile'

const MODEL_DIR = join(process.cwd(), 'resources/tts/f5-id')
const OUT = '/tmp/kilo/tts-test'
mkdirSync(OUT, { recursive: true })

const phrases = process.argv.slice(2)
if (phrases.length === 0) {
  phrases.push('Halo, ini adalah suara dari asisten virtual Anda.')
}

/** Invoke synthesize() in a worker so onnxruntime-node owns its own thread. */
function synthesizeInWorker(text: string, nfeSteps: number): Promise<{ samples: Float32Array; sampleRate: number; steps: string[] }> {
  return new Promise((resolve, reject) => {
    const w = new Worker(fileURLToPath(new URL('../src/main/tts.worker.ts', import.meta.url)), {
      workerData: { modelDir: MODEL_DIR }
    })
    const steps: string[] = []
    w.on('message', (msg: any) => {
      if (msg.type === 'status') steps.push(msg.message)
      else if (msg.type === 'result') resolve({ samples: msg.samples as Float32Array, sampleRate: msg.sampleRate, steps })
      else if (msg.type === 'error') reject(new Error(msg.message))
    })
    w.on('error', reject)
    w.postMessage({ id: 1, text, opts: { nfeSteps } })
  })
}

function stats(samples: Float32Array) {
  let sumSq = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]
    sumSq += s * s
    const a = Math.abs(s)
    if (a > peak) peak = a
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length))
  const toDb = (x: number) => (x <= 0 ? -Infinity : 20 * Math.log10(x))
  return {
    rmsDb: toDb(rms),
    peakDb: toDb(peak),
    samples: samples.length,
    silent: peak < 1e-4
  }
}

function writeWav(path: string, samples: Float32Array, sampleRate: number): void {
  const wav = new WaveFile()
  const int16 = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    int16[i] = Math.round(s * 32767)
  }
  wav.fromScratch(1, sampleRate, '16', int16)
  writeFileSync(path, wav.toBuffer())
}

function normalizeToPeak(samples: Float32Array, target = 0.707): Float32Array {
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  if (peak < 1e-6) return samples
  const gain = target / peak
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i] * gain))
  return out
}

const nfe = Number(process.env.NFE ?? 8)
console.log(`model dir : ${MODEL_DIR}`)
console.log(`nfe steps : ${nfe}\n`)

let allOk = true
for (let i = 0; i < phrases.length; i++) {
  const phrase = phrases[i]
  process.stdout.write(`[${i}] "${phrase.slice(0, 48)}"\n`)
  try {
    const t0 = Date.now()
    const { samples, sampleRate } = await synthesizeInWorker(phrase, nfe)
    const ms = Date.now() - t0
    const raw = stats(samples)
    const norm = stats(normalizeToPeak(samples))
    writeWav(join(OUT, `${i}-raw.wav`), samples, sampleRate)
    writeWav(join(OUT, `${i}-norm.wav`), normalizeToPeak(samples), sampleRate)
    console.log(`   ok   ${ms} ms  rate=${sampleRate}Hz  len=${(samples.length / sampleRate).toFixed(2)}s`)
    console.log(`   RAW  rms=${raw.rmsDb.toFixed(1)} dBFS  peak=${raw.peakDb.toFixed(1)} dBFS  ${raw.silent ? 'SILENT' : `samples=${raw.samples}`}`)
    console.log(`   NORM rms=${norm.rmsDb.toFixed(1)} dBFS  peak=${norm.peakDb.toFixed(1)} dBFS`)
    console.log(`   -> ${OUT}/${i}-raw.wav  (as app plays) / ${i}-norm.wav (loud)`)
    if (raw.silent) allOk = false
  } catch (err) {
    allOk = false
    console.log(`   FAIL ${(err as Error).message}`)
  }
  console.log('')
}
console.log(allOk ? 'RESULT: audio generated (check RAW vs NORM levels)' : 'RESULT: FAILURES above')
