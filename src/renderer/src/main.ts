import './style.css'
import { listCameras, startCamera } from './camera'
import { createSegmenter, type SegmenterHandle, type SegmentMask } from './segmentation'
import { Compositor, type EffectKind, type FilterKind } from './compositor'
import { PreviewTransform } from './view'
import { createAvatar, type AvatarHandle } from './avatar'
import { tts, type TtsAudio } from './tts'
import {
  Chatbot,
  DEFAULT_PERSONA,
  SPEECH_GUARDRAILS,
  parseBotReply,
  type ChatbotEvent
} from './chatbot'
import type { Emotion } from '@shared/chat'
import { restoreSettings, bindSettingsPersistence, saveSetting, getSetting } from './settings'
import { StudioClient } from './studio-client'

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`missing element #${id}`)
  return el as T
}

const output = $<HTMLCanvasElement>('output')
const bgLayer = $<HTMLCanvasElement>('bg-layer')
const placeholder = $('placeholder')
const programStage = $<HTMLElement>('program-stage')
const programFrame = $<HTMLElement>('program-frame')
const studioProgram = $<HTMLCanvasElement>('studio-program')
const view = $<HTMLElement>('view')
const viewHandle = $<HTMLElement>('view-handle')
const avatarLayer = $<HTMLElement>('avatar-layer')
const avatarCanvas = $<HTMLCanvasElement>('avatar-canvas')
const avatarHandle = $<HTMLElement>('avatar-handle')
const ttsText = $<HTMLTextAreaElement>('tts-text')
const btnTtsSpeak = $<HTMLButtonElement>('btn-tts-speak')
const btnTtsStop = $<HTMLButtonElement>('btn-tts-stop')
const selTtsEngine = $<HTMLSelectElement>('sel-tts-engine')
const selEdgeVoice = $<HTMLSelectElement>('sel-edge-voice')
const rngTtsSpeed = $<HTMLInputElement>('rng-tts-speed')
const ttsSpeedVal = $<HTMLSpanElement>('tts-speed-val')
const rngTtsSteps = $<HTMLInputElement>('rng-tts-steps')
const ttsStepsVal = $<HTMLSpanElement>('tts-steps-val')
const statTtsStatus = $<HTMLSpanElement>('stat-tts-status')
const chkChatAuto = $<HTMLInputElement>('chk-chat-auto')
const chatPersona = $<HTMLTextAreaElement>('chat-persona')
const chatIgnore = $<HTMLInputElement>('chat-ignore')
const llmUrl = $<HTMLInputElement>('llm-url')
const llmModel = $<HTMLInputElement>('llm-model')
const rngLlmTemp = $<HTMLInputElement>('rng-llm-temp')
const llmTempVal = $<HTMLSpanElement>('llm-temp-val')
const rngReplyChars = $<HTMLInputElement>('rng-reply-chars')
const replyCharsVal = $<HTMLSpanElement>('reply-chars-val')
const rngCooldown = $<HTMLInputElement>('rng-cooldown')
const cooldownVal = $<HTMLSpanElement>('cooldown-val')
const rngMaxAge = $<HTMLInputElement>('rng-max-age')
const maxAgeVal = $<HTMLSpanElement>('max-age-val')
const btnLlmTest = $<HTMLButtonElement>('btn-llm-test')
const btnChatStop = $<HTMLButtonElement>('btn-chat-stop')
const chatFeed = $<HTMLElement>('chat-feed')
const statChatLlm = $<HTMLSpanElement>('stat-chat-llm')
const chkTikTokEnable = $<HTMLInputElement>('chk-tiktok-enable')
const tikTokUsername = $<HTMLInputElement>('tiktok-username')
const tikTokApiKey = $<HTMLInputElement>('tiktok-sign-key')
const statTikTok = $<HTMLSpanElement>('stat-tiktok')
const btnStart = $<HTMLButtonElement>('btn-start')
const btnCameraToggle = $<HTMLButtonElement>('btn-camera-toggle')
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

const compositor = new Compositor(output, bgLayer, programFrame, {
  effect: selEffect.value as EffectKind,
  background: null,
  mirror: chkMirror.checked,
  softness: Number(rngSoftness.value) / 100,
  threshold: Number(rngThreshold.value) / 100,
  filter: selFilter.value as FilterKind
})

let studioClient: StudioClient | null = null

const preview = new PreviewTransform(programFrame, view, viewHandle, 'preview-camera', (rect) => {
  studioClient?.onLayerTransformChange('camera', rect)
})
const avatarPreview = new PreviewTransform(
  programFrame,
  avatarLayer,
  avatarHandle,
  'preview-avatar-v2',
  (rect) => {
    studioClient?.onLayerTransformChange('avatar', rect)
  }
)

// ---------- streaming / OBS ----------
let streaming = false
let editorBounds = { width: window.innerWidth, height: window.innerHeight }

async function toggleStreaming(): Promise<void> {
  if (!streaming) {
    editorBounds = { width: window.innerWidth, height: window.innerHeight }
    streaming = true
    document.body.classList.add('streaming')
    const [rw, rh] = selResolution.value.split('x').map(Number)
    const prog = studioClient?.isNativeRunning ? studioClient.programDimensions : null
    const W = prog?.width || video.videoWidth || rw
    const H = prog?.height || video.videoHeight || rh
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

/** Applies an emotion to the avatar and highlights its preview button. */
function setAvatarExpression(emotion: Emotion): void {
  avatar?.setExpression(emotion)
  document.querySelectorAll<HTMLElement>('[data-avatar-emotion]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.avatarEmotion === emotion)
  })
}

async function initAvatar(): Promise<void> {
  const statAvatar = $('stat-avatar')
  statAvatar.textContent = 'loading\u2026'
  try {
    avatar = await createAvatar(avatarLayer, avatarCanvas)
    const asset = avatar.getAssetSize()
    if (asset.width > 0 && asset.height > 0) {
      // Match the draggable outer frame exactly to the Live2D asset canvas aspect.
      avatarPreview.setAspect(asset.width / asset.height)
    }
    avatarPreview.restore()
    statAvatar.textContent = 'ready'
    console.info(
      '[stream] live2d avatar ready',
      `${asset.width}x${asset.height}`,
      `aspect=${(asset.width / asset.height).toFixed(4)}`
    )
  } catch (err) {
    statAvatar.textContent = 'unavailable'
    setError(`Live2D failed to load:\n${err instanceof Error ? err.stack ?? err.message : String(err)}`)
  }
}

// ---------- TTS playback + lip-sync ----------
let audioCtx: AudioContext | null = null
let ttsSource: AudioBufferSourceNode | null = null
let mouthRaf = 0
/** Resolves the promise returned by playTts() when playback ends or is cut. */
let ttsEnded: (() => void) | null = null

function stopTts(): void {
  studioClient?.stopTtsStream()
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
  ttsEnded?.()
  ttsEnded = null
}

/** Plays a synthesized clip and resolves once it has finished sounding. */
async function playTts(audio: TtsAudio): Promise<void> {
  stopTts()
  if (!audioCtx) audioCtx = new AudioContext()
  await audioCtx.resume()

  // Feed the native C++ audio mixer independently while keeping AnalyserNode lip-sync live.
  studioClient?.startTtsStream(audio.samples, audio.sampleRate)

  const buf = audioCtx.createBuffer(1, audio.samples.length, audio.sampleRate)
  buf.getChannelData(0).set(audio.samples)

  const src = audioCtx.createBufferSource()
  src.buffer = buf
  const analyser = audioCtx.createAnalyser()
  analyser.fftSize = 1024
  const outGain = audioCtx.createGain()
  outGain.gain.value = studioClient?.isNativeMonitorHandlingTts() ? 0 : 1
  src.connect(analyser)
  analyser.connect(outGain)
  outGain.connect(audioCtx.destination)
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

  return new Promise<void>((resolve) => {
    ttsEnded = resolve
    src.onended = () => {
      cancelAnimationFrame(mouthRaf)
      ttsSource = null
      avatar?.setMouth(0)
      ttsEnded = null
      resolve()
    }
    src.start()
    loop()
  })
}

async function speakText(text: string): Promise<void> {
  if (!text.trim()) return
  btnTtsSpeak.disabled = true
  try {
    await speakAndWait(text)
  } catch (err) {
    setError(`TTS failed:\n${err instanceof Error ? err.message : String(err)}`)
    statTtsStatus.textContent = 'error'
  } finally {
    btnTtsSpeak.disabled = false
  }
}

// ---------- live chat -> LLM -> speech ----------

/** Speaks a piece of text and resolves when the audio has finished. */
async function speakAndWait(text: string, emotion: Emotion = 'neutral'): Promise<void> {
  const audio = await tts.speak(text, {
    speed: Number(rngTtsSpeed.value) / 100,
    nfeSteps: Number(rngTtsSteps.value),
    engine: selTtsEngine.value as 'online' | 'local',
    voice: selEdgeVoice.value,
    emotion,
    onStatus: (m) => {
      statTtsStatus.textContent = m
    }
  })
  await playTts(audio)
}

/** Quality (nfe steps) only applies to the local F5 engine; grey it out online. */
function applyTtsEngineUi(): void {
  const online = selTtsEngine.value === 'online'
  rngTtsSteps.disabled = online
  selEdgeVoice.disabled = !online
}

/** Edge TTS needs no key — online is always available; just refresh the UI. */
async function initTtsEngine(): Promise<void> {
  applyTtsEngineUi()
  try {
    const info = await tts.engineInfo()
    const option = selTtsEngine.querySelector<HTMLOptionElement>('option[value="online"]')
    if (option) option.disabled = !info.onlineAvailable
    if (!info.onlineAvailable && selTtsEngine.value === 'online') {
      selTtsEngine.value = 'local'
      saveSetting('sel-tts-engine', 'local')
    }
    applyTtsEngineUi()
  } catch {
    /* keep defaults on info failure */
  }
}

const chatbot = new Chatbot(async (text, _comment, emotion) => {
  await speakAndWait(text, emotion)
})

function applyChatbotConfig(): void {
  chatbot.configure({
    enabled: chkChatAuto.checked,
    persona: chatPersona.value.trim() || DEFAULT_PERSONA,
    maxReplyChars: Number(rngReplyChars.value),
    cooldownSec: Number(rngCooldown.value),
    maxAgeSec: Number(rngMaxAge.value),
    ignore: chatIgnore.value
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    llm: {
      baseUrl: llmUrl.value.trim(),
      model: llmModel.value.trim(),
      temperature: Number(rngLlmTemp.value) / 100,
      maxTokens: 160
    }
  })
}

// ---------- chat feed ----------
const FEED_MAX = 60
const feedEntries = new Map<string, HTMLElement>()

function feedKey(comment: { author: string; text: string; ts: number }): string {
  return `${comment.ts}|${comment.author}|${comment.text}`
}

function feedEntry(comment: { author: string; text: string; ts: number }): HTMLElement {
  const key = feedKey(comment)
  const existing = feedEntries.get(key)
  if (existing) return existing

  const el = document.createElement('div')
  el.className = 'chat-entry'
  el.dataset.key = key
  const who = document.createElement('span')
  who.className = 'who'
  who.textContent = `${comment.author}: `
  const said = document.createElement('span')
  said.className = 'said'
  said.textContent = comment.text
  el.append(who, said)
  chatFeed.appendChild(el)
  feedEntries.set(key, el)

  while (chatFeed.childElementCount > FEED_MAX) {
    const first = chatFeed.firstElementChild as HTMLElement | null
    if (!first) break
    if (first.dataset.key) feedEntries.delete(first.dataset.key)
    first.remove()
  }
  chatFeed.scrollTop = chatFeed.scrollHeight
  return el
}

function feedNote(
  comment: { author: string; text: string; ts: number },
  note: string,
  cls: string
): void {
  const el = feedEntry(comment)
  el.classList.remove('pending', 'answered', 'skipped', 'failed')
  el.classList.add(cls)
  let bot = el.querySelector<HTMLElement>('.bot')
  if (!bot) {
    bot = document.createElement('span')
    bot.className = 'bot'
    el.appendChild(bot)
  }
  bot.textContent = note
  chatFeed.scrollTop = chatFeed.scrollHeight
}

function onChatbotEvent(event: ChatbotEvent): void {
  switch (event.kind) {
    case 'comment':
      feedEntry(event.comment)
      break
    case 'skipped':
      feedNote(event.comment, `skipped (${event.reason})`, 'skipped')
      break
    case 'thinking':
      statChatLlm.textContent = 'thinking\u2026'
      feedNote(event.comment, 'thinking\u2026', 'pending')
      break
    case 'reply':
      statChatLlm.textContent = `replied in ${(event.ms / 1000).toFixed(1)} s`
      feedNote(
        event.comment,
        `\u21B3 [${event.emotion}] ${event.reply}`,
        'answered'
      )
      break
    case 'speaking':
      statChatLlm.textContent = 'speaking\u2026'
      setAvatarExpression(event.emotion)
      break
    case 'done':
      statChatLlm.textContent = 'idle'
      setAvatarExpression('neutral')
      break
    case 'error':
      statChatLlm.textContent = 'error'
      if (event.comment) feedNote(event.comment, event.message, 'failed')
      setError(`AI reply failed:\n${event.message}`)
      break
    case 'queue':
      if (event.size > 0) statChatLlm.textContent = `queue: ${event.size}`
      break
  }
}

async function testLlm(): Promise<void> {
  applyChatbotConfig()
  btnLlmTest.disabled = true
  statChatLlm.textContent = 'checking\u2026'
  setError(null)
  try {
    const health = await window.api.llmHealth(llmUrl.value.trim())
    if (!health.ok) {
      statChatLlm.textContent = 'offline'
      setError(`llama.cpp not reachable:\n${health.error ?? 'unknown error'}`)
      return
    }
    statChatLlm.textContent = `online (${health.models[0] ?? 'model'})`

    // End-to-end smoke test that does not depend on the auto-reply toggle:
    // generate a greeting reply and speak it through the same pipeline.
    const cfg = chatbot.config
    const comment = { author: 'Tes', text: 'Halo kak, salam kenal!', ts: Date.now() }
    feedEntry(comment)
    feedNote(comment, 'thinking\u2026', 'pending')
    const res = await window.api.llmChat(cfg.llm, [
      { role: 'system', content: `${cfg.persona}\n\n${SPEECH_GUARDRAILS}` },
      { role: 'user', content: `${comment.author} menulis di live chat: "${comment.text}"` }
    ])
    const { reply, tts, emotion } = parseBotReply(res.text, cfg.maxReplyChars)
    feedNote(comment, `\u21B3 [${emotion}] ${reply || '(empty reply)'}`, reply ? 'answered' : 'failed')
    statChatLlm.textContent = `replied in ${(res.ms / 1000).toFixed(1)} s`
    if (tts) {
      setAvatarExpression(emotion)
      await speakAndWait(tts, emotion)
      setAvatarExpression('neutral')
    }
    statChatLlm.textContent = 'idle'
  } catch (err) {
    statChatLlm.textContent = 'error'
    setError(`LLM test failed:\n${err instanceof Error ? err.message : String(err)}`)
  } finally {
    btnLlmTest.disabled = false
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
    btnCameraToggle.textContent = 'Stop camera'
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
  btnCameraToggle.textContent = 'Start camera'
  statRes.textContent = '\u2014'
  studioClient?.onCameraStopped()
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
      const elapsed = Math.max(1, now - lastFpsSample)
      const cameraFps = (frames * 1000) / elapsed
      statFps.textContent = cameraFps.toFixed(0)
      studioClient?.onCameraFps(cameraFps)
      frames = 0
      lastFpsSample = now
    }

    // Yield back to the event loop every camera frame so IPC, rendering, and the
    // preview compositor cannot be starved when camera frames arrive continuously
    // (including when inference/rendering is slower than the camera FPS).
    await new Promise((r) => setTimeout(r, 0))
  }
}

// ---------- background ----------
function applyBackground(url: string): void {
  const img = new Image()
  img.onload = () => {
    state.background = img
    compositor.setState({ background: img })
    bgPreview.innerHTML = ''
    bgPreview.appendChild(img)
    studioClient?.onBackgroundImageLoaded(img)
  }
  img.onerror = () => setError('Could not load saved background image.')
  img.src = url
}

async function pickBackground(): Promise<void> {
  setError(null)
  try {
    const url = await window.api.pickBackground()
    if (!url) return
    applyBackground(url)
    saveSetting('background', url)
  } catch (err) {
    setError(`Background pick failed:\n${err instanceof Error ? err.message : String(err)}`)
  }
}

function restoreBackground(): void {
  const url = getSetting('background')
  if (url) applyBackground(url)
}

// ---------- error ----------
function setError(msg: string | null): void {
  errorBox.textContent = msg ?? ''
  errorBox.classList.toggle('hidden', !msg)
}

// ---------- wiring ----------
const onToggleCamera = (): void => {
  if (state.running) stopStream()
  else void startStream()
}
btnStart.addEventListener('click', onToggleCamera)
btnCameraToggle.addEventListener('click', onToggleCamera)

btnStreaming.addEventListener('click', () => void toggleStreaming())
window.addEventListener('keydown', (e) => {
  if (e.key === 'F12') {
    e.preventDefault()
    void toggleStreaming()
  }
})

btnPickBg.addEventListener('click', () => void pickBackground())
// Avatar preview: motions + expressions.
document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null
  if (!avatar) return
  const motionBtn = target?.closest<HTMLElement>('[data-avatar-motion]')
  if (motionBtn) {
    const group = motionBtn.dataset.avatarMotion
    if (group) avatar.playMotion(group, 3)
    return
  }
  const emotionBtn = target?.closest<HTMLElement>('[data-avatar-emotion]')
  if (emotionBtn?.dataset.avatarEmotion) {
    setAvatarExpression(emotionBtn.dataset.avatarEmotion as Emotion)
  }
})
btnTtsSpeak.addEventListener('click', () => void speakText(ttsText.value))
btnTtsStop.addEventListener('click', () => {
  stopTts()
  statTtsStatus.textContent = 'stopped'
})
rngTtsSpeed.addEventListener('input', () => {
  ttsSpeedVal.textContent = (Number(rngTtsSpeed.value) / 100).toFixed(2)
})
ttsSpeedVal.textContent = (Number(rngTtsSpeed.value) / 100).toFixed(2)
rngTtsSteps.addEventListener('input', () => {
  ttsStepsVal.textContent = String(Number(rngTtsSteps.value))
})
ttsStepsVal.textContent = String(Number(rngTtsSteps.value))
selTtsEngine.addEventListener('change', () => {
  applyTtsEngineUi()
})
selEffect.addEventListener('change', () => {
  compositor.setState({ effect: compositorState.effect })
  studioClient?.onEffectChanged()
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

// ---------- live chat wiring ----------
btnChatStop.addEventListener('click', () => {
  chatbot.stop()
  stopTts()
  statChatLlm.textContent = 'stopped'
})

btnLlmTest.addEventListener('click', () => void testLlm())

for (const el of [
  chkChatAuto,
  chatPersona,
  chatIgnore,
  llmUrl,
  llmModel,
  rngLlmTemp,
  rngReplyChars,
  rngCooldown,
  rngMaxAge
]) {
  el.addEventListener('input', () => applyChatbotConfig())
  el.addEventListener('change', () => applyChatbotConfig())
}

rngLlmTemp.addEventListener('input', () => {
  llmTempVal.textContent = (Number(rngLlmTemp.value) / 100).toFixed(2)
})
rngReplyChars.addEventListener('input', () => {
  replyCharsVal.textContent = rngReplyChars.value
})
rngCooldown.addEventListener('input', () => {
  cooldownVal.textContent = rngCooldown.value
})
rngMaxAge.addEventListener('input', () => {
  maxAgeVal.textContent = rngMaxAge.value
})

window.api.onChatComment((comment) => chatbot.submit(comment))

// ---------- native TikTok LIVE source ----------
function pushTikTokSettings(): void {
  void window.api.chatTikTokConfigure({
    username: tikTokUsername.value,
    apiKey: tikTokApiKey.value,
    enabled: chkTikTokEnable.checked
  })
}
chkTikTokEnable.addEventListener('change', pushTikTokSettings)
tikTokUsername.addEventListener('change', pushTikTokSettings)
tikTokApiKey.addEventListener('change', pushTikTokSettings)
window.api.onChatTikTokStatus((status) => {
  if (status.state === 'error') {
    statTikTok.textContent = `error: ${status.error ?? 'unknown'}`
    return
  }
  const parts: string[] = [status.state]
  if (status.title) parts.push(status.title)
  if (typeof status.viewers === 'number') parts.push(`${status.viewers} viewers`)
  if (status.error) parts.push(status.error)
  statTikTok.textContent = parts.join(' \u00b7 ')
})
pushTikTokSettings()

chatbot.on(onChatbotEvent)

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
studioClient = new StudioClient({
  stage: programStage,
  programFrame,
  programCanvas: studioProgram,
  cameraCanvas: output,
  bgLayerCanvas: bgLayer,
  avatarCanvas,
  cameraTransform: preview,
  avatarTransform: avatarPreview,
  isCameraRunning: () => state.running,
  getCameraEffect: () => compositorState.effect,
  getBackgroundImage: () => state.background,
  isAvatarReady: () => avatar !== null,
  onError: setError
})
void studioClient.init().then(() => {
  if (state.background) {
    studioClient?.onBackgroundImageLoaded(state.background)
  }
})
window.addEventListener('beforeunload', () => studioClient?.destroy())
restoreBackground()
// The persona box ships empty in HTML so a saved value wins; fall back to the
// built-in persona on first run.
if (!chatPersona.value.trim()) chatPersona.value = DEFAULT_PERSONA
llmTempVal.textContent = (Number(rngLlmTemp.value) / 100).toFixed(2)
replyCharsVal.textContent = rngReplyChars.value
cooldownVal.textContent = rngCooldown.value
maxAgeVal.textContent = rngMaxAge.value
applyChatbotConfig()
void initSegmenter()
void initAvatar()
void initTtsEngine()
// Camera options are populated asynchronously, so re-apply the saved camera
// id after the list is ready.
void populateCameras().then(() => restoreSettings())
void frameLoop()
// Some saved settings target controls created by mount() or populated
// asynchronously; apply the saved values now that they exist.
restoreSettings()
