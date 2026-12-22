import {
  BROADCAST_PRESETS,
  ExternalAudioSourceId,
  OverlayLayerId,
  defaultMixerConfig,
  defaultSceneConfig,
  normalizeBroadcastDestination,
  validateBroadcastUrl,
  type BroadcastSecretStatus,
  type BroadcastState,
  type PairingDashboardState,
  type ParsedMonitorAudio,
  type ParsedPreviewFrame,
  type ListenerAction,
  type PhoneReceiverStatus,
  type StudioCapabilities,
  type StudioMixerConfig,
  type StudioSceneConfig,
  type StudioStats
} from '@shared/studio-protocol'
import { PreviewTransform, type NormalizedRect } from './view'
import type { MenuStatus } from './side-menu'

export interface StudioClientDeps {
  stage: HTMLElement
  programFrame: HTMLElement
  programCanvas: HTMLCanvasElement
  cameraCanvas: HTMLCanvasElement
  bgLayerCanvas: HTMLCanvasElement
  avatarCanvas: HTMLCanvasElement
  cameraTransform: PreviewTransform
  avatarTransform: PreviewTransform
  isCameraRunning: () => boolean
  getCameraEffect: () => 'replace' | 'blur' | 'none'
  getBackgroundImage: () => HTMLImageElement | null
  isAvatarReady: () => boolean
  onError: (message: string | null) => void
  onMenuStatus: (menu: 'android' | 'audio', status: MenuStatus, label: string) => void
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`missing studio element #${id}`)
  return el as T
}

const PREVIEW_FPS = 20
const OVERLAY_CAPTURE_INTERVAL_MS = 66 // ~15 fps max for secondary overlays; phone runs native 60 fps in C++
const BLUR_BG_CAPTURE_INTERVAL_MS = 140
const MAX_DYNAMIC_OVERLAY_EDGE = 480
const MAX_STATIC_BG_EDGE = 1920

export class StudioClient {
  private readonly deps: StudioClientDeps
  private readonly programCtx: CanvasRenderingContext2D
  private readonly phonePreviewCtx: CanvasRenderingContext2D
  private readonly phonePreviewCanvas = $<HTMLCanvasElement>('phone-preview-canvas')
  private readonly phonePreviewPlaceholder = $('phone-preview-placeholder')
  private readonly phonePreviewPlaceholderText = $('phone-preview-placeholder-text')
  private readonly phonePaneStatus = $('phone-pane-status')
  private readonly programPaneNote = $('program-pane-note')

  private studioRunning = false
  private capabilities: StudioCapabilities | null = null
  private stats: StudioStats | null = null
  private secretStatus: BroadcastSecretStatus = {
    encryptionAvailable: false,
    hasSavedKey: false,
    hasSessionKey: false,
    savedUrl: ''
  }
  private broadcastState: BroadcastState = 'idle'
  private broadcastStopping = false
  private scene: StudioSceneConfig = defaultSceneConfig()
  private mixer: StudioMixerConfig = defaultMixerConfig()

  private programWidth = 1920
  private programHeight = 1080
  private programFps = 60
  private localPreviewFps = 0

  private previewImageData: ImageData | null = null
  private phonePreviewImageData: ImageData | null = null
  private captureCanvas: HTMLCanvasElement
  private captureCtx: CanvasRenderingContext2D
  private layerInFlightSince = new Map<number, number>()
  private sceneSyncRaf = 0
  private overlayTimer: ReturnType<typeof setInterval> | null = null
  private pairPollTimer: ReturnType<typeof setInterval> | null = null
  private lastBlurBgSentMs = 0
  private stageObserver: ResizeObserver

  // Monitor audio playback (48 kHz stereo PCM from C++ mixer)
  private monitorCtx: AudioContext | null = null
  private monitorNextTime = 0

  // Opt-in microphone capture
  private micStream: MediaStream | null = null
  private micCtx: AudioContext | null = null
  private micProcessor: ScriptProcessorNode | null = null
  private micSource: MediaStreamAudioSourceNode | null = null
  private micPtsUs = 0

  // Real-time paced TTS PCM pump into C++ mixer
  private ttsTimer: ReturnType<typeof setInterval> | null = null
  private ttsPtsUs = 0

  // DOM elements
  private readonly onAirBanner = $('on-air-banner')
  private readonly onAirText = $('on-air-text')
  private readonly btnOnAirStop = $<HTMLButtonElement>('btn-on-air-stop')

  private readonly listenerActions: ListenerAction[] = ['connect', 'reconnect', 'check', 'disconnect']
  private listenerBusy = false
  private receiverState: PhoneReceiverStatus['state'] = 'ready'
  private pendingPairs = 0
  private readonly phoneBadge = $('studio-phone-badge')
  private readonly phoneDetail = $('studio-phone-detail')
  private readonly phoneMeta = $('studio-phone-meta')
  private readonly statProgramCard = $('stat-card-program')
  private readonly statProgramLabel = $('stat-program-label')
  private readonly statProgramFps = $('stat-program-fps')
  private readonly statProgramMeter = $('stat-program-meter')
  private readonly statProgramCaption = $('stat-program-caption')
  private readonly statProgramRes = $('stat-program-res')
  private readonly statCompositor = $('stat-compositor')
  private readonly statPhoneCard = $('stat-card-phone')
  private readonly statPhoneFps = $('stat-phone-fps')
  private readonly statPhoneMeter = $('stat-phone-meter')
  private readonly statPhoneCaption = $('stat-phone-caption')
  private readonly usbSelect = $<HTMLSelectElement>('studio-usb-select')
  private readonly btnUsbScan = $<HTMLButtonElement>('btn-studio-usb-scan')
  private readonly btnUsbApply = $<HTMLButtonElement>('btn-studio-usb-apply')

  private readonly pairQrBox = $('studio-pair-qr')
  private readonly pairFp = $('studio-pair-fp')
  private readonly pairManual = $('studio-pair-manual')
  private readonly pairPending = $('studio-pair-pending')
  private readonly pairDevices = $('studio-pair-devices')
  private readonly btnPairNew = $<HTMLButtonElement>('btn-pair-new')
  private readonly btnPairRefresh = $<HTMLButtonElement>('btn-pair-refresh')

  private readonly selProgramPreset = $<HTMLSelectElement>('sel-program-preset')
  private readonly btnLayoutCamera = $<HTMLButtonElement>('btn-layout-camera')
  private readonly btnLayoutReset = $<HTMLButtonElement>('btn-layout-reset')
  private readonly chkLayerBg = $<HTMLInputElement>('chk-layer-bg')
  private readonly chkLayerCamera = $<HTMLInputElement>('chk-layer-camera')
  private readonly chkLayerAvatar = $<HTMLInputElement>('chk-layer-avatar')
  private readonly pipelineMeta = $('studio-pipeline-meta')

  private readonly btnMicToggle = $<HTMLButtonElement>('btn-studio-mic')
  private readonly rngMixMic = $<HTMLInputElement>('rng-mix-mic')
  private readonly chkMuteMic = $<HTMLInputElement>('chk-mute-mic')
  private readonly chkMonMic = $<HTMLInputElement>('chk-mon-mic')
  private readonly meterMic = $('meter-mic')
  private readonly rngMixTts = $<HTMLInputElement>('rng-mix-tts')
  private readonly chkMuteTts = $<HTMLInputElement>('chk-mute-tts')
  private readonly chkMonTts = $<HTMLInputElement>('chk-mon-tts')
  private readonly meterTts = $('meter-tts')
  private readonly rngMixMaster = $<HTMLInputElement>('rng-mix-master')
  private readonly chkMuteMaster = $<HTMLInputElement>('chk-mute-master')
  private readonly meterMaster = $('meter-master')

  private readonly selRtmpPreset = $<HTMLSelectElement>('sel-rtmp-preset')
  private readonly rtmpPresetNote = $('studio-rtmp-note')
  private readonly inputRtmpUrl = $<HTMLInputElement>('studio-rtmp-url')
  private readonly inputStreamKey = $<HTMLInputElement>('studio-stream-key')
  private readonly chkRememberKey = $<HTMLInputElement>('chk-remember-key')
  private readonly keyStatus = $('studio-key-status')
  private readonly btnForgetKey = $<HTMLButtonElement>('btn-forget-key')
  private readonly selBroadcastBitrate = $<HTMLSelectElement>('sel-broadcast-bitrate')
  private readonly chkAllowLoopback = $<HTMLInputElement>('chk-allow-loopback-rtmp')
  private readonly btnGoLive = $<HTMLButtonElement>('btn-go-live')
  private readonly btnStopLive = $<HTMLButtonElement>('btn-stop-live')
  private readonly liveStats = $('studio-live-stats')

  private readonly confirmModal = $('studio-confirm-modal')
  private readonly confirmSummary = $('studio-confirm-summary')
  private readonly btnConfirmCancel = $<HTMLButtonElement>('btn-confirm-cancel')
  private readonly btnConfirmStart = $<HTMLButtonElement>('btn-confirm-start')

  constructor(deps: StudioClientDeps) {
    this.deps = deps
    const ctx = deps.programCanvas.getContext('2d')
    if (!ctx) throw new Error('2d context unavailable for #studio-program')
    this.programCtx = ctx
    const phoneCtx = this.phonePreviewCanvas.getContext('2d')
    if (!phoneCtx) throw new Error('2d context unavailable for #phone-preview-canvas')
    this.phonePreviewCtx = phoneCtx

    this.captureCanvas = document.createElement('canvas')
    const cctx = this.captureCanvas.getContext('2d', { willReadFrequently: true })
    if (!cctx) throw new Error('2d context unavailable for overlay capture')
    this.captureCtx = cctx

    this.stageObserver = new ResizeObserver(() => this.updateProgramFrameSize())
    this.stageObserver.observe(deps.stage)

    this.populateBroadcastPresets()
    this.syncControlsFromDom()
    this.bindUiEvents()
    this.bindIpcEvents()
    this.updateProgramFrameSize()
    this.syncPhonePaneIdle()
  }

  private syncControlsFromDom(): void {
    const [dim, fpsStr] = this.selProgramPreset.value.split('@')
    const [w, h] = (dim ?? '1920x1080').split('x').map(Number)
    const fps = Number(fpsStr || 60)
    if (Number.isFinite(w) && Number.isFinite(h) && w >= 320 && h >= 240) {
      this.programWidth = w
      this.programHeight = h
      this.programFps = Number.isFinite(fps) && fps >= 15 ? fps : 60
    }
    this.scene.background.visible = this.chkLayerBg.checked
    this.scene.phone.visible = false
    this.scene.phoneOfflineSlate = false
    this.scene.camera.visible = this.chkLayerCamera.checked
    this.scene.avatar.visible = this.chkLayerAvatar.checked
    this.mixer = {
      // Phone audio stays local-only and is never mixed into the RTMPS program.
      phone: { gain: 0, muted: true, monitor: false },
      mic: {
        gain: Number(this.rngMixMic.value) / 100,
        muted: true, // mic starts muted until explicitly enabled by user
        monitor: this.chkMonMic.checked
      },
      tts: {
        gain: Number(this.rngMixTts.value) / 100,
        muted: this.chkMuteTts.checked,
        monitor: this.chkMonTts.checked
      },
      master: {
        gain: Number(this.rngMixMaster.value) / 100,
        muted: this.chkMuteMaster.checked
      }
    }
    this.chkMuteMic.checked = true
    this.updateProgramPaneNote()
  }

  get isNativeRunning(): boolean {
    return this.studioRunning
  }

  get programDimensions(): { width: number; height: number } {
    return { width: this.programWidth, height: this.programHeight }
  }

  isNativeMonitorHandlingTts(): boolean {
    return this.studioRunning && this.mixer.tts.monitor && !this.mixer.tts.muted && !this.mixer.master.muted
  }

  async init(): Promise<void> {
    const snap = await window.api.studioGetState()
    this.applyProcessState(snap.studioRunning, snap.studioDetail)
    if (snap.capabilities) this.applyCapabilities(snap.capabilities)
    if (snap.receiverStatus) this.applyReceiverStatus(snap.receiverStatus)
    if (snap.stats) this.applyStats(snap.stats)
    this.applyBroadcastEvent(snap.broadcastEvent.state, snap.broadcastEvent.message)
    this.applySecretStatus(snap.secretStatus)

    if (this.studioRunning) {
      this.pushProgramConfig()
      this.pushScene()
      this.pushMixer()
    }

    await this.refreshPairing()
    this.startTimers()
  }

  onLayerTransformChange(layer: 'phone' | 'camera' | 'avatar', rect: NormalizedRect): void {
    const target = this.scene[layer]
    target.x = rect.x
    target.y = rect.y
    target.w = rect.w
    target.h = rect.h
    this.scheduleScenePush()
  }

  onEffectChanged(): void {
    if (!this.studioRunning) return
    const eff = this.deps.getCameraEffect()
    if (eff === 'replace') {
      this.onBackgroundImageLoaded(this.deps.getBackgroundImage())
    } else if (eff === 'none') {
      void window.api.studioClearLayer('background')
    }
  }

  onBackgroundImageLoaded(img: HTMLImageElement | null): void {
    if (!this.studioRunning) return
    if (!img || img.naturalWidth === 0 || img.naturalHeight === 0) {
      void window.api.studioClearLayer('background')
      return
    }
    this.sendElementAsOverlay(OverlayLayerId.Background, img, img.naturalWidth, img.naturalHeight, MAX_STATIC_BG_EDGE)
  }

  onCameraStopped(): void {
    this.localPreviewFps = 0
    if (this.studioRunning) {
      void window.api.studioClearLayer('camera')
    }
    this.renderStatsDashboard()
  }

  /** Local GPU preview FPS measured by the camera render loop. */
  onCameraFps(fps: number): void {
    if (!Number.isFinite(fps) || fps < 0) return
    this.localPreviewFps = fps
    this.renderStatsDashboard()
  }

  /**
   * Streams synthesized TTS samples into the C++ audio mixer in 40 ms real-time chunks
   * so the bounded mixer buffer stays smooth without dropping long replies.
   */
  startTtsStream(samples: Float32Array, sampleRate: number): void {
    this.stopTtsStream()
    if (!this.studioRunning || samples.length === 0 || sampleRate <= 0) return

    const chunkSamples = Math.max(256, Math.round((sampleRate * 40) / 1000))
    let offset = 0
    this.ttsPtsUs = Math.round(performance.now() * 1000)

    const pump = (): void => {
      if (!this.studioRunning || offset >= samples.length) {
        this.stopTtsStream()
        return
      }
      const end = Math.min(samples.length, offset + chunkSamples)
      const slice = samples.slice(offset, end)
      window.api.studioSendPcm({
        source: ExternalAudioSourceId.Tts,
        channels: 1,
        sampleRate,
        ptsUs: this.ttsPtsUs,
        samples: slice
      })
      this.ttsPtsUs += Math.round(((end - offset) * 1_000_000) / sampleRate)
      offset = end
      if (offset >= samples.length) {
        this.stopTtsStream()
      }
    }

    pump()
    if (offset < samples.length) {
      this.ttsTimer = setInterval(pump, 40)
    }
  }

  stopTtsStream(): void {
    if (this.ttsTimer) {
      clearInterval(this.ttsTimer)
      this.ttsTimer = null
    }
  }

  destroy(): void {
    this.stopTtsStream()
    this.stopMic()
    if (this.sceneSyncRaf) cancelAnimationFrame(this.sceneSyncRaf)
    if (this.overlayTimer) clearInterval(this.overlayTimer)
    if (this.pairPollTimer) clearInterval(this.pairPollTimer)
    this.stageObserver.disconnect()
  }

  // ---------- internal wiring ----------

  private populateBroadcastPresets(): void {
    this.selRtmpPreset.innerHTML = ''
    for (const preset of BROADCAST_PRESETS) {
      const opt = document.createElement('option')
      opt.value = preset.id
      opt.textContent = preset.label
      this.selRtmpPreset.appendChild(opt)
    }
    this.rtmpPresetNote.textContent = BROADCAST_PRESETS[0]?.note ?? ''
  }

  private bindIpcEvents(): void {
    window.api.onStudioProcessState(({ running, detail }) => {
      const wasRunning = this.studioRunning
      this.applyProcessState(running, detail)
      if (running) {
        this.pushProgramConfig()
        this.pushScene()
        this.pushMixer()
        if (!wasRunning && this.deps.getCameraEffect() === 'replace') {
          this.onBackgroundImageLoaded(this.deps.getBackgroundImage())
        }
      }
    })
    window.api.onStudioCapabilities((caps) => this.applyCapabilities(caps))
    window.api.onStudioStats((stats) => this.applyStats(stats))
    window.api.onStudioPreview((frame) => this.handlePreviewFrame(frame))
    window.api.onStudioPhonePreview((frame) => this.handlePhonePreviewFrame(frame))
    window.api.onStudioPhonePreviewClear(() => this.clearPhonePreview())
    window.api.onStudioMonitorAudio((audio) => this.handleMonitorAudio(audio))
    window.api.onStudioLayerAck(({ layer }) => {
      this.layerInFlightSince.delete(layer)
    })
    window.api.onStudioBroadcastEvent(({ state, message }) => {
      this.applyBroadcastEvent(state, message)
    })
    window.api.onStudioReceiverStatus((status) => this.applyReceiverStatus(status))
  }

  private bindUiEvents(): void {
    // USB AOA scan & explicit target apply (no auto-switch)
    for (const action of this.listenerActions) {
      $(`btn-phone-${action}`).addEventListener('click', () => void this.controlListener(action))
    }
    this.btnUsbScan.addEventListener('click', () => void this.scanUsbDevices())
    this.btnUsbApply.addEventListener('click', () => void this.applyUsbTarget())

    // Pairing controls
    this.btnPairNew.addEventListener('click', () => void this.doPairAction('new'))
    this.btnPairRefresh.addEventListener('click', () => void this.refreshPairing())

    // Program orientation & resolution (Camera + Avatar program only; phone is a separate view)
    this.selProgramPreset.addEventListener('change', () => {
      this.applyProgramPresetSelection()
    })

    // Camera/Avatar layout presets (phone never participates in the program scene)
    this.btnLayoutCamera.addEventListener('click', () => {
      const def = defaultSceneConfig()
      this.deps.cameraTransform.setNormalizedRect(def.camera)
      // Avatar PiP keeps the exact Live2D asset aspect ratio in the program frame.
      const programAspect = this.programWidth / Math.max(1, this.programHeight)
      const avatarAspect = this.deps.avatarTransform.getAspect()
      const hNorm = 0.42
      const wNorm = Math.min(0.5, (hNorm * avatarAspect) / Math.max(0.01, programAspect))
      this.deps.avatarTransform.setNormalizedRect({
        x: Math.max(0.02, 0.97 - wNorm),
        y: 0.97 - hNorm,
        w: wNorm,
        h: hNorm
      })
    })
    this.btnLayoutReset.addEventListener('click', () => {
      this.deps.cameraTransform.reset()
      this.deps.avatarTransform.reset()
    })

    // Layer visibility toggles
    this.chkLayerBg.addEventListener('change', () => {
      this.scene.background.visible = this.chkLayerBg.checked
      this.pushScene()
    })
    this.chkLayerCamera.addEventListener('change', () => {
      this.scene.camera.visible = this.chkLayerCamera.checked
      this.deps.cameraCanvas.parentElement?.classList.toggle('layer-hidden', !this.scene.camera.visible)
      this.pushScene()
    })
    this.chkLayerAvatar.addEventListener('change', () => {
      this.scene.avatar.visible = this.chkLayerAvatar.checked
      this.deps.avatarCanvas.parentElement?.classList.toggle('layer-hidden', !this.scene.avatar.visible)
      this.pushScene()
    })

    // Mixer controls (Camera + Avatar program audio only; phone audio is local-only)
    const syncMixer = (): void => {
      this.mixer = {
        phone: { gain: 0, muted: true, monitor: false },
        mic: {
          gain: Number(this.rngMixMic.value) / 100,
          muted: this.chkMuteMic.checked,
          monitor: this.chkMonMic.checked
        },
        tts: {
          gain: Number(this.rngMixTts.value) / 100,
          muted: this.chkMuteTts.checked,
          monitor: this.chkMonTts.checked
        },
        master: {
          gain: Number(this.rngMixMaster.value) / 100,
          muted: this.chkMuteMaster.checked
        }
      }
      this.pushMixer()
    }
    for (const el of [
      this.rngMixMic,
      this.chkMuteMic,
      this.chkMonMic,
      this.rngMixTts,
      this.chkMuteTts,
      this.chkMonTts,
      this.rngMixMaster,
      this.chkMuteMaster
    ]) {
      el.addEventListener('input', syncMixer)
      el.addEventListener('change', syncMixer)
    }

    this.btnMicToggle.addEventListener('click', () => {
      if (this.micStream) this.stopMic()
      else void this.startMic()
    })

    // Broadcast presets & credentials
    this.selRtmpPreset.addEventListener('change', () => {
      const preset = BROADCAST_PRESETS.find((p) => p.id === this.selRtmpPreset.value)
      if (!preset) return
      this.rtmpPresetNote.textContent = preset.note
      if (preset.id !== 'custom') {
        this.inputRtmpUrl.value = preset.urlTemplate
      }
    })

    this.btnForgetKey.addEventListener('click', () => {
      void window.api.studioSecretForget().then((st) => {
        this.inputStreamKey.value = ''
        if (st) this.applySecretStatus(st)
      })
    })
    this.selBroadcastBitrate.addEventListener('change', () => {
      this.pushProgramConfig()
    })

    // Two-step Go Live confirmation (prevents accidental broadcasting)
    this.btnGoLive.addEventListener('click', () => this.openGoLiveConfirmation())
    this.btnConfirmCancel.addEventListener('click', () => this.closeGoLiveConfirmation())
    this.btnConfirmStart.addEventListener('click', () => void this.confirmAndStartBroadcast())
    this.btnStopLive.addEventListener('click', () => void this.stopBroadcast())
    this.btnOnAirStop.addEventListener('click', () => void this.stopBroadcast())
  }

  private startTimers(): void {
    if (!this.overlayTimer) {
      this.overlayTimer = setInterval(() => this.captureOverlaysTick(), OVERLAY_CAPTURE_INTERVAL_MS)
    }
    if (!this.pairPollTimer) {
      this.pairPollTimer = setInterval(() => void this.refreshPairing(), 2500)
    }
  }

  private applyProcessState(running: boolean, detail: string): void {
    this.studioRunning = running
    document.body.classList.toggle('studio-native', running)
    this.updateProgramFrameSize()
    this.pipelineMeta.textContent = detail
    if (!running) {
      this.layerInFlightSince.clear()
      this.broadcastStopping = false
      // Immediately blank #studio-program canvas when helper exits/crashes so stale private frames never linger.
      this.clearProgramCanvasToSlate()
      this.clearPhonePreview('Waiting for phone video')
      this.phoneMeta.textContent = 'Waiting for phone video'
      this.btnGoLive.disabled = true
      this.btnStopLive.disabled = true
    } else {
      this.btnGoLive.disabled = this.broadcastState === 'live' || this.broadcastState === 'connecting'
    }
    this.renderStatsDashboard()
  }

  private clearProgramCanvasToSlate(): void {
    const canvas = this.deps.programCanvas
    if (canvas.width <= 0 || canvas.height <= 0) {
      canvas.width = 640
      canvas.height = 360
    }
    this.programCtx.fillStyle = '#131926'
    this.programCtx.fillRect(0, 0, canvas.width, canvas.height)
    this.previewImageData = null
  }

  private applyCapabilities(caps: StudioCapabilities): void {
    this.capabilities = caps
    this.renderPipelineMeta()
    this.renderStatsDashboard()
  }

  private applyStats(stats: StudioStats): void {
    this.stats = stats
    if (!this.studioRunning) {
      this.phoneMeta.textContent = 'Waiting for phone video'
      this.renderPipelineMeta()
      this.renderStatsDashboard()
      this.renderLiveStats()
      return
    }
    if (stats.phoneWidth > 0 && stats.phoneHeight > 0) {
      this.phoneMeta.textContent =
        `Phone Preview ${stats.phoneWidth}×${stats.phoneHeight} · ` +
        `${stats.phoneDecoder || 'decoder n/a'} · not in program`
    } else {
      this.phoneMeta.textContent = stats.phoneOnline
        ? `Phone Preview receiving (${stats.phoneTransport || 'direct'}) · waiting for video frame`
        : 'Phone Preview waiting for phone video'
    }

    this.setMeterWidth(this.meterMic, stats.audioLevels.mic)
    this.setMeterWidth(this.meterTts, stats.audioLevels.tts)
    this.setMeterWidth(this.meterMaster, stats.audioLevels.master)

    this.renderPipelineMeta()
    this.renderStatsDashboard()
    this.renderLiveStats()
  }

  private setMeterWidth(el: HTMLElement, rms: number): void {
    const pct = Math.max(0, Math.min(100, Math.round(Math.sqrt(Math.max(0, rms)) * 140)))
    el.style.width = `${pct}%`
  }

  private renderPipelineMeta(): void {
    if (!this.studioRunning) return
    const parts: string[] = []
    if (this.capabilities) {
      parts.push(`Encoder: ${this.capabilities.preferredVideoEncoder} + ${this.capabilities.audioEncoder}`)
      if (!this.capabilities.rtmpsSupported) {
        parts.push('RTMPS unavailable in host FFmpeg')
      }
    }
    this.pipelineMeta.textContent = parts.join(' · ') || 'Native C++20 studio pipeline active'
  }

  private renderStatsDashboard(): void {
    const running = this.studioRunning
    const st = running ? this.stats : null
    const broadcasting = this.broadcastState === 'live'
    const cameraOn = this.deps.isCameraRunning()
    const previewBackend =
      document.documentElement.dataset.cameraPreview === 'webgpu'
        ? 'webgpu camera + webgl2 avatar'
        : 'canvas2d camera + webgl2 avatar'
    this.statProgramLabel.textContent = broadcasting ? 'Program FPS' : 'Preview FPS'

    if (broadcasting) {
      const targetFps = this.programFps
      const programLive =
        st !== null &&
        st.programWidth > 0 &&
        st.programHeight > 0 &&
        Number.isFinite(st.programFps)
      if (programLive && st) {
        const fps = Math.max(0, st.programFps)
        const pct = Math.max(0, Math.min(100, (fps / targetFps) * 100))
        this.statProgramFps.textContent = fps.toFixed(1)
        this.statProgramMeter.style.width = `${pct}%`
        this.statProgramCard.classList.remove('is-offline')
        this.statProgramCard.classList.toggle('is-low', fps < targetFps * 0.9)
        this.statProgramCaption.textContent = `Target ${targetFps} fps`
        this.statProgramRes.textContent = `${st.programWidth}×${st.programHeight}`
        this.statCompositor.textContent = st.compositorBackend || '—'
      } else {
        this.statProgramFps.textContent = '—'
        this.statProgramMeter.style.width = '0%'
        this.statProgramCard.classList.add('is-offline')
        this.statProgramCard.classList.remove('is-low')
        this.statProgramCaption.textContent = running ? 'Waiting for program frames…' : 'Studio helper offline'
        this.statProgramRes.textContent = '—'
        this.statCompositor.textContent = '—'
      }
    } else if (running && cameraOn) {
      // Preview mode uses the local HiDPI GPU preview (WebGPU camera + WebGL2 avatar).
      const fps = Math.max(0, this.localPreviewFps)
      const pct = Math.max(0, Math.min(100, (fps / Math.max(1, this.programFps)) * 100))
      this.statProgramFps.textContent = fps.toFixed(1)
      this.statProgramMeter.style.width = `${pct}%`
      this.statProgramCard.classList.remove('is-offline', 'is-low')
      this.statProgramCaption.textContent = 'Local GPU preview'
      this.statProgramRes.textContent = `${this.programWidth}×${this.programHeight}`
      this.statCompositor.textContent = previewBackend
    } else {
      this.statProgramFps.textContent = '—'
      this.statProgramMeter.style.width = '0%'
      this.statProgramCard.classList.add('is-offline')
      this.statProgramCard.classList.remove('is-low')
      this.statProgramCaption.textContent = running ? (cameraOn ? 'Waiting for camera frames…' : 'Camera off') : 'Studio helper offline'
      this.statProgramRes.textContent = running ? `${this.programWidth}×${this.programHeight}` : '—'
      this.statCompositor.textContent = running ? previewBackend : '—'
    }

    const phoneLive =
      st !== null &&
      st.phoneOnline &&
      st.phoneWidth > 0 &&
      st.phoneHeight > 0 &&
      Number.isFinite(st.phoneFps)
    if (phoneLive && st) {
      const fps = Math.max(0, st.phoneFps)
      const pct = Math.max(0, Math.min(100, (fps / 60) * 100))
      this.statPhoneFps.textContent = fps.toFixed(1)
      this.statPhoneMeter.style.width = `${pct}%`
      this.statPhoneCard.classList.remove('is-offline')
      this.statPhoneCard.classList.toggle('is-low', fps < 30)
      const stateLabel = (st.phoneState || 'live').replace(/^./, (c) => c.toUpperCase())
      const transport = st.phoneTransport ? ` · ${st.phoneTransport}` : ''
      this.statPhoneCaption.textContent = `${stateLabel}${transport}`
    } else {
      this.statPhoneFps.textContent = '—'
      this.statPhoneMeter.style.width = '0%'
      this.statPhoneCard.classList.add('is-offline')
      this.statPhoneCard.classList.remove('is-low')
      const waitingForPhone = ['ready', 'waiting', 'connecting', 'reconnecting'].includes(this.receiverState)
      this.statPhoneCaption.textContent =
        running && st && st.phoneOnline
          ? 'Waiting for video'
          : waitingForPhone
            ? 'Waiting for phone'
            : 'Offline'
    }
  }

  private renderLiveStats(): void {
    const st = this.stats
    const active = this.broadcastState === 'live' || this.broadcastState === 'connecting'
    this.onAirBanner.classList.toggle('hidden', !active)
    if (active) {
      const dur = st ? formatDuration(st.broadcastDurationSec) : '00:00'
      const label = this.broadcastState === 'connecting' ? 'CONNECTING' : `ON AIR · ${dur}`
      this.onAirText.textContent = label
    }

    if (!st) {
      this.liveStats.textContent = `State: ${this.broadcastState}`
      return
    }
    const parts = [`State: ${this.broadcastState}`]
    if (st.videoEncoder) parts.push(`Enc: ${st.videoEncoder}`)
    if (this.broadcastState === 'live') {
      parts.push(`Time: ${formatDuration(st.broadcastDurationSec)}`)
      parts.push(`Bitrate: ${st.broadcastBitrateKbps} kbps`)
      parts.push(`Frames: ${st.broadcastFramesSent} sent / ${st.broadcastFramesDropped} drop`)
    }
    if (st.lastError) {
      parts.push(`Error: ${st.lastError}`)
    }
    this.liveStats.textContent = parts.join(' · ')
  }

  private updateListenerButtons(): void {
    const busy = this.listenerBusy || this.receiverState === 'checking'
    const off = ['ready', 'disconnected', 'unavailable', 'error'].includes(this.receiverState)
    for (const action of this.listenerActions) {
      const button = $<HTMLButtonElement>(`btn-phone-${action}`)
      const unavailable = action === 'connect' ? !off : action === 'check' ? false : off
      button.disabled = busy || unavailable
    }
    this.btnPairNew.disabled = busy || off
  }

  private async controlListener(action: ListenerAction): Promise<void> {
    if (this.listenerBusy) return
    this.listenerBusy = true
    this.updateListenerButtons()
    this.btnUsbApply.disabled = true
    try {
      const status = await window.api.studioListener(action)
      if (status) this.applyReceiverStatus(status)
      await this.refreshPairing()
    } catch {
      this.deps.onError('Could not check the phone receiver.')
    } finally {
      this.listenerBusy = false
      this.btnUsbApply.disabled = false
      this.updateListenerButtons()
    }
  }

  private updateAndroidMenu(): void {
    if (this.pendingPairs > 0) {
      this.deps.onMenuStatus('android', 'attention', 'A phone is waiting for approval')
      return
    }
    switch (this.receiverState) {
      case 'live':
        this.deps.onMenuStatus('android', 'on', 'Phone live')
        break
      case 'connecting':
      case 'reconnecting':
        this.deps.onMenuStatus('android', 'busy', 'Connecting to the phone')
        break
      case 'error':
      case 'unavailable':
        this.deps.onMenuStatus('android', 'error', 'Phone receiver unavailable')
        break
      default:
        this.deps.onMenuStatus('android', 'off', '')
    }
  }

  private applyReceiverStatus(status: PhoneReceiverStatus): void {
    this.receiverState = status.state
    this.updateListenerButtons()
    this.updateAndroidMenu()
    this.phoneBadge.textContent = status.state.replace(/^./, (c) => c.toUpperCase())
    this.phoneBadge.className = `status-pill status-${status.state}`
    const phone = status.deviceName && (status.state === 'live' || status.state === 'connecting')
      ? `${status.deviceName}${status.transport ? ` (${status.transport})` : ''}`
      : ''
    this.phoneDetail.textContent = [phone, status.message].filter(Boolean).join(' · ')
    const paneLabel =
      status.state === 'waiting' ? 'Waiting for phone'
      : status.state === 'live' ? `Live${status.transport ? ` · ${status.transport.toUpperCase()}` : ''}`
      : status.state === 'connecting' ? 'Connecting · waiting for video'
      : status.state === 'checking' ? 'Checking receiver…'
      : status.state === 'disconnected' ? 'Listener off'
      : status.state === 'reconnecting' ? 'Reconnecting…'
      : status.state === 'unavailable' ? 'Receiver unavailable'
      : status.state === 'error' ? 'Receiver error'
      : status.state.toUpperCase()
    this.phonePaneStatus.textContent = paneLabel
    if (status.state === 'live') {
      if (this.phonePreviewCanvas.hidden) this.phonePreviewPlaceholderText.textContent = 'Waiting for phone video'
    } else {
      this.clearPhonePreview(
        status.state === 'disconnected' ? 'Listener off — select Connect'
        : status.state === 'unavailable' ? 'XiaScreen receiver unavailable'
        : status.state === 'error' ? 'Receiver error'
        : 'Waiting for phone video'
      )
    }
  }

  private applyBroadcastEvent(state: BroadcastState, message: string): void {
    this.broadcastState = state
    if (state === 'idle' || state === 'error') {
      this.broadcastStopping = false
    }
    const busy = state === 'connecting' || state === 'live' || state === 'stopping'
    this.btnGoLive.disabled = !this.studioRunning || busy
    this.btnStopLive.disabled = !busy || this.broadcastStopping
    this.btnOnAirStop.disabled = this.broadcastStopping
    if (state === 'error' && message) {
      this.deps.onError(`Broadcast error: ${message}`)
    }
    this.renderLiveStats()
  }

  private applySecretStatus(status: BroadcastSecretStatus): void {
    this.secretStatus = status
    if (status.savedUrl && !this.inputRtmpUrl.value.trim()) {
      this.inputRtmpUrl.value = status.savedUrl
    }
    if (!status.encryptionAvailable) {
      this.chkRememberKey.checked = false
      this.chkRememberKey.disabled = true
      this.keyStatus.textContent = 'OS keychain encryption unavailable — key stays in volatile session memory only.'
    } else {
      this.chkRememberKey.disabled = false
      if (status.hasSavedKey) {
        this.chkRememberKey.checked = true
        this.keyStatus.textContent = 'Encrypted stream key stored in OS keychain (leave blank to reuse or type a new key).'
      } else {
        this.keyStatus.textContent = 'Stream key stays in memory for this session unless saved with OS encryption.'
      }
    }
    this.btnForgetKey.disabled = !status.hasSavedKey && !status.hasSessionKey
  }

  private applyProgramPresetSelection(): void {
    const [dim, fpsStr] = this.selProgramPreset.value.split('@')
    const [w, h] = (dim ?? '1920x1080').split('x').map(Number)
    const fps = Number(fpsStr || 60)
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 320 || h < 240) return
    this.programWidth = w
    this.programHeight = h
    this.programFps = Number.isFinite(fps) && fps >= 15 ? fps : 60
    this.updateProgramFrameSize()
    this.updateProgramPaneNote()
    this.pushProgramConfig()
    this.renderStatsDashboard()
  }

  private updateProgramPaneNote(): void {
    this.programPaneNote.textContent =
      `${this.programWidth}×${this.programHeight} @ ${this.programFps} fps · RTMPS source`
  }

  private updateProgramFrameSize(): void {
    const frame = this.deps.programFrame
    if (!this.studioRunning) {
      frame.style.left = '0px'
      frame.style.top = '0px'
      frame.style.width = '100%'
      frame.style.height = '100%'
      return
    }
    const sw = this.deps.stage.clientWidth
    const sh = this.deps.stage.clientHeight
    if (sw <= 0 || sh <= 0) return
    const aspect = this.programWidth / Math.max(1, this.programHeight)
    let fw = sw
    let fh = fw / aspect
    if (fh > sh) {
      fh = sh
      fw = fh * aspect
    }
    frame.style.left = `${Math.round((sw - fw) / 2)}px`
    frame.style.top = `${Math.round((sh - fh) / 2)}px`
    frame.style.width = `${Math.round(fw)}px`
    frame.style.height = `${Math.round(fh)}px`
  }

  private pushProgramConfig(): void {
    if (!this.studioRunning) return
    const previewScale = Math.min(1, 640 / Math.max(this.programWidth, this.programHeight))
    const previewWidth = Math.max(320, Math.round((this.programWidth * previewScale) / 2) * 2)
    const previewHeight = Math.max(180, Math.round((this.programHeight * previewScale) / 2) * 2)
    const monitorAudioEnabled =
      (this.mixer.mic.monitor && !this.mixer.mic.muted) ||
      (this.mixer.tts.monitor && !this.mixer.tts.muted)
    void window.api.studioConfigureProgram({
      width: this.programWidth,
      height: this.programHeight,
      fps: this.programFps,
      previewWidth,
      previewHeight,
      previewFps: PREVIEW_FPS,
      previewEnabled: true,
      // The Electron renderer displays its own full-resolution GPU preview; the
      // native helper only needs to emit the separate PhonePreviewFrame stream.
      programPreviewEnabled: false,
      monitorAudioEnabled,
      videoBitrateKbps: Number(this.selBroadcastBitrate.value || 6000)
    })
  }

  private scheduleScenePush(): void {
    if (!this.studioRunning || this.sceneSyncRaf) return
    this.sceneSyncRaf = requestAnimationFrame(() => {
      this.sceneSyncRaf = 0
      this.pushScene()
    })
  }

  private pushScene(): void {
    if (!this.studioRunning) return
    // The Camera + Avatar program never includes the phone layer.
    this.scene.phone.visible = false
    this.scene.phoneOfflineSlate = false
    void window.api.studioSetScene(this.scene)
  }

  private pushMixer(): void {
    if (!this.studioRunning) return
    void window.api.studioSetMixer(this.mixer)
    this.pushProgramConfig()
  }

  private handlePreviewFrame(frame: ParsedPreviewFrame): void {
    const canvas = this.deps.programCanvas
    if (canvas.width !== frame.width || canvas.height !== frame.height) {
      canvas.width = frame.width
      canvas.height = frame.height
      this.previewImageData = this.programCtx.createImageData(frame.width, frame.height)
    }
    if (!this.previewImageData) {
      this.previewImageData = this.programCtx.createImageData(frame.width, frame.height)
    }
    const bytes = frame.rgba instanceof Uint8Array ? frame.rgba : new Uint8Array(frame.rgba)
    if (bytes.byteLength === this.previewImageData.data.byteLength) {
      this.previewImageData.data.set(bytes)
      this.programCtx.putImageData(this.previewImageData, 0, 0)
    }
    window.api.studioPreviewAck(frame.seq)
  }

  private handlePhonePreviewFrame(frame: ParsedPreviewFrame): void {
    const canvas = this.phonePreviewCanvas
    if (canvas.width !== frame.width || canvas.height !== frame.height) {
      canvas.width = frame.width
      canvas.height = frame.height
      this.phonePreviewImageData = this.phonePreviewCtx.createImageData(frame.width, frame.height)
    }
    if (!this.phonePreviewImageData) {
      this.phonePreviewImageData = this.phonePreviewCtx.createImageData(frame.width, frame.height)
    }
    const bytes = frame.rgba instanceof Uint8Array ? frame.rgba : new Uint8Array(frame.rgba)
    if (bytes.byteLength === this.phonePreviewImageData.data.byteLength) {
      this.phonePreviewImageData.data.set(bytes)
      this.phonePreviewCtx.putImageData(this.phonePreviewImageData, 0, 0)
      canvas.hidden = false
      this.phonePreviewPlaceholder.hidden = true
    }
    window.api.studioPhonePreviewAck(frame.seq)
  }

  private clearPhonePreview(reason = 'Waiting for phone video'): void {
    const canvas = this.phonePreviewCanvas
    canvas.hidden = true
    if (canvas.width > 0 && canvas.height > 0) {
      this.phonePreviewCtx.clearRect(0, 0, canvas.width, canvas.height)
    }
    this.phonePreviewImageData = null
    this.phonePreviewPlaceholder.hidden = false
    this.phonePreviewPlaceholderText.textContent = reason
  }

  private syncPhonePaneIdle(): void {
    this.phonePreviewCanvas.hidden = true
    this.phonePreviewPlaceholder.hidden = false
    this.phonePreviewPlaceholderText.textContent = 'Waiting for phone video'
  }

  private handleMonitorAudio(audio: ParsedMonitorAudio): void {
    const samples =
      audio.samples instanceof Float32Array
        ? audio.samples
        : new Float32Array(
            (audio.samples as Uint8Array).buffer,
            (audio.samples as Uint8Array).byteOffset,
            Math.floor((audio.samples as Uint8Array).byteLength / 4)
          )
    const frames = Math.floor(samples.length / 2)
    if (frames <= 0) return

    if (!this.monitorCtx) {
      this.monitorCtx = new AudioContext({ sampleRate: 48000 })
      this.monitorNextTime = this.monitorCtx.currentTime
    }
    if (this.monitorCtx.state === 'suspended') {
      void this.monitorCtx.resume()
    }

    const buf = this.monitorCtx.createBuffer(2, frames, 48000)
    const left = buf.getChannelData(0)
    const right = buf.getChannelData(1)
    for (let i = 0; i < frames; i++) {
      left[i] = samples[i * 2]!
      right[i] = samples[i * 2 + 1]!
    }

    const now = this.monitorCtx.currentTime
    if (this.monitorNextTime < now || this.monitorNextTime > now + 0.16) {
      this.monitorNextTime = now + 0.025
    }
    const src = this.monitorCtx.createBufferSource()
    src.buffer = buf
    src.connect(this.monitorCtx.destination)
    src.start(this.monitorNextTime)
    this.monitorNextTime += frames / 48000
  }

  private isLayerReadyForUpload(layer: number, nowMs: number): boolean {
    const sentAt = this.layerInFlightSince.get(layer)
    if (sentAt === undefined) return true
    if (nowMs - sentAt > 1000) {
      this.layerInFlightSince.delete(layer)
      return true
    }
    return false
  }

  private captureOverlaysTick(): void {
    // Pause bulk overlay IPC while stopping broadcast so Stop command reaches main/C++ immediately.
    if (!this.studioRunning || this.broadcastStopping) return
    const nowMs = performance.now()

    // Camera cutout overlay (already segmented + filtered + mirrored in #output)
    if (this.deps.isCameraRunning() && this.scene.camera.visible) {
      const cam = this.deps.cameraCanvas
      if (cam.width > 0 && cam.height > 0 && this.isLayerReadyForUpload(OverlayLayerId.Camera, nowMs)) {
        this.layerInFlightSince.set(OverlayLayerId.Camera, nowMs)
        this.sendElementAsOverlay(
          OverlayLayerId.Camera,
          cam,
          cam.width,
          cam.height,
          MAX_DYNAMIC_OVERLAY_EDGE
        )
      }
      // If background blur effect is selected, forward blurred background canvas at a lower cadence.
      if (
        this.deps.getCameraEffect() === 'blur' &&
        this.scene.background.visible &&
        nowMs - this.lastBlurBgSentMs >= BLUR_BG_CAPTURE_INTERVAL_MS
      ) {
        const bg = this.deps.bgLayerCanvas
        if (bg.width > 0 && bg.height > 0) {
          this.lastBlurBgSentMs = nowMs
          this.sendElementAsOverlay(
            OverlayLayerId.Background,
            bg,
            bg.width,
            bg.height,
            480
          )
        }
      }
    }

    // Live2D avatar overlay (transparent WebGL canvas with preserveDrawingBuffer:true)
    if (this.deps.isAvatarReady() && this.scene.avatar.visible) {
      const av = this.deps.avatarCanvas
      if (av.width > 0 && av.height > 0 && this.isLayerReadyForUpload(OverlayLayerId.Avatar, nowMs)) {
        this.layerInFlightSince.set(OverlayLayerId.Avatar, nowMs)
        this.sendElementAsOverlay(
          OverlayLayerId.Avatar,
          av,
          av.width,
          av.height,
          MAX_DYNAMIC_OVERLAY_EDGE
        )
      }
    }
  }

  private sendElementAsOverlay(
    layer: OverlayLayerId,
    source: CanvasImageSource,
    srcW: number,
    srcH: number,
    maxEdge: number
  ): void {
    const scale = Math.min(1, maxEdge / Math.max(srcW, srcH))
    const w = Math.max(2, Math.round((srcW * scale) / 2) * 2)
    const h = Math.max(2, Math.round((srcH * scale) / 2) * 2)
    if (this.captureCanvas.width !== w || this.captureCanvas.height !== h) {
      this.captureCanvas.width = w
      this.captureCanvas.height = h
    }
    this.captureCtx.clearRect(0, 0, w, h)
    this.captureCtx.drawImage(source, 0, 0, w, h)
    const imgData = this.captureCtx.getImageData(0, 0, w, h)
    window.api.studioSendOverlay({
      layer,
      width: w,
      height: h,
      rgba: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength),
      isBgra: false
    })
  }

  // ---------- opt-in microphone capture ----------

  private async startMic(): Promise<void> {
    this.deps.onError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        },
        video: false
      })
      const ctx = new AudioContext({ sampleRate: 48000 })
      await ctx.resume()
      const src = ctx.createMediaStreamSource(stream)
      // 1024 samples @ 48 kHz = ~21 ms chunks; muted sink prevents local feedback loop.
      const proc = ctx.createScriptProcessor(1024, 1, 1)
      const silentGain = ctx.createGain()
      silentGain.gain.value = 0
      this.micPtsUs = Math.round(performance.now() * 1000)

      proc.onaudioprocess = (ev) => {
        if (!this.studioRunning) return
        const input = ev.inputBuffer.getChannelData(0)
        const copy = new Float32Array(input.length)
        copy.set(input)
        window.api.studioSendPcm({
          source: ExternalAudioSourceId.Mic,
          channels: 1,
          sampleRate: ctx.sampleRate,
          ptsUs: this.micPtsUs,
          samples: copy
        })
        this.micPtsUs += Math.round((input.length * 1_000_000) / ctx.sampleRate)
      }

      src.connect(proc)
      proc.connect(silentGain)
      silentGain.connect(ctx.destination)

      this.micStream = stream
      this.micCtx = ctx
      this.micSource = src
      this.micProcessor = proc
      this.chkMuteMic.checked = false
      this.mixer.mic.muted = false
      this.pushMixer()
      this.btnMicToggle.textContent = 'Stop mic'
      this.deps.onMenuStatus('audio', 'on', 'Microphone on')
    } catch (err) {
      this.deps.onError(`Could not open microphone: ${err instanceof Error ? err.message : String(err)}`)
      this.stopMic()
    }
  }

  private stopMic(): void {
    try {
      this.micProcessor?.disconnect()
      this.micSource?.disconnect()
      this.micStream?.getTracks().forEach((t) => t.stop())
      void this.micCtx?.close()
    } catch {
      /* ignore teardown errors */
    }
    this.micProcessor = null
    this.micSource = null
    this.micStream = null
    this.micCtx = null
    this.chkMuteMic.checked = true
    this.mixer.mic.muted = true
    this.pushMixer()
    this.btnMicToggle.textContent = 'Enable mic'
    this.deps.onMenuStatus('audio', 'off', '')
  }

  // ---------- USB AOA & Pairing UI ----------

  private async scanUsbDevices(): Promise<void> {
    this.btnUsbScan.disabled = true
    try {
      const res = await window.api.studioListUsb()
      this.usbSelect.innerHTML = ''
      const noneOpt = document.createElement('option')
      noneOpt.value = ''
      noneOpt.textContent = 'Wi-Fi / LAN only (no USB AOA)'
      this.usbSelect.appendChild(noneOpt)
      for (const dev of res.devices) {
        const opt = document.createElement('option')
        opt.value = dev.target
        opt.textContent = dev.label
        this.usbSelect.appendChild(opt)
      }
      if (res.error) {
        this.deps.onError(`USB scan: ${res.error}`)
      }
    } finally {
      this.btnUsbScan.disabled = false
    }
  }

  private async applyUsbTarget(): Promise<void> {
    this.btnUsbApply.disabled = true
    try {
      const target = this.usbSelect.value.trim() || null
      const status = await window.api.studioReceiverRestart(target)
      if (status) this.applyReceiverStatus(status)
    } finally {
      this.btnUsbApply.disabled = false
    }
  }

  private async refreshPairing(): Promise<void> {
    const state = await window.api.studioPairStatus()
    this.renderPairingState(state)
  }

  private async doPairAction(
    action: 'new' | 'approve' | 'reject' | 'forget' | 'forget-all',
    id?: string
  ): Promise<void> {
    const state = await window.api.studioPairAction(action, id)
    if (state) this.renderPairingState(state)
  }

  private renderPairingState(state: PairingDashboardState): void {
    this.pairQrBox.replaceChildren()
    this.pairPending.replaceChildren()
    this.pairDevices.replaceChildren()
    this.pendingPairs = state.available ? state.pending.length : 0
    this.updateAndroidMenu()

    if (!state.available) {
      const msg = document.createElement('div')
      msg.className = 'hint'
      msg.textContent = state.error || 'Local XiaScreen receiver unavailable (standalone camera/avatar mode).'
      this.pairQrBox.appendChild(msg)
      this.pairFp.textContent = '—'
      this.pairManual.textContent = '—'
      return
    }

    this.pairFp.textContent = state.shortFingerprint
      ? `${state.pcName} · ${state.shortFingerprint}`
      : state.pcName

    if (state.qrSvgDataUri && state.qrSvgDataUri.startsWith('data:image/svg+xml;base64,')) {
      const img = document.createElement('img')
      img.alt = 'XiaScreen one-time pairing QR'
      img.src = state.qrSvgDataUri
      this.pairQrBox.appendChild(img)
    } else {
      const msg = document.createElement('div')
      msg.className = 'hint'
      msg.textContent = state.token ? 'Use manual details below' : 'Invitation expired or used — click New invitation.'
      this.pairQrBox.appendChild(msg)
    }

    this.pairManual.textContent = state.token
      ? `${state.host}:${state.port} · token ${state.token} (${state.expiresInSeconds}s)`
      : 'No active invitation'

    for (const p of state.pending) {
      const card = document.createElement('div')
      card.className = 'pair-card pair-pending-card'
      const title = document.createElement('div')
      title.className = 'pair-title'
      title.textContent = `${p.deviceName} (${p.remember ? 'Remember PC' : 'Session only'})`
      const sas = document.createElement('div')
      sas.className = 'pair-sas'
      sas.textContent = `Code: ${p.verifyCode}`
      const actions = document.createElement('div')
      actions.className = 'btn-row'
      const okBtn = document.createElement('button')
      okBtn.className = 'primary'
      okBtn.textContent = 'Approve'
      okBtn.addEventListener('click', () => void this.doPairAction('approve', p.requestId))
      const noBtn = document.createElement('button')
      noBtn.className = 'danger-btn'
      noBtn.textContent = 'Reject'
      noBtn.addEventListener('click', () => void this.doPairAction('reject', p.requestId))
      actions.append(okBtn, noBtn)
      card.append(title, sas, actions)
      this.pairPending.appendChild(card)
    }

    if (state.paired.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'hint'
      empty.textContent = 'No paired phones yet.'
      this.pairDevices.appendChild(empty)
    } else {
      for (const dev of state.paired) {
        const row = document.createElement('div')
        row.className = 'pair-device-row'
        const label = document.createElement('span')
        label.textContent = `${dev.deviceName} (${dev.persistent ? 'Trusted' : 'Session'})`
        const forget = document.createElement('button')
        forget.className = 'danger-btn'
        forget.textContent = 'Forget'
        forget.addEventListener('click', () => void this.doPairAction('forget', dev.deviceId))
        row.append(label, forget)
        this.pairDevices.appendChild(row)
      }
      if (state.paired.length > 1) {
        const allBtn = document.createElement('button')
        allBtn.className = 'secondary'
        allBtn.textContent = 'Forget all phones'
        allBtn.addEventListener('click', () => void this.doPairAction('forget-all'))
        this.pairDevices.appendChild(allBtn)
      }
    }
  }

  // ---------- Two-step Go Live confirmation ----------

  private openGoLiveConfirmation(): void {
    this.deps.onError(null)
    const url = this.inputRtmpUrl.value.trim()
    const keyInput = this.inputStreamKey.value.trim()
    const savedNorm = this.secretStatus.savedUrl
      ? normalizeBroadcastDestination(this.secretStatus.savedUrl)
      : ''
    const currentNorm = url ? normalizeBroadcastDestination(url) : ''
    const sameSavedDest = savedNorm.length > 0 && currentNorm === savedNorm
    const hasKeyAvailable =
      keyInput.length > 0 || (sameSavedDest && (this.secretStatus.hasSavedKey || this.secretStatus.hasSessionKey))
    if (!hasKeyAvailable) {
      this.deps.onError('Enter your stream key for this destination before going live.')
      return
    }
    const validation = validateBroadcastUrl(
      url,
      keyInput || 'placeholder-saved-key',
      this.chkAllowLoopback.checked
    )
    if (!validation.ok) {
      this.deps.onError(validation.error)
      return
    }
    const encoder = this.capabilities?.preferredVideoEncoder ?? 'auto'
    const bitrate = Number(this.selBroadcastBitrate.value || 6000)
    this.confirmSummary.textContent =
      `Destination: ${validation.redactedUrl}\n` +
      `Program: ${this.programWidth}×${this.programHeight} @ ${this.programFps} fps (Camera + Avatar)\n` +
      `Encoder: ${encoder} (${bitrate} kbps video + 160 kbps AAC)\n` +
      `Phone Preview stays separate and is never included in the broadcast; private pairing/admin panels are never captured.`
    this.confirmModal.classList.remove('hidden')
  }

  private closeGoLiveConfirmation(): void {
    this.confirmModal.classList.add('hidden')
  }

  private async confirmAndStartBroadcast(): Promise<void> {
    this.closeGoLiveConfirmation()
    this.deps.onError(null)
    const res = await window.api.studioBroadcastStart({
      confirmed: true,
      url: this.inputRtmpUrl.value.trim(),
      key: this.inputStreamKey.value.trim(),
      rememberKey: this.chkRememberKey.checked && this.secretStatus.encryptionAvailable,
      allowLoopbackRtmp: this.chkAllowLoopback.checked,
      videoBitrateKbps: Number(this.selBroadcastBitrate.value || 6000),
      audioBitrateKbps: 160
    })
    if (!res.ok) {
      this.deps.onError(res.error ?? 'Failed to start broadcast.')
      return
    }
    // Clear key text box after sending so the secret does not linger in DOM state.
    this.inputStreamKey.value = ''
    if (res.secretStatus) {
      this.applySecretStatus(res.secretStatus)
    }
  }

  private async stopBroadcast(): Promise<void> {
    this.broadcastStopping = true
    this.btnStopLive.disabled = true
    this.btnOnAirStop.disabled = true
    this.liveStats.textContent = 'State: stopping…'
    const res = await window.api.studioBroadcastStop()
    if (res.secretStatus) {
      this.applySecretStatus(res.secretStatus)
    }
  }
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rem = s % 60
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`
}
