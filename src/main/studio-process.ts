import { spawn, type ChildProcess } from 'node:child_process'
import type { Writable } from 'node:stream'
import {
  StudioFrameDecoder,
  StudioFrameType,
  decodeStudioJsonPayload,
  encodeExternalPcmAudio,
  encodeOverlayLayerRgba,
  encodeStudioFrame,
  encodeStudioJson,
  parseMonitorAudioPayload,
  parsePreviewFramePayload,
  sanitizeDiagnosticLine,
  type BroadcastState,
  type ExternalAudioSourceId,
  type OverlayLayerId,
  type ParsedMonitorAudio,
  type ParsedPreviewFrame,
  type StudioCapabilities,
  type StudioMixerConfig,
  type StudioProgramConfig,
  type StudioSceneConfig,
  type StudioStats
} from '../shared/studio-protocol'

export interface StudioProcessCallbacks {
  onCapabilities: (caps: StudioCapabilities) => void
  onStats: (stats: StudioStats) => void
  onPreviewFrame: (frame: ParsedPreviewFrame) => void
  /** Phone-only preview frames for the separate Phone Preview pane. */
  onPhonePreviewFrame?: (frame: ParsedPreviewFrame) => void
  onPhonePreviewClear?: () => void
  onMonitorAudio: (audio: ParsedMonitorAudio) => void
  onLayerAck: (layer: number, seq: number) => void
  onBroadcastEvent: (state: BroadcastState, message: string) => void
  onRequestPhoneKeyframe: () => void
  onProcessState: (running: boolean, detail: string) => void
  /** Invoked when stdin drains and high-priority controls have flushed, signaling media producers to resume. */
  onStdinDrain?: () => void
}

interface QueuedControl {
  coalesceKey?: string
  bytes: Uint8Array
}

const MAX_CONTROL_QUEUE = 64
const MAX_STDERR_RING = 20

/**
 * Supervises the isolated C++20 `xiascreen-studio` helper over private anonymous stdio pipes.
 * - Enforces real Node stream backpressure (`stdin.write()` return value + `'drain'` event) so bulk phone/overlay
 *   frames never accumulate unlimited memory or delay Stop.
 * - Preserves control-message priority ahead of media on `'drain'`, handles `stdin` `'error'` events cleanly,
 *   and stores only bounded, redacted stderr lines (no uncontrolled native stderr or secret logging).
 */
export class StudioProcessManager {
  private readonly binaryPath: string | null
  private readonly callbacks: StudioProcessCallbacks
  private child: ChildProcess | null = null
  private stdinStream: Writable | null = null
  private decoder = new StudioFrameDecoder()
  private seq = 1
  private capabilities: StudioCapabilities | null = null
  private stopping = false
  private broadcastStopping = false
  private broadcastStoppingTimer: ReturnType<typeof setTimeout> | null = null
  private stdinBackpressured = false
  private controlQueue: QueuedControl[] = []
  private layerInFlight = new Map<number, number>()
  private lastPreviewSeq = 0
  private lastPhonePreviewSeq = 0
  private activeSecrets: string[] = []
  private recentStderr: string[] = []
  private readonly drainListeners = new Set<() => void>()

  constructor(binaryPath: string | null, callbacks: StudioProcessCallbacks) {
    this.binaryPath = binaryPath
    this.callbacks = callbacks
  }

  get available(): boolean {
    return this.binaryPath !== null
  }

  get running(): boolean {
    if (this.child) {
      return !this.child.killed
    }
    return this.stdinStream !== null && !this.stdinStream.destroyed && this.stdinStream.writable
  }

  get isBackpressured(): boolean {
    return this.stdinBackpressured
  }

  get pendingControlCount(): number {
    return this.controlQueue.length
  }

  get latestCapabilities(): StudioCapabilities | null {
    return this.capabilities
  }

  get recentDiagnostics(): readonly string[] {
    return this.recentStderr
  }

  onDrain(cb: () => void): () => void {
    this.drainListeners.add(cb)
    return () => this.drainListeners.delete(cb)
  }

  /**
   * Returns true only when stdin is writable, NOT backpressured, and no higher-priority control messages are waiting.
   */
  canWriteMedia(): boolean {
    return (
      !this.stopping &&
      !this.broadcastStopping &&
      this.stdinStream !== null &&
      !this.stdinStream.destroyed &&
      this.stdinStream.writable &&
      !this.stdinBackpressured &&
      this.controlQueue.length === 0
    )
  }

  /**
   * Attaches a custom Writable stream as stdin (for isolated unit tests of backpressure, drain, and error handling).
   */
  attachStdinForTest(stream: Writable): void {
    this.stopping = false
    this.clearBroadcastStopping()
    this.stdinBackpressured = false
    this.controlQueue = []
    this.bindStdin(stream)
  }

  start(): boolean {
    if (!this.binaryPath) {
      this.callbacks.onProcessState(
        false,
        'Native xiascreen-studio binary not found — running standalone camera/avatar mode.'
      )
      return false
    }
    if (this.child && !this.child.killed) {
      return true
    }

    this.stopping = false
    this.clearBroadcastStopping()
    this.stdinBackpressured = false
    this.controlQueue = []
    this.decoder.reset()
    this.layerInFlight.clear()
    this.lastPreviewSeq = 0
    this.lastPhonePreviewSeq = 0
    this.recentStderr = []

    // Zero secrets in argv or environment variables.
    const child = spawn(this.binaryPath, ['--compositor', 'auto', '--hwdec', 'auto'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.child = child
    if (child.stdin) {
      this.bindStdin(child.stdin)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const { frames, error } = this.decoder.feed(
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      )
      if (error) {
        this.recordStderr(`stdout protocol error: ${error}`)
        return
      }
      for (const frame of frames) {
        this.handleOutputFrame(frame.type, frame.seq, frame.payload)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      for (const raw of chunk.toString('utf8').split(/\r?\n/)) {
        this.recordStderr(raw)
      }
    })

    child.on('error', (err) => {
      this.callbacks.onProcessState(
        false,
        sanitizeDiagnosticLine(`Studio helper error: ${err.message}`, this.activeSecrets)
      )
    })

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null
        this.stdinStream = null
        this.stdinBackpressured = false
        this.clearBroadcastStopping()
        this.controlQueue = []
        this.activeSecrets = []
      }
      if (!this.stopping) {
        this.callbacks.onProcessState(
          false,
          `Studio helper exited (${signal ?? code ?? 'unknown'})`
        )
      }
    })

    this.callbacks.onProcessState(true, 'Native C++20 studio pipeline active')
    this.sendControl({ type: 'probe_capabilities' })
    return true
  }

  stop(): void {
    this.stopping = true
    this.clearBroadcastStopping()
    this.controlQueue = []
    this.stdinBackpressured = false
    this.activeSecrets = []
    const child = this.child
    const stdin = this.stdinStream
    this.child = null
    this.stdinStream = null
    if (!child && !stdin) return
    try {
      if (stdin && !stdin.destroyed && stdin.writable) {
        this.writeImmediateUnchecked(
          stdin,
          encodeStudioJson(StudioFrameType.ControlJson, this.nextSeq(), { type: 'stop_broadcast' })
        )
        this.writeImmediateUnchecked(
          stdin,
          encodeStudioJson(StudioFrameType.ControlJson, this.nextSeq(), { type: 'shutdown' })
        )
        stdin.end()
      }
    } catch {
      /* ignore write-after-close */
    }
    if (child) {
      const timer = setTimeout(() => {
        try {
          if (!child.killed) child.kill('SIGTERM')
        } catch {
          /* already exited */
        }
      }, 1200)
      child.once('exit', () => clearTimeout(timer))
    }
  }

  sendControl(obj: Record<string, unknown>, urgent = false): boolean {
    const stdin = this.stdinStream
    if (!stdin || stdin.destroyed || !stdin.writable) return false
    const bytes = encodeStudioJson(StudioFrameType.ControlJson, this.nextSeq(), obj)
    const msgType = typeof obj.type === 'string' ? obj.type : undefined
    const coalesceKey =
      msgType === 'preview_ack' || msgType === 'set_scene' || msgType === 'set_mixer'
        ? msgType
        : undefined

    if (urgent) {
      // Stop / shutdown jumps immediately ahead of any queued controls and media.
      this.controlQueue = []
      const ok = this.writeImmediateUnchecked(stdin, bytes)
      if (!ok) this.stdinBackpressured = true
      return true
    }

    if (this.stdinBackpressured || this.controlQueue.length > 0) {
      if (coalesceKey) {
        const idx = this.controlQueue.findIndex((item) => item.coalesceKey === coalesceKey)
        if (idx >= 0) {
          this.controlQueue[idx] = { coalesceKey, bytes }
          return true
        }
      }
      if (this.controlQueue.length >= MAX_CONTROL_QUEUE) {
        // Evict oldest coalescable entry first, else oldest entry to stay bounded.
        const dropIdx = this.controlQueue.findIndex((item) => item.coalesceKey !== undefined)
        this.controlQueue.splice(dropIdx >= 0 ? dropIdx : 0, 1)
      }
      this.controlQueue.push({ coalesceKey, bytes })
      return true
    }

    const ok = this.writeImmediateUnchecked(stdin, bytes)
    if (!ok) {
      this.stdinBackpressured = true
    }
    return true
  }

  configureProgram(cfg: Partial<StudioProgramConfig>): boolean {
    return this.sendControl({ type: 'configure_program', ...cfg })
  }

  setScene(scene: StudioSceneConfig): boolean {
    return this.sendControl({
      type: 'set_scene',
      phoneOfflineSlate: scene.phoneOfflineSlate,
      layers: {
        background: scene.background,
        phone: scene.phone,
        camera: scene.camera,
        avatar: scene.avatar
      }
    })
  }

  setMixer(mixer: StudioMixerConfig): boolean {
    return this.sendControl({ type: 'set_mixer', ...mixer })
  }

  clearLayer(layer: 'background' | 'camera' | 'avatar' | 'phone'): boolean {
    return this.sendControl({ type: 'clear_layer', layer })
  }

  sendPhoneState(state: string, transport: string): boolean {
    return this.sendControl({ type: 'phone_state', state, transport })
  }

  /**
   * Attempts to write one compressed phone WS envelope to stdin.
   * - Returns `false` if stdin is currently backpressured or not writable (caller MUST keep envelope queued until drain).
   * - Returns `true` when the envelope was accepted into stdin (note: if `stdin.write()` returned false,
   *   `this.isBackpressured` flips to `true` so subsequent `canWriteMedia()` calls pause until `'drain'`).
   */
  sendPhoneEnvelope(envelope: Uint8Array): boolean {
    if (!this.canWriteMedia() || !this.stdinStream) return false
    const bytes = encodeStudioFrame(StudioFrameType.PhoneWsEnvelope, 0, this.nextSeq(), envelope)
    const canContinue = this.writeImmediateUnchecked(this.stdinStream, bytes)
    if (!canContinue) {
      this.stdinBackpressured = true
    }
    return true
  }

  /**
   * Sends a flow-controlled RGBA overlay frame (background, camera cutout, or Live2D avatar).
   * Skips cleanly when stdin is backpressured or dynamic layer already has frames in flight.
   */
  sendOverlayRgba(
    layer: OverlayLayerId,
    width: number,
    height: number,
    rgba: Uint8Array,
    isBgra = false
  ): boolean {
    if (!this.canWriteMedia() || !this.stdinStream) return false
    const inFlight = this.layerInFlight.get(layer) ?? 0
    // Strict 1-in-flight for dynamic overlays prevents main->C++ pipe & IPC saturation.
    if (layer !== 0 && inFlight >= 1) {
      return false
    }
    const seq = this.nextSeq()
    this.layerInFlight.set(layer, inFlight + 1)
    const bytes = encodeOverlayLayerRgba(seq, layer, width, height, rgba, isBgra)
    const canContinue = this.writeImmediateUnchecked(this.stdinStream, bytes)
    if (!canContinue) {
      this.stdinBackpressured = true
    }
    return true
  }

  sendExternalPcm(
    source: ExternalAudioSourceId,
    channels: 1 | 2,
    sampleRate: number,
    ptsUs: number,
    samples: Float32Array
  ): boolean {
    if (!this.canWriteMedia() || !this.stdinStream) return false
    const bytes = encodeExternalPcmAudio(this.nextSeq(), source, channels, sampleRate, ptsUs, samples)
    const canContinue = this.writeImmediateUnchecked(this.stdinStream, bytes)
    if (!canContinue) {
      this.stdinBackpressured = true
    }
    return true
  }

  ackPreview(seq: number): void {
    if (seq > 0) {
      this.sendControl({ type: 'preview_ack', seq })
    }
  }

  ackPhonePreview(seq: number): void {
    if (seq > 0) {
      this.sendControl({ type: 'phone_preview_ack', seq })
    }
  }

  /**
   * Explicit renderer attach/reattach handshake (on boot or reload):
   * resets C++ preview ACK debt for both program and phone previews.
   */
  reattachPreview(previewEnabled?: boolean): boolean {
    if (this.lastPreviewSeq > 0) {
      this.ackPreview(this.lastPreviewSeq)
    }
    if (this.lastPhonePreviewSeq > 0) {
      this.ackPhonePreview(this.lastPhonePreviewSeq)
    }
    const msg: Record<string, unknown> = { type: 'preview_attach' }
    if (typeof previewEnabled === 'boolean') {
      msg.previewEnabled = previewEnabled
    }
    return this.sendControl(msg)
  }

  /** Pauses preview emission while the renderer is loading, reloading, or closed. */
  pausePreview(): boolean {
    return this.sendControl({ type: 'configure_program', previewEnabled: false })
  }

  startBroadcast(opts: {
    url: string
    streamKey: string
    allowLoopbackRtmp: boolean
    videoBitrateKbps: number
    audioBitrateKbps: number
    keyframeIntervalSec?: number
  }): boolean {
    this.clearBroadcastStopping()
    this.activeSecrets = opts.streamKey ? [opts.streamKey] : []
    return this.sendControl({
      type: 'start_broadcast',
      url: opts.url,
      streamKey: opts.streamKey,
      allowLoopbackRtmp: opts.allowLoopbackRtmp,
      videoBitrateKbps: opts.videoBitrateKbps,
      audioBitrateKbps: opts.audioBitrateKbps,
      keyframeIntervalSec: opts.keyframeIntervalSec ?? 2
    })
  }

  stopBroadcast(): boolean {
    this.activeSecrets = []
    // Pause bulk media immediately so Stop completes promptly without competing with video/overlay writes.
    this.broadcastStopping = true
    if (this.broadcastStoppingTimer) clearTimeout(this.broadcastStoppingTimer)
    this.broadcastStoppingTimer = setTimeout(() => {
      this.clearBroadcastStopping()
      this.notifyMediaDrainIfReady()
    }, 2000)
    return this.sendControl({ type: 'stop_broadcast' }, /*urgent=*/ true)
  }

  private clearBroadcastStopping(): void {
    this.broadcastStopping = false
    if (this.broadcastStoppingTimer) {
      clearTimeout(this.broadcastStoppingTimer)
      this.broadcastStoppingTimer = null
    }
  }

  private notifyMediaDrainIfReady(): void {
    if (this.canWriteMedia()) {
      this.callbacks.onStdinDrain?.()
      for (const cb of this.drainListeners) {
        cb()
      }
    }
  }

  private bindStdin(stdin: Writable): void {
    this.stdinStream = stdin
    stdin.on('error', (err) => {
      if (this.stdinStream !== stdin) return
      this.stdinBackpressured = false
      this.controlQueue = []
      if (!this.stopping) {
        this.recordStderr(`stdin pipe error: ${err.message}`)
        this.callbacks.onProcessState(
          false,
          sanitizeDiagnosticLine(`Studio stdin closed (${err.message})`, this.activeSecrets)
        )
      }
    })
    stdin.on('drain', () => {
      if (this.stdinStream !== stdin || this.stopping) return
      this.stdinBackpressured = false
      this.flushControlQueue(stdin)
      if (!this.stdinBackpressured && this.controlQueue.length === 0) {
        this.callbacks.onStdinDrain?.()
        for (const cb of this.drainListeners) {
          cb()
        }
      }
    })
  }

  private flushControlQueue(stdin: Writable): void {
    while (this.controlQueue.length > 0 && !this.stdinBackpressured && !stdin.destroyed && stdin.writable) {
      const next = this.controlQueue.shift()!
      const canContinue = this.writeImmediateUnchecked(stdin, next.bytes)
      if (!canContinue) {
        this.stdinBackpressured = true
        return
      }
    }
  }

  private writeImmediateUnchecked(stdin: Writable, data: Uint8Array): boolean {
    if (stdin.destroyed || !stdin.writable) return false
    try {
      return stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    } catch {
      return false
    }
  }

  private recordStderr(rawLine: string): void {
    const clean = sanitizeDiagnosticLine(rawLine, this.activeSecrets)
    if (!clean) return
    this.recentStderr.push(clean)
    if (this.recentStderr.length > MAX_STDERR_RING) {
      this.recentStderr.shift()
    }
    if (process.env.XIASCREEN_DEBUG_LOGS === '1') {
      console.warn(`[xiascreen-studio] ${clean}`)
    }
  }

  private handleOutputFrame(type: StudioFrameType, seq: number, payload: Uint8Array): void {
    if (type === StudioFrameType.PreviewFrame) {
      const parsed = parsePreviewFramePayload(seq, payload)
      if (parsed) {
        this.lastPreviewSeq = parsed.seq
        this.callbacks.onPreviewFrame(parsed)
      }
      return
    }
    if (type === StudioFrameType.PhonePreviewFrame) {
      const parsed = parsePreviewFramePayload(seq, payload)
      if (parsed) {
        this.lastPhonePreviewSeq = parsed.seq
        this.callbacks.onPhonePreviewFrame?.(parsed)
      }
      return
    }
    if (type === StudioFrameType.MonitorAudioPcm) {
      const parsed = parseMonitorAudioPayload(seq, payload)
      if (parsed) {
        this.callbacks.onMonitorAudio(parsed)
      }
      return
    }
    if (type === StudioFrameType.StatusJson) {
      const obj = decodeStudioJsonPayload(payload)
      if (!obj || typeof obj.type !== 'string') return
      switch (obj.type) {
        case 'capabilities':
          this.capabilities = obj as unknown as StudioCapabilities
          this.callbacks.onCapabilities(this.capabilities)
          break
        case 'stats':
          this.callbacks.onStats(obj as unknown as StudioStats)
          break
        case 'layer_ack': {
          const layer = Number(obj.layer ?? -1)
          const ackSeq = Number(obj.seq ?? 0)
          if (layer >= 0) {
            const cur = this.layerInFlight.get(layer) ?? 0
            this.layerInFlight.set(layer, Math.max(0, cur - 1))
            this.callbacks.onLayerAck(layer, ackSeq)
          }
          break
        }
        case 'broadcast_event': {
          const st = String(obj.state ?? 'idle') as BroadcastState
          const msg = sanitizeDiagnosticLine(String(obj.message ?? ''), this.activeSecrets)
          if (st === 'idle' || st === 'error') {
            this.activeSecrets = []
            this.clearBroadcastStopping()
            this.notifyMediaDrainIfReady()
          }
          this.callbacks.onBroadcastEvent(st, msg)
          break
        }
        case 'request_phone_keyframe':
          this.callbacks.onRequestPhoneKeyframe()
          break
        case 'phone_preview_clear':
          this.callbacks.onPhonePreviewClear?.()
          break
        default:
          break
      }
    }
  }

  private nextSeq(): number {
    this.seq = (this.seq + 1) >>> 0
    if (this.seq === 0) this.seq = 1
    return this.seq
  }

  get lastPreviewFrameSeq(): number {
    return this.lastPreviewSeq
  }

  get lastPhonePreviewFrameSeq(): number {
    return this.lastPhonePreviewSeq
  }
}
