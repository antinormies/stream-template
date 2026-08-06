/**
 * TTS pipeline tester — runs the EXACT production path: the worker is spawned
 * via Electron's utilityProcess.fork (so process.parentPort exists, exactly as
 * in src/main/tts.ts), and synthesize() runs in it. No camera/chat/app UI
 * involved, so it isolates whether the TTS *audio* is correct and audible.
 *
 * Usage (from repo root):
 *   npx electron scripts/tts-test.mjs "Teks pertama" "Teks kedua"
 *
 * For each phrase it writes /tmp/kilo/tts-test/<i>-raw.wav (raw model output,
 * as the app plays it) and <i>-norm.wav (normalized to -3 dBFS so you can hear
 * it is real speech), and prints RMS/peak in dBFS.
 */
import { app, utilityProcess } from 'electron'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import wavefile from 'wavefile'
const { WaveFile } = wavefile

const REPO = fileURLToPath(new URL('..', import.meta.url))

const MODEL_DIR = join(REPO, 'resources/tts/f5-id')
const OUT = '/tmp/kilo/tts-test'
mkdirSync(OUT, { recursive: true })

const phrases = process.argv.slice(2)
if (phrases.length === 0) phrases.push('Halo, ini adalah suara dari asisten virtual Anda.')

/**
 * Default to the model's real denoise-step count (manifest `nfe_step`). F5-TTS
 * needs the full step budget to converge — running with a low value (e.g. the
 * old default of 8) produces under-denoised noise that is not speech. Override
 * with NFE=<steps> only for quick experiments.
 */
let manifestNfe = 32
try {
  const m = JSON.parse(readFileSync(join(MODEL_DIR, 'tts-manifest.json'), 'utf-8'))
  if (typeof m.nfe_step === 'number' && m.nfe_step > 0) manifestNfe = m.nfe_step
} catch {
  /* fall back to 32 */
}
const nfe = Number(process.env.NFE ?? manifestNfe)

function synthesize(text) {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(join(REPO, 'out/main/tts.worker.js'), [], {
      serviceName: 'f5-tts-test',
      env: { ...process.env, TTS_MODEL_DIR: MODEL_DIR },
      stdio: 'inherit'
    })
    child.on('message', (msg) => {
      if (msg?.type === 'status') return
      if (msg?.type === 'result') resolve({ samples: msg.samples, sampleRate: msg.sampleRate, preRms: msg.preRms, prePeak: msg.prePeak })
      else if (msg?.type === 'error') reject(new Error(msg.message))
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code !== 0 && code !== null) reject(new Error(`worker exited ${code}`))
    })
    child.postMessage({ id: 1, text, opts: { nfeSteps: nfe } })
  })
}

function stats(samples) {
  let sumSq = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i])
    sumSq += samples[i] * samples[i]
    if (a > peak) peak = a
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length))
  const db = (x) => (x <= 0 ? -Infinity : 20 * Math.log10(x))
  return { rmsDb: db(rms), peakDb: db(peak), len: samples.length, silent: peak < 1e-4 }
}

function writeWav(path, samples, rate) {
  const wav = new WaveFile()
  const int16 = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) int16[i] = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767)
  wav.fromScratch(1, rate, '16', int16)
  writeFileSync(path, wav.toBuffer())
}

function normalize(samples, target = 0.707) {
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  if (peak < 1e-6) return samples
  const g = target / peak
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i] * g))
  return out
}

app.whenReady().then(async () => {
  console.log(`model dir : ${MODEL_DIR}`)
  console.log(`nfe steps : ${nfe}\n`)
  let ok = true
  for (let i = 0; i < phrases.length; i++) {
    const phrase = phrases[i]
    process.stdout.write(`[${i}] "${phrase.slice(0, 48)}"\n`)
    try {
      const t0 = Date.now()
      const { samples, sampleRate } = await synthesize(phrase)
      const ms = Date.now() - t0
      const out = stats(samples)
      writeWav(join(OUT, `${i}-raw.wav`), samples, sampleRate)
      const norm = normalize(samples, 0.707)
      writeWav(join(OUT, `${i}-norm.wav`), norm, sampleRate)
      const db = (x) => (x <= 0 ? -Infinity : 20 * Math.log10(x))
      console.log(`   ok   ${ms} ms  rate=${sampleRate}Hz  dur=${(samples.length / sampleRate).toFixed(2)}s`)
      console.log(`   OUT  (app plays) rms=${out.rmsDb.toFixed(1)} dBFS  peak=${out.peakDb.toFixed(1)} dBFS  ${out.silent ? 'SILENT' : `samples=${out.len}`}`)
      console.log(`   -> ${OUT}/${i}-raw.wav  (and ${i}-norm.wav, peak-normalized for listening)`)
      if (out.silent) ok = false
    } catch (err) {
      ok = false
      console.log(`   FAIL ${err.message}`)
    }
    console.log('')
  }
  console.log(ok ? 'RESULT: audio produced (see OUT rms/peak above)' : 'RESULT: FAILURES (see above)')
  app.quit()
})
