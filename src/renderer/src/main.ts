import './style.css'
import { listCameras, startCamera } from './camera'
import { createSegmenter, type SegmenterHandle, type SegmentMask } from './segmentation'
import { Compositor, type EffectKind, type FilterKind } from './compositor'
import { PreviewTransform } from './view'
import { createAvatar, type AvatarHandle } from './avatar'
import { tts, type TtsAudio } from './tts'
import { restoreSettings, bindSettingsPersistence } from './settings'

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`missing element #${id}`)
  return el as T
}

const output = $<HTMLCanvasElement>('output')
const bgLayer = $<HTMLCanvasElement>('bg-layer')
const placeholder = $('placeholder')
const stage = $<HTMLElement>('stage')
const view = $<HTMLElement>('view')
const viewHandle = $<HTMLElement>('view-handle')
const avatarLayer = $<HTMLElement>('avatar-layer')
const avatarCanvas = $<HTMLCanvasElement>('avatar-canvas')
const avatarHandle = $<HTMLElement>('avatar-handle')
const btnDemoSpeech = $<HTMLButtonElement>('btn-demo-speech')
const ttsText = $<HTMLTextAreaElement>('tts-text')
const btnTtsSpeak = $<HTMLButtonElement>('btn-tts-speak')
const btnTtsStop = $<HTMLButtonElement>('btn-tts-stop')
const rngTtsSpeed = $<HTMLInputElement>('rng-tts-speed')
const ttsSpeedVal = $<HTMLSpanElement>('tts-speed-val')
const statTtsStatus = $<HTMLSpanElement>('stat-tts-status')
const btnStart = $<HTMLButtonElement>('btn-start')
const btnStreaming = $<HTMLButtonElement>('btn-streaming')
const btnPickBg = $<HTMLButtonElement>('btn-pick-bg')
const selCamera = $<HTMLSelectElement>('sel-camera')
const selResolution = $<HTMLSelectElement>('sel-resolution')
const selEffect = $<HTMLSelectElement>('sel-effect')
const selFilter = $<HTMLSelectElement>('sel-filter')
const bgPreview = $('bg-preview')
const chkMirror = $<HTMLInputElement>('chk-mirror')
const rngSoftness = $<HTMLInputElement>('rng-softness')
const rngThreshold = $<HTMLInputElement>('rng-threshold')

const statModel = $('stat-model')
const statFps = $('stat-fps')
const statInfer = $('stat-infer')
const statComp = $('stat-comp')
const statRes = $('stat-res')
const errorBox = $('error')

// Restore last-used values (DOM defaults already reflect the HTML, then
// localStorage overrides them) before the compositor captures its initial
// state, so restored effect/mirror/filter etc. are applied on boot.
restoreSettings()

const video = document.createElement('video')
video.autoplay = true
video.muted = true
video.playsInline = true
video.style.display = 'none'
document.body.appendChild(video)

const state: {
  segmenter: SegmenterHandle | null
  stream: MediaStream | null
  running: boolean
  busy: boolean
  background: HTMLImageElement | null
} = {
  segmenter: null,
  stream: null,
  running: false,
  busy: false,
  background: null
}

const compositor = new Compositor(output, bgLayer, stage, {
  effect: selEffect.value as EffectKind,
  background: null,
  mirror: chkMirror.checked,
  softness: Number(rngSoftness.value) / 100,
  threshold: Number(rngThreshold.value) / 100,
  filter: selFilter.value as FilterKind
})

const preview = new PreviewTransform(stage, view, viewHandle)
const avatarPreview = new PreviewTransform(stage, avatarLayer, avatarHandle)

// ---------- streaming / OBS ----------
let streaming = false
let editorBounds = { width: window.innerWidth, height: window.innerHeight }

async function toggleStreaming(): Promise<void> {
  if (!streaming) {
    editorBounds = { width: window.innerWidth, height: window.innerHeight }
    streaming = true
    document.body.classList.add('streaming')
    const [rw, rh] = selResolution.value.split('x').map(Number)
    const W = video.videoWidth || rw
    const H = video.videoHeight || rh
    await window.api.setWindowBounds(W, H, true)
  } else {
    streaming = false
    document.body.classList.remove('streaming')
    await window.api.setWindowBounds(editorBounds.width, editorBounds.height, false)
  }
  btnStreaming.textContent = streaming ? 'Exit streaming' : 'Streaming mode'
}

// ---------- stats ----------
let frames = 0
let fpsAccum = 0
let lastFpsSample = performance.now()

// ---------- avatar ----------
let avatar: AvatarHandle | null = null

async function initAvatar(): Promise<void> {
  const statAvatar = $('stat-avatar')
  statAvatar.textContent = 'loading\u2026'
  try {
    avatar = await createAvatar(avatarLayer, avatarCanvas)
    avatarPreview.reset()
    statAvatar.textContent = 'ready'
    console.info('[stream] live2d avatar ready')
  } catch (err) {
    statAvatar.textContent = 'unavailable'
    setError(`Live2D failed to load:\n${err instanceof Error ? err.stack ?? err.message : String(err)}`)
  }
}

// ---------- TTS playback + lip-sync ----------
let audioCtx: AudioContext | null = null
let ttsSource: AudioBufferSourceNode | null = null
let mouthRaf = 0

function stopTts(): void {
  if (ttsSource) {
    try {
      ttsSource.stop()
    } catch {
      /* already stopped */
    }
    ttsSource = null
  }
  cancelAnimationFrame(mouthRaf)
  avatar?.setMouth(0)
}

async function playTts(audio: TtsAudio): Promise<void> {
  if (!avatar) return
  stopTts()
  if (!audioCtx) audioCtx = new AudioContext()
  await audioCtx.resume()

  const buf = audioCtx.createBuffer(1, audio.samples.length, audio.sampleRate)
  buf.getChannelData(0).set(audio.samples)

  const src = audioCtx.createBufferSource()
  src.buffer = buf
  const analyser = audioCtx.createAnalyser()
  analyser.fftSize = 1024
  src.connect(analyser)
  analyser.connect(audioCtx.destination)
  ttsSource = src

  const data = new Float32Array(analyser.fftSize)
  const loop = () => {
    analyser.getFloatTimeDomainData(data)
    let sum = 0
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i]
    const rms = Math.sqrt(sum / data.length)
    avatar?.setMouth(Math.min(1, rms * 4))
    mouthRaf = requestAnimationFrame(loop)
  }
  src.onended = () => {
    cancelAnimationFrame(mouthRaf)
    ttsSource = null
    avatar?.setMouth(0)
  }
  src.start()
  loop()
}

async function speakText(text: string): Promise<void> {
  if (!text.trim()) return
  btnTtsSpeak.disabled = true
  btnDemoSpeech.disabled = true
  try {
    const audio = await tts.speak(text, {
      speed: Number(rngTtsSpeed.value) / 100,
      onStatus: (m) => {
        statTtsStatus.textContent = m
      }
    })
    await playTts(audio)
  } catch (err) {
    setError(`TTS failed:\n${err instanceof Error ? err.message : String(err)}`)
    statTtsStatus.textContent = 'error'
  } finally {
    btnTtsSpeak.disabled = false
    btnDemoSpeech.disabled = false
  }
}

// ---------- segmenter ----------
async function initSegmenter(): Promise<void> {
  statModel.textContent = 'loading\u2026'
  try {
    const seg = await createSegmenter()
    state.segmenter = seg
    statModel.textContent = `ready (${seg.delegate})`
    console.info(`[stream] segmenter ready, delegate=${seg.delegate}`)
  } catch (err) {
    statModel.textContent = 'unavailable'
    setError(`Failed to load segmentation model:\n${err instanceof Error ? err.message : String(err)}`)
  }
}

// ---------- cameras ----------
async function populateCameras(): Promise<void> {
  selCamera.innerHTML = ''
  try {
    const cams = await listCameras()
    if (cams.length === 0) {
      selCamera.innerHTML = '<option value="">No camera found</option>'
      return
    }
    for (const cam of cams) {
      const opt = document.createElement('option')
      opt.value = cam.deviceId
      opt.textContent = cam.label || `Camera ${selCamera.options.length + 1}`
      selCamera.appendChild(opt)
    }
  } catch (err) {
    setError(`Camera enumeration failed:\n${err instanceof Error ? err.message : String(err)}`)
  }
}

// ---------- camera lifecycle ----------
async function startStream(): Promise<void> {
  stopStream()
  setError(null)
  const [w, h] = selResolution.value.split('x').map(Number)
  try {
    const stream = await startCamera({
      deviceId: selCamera.value || undefined,
      width: w,
      height: h
    })
    state.stream = stream
    video.srcObject = stream
    await video.play()
    state.running = true
    placeholder.classList.add('hidden')
    preview.setAspect(video.videoWidth / video.videoHeight)
    statRes.textContent = `${selCamera.selectedOptions[0]?.textContent ?? 'camera'} \u00b7 ${w}\u00d7${h}`
    btnStart.textContent = 'Stop camera'
  } catch (err) {
    state.running = false
    setError(`Could not start camera:\n${err instanceof Error ? err.message : String(err)}`)
  }
}

function stopStream(): void {
  state.running = false
  state.stream?.getTracks().forEach((t) => t.stop())
  state.stream = null
  video.srcObject = null
  placeholder.classList.remove('hidden')
  btnStart.textContent = 'Start camera'
  statRes.textContent = '\u2014'
}

const compositorState = {
  get effect(): EffectKind {
    return selEffect.value as EffectKind
  },
  get filter(): FilterKind {
    return selFilter.value as FilterKind
  },
  get mirror(): boolean {
    return chkMirror.checked
  },
  get softness(): number {
    return Number(rngSoftness.value) / 100
  },
  get threshold(): number {
    return Number(rngThreshold.value) / 100
  }
}

// ---------- render loop ----------
const INFER_TIMEOUT_MS = 2000
const STALL_RECOVER_MS = 2500

async function restartStream(): Promise<void> {
  console.warn('[stream] camera stalled, restarting stream')
  statRes.textContent = 'recovering\u2026'
  stopStream()
  await startStream()
  if (state.running) statRes.textContent = `${statRes.textContent} \u00b7 auto-recovered`
}

async function frameLoop(): Promise<void> {
  let lastFrameTime = -1
  let lastFrameWall = 0

  while (true) {
    if (!state.running) {
      await new Promise((r) => setTimeout(r, 120))
      continue
    }

    const now = performance.now()
    const ct = video.currentTime

    if (!Number.isFinite(ct) || ct === lastFrameTime) {
      if (lastFrameWall !== 0 && now - lastFrameWall > STALL_RECOVER_MS) {
        await restartStream()
        lastFrameTime = -1
        lastFrameWall = 0
      } else if (lastFrameWall === 0) {
        lastFrameWall = now
      }
      await new Promise((r) => requestAnimationFrame(r))
      continue
    }

    lastFrameTime = ct
    lastFrameWall = now

    if (state.busy || video.readyState < 2) {
      await new Promise((r) => requestAnimationFrame(r))
      continue
    }
    state.busy = true

    const needsMask = compositorState.effect !== 'none' && state.segmenter !== null
    let mask: SegmentMask | null = null
    let inferMs = 0

    if (needsMask) {
      const t0 = performance.now()
      try {
        const timedOut = await Promise.race([
          state.segmenter!.segment(video, t0).then(
            (m) => ({ m }),
            () => ({ m: null })
          ),
          new Promise<{ m: null }>((r) =>
            setTimeout(() => r({ m: null }), INFER_TIMEOUT_MS)
          )
        ])
        mask = timedOut.m
      } catch (err) {
        console.error('[stream] inference failed', err)
      }
      inferMs = performance.now() - t0
    }

    const t1 = performance.now()
    compositor.render(video, mask)
    const compMs = performance.now() - t1

    statInfer.textContent = needsMask ? `${inferMs.toFixed(1)} ms` : '\u2014'
    statComp.textContent = `${compMs.toFixed(1)} ms`
    frames++
    fpsAccum += compMs + inferMs
    state.busy = false

    if (now - lastFpsSample >= 500) {
      statFps.textContent = frames.toFixed(0)
      frames = 0
      lastFpsSample = now
    }
  }
}

// ---------- background ----------
async function pickBackground(): Promise<void> {
  setError(null)
  try {
    const url = await window.api.pickBackground()
    if (!url) return
    const img = new Image()
    img.onload = () => {
      compositor.setState({ background: img })
      bgPreview.innerHTML = ''
      bgPreview.appendChild(img)
    }
    img.onerror = () => setError('Could not load chosen background image.')
    img.src = url
  } catch (err) {
    setError(`Background pick failed:\n${err instanceof Error ? err.message : String(err)}`)
  }
}

// ---------- error ----------
function setError(msg: string | null): void {
  errorBox.textContent = msg ?? ''
  errorBox.classList.toggle('hidden', !msg)
}

// ---------- wiring ----------
btnStart.addEventListener('click', () => {
  if (state.running) stopStream()
  else void startStream()
})

btnStreaming.addEventListener('click', () => void toggleStreaming())
window.addEventListener('keydown', (e) => {
  if (e.key === 'F12') {
    e.preventDefault()
    void toggleStreaming()
  }
})

btnPickBg.addEventListener('click', () => void pickBackground())
btnDemoSpeech.addEventListener('click', () => void speakText(ttsText.value || 'Halo, saya adalah asisten virtual Anda.'))
btnTtsSpeak.addEventListener('click', () => void speakText(ttsText.value))
btnTtsStop.addEventListener('click', () => {
  stopTts()
  statTtsStatus.textContent = 'stopped'
})
rngTtsSpeed.addEventListener('input', () => {
  ttsSpeedVal.textContent = (Number(rngTtsSpeed.value) / 100).toFixed(2)
})
ttsSpeedVal.textContent = (Number(rngTtsSpeed.value) / 100).toFixed(2)
selEffect.addEventListener('change', () => {
  compositor.setState({ effect: compositorState.effect })
})
selFilter.addEventListener('change', () => {
  compositor.setState({ filter: compositorState.filter })
})
chkMirror.addEventListener('change', () => {
  compositor.setState({ mirror: compositorState.mirror })
})
rngSoftness.addEventListener('input', () => {
  compositor.setState({ softness: compositorState.softness })
})
rngThreshold.addEventListener('input', () => {
  compositor.setState({ threshold: compositorState.threshold })
})
selResolution.addEventListener('change', () => {
  if (state.running) void startStream()
})
selCamera.addEventListener('change', () => {
  if (state.running) void startStream()
})

$('btn-min').addEventListener('click', () => void window.api.minimizeWindow())
$('btn-max').addEventListener('click', () => void window.api.toggleMaximize())
$('btn-close').addEventListener('click', () => void window.api.closeWindow())

// ---------- boot ----------
function initCollapsibleSections(): void {
  const KEY = 'stream-template.sections'
  let saved: Record<string, boolean> = {}
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? '{}')
  } catch {
    saved = {}
  }
  document.querySelectorAll<HTMLDetailsElement>('#controls details.section').forEach((details) => {
    const name = details.querySelector('summary')?.textContent?.trim() ?? ''
    if (name && name in saved) details.open = saved[name]
    details.addEventListener('toggle', () => {
      saved[name] = details.open
      try {
        localStorage.setItem(KEY, JSON.stringify(saved))
      } catch {
        /* storage unavailable */
      }
    })
  })
}

bindSettingsPersistence()
initCollapsibleSections()
void initSegmenter()
void initAvatar()
// Camera options are populated asynchronously, so re-apply the saved camera
// id after the list is ready.
void populateCameras().then(() => restoreSettings())
void frameLoop()
// Some saved settings target controls created by mount() or populated
// asynchronously; apply the saved values now that they exist.
restoreSettings()
