/**
 * TTS pipeline tester (standalone, CommonJS). Runs F5-TTS synthesize() inside a
 * forked worker (the same code path the app uses) with no Electron/camera/chat
 * in the way, and measures the ACTUAL output levels. This distinguishes a
 * *broken* pipeline (silence / crash) from a *too-quiet* pipeline (valid audio
 * at low amplitude), which is the usual F5-TTS complaint.
 *
 * Usage (from repo root):
 *   node scripts/tts-test.cjs "Teks pertama" "Teks kedua"
 *
 * Writes, per phrase, into /tmp/kilo/tts-test:
 *   <i>-raw.wav   raw model output, exactly as the app would play it
 *   <i>-norm.wav  same, normalized to -3 dBFS so you can hear it's real speech
 * and prints RMS/peak in dBFS for each.
 */
const { fork } = require('node:child_process')
const { fileURLToPath } = require('node:url')
const { join } = require('node:path')
const { mkdirSync, writeFileSync } = require('node:fs')
const { WaveFile } = require('wavefile')

const REPO = process.cwd()
const MODEL_DIR = join(REPO, 'resources/tts/f5-id')
const OUT = '/tmp/kilo/tts-test'
mkdirSync(OUT, { recursive: true })

const phrases = process.argv.slice(2)
if (phrases.length === 0) phrases.push('Halo, ini adalah suara dari asisten virtual Anda.')
const nfe = Number(process.env.NFE ?? 8)

function synthesize(text) {
  return new Promise((resolve, reject) => {
    const worker = fork(
      join(REPO, 'out/main/tts.worker.js'),
      [],
      {
        env: { ...process.env, TTS_MODEL_DIR: MODEL_DIR },
        stdio: ['inherit', 'inherit', 'inherit', 'ipc']
      }
    )
    worker.on('message', (msg) => {
      if (msg.type === 'status') return
      if (msg.type === 'result') resolve({ samples: msg.samples, sampleRate: msg.sampleRate })
      else if (msg.type === 'error') reject(new Error(msg.message))
    })
    worker.on('error', reject)
    worker.on('exit', (code) => {
      if (code !== 0 && code !== null) reject(new Error(`worker exited ${code}`))
    })
    worker.send({ id: 1, text, opts: { nfeSteps: nfe } })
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

;(async () => {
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
      const raw = stats(samples)
      writeWav(join(OUT, `${i}-raw.wav`), samples, sampleRate)
      writeWav(join(OUT, `${i}-norm.wav`), normalize(samples), sampleRate)
      console.log(`   ok   ${ms} ms  rate=${sampleRate}Hz  dur=${(samples.length / sampleRate).toFixed(2)}s`)
      console.log(`   RAW  rms=${raw.rmsDb.toFixed(1)} dBFS  peak=${raw.peakDb.toFixed(1)} dBFS  ${raw.silent ? 'SILENT' : `samples=${raw.len}`}`)
      console.log(`   -> ${OUT}/${i}-raw.wav (as app plays) | ${i}-norm.wav (loud)`)
      if (raw.silent) ok = false
    } catch (err) {
      ok = false
      console.log(`   FAIL ${err.message}`)
    }
    console.log('')
  }
  console.log(ok ? 'RESULT: audio produced — compare RAW vs NORM levels above' : 'RESULT: FAILURES (see above)')
})()
