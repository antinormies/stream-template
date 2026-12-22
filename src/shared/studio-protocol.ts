export const STUDIO_PROTOCOL_VERSION = 1
export const STUDIO_FRAME_HEADER_BYTES = 12
export const STUDIO_MAX_JSON_BYTES = 64 * 1024
export const STUDIO_MAX_BINARY_BYTES = 16 * 1024 * 1024

export const StudioFrameType = {
  ControlJson: 0x01,
  PhoneWsEnvelope: 0x02,
  OverlayLayerRgba: 0x03,
  ExternalPcmAudio: 0x04,
  StatusJson: 0x11,
  PreviewFrame: 0x12,
  MonitorAudioPcm: 0x13,
  PhonePreviewFrame: 0x14
} as const
export type StudioFrameType = (typeof StudioFrameType)[keyof typeof StudioFrameType]

export const OverlayLayerId = {
  Background: 0,
  Camera: 1,
  Avatar: 2
} as const
export type OverlayLayerId = (typeof OverlayLayerId)[keyof typeof OverlayLayerId]

export const ExternalAudioSourceId = {
  Mic: 1,
  Tts: 2
} as const
export type ExternalAudioSourceId = (typeof ExternalAudioSourceId)[keyof typeof ExternalAudioSourceId]

// XiaScreen binary WS envelope constants (mirroring web-client/src/protocol.ts).
export const WS_MEDIA_HEADER_BYTES = 20
export const WS_TYPE_VIDEO = 0x01
export const WS_TYPE_AUDIO = 0x02
export const WS_TYPE_GEOMETRY = 0x03
export const WS_FLAG_CONFIG = 1 << 0
export const WS_FLAG_KEYFRAME = 1 << 1

export type LayerFit = 'contain' | 'cover' | 'stretch'

export interface LayerTransform {
  visible: boolean
  x: number
  y: number
  w: number
  h: number
  zIndex: number
  opacity: number
  fit: LayerFit
  mirror: boolean
}

export interface StudioSceneConfig {
  background: LayerTransform
  phone: LayerTransform
  camera: LayerTransform
  avatar: LayerTransform
  phoneOfflineSlate: boolean
}

export interface AudioBusSettings {
  gain: number
  muted: boolean
  monitor: boolean
}

export interface StudioMixerConfig {
  phone: AudioBusSettings
  mic: AudioBusSettings
  tts: AudioBusSettings
  master: { gain: number; muted: boolean }
}

export interface StudioProgramConfig {
  width: number
  height: number
  fps: number
  previewWidth: number
  previewHeight: number
  previewFps: number
  previewEnabled: boolean
  /** Native PreviewFrame emission for the Camera + Avatar program (UI uses the local GPU preview instead). */
  programPreviewEnabled?: boolean
  monitorAudioEnabled: boolean
  videoBitrateKbps: number
}

export interface StudioCapabilities {
  compositorBackend: string
  preferredVideoEncoder: string
  videoEncoders: string[]
  audioEncoder: string
  rtmpsSupported: boolean
  rtmpSupported: boolean
  flvMuxerSupported: boolean
  hwDecodeAvailable: boolean
  hwDecodeBackend: string
  broadcastReady: boolean
}

export type BroadcastState = 'idle' | 'connecting' | 'live' | 'stopping' | 'error'

export interface StudioStats {
  programWidth: number
  programHeight: number
  programFps: number
  programFrames: number
  phoneWidth: number
  phoneHeight: number
  phoneFps: number
  phoneOnline: boolean
  phoneState: string
  phoneTransport: string
  phoneDecoder: string
  compositorBackend: string
  broadcastState: BroadcastState
  videoEncoder: string
  audioEncoder: string
  broadcastBitrateKbps: number
  broadcastFramesSent: number
  broadcastFramesDropped: number
  broadcastAudioFramesSent: number
  broadcastDurationSec: number
  lastError: string
  audioLevels: { phone: number; mic: number; tts: number; master: number }
}

export type ListenerAction = 'connect' | 'reconnect' | 'check' | 'disconnect'

export type PhoneReceiverState =
  | 'checking'
  | 'unavailable'
  | 'ready'
  | 'waiting'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'busy'
  | 'disconnected'
  | 'error'

export interface PhoneReceiverStatus {
  state: PhoneReceiverState
  managed: boolean
  receiverBinaryFound: boolean
  studioBinaryFound: boolean
  httpPort: number
  transport: string
  deviceName: string
  message: string
  aoaTarget: string | null
  /** True when the local direct receiver on 127.0.0.1:<httpPort> is reachable. */
  receiverReachable?: boolean
  /** True when the direct phone TLS listener is enabled on the local receiver. */
  listening?: boolean
  /** True when a phone is actively connected/streaming. */
  phoneConnected?: boolean
  /** Monotonic revision emitted by XiaScreenReceiverBridge to ignore stale IPC snapshots. */
  statusSeq?: number
}

export interface ListenerButtonState {
  disabled: boolean
  title: string
}

export interface ListenerControlView {
  badgeText: string
  badgeClass: string
  detailText: string
  isError: boolean
  connectEmphasized: boolean
  buttons: {
    connect: ListenerButtonState
    reconnect: ListenerButtonState
    check: ListenerButtonState
    disconnect: ListenerButtonState
    pairNew: ListenerButtonState
    usbApply: ListenerButtonState
  }
}

export function deriveListenerControlView(
  status: PhoneReceiverStatus,
  busy = false
): ListenerControlView {
  const state = status.state
  const startingReceiver = state === 'connecting' && status.receiverReachable === false
  const isBusy = busy || state === 'checking' || startingReceiver
  const isListening =
    typeof status.listening === 'boolean'
      ? status.listening
      : state === 'waiting' ||
        state === 'live' ||
        state === 'busy' ||
        (state === 'connecting' && !startingReceiver) ||
        (state === 'reconnecting' && status.receiverReachable !== false)
  const loopbackReconnecting = state === 'reconnecting' && status.receiverReachable === false
  const reachable = status.receiverReachable !== false

  let badgeText: string
  switch (state) {
    case 'disconnected':
      badgeText = 'LISTENER OFF'
      break
    case 'waiting':
      badgeText = 'WAITING'
      break
    case 'connecting':
      badgeText = startingReceiver ? 'STARTING' : 'CONNECTING'
      break
    default:
      badgeText = state.toUpperCase()
      break
  }

  let detailText = status.message
  if (!detailText) {
    if (status.deviceName && (state === 'live' || state === 'connecting')) {
      detailText = `${status.deviceName}${status.transport ? ` (${status.transport})` : ''}`
    } else if (state === 'disconnected') {
      detailText = 'Listener off. Select Connect to receive a phone.'
    } else if (state === 'waiting') {
      detailText = 'Local receiver reachable · No phone connected'
    } else {
      detailText = badgeText
    }
  }

  const busyTip = startingReceiver
    ? 'Starting local XiaScreen receiver…'
    : 'Phone listener request in progress…'

  const connectDisabled = isBusy || isListening
  const connectTitle = isBusy
    ? busyTip
    : isListening
      ? 'Phone listener is already active.'
      : state === 'error'
        ? 'Retry starting the phone listener.'
        : 'Start the local receiver and enable the phone listener.'

  const reconnectDisabled = isBusy || !isListening
  const reconnectTitle = isBusy
    ? busyTip
    : isListening
      ? 'Restart the phone listener and reset any active phone session.'
      : state === 'disconnected'
        ? 'Listener is off. Select Connect first.'
        : 'Phone listener is not active. Select Connect to start it.'

  const checkDisabled = isBusy
  const checkTitle = isBusy
    ? busyTip
    : 'Check local receiver health and current phone state.'

  const disconnectDisabled = isBusy || (!isListening && !loopbackReconnecting)
  const disconnectTitle = isBusy
    ? busyTip
    : isListening
      ? 'Disconnect phone and turn off the phone listener.'
      : loopbackReconnecting
        ? 'Stop reconnecting and keep the phone listener off.'
        : state === 'disconnected'
          ? 'Phone listener is already off.'
          : 'Phone listener is not active.'

  const pairNewDisabled = isBusy || !isListening || !reachable
  const pairNewTitle = isBusy
    ? busyTip
    : pairNewDisabled
      ? 'Enable the phone listener with Connect before creating a pairing invitation.'
      : 'Generate a fresh one-time pairing QR code and token.'

  const usbApplyDisabled = isBusy
  const usbApplyTitle = isBusy
    ? busyTip
    : 'Restart the local receiver with the selected USB AOA target.'

  return {
    badgeText,
    badgeClass: `status-pill status-${state}`,
    detailText,
    isError: state === 'error',
    connectEmphasized: !connectDisabled,
    buttons: {
      connect: { disabled: connectDisabled, title: connectTitle },
      reconnect: { disabled: reconnectDisabled, title: reconnectTitle },
      check: { disabled: checkDisabled, title: checkTitle },
      disconnect: { disabled: disconnectDisabled, title: disconnectTitle },
      pairNew: { disabled: pairNewDisabled, title: pairNewTitle },
      usbApply: { disabled: usbApplyDisabled, title: usbApplyTitle }
    }
  }
}

export interface UsbDeviceChoice {
  target: string // "<bus>:<address>"
  label: string
}

export interface PendingPairingEntry {
  requestId: string
  deviceId: string
  deviceName: string
  verifyCode: string
  remember: boolean
  remainingSeconds: number
}

export interface PairedDeviceEntry {
  deviceId: string
  deviceName: string
  persistent: boolean
}

export interface PairingDashboardState {
  available: boolean
  pcName: string
  shortFingerprint: string
  certSha256: string
  host: string
  port: number
  token: string
  qrSvgDataUri: string
  expiresInSeconds: number
  pending: PendingPairingEntry[]
  paired: PairedDeviceEntry[]
  error?: string
}

export interface BroadcastSecretStatus {
  encryptionAvailable: boolean
  hasSavedKey: boolean
  hasSessionKey: boolean
  savedUrl: string
}

export interface BroadcastPreset {
  id: string
  label: string
  urlTemplate: string
  note: string
}

export const BROADCAST_PRESETS: readonly BroadcastPreset[] = [
  {
    id: 'custom',
    label: 'Custom RTMPS',
    urlTemplate: 'rtmps://',
    note: 'Enter your platform RTMPS ingest URL and stream key.'
  },
  {
    id: 'youtube',
    label: 'YouTube Live (RTMPS)',
    urlTemplate: 'rtmps://a.rtmp.youtube.com/live2',
    note: 'Uses TLS-verified RTMPS. Paste your YouTube stream key below.'
  },
  {
    id: 'twitch',
    label: 'Twitch (RTMPS)',
    urlTemplate: 'rtmps://ingest.global-contribute.live-video.net/app',
    note: 'Uses TLS-verified RTMPS. Paste your Twitch stream key below.'
  },
  {
    id: 'kick',
    label: 'Kick (RTMPS)',
    urlTemplate: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app',
    note: 'Replace with your Kick dashboard RTMPS URL if region differs.'
  },
  {
    id: 'tiktok',
    label: 'TikTok LIVE (Custom RTMPS)',
    urlTemplate: 'rtmps://',
    note: 'Paste your TikTok LIVE Studio RTMPS server URL and stream key.'
  }
]

export interface StudioFrame {
  type: StudioFrameType
  flags: number
  seq: number
  payload: Uint8Array
}

export interface ParsedPreviewFrame {
  seq: number
  width: number
  height: number
  ptsUs: number
  rgba: Uint8Array
}

export interface ParsedMonitorAudio {
  seq: number
  ptsUs: number
  samples: Float32Array
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function encodeStudioFrame(
  type: StudioFrameType,
  flags: number,
  seq: number,
  payload: Uint8Array
): Uint8Array {
  const out = new Uint8Array(STUDIO_FRAME_HEADER_BYTES + payload.byteLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint8(0, STUDIO_PROTOCOL_VERSION)
  view.setUint8(1, type)
  view.setUint16(2, flags & 0xffff, false)
  view.setUint32(4, seq >>> 0, false)
  view.setUint32(8, payload.byteLength >>> 0, false)
  if (payload.byteLength > 0) {
    out.set(payload, STUDIO_FRAME_HEADER_BYTES)
  }
  return out
}

export function encodeStudioJson(type: StudioFrameType, seq: number, obj: unknown): Uint8Array {
  const bytes = textEncoder.encode(JSON.stringify(obj))
  return encodeStudioFrame(type, 0, seq, bytes)
}

export function encodeOverlayLayerRgba(
  seq: number,
  layer: OverlayLayerId,
  width: number,
  height: number,
  rgba: Uint8Array,
  isBgra = false
): Uint8Array {
  const payload = new Uint8Array(8 + rgba.byteLength)
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  view.setUint8(0, layer)
  view.setUint8(1, isBgra ? 1 : 0)
  view.setUint16(2, width, false)
  view.setUint16(4, height, false)
  view.setUint16(6, 0, false)
  payload.set(rgba, 8)
  return encodeStudioFrame(StudioFrameType.OverlayLayerRgba, 0, seq, payload)
}

export function encodeExternalPcmAudio(
  seq: number,
  source: ExternalAudioSourceId,
  channels: 1 | 2,
  sampleRate: number,
  ptsUs: number,
  samples: Float32Array
): Uint8Array {
  const sampleBytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
  const payload = new Uint8Array(16 + sampleBytes.byteLength)
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  view.setUint8(0, source)
  view.setUint8(1, channels)
  view.setUint16(2, 0, false)
  view.setUint32(4, sampleRate >>> 0, false)
  view.setBigInt64(8, BigInt(Math.max(0, Math.trunc(ptsUs))), false)
  payload.set(sampleBytes, 16)
  return encodeStudioFrame(StudioFrameType.ExternalPcmAudio, 0, seq, payload)
}

export function parsePreviewFramePayload(seq: number, payload: Uint8Array): ParsedPreviewFrame | null {
  if (payload.byteLength < 16) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const fmt = view.getUint8(0)
  if (fmt !== 0) return null
  const width = view.getUint16(2, false)
  const height = view.getUint16(4, false)
  const ptsUs = Number(view.getBigInt64(8, false))
  const expected = width * height * 4
  if (width === 0 || height === 0 || payload.byteLength !== 16 + expected) return null
  return {
    seq,
    width,
    height,
    ptsUs,
    rgba: payload.subarray(16)
  }
}

export function parseMonitorAudioPayload(seq: number, payload: Uint8Array): ParsedMonitorAudio | null {
  if (payload.byteLength < 8 || (payload.byteLength - 8) % 4 !== 0) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const ptsUs = Number(view.getBigInt64(0, false))
  const copy = payload.slice(8)
  return {
    seq,
    ptsUs,
    samples: new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4)
  }
}

export function decodeStudioJsonPayload(payload: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(payload))
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export class StudioFrameDecoder {
  private buffer = new Uint8Array(0)

  reset(): void {
    this.buffer = new Uint8Array(0)
  }

  feed(chunk: Uint8Array): { frames: StudioFrame[]; error: string | null } {
    if (chunk.byteLength > 0) {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength)
      merged.set(this.buffer, 0)
      merged.set(chunk, this.buffer.byteLength)
      this.buffer = merged
    }

    const frames: StudioFrame[] = []
    let offset = 0
    while (this.buffer.byteLength - offset >= STUDIO_FRAME_HEADER_BYTES) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, STUDIO_FRAME_HEADER_BYTES)
      const version = view.getUint8(0)
      if (version !== STUDIO_PROTOCOL_VERSION) {
        this.reset()
        return { frames, error: `Unsupported studio protocol version ${version}` }
      }
      const type = view.getUint8(1) as StudioFrameType
      const flags = view.getUint16(2, false)
      const seq = view.getUint32(4, false)
      const len = view.getUint32(8, false)
      const isJson = type === StudioFrameType.ControlJson || type === StudioFrameType.StatusJson
      const maxLen = isJson ? STUDIO_MAX_JSON_BYTES : STUDIO_MAX_BINARY_BYTES
      if (len > maxLen) {
        this.reset()
        return { frames, error: `Studio frame length ${len} exceeds limit` }
      }
      if (this.buffer.byteLength - offset < STUDIO_FRAME_HEADER_BYTES + len) {
        break
      }
      const payload = this.buffer.slice(offset + STUDIO_FRAME_HEADER_BYTES, offset + STUDIO_FRAME_HEADER_BYTES + len)
      frames.push({ type, flags, seq, payload })
      offset += STUDIO_FRAME_HEADER_BYTES + len
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset)
    }
    return { frames, error: null }
  }
}

// Triple-bounded (bytes, age, count) compressed phone envelope queue.
// On any video drop, discards dependent non-keyframe delta frames until fresh config + IDR arrives
// and signals the caller to send request_reset_video to local xiascreen /ws.
export interface BoundedQueueOptions {
  maxVideoBytes: number
  maxVideoPackets: number
  maxAgeMs: number
  maxAudioPackets: number
}

interface QueuedEnvelope {
  envelope: Uint8Array
  type: number
  isConfig: boolean
  isKeyframe: boolean
  enqueuedAtMs: number
}

export class BoundedPhoneEnvelopeQueue {
  private readonly opts: BoundedQueueOptions
  private queue: QueuedEnvelope[] = []
  private videoBytes = 0
  private videoPackets = 0
  private audioPackets = 0
  private awaitingKeyframe = false
  private droppedVideoPackets = 0

  constructor(opts: Partial<BoundedQueueOptions> = {}) {
    this.opts = {
      maxVideoBytes: opts.maxVideoBytes ?? 4 * 1024 * 1024,
      maxVideoPackets: opts.maxVideoPackets ?? 12,
      maxAgeMs: opts.maxAgeMs ?? 250,
      maxAudioPackets: opts.maxAudioPackets ?? 24
    }
  }

  reset(): void {
    this.queue = []
    this.videoBytes = 0
    this.videoPackets = 0
    this.audioPackets = 0
    this.awaitingKeyframe = false
  }

  get droppedVideoCount(): number {
    return this.droppedVideoPackets
  }

  get size(): number {
    return this.queue.length
  }

  get awaitingIdr(): boolean {
    return this.awaitingKeyframe
  }

  // Returns true if a video drop occurred and the caller should request a keyframe.
  enqueue(envelope: Uint8Array, nowMs: number = Date.now()): { requestKeyframe: boolean } {
    if (envelope.byteLength < WS_MEDIA_HEADER_BYTES) {
      return { requestKeyframe: false }
    }
    const type = envelope[0]!
    const flags = envelope[1]!
    const isConfig = (flags & WS_FLAG_CONFIG) !== 0
    const isKeyframe = (flags & WS_FLAG_KEYFRAME) !== 0
    let requestKeyframe = false

    // Always expire stale queued packets first so orphan frames never accumulate.
    if (this.evictStaleVideo(nowMs)) {
      requestKeyframe = true
    }
    this.evictStaleAudio(nowMs)

    if (type === WS_TYPE_GEOMETRY) {
      // Coalesce geometry: keep only the latest SessionGeometry in the queue.
      this.removeMatching((item) => item.type === WS_TYPE_GEOMETRY)
      this.awaitingKeyframe = false
      this.queue.push({ envelope, type, isConfig: true, isKeyframe: false, enqueuedAtMs: nowMs })
      return { requestKeyframe }
    }

    if (type === WS_TYPE_AUDIO) {
      if (isConfig) {
        // Coalesce audio codec config: keep only the latest config packet.
        this.removeMatching((item) => item.type === WS_TYPE_AUDIO && item.isConfig)
        this.queue.push({ envelope, type, isConfig: true, isKeyframe: false, enqueuedAtMs: nowMs })
        return { requestKeyframe }
      }
      while (this.audioPackets >= this.opts.maxAudioPackets) {
        const idx = this.queue.findIndex((q) => q.type === WS_TYPE_AUDIO && !q.isConfig)
        if (idx < 0) break
        this.queue.splice(idx, 1)
        this.audioPackets--
      }
      this.queue.push({ envelope, type, isConfig: false, isKeyframe: false, enqueuedAtMs: nowMs })
      this.audioPackets++
      return { requestKeyframe }
    }

    if (type !== WS_TYPE_VIDEO) {
      return { requestKeyframe }
    }

    if (isConfig) {
      // Coalesce video codec config (SPS/PPS): keep only the latest config packet.
      this.removeMatching((item) => item.type === WS_TYPE_VIDEO && item.isConfig)
      this.queue.push({ envelope, type, isConfig: true, isKeyframe: false, enqueuedAtMs: nowMs })
      return { requestKeyframe }
    }

    // Reject single video packet (including oversized keyframe) that exceeds maxVideoBytes on its own.
    if (envelope.byteLength > this.opts.maxVideoBytes) {
      this.evictQueuedVideoFrames()
      this.droppedVideoPackets++
      this.awaitingKeyframe = true
      return { requestKeyframe: true }
    }

    // If awaiting IDR after a prior drop/eviction, discard dependent delta frames cleanly.
    if (this.awaitingKeyframe && !isKeyframe) {
      this.droppedVideoPackets++
      return { requestKeyframe }
    }

    // Enforce byte & packet bounds before admitting a new video packet.
    if (
      this.videoPackets >= this.opts.maxVideoPackets ||
      this.videoBytes + envelope.byteLength > this.opts.maxVideoBytes
    ) {
      if (!isKeyframe) {
        this.droppedVideoPackets++
        this.awaitingKeyframe = true
        return { requestKeyframe: true }
      }
      // Admit fresh keyframe by evicting older queued video packets (preserving config & audio).
      this.evictQueuedVideoFrames()
    }

    if (isKeyframe) {
      this.awaitingKeyframe = false
    }
    this.queue.push({ envelope, type, isConfig: false, isKeyframe, enqueuedAtMs: nowMs })
    this.videoPackets++
    this.videoBytes += envelope.byteLength
    return { requestKeyframe }
  }

  peek(): Uint8Array | null {
    return this.queue.length > 0 ? this.queue[0]!.envelope : null
  }

  shift(): Uint8Array | null {
    const item = this.queue.shift()
    if (!item) return null
    if (item.type === WS_TYPE_VIDEO && !item.isConfig) {
      this.videoPackets = Math.max(0, this.videoPackets - 1)
      this.videoBytes = Math.max(0, this.videoBytes - item.envelope.byteLength)
    } else if (item.type === WS_TYPE_AUDIO && !item.isConfig) {
      this.audioPackets = Math.max(0, this.audioPackets - 1)
    }
    return item.envelope
  }

  private removeMatching(pred: (item: QueuedEnvelope) => boolean): void {
    let i = 0
    while (i < this.queue.length) {
      if (pred(this.queue[i]!)) {
        this.queue.splice(i, 1)
      } else {
        i++
      }
    }
  }

  private evictStaleAudio(nowMs: number): void {
    let i = 0
    while (i < this.queue.length) {
      const item = this.queue[i]!
      if (item.type === WS_TYPE_AUDIO && !item.isConfig && nowMs - item.enqueuedAtMs > this.opts.maxAgeMs) {
        this.queue.splice(i, 1)
        this.audioPackets = Math.max(0, this.audioPackets - 1)
      } else {
        i++
      }
    }
  }

  private evictStaleVideo(nowMs: number): boolean {
    let staleHit = false
    for (const item of this.queue) {
      if (item.type === WS_TYPE_VIDEO && !item.isConfig && nowMs - item.enqueuedAtMs > this.opts.maxAgeMs) {
        staleHit = true
        break
      }
    }
    if (!staleHit) return false

    // Find the newest non-stale keyframe (if any); everything before it is stale or an orphan delta.
    let keepFromIdx = -1
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const item = this.queue[i]!
      if (
        item.type === WS_TYPE_VIDEO &&
        !item.isConfig &&
        item.isKeyframe &&
        nowMs - item.enqueuedAtMs <= this.opts.maxAgeMs
      ) {
        keepFromIdx = i
        break
      }
    }

    let i = 0
    while (i < this.queue.length) {
      const item = this.queue[i]!
      const dropVideo =
        item.type === WS_TYPE_VIDEO &&
        !item.isConfig &&
        (keepFromIdx < 0 || i < keepFromIdx)
      if (dropVideo) {
        this.queue.splice(i, 1)
        if (keepFromIdx > i) keepFromIdx--
        this.videoPackets = Math.max(0, this.videoPackets - 1)
        this.videoBytes = Math.max(0, this.videoBytes - item.envelope.byteLength)
        this.droppedVideoPackets++
      } else {
        i++
      }
    }
    if (keepFromIdx < 0) {
      this.awaitingKeyframe = true
    }
    return true
  }

  private evictQueuedVideoFrames(): void {
    let i = 0
    while (i < this.queue.length) {
      const item = this.queue[i]!
      if (item.type === WS_TYPE_VIDEO && !item.isConfig) {
        this.queue.splice(i, 1)
        this.videoPackets = Math.max(0, this.videoPackets - 1)
        this.videoBytes = Math.max(0, this.videoBytes - item.envelope.byteLength)
        this.droppedVideoPackets++
      } else {
        i++
      }
    }
  }
}

export function normalizeBroadcastDestination(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  const sep = trimmed.indexOf('://')
  if (sep < 0) return trimmed.toLowerCase()
  const scheme = trimmed.slice(0, sep).toLowerCase()
  const rest = trimmed.slice(sep + 3)
  const slash = rest.indexOf('/')
  const authority = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase()
  const path = slash < 0 ? '' : rest.slice(slash)
  return `${scheme}://${authority}${path}`
}

export function validateBroadcastUrl(
  baseUrl: string,
  streamKey: string,
  allowLoopbackRtmp = false
): { ok: true; redactedUrl: string } | { ok: false; error: string } {
  const url = baseUrl.trim()
  const key = streamKey.trim()
  if (!url || url.length > 512) return { ok: false, error: 'Enter a valid RTMPS server URL.' }
  if (/[\s\x00-\x1f\x7f]/.test(url)) return { ok: false, error: 'URL cannot contain spaces or control characters.' }
  if (!key || key.length > 512) return { ok: false, error: 'Enter your stream key before going live.' }
  if (/[\s\x00-\x1f\x7f]/.test(key)) return { ok: false, error: 'Stream key cannot contain spaces or control characters.' }

  const match = /^(rtmps?):\/\/([^/\s]+)(\/.*)?$/i.exec(url)
  if (!match) {
    return { ok: false, error: 'URL must start with rtmps:// (or rtmp://127.0.0.1 for local tests).' }
  }
  const scheme = match[1]!.toLowerCase()
  const authority = match[2]!
  if (authority.includes('@')) {
    return { ok: false, error: 'Credentials are not allowed in the URL authority.' }
  }
  const host = authority.startsWith('[')
    ? authority.slice(0, authority.indexOf(']') + 1).toLowerCase()
    : authority.split(':')[0]!.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  if (scheme === 'rtmp' && (!allowLoopbackRtmp || !isLoopback)) {
    return { ok: false, error: 'Unencrypted rtmp:// is blocked for remote hosts. Use rtmps://.' }
  }
  return { ok: true, redactedUrl: `${scheme}://${authority}/<redacted>` }
}

export function redactSecrets(text: string, secretValues: readonly string[] = []): string {
  let out = text
    .replace(/\b(rtmps?:\/\/[^/\s"']+)\/[^\s"']+/gi, '$1/<redacted>')
    .replace(/\bxiascreen:\/\/[^\s"']+/gi, 'xiascreen://<redacted>')
    .replace(/([?&](?:token|key|streamKey|deviceToken)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/("(?:streamKey|deviceToken|token|secret)"\s*:\s*")[^"]+(")/gi, '$1<redacted>$2')
    .replace(/\b(Token\s*:\s*)\S+/gi, '$1<redacted>')
  for (const secret of secretValues) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('<redacted>')
    }
  }
  return out
}

/**
 * Sanitizes native child stderr lines before storing/optional debug emission:
 * strips QR block art, redacts RTMP/RTMPS URLs, pairing URIs/tokens, and stream keys,
 * and caps line length so native logs can never leak credentials or flood stdout/stderr.
 */
export function sanitizeDiagnosticLine(
  rawLine: string,
  secretValues: readonly string[] = []
): string {
  const trimmed = rawLine.replace(/[\r\n]+/g, ' ').trim()
  if (!trimmed) return ''
  // Suppress ASCII/Unicode QR block art if ever emitted.
  if (/[█▀▄▓▒░]{4,}/.test(trimmed)) return ''
  const redacted = redactSecrets(trimmed, secretValues)
  return redacted.length > 240 ? `${redacted.slice(0, 237)}...` : redacted
}

export function defaultSceneConfig(): StudioSceneConfig {
  return {
    background: {
      visible: true,
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      zIndex: 0,
      opacity: 1,
      fit: 'cover',
      mirror: false
    },
    // Phone is never part of the Camera + Avatar program scene. The separate
    // Phone Preview pane receives its own PhonePreviewFrame stream from the helper.
    phone: {
      visible: false,
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      zIndex: 10,
      opacity: 1,
      fit: 'contain',
      mirror: false
    },
    camera: {
      visible: true,
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      zIndex: 20,
      opacity: 1,
      fit: 'contain',
      mirror: false
    },
    avatar: {
      visible: true,
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      zIndex: 30,
      opacity: 1,
      fit: 'contain',
      mirror: false
    },
    phoneOfflineSlate: false
  }
}

export function defaultMixerConfig(): StudioMixerConfig {
  return {
    // Phone audio is local-only; it is never mixed into the RTMPS program output.
    phone: { gain: 0, muted: true, monitor: false },
    mic: { gain: 1.0, muted: true, monitor: false },
    tts: { gain: 1.0, muted: false, monitor: true },
    master: { gain: 1.0, muted: false }
  }
}
