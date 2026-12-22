import { contextBridge, ipcRenderer } from 'electron'
import type { ScrapedComment, TikTokLiveSettings, TikTokLiveStatus } from '../shared/chat'
import type { LlmConfig, LlmHealth, LlmMessage, LlmReply } from '../main/llm'
import type {
  BroadcastSecretStatus,
  BroadcastState,
  ExternalAudioSourceId,
  OverlayLayerId,
  PairingDashboardState,
  ParsedMonitorAudio,
  ParsedPreviewFrame,
  ListenerAction,
  PhoneReceiverStatus,
  StudioCapabilities,
  StudioMixerConfig,
  StudioProgramConfig,
  StudioSceneConfig,
  StudioStats,
  UsbDeviceChoice
} from '../shared/studio-protocol'

export interface StudioStateSnapshot {
  studioRunning: boolean
  studioDetail: string
  studioAvailable: boolean
  capabilities: StudioCapabilities | null
  stats: StudioStats | null
  broadcastEvent: { state: BroadcastState; message: string }
  receiverStatus: PhoneReceiverStatus | null
  secretStatus: BroadcastSecretStatus
}

export interface StreamTemplateApi {
  versions: { electron: string; chrome: string; node: string }
  minimizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>
  toggleMaximize: () => Promise<boolean>
  pickBackground: () => Promise<string | null>
  isMaximized: () => Promise<boolean>
  onMaximizedChange: (cb: (maximized: boolean) => void) => () => void
  setWindowBounds: (width: number, height: number, center?: boolean) => Promise<boolean>
  ttsSpeak: (
    payload: {
      text: string
      speed?: number
      nfeSteps?: number
      refWav?: string
      refText?: string
      engine?: 'online' | 'local'
      voice?: string
      emotion?: string
    }
  ) => Promise<{ samples: ArrayBuffer; sampleRate: number }>
  ttsInfo: () => Promise<{ onlineAvailable: boolean }>
  onTtsStatus: (cb: (message: string) => void) => () => void
  // ---- native TikTok LIVE Webcast source ----
  chatTikTokConfigure: (settings: TikTokLiveSettings) => Promise<void>
  chatTikTokStop: () => Promise<void>
  onChatTikTokStatus: (cb: (status: TikTokLiveStatus) => void) => () => void
  onChatComment: (cb: (comment: ScrapedComment) => void) => () => void
  // ---- local llama.cpp ----
  llmChat: (config: LlmConfig, messages: LlmMessage[]) => Promise<LlmReply>
  llmHealth: (baseUrl: string) => Promise<LlmHealth>
  llmCancel: () => Promise<void>
  // ---- XiaScreen C++20 native studio & local phone receiver ----
  studioGetState: () => Promise<StudioStateSnapshot>
  studioConfigureProgram: (cfg: Partial<StudioProgramConfig>) => Promise<boolean>
  studioSetScene: (scene: StudioSceneConfig) => Promise<boolean>
  studioSetMixer: (mixer: StudioMixerConfig) => Promise<boolean>
  studioClearLayer: (layer: 'background' | 'camera' | 'avatar' | 'phone') => Promise<boolean>
  studioSendOverlay: (payload: {
    layer: OverlayLayerId
    width: number
    height: number
    rgba: Uint8Array
    isBgra?: boolean
  }) => void
  studioSendPcm: (payload: {
    source: ExternalAudioSourceId
    channels: 1 | 2
    sampleRate: number
    ptsUs: number
    samples: Float32Array
  }) => void
  studioPreviewAck: (seq: number) => void
  studioPhonePreviewAck: (seq: number) => void
  studioListener: (action: ListenerAction) => Promise<PhoneReceiverStatus | null>
  studioReceiverRestart: (aoaTarget: string | null) => Promise<PhoneReceiverStatus | null>
  studioListUsb: () => Promise<{ devices: UsbDeviceChoice[]; error?: string }>
  studioPairStatus: () => Promise<PairingDashboardState>
  studioPairAction: (
    action: 'new' | 'approve' | 'reject' | 'forget' | 'forget-all',
    id?: string
  ) => Promise<PairingDashboardState | null>
  studioSecretStatus: () => Promise<BroadcastSecretStatus | null>
  studioSecretSave: (payload: {
    url: string
    key: string
    remember: boolean
  }) => Promise<{ saved: boolean; error?: string; status?: BroadcastSecretStatus }>
  studioSecretForget: () => Promise<BroadcastSecretStatus | null>
  studioBroadcastStart: (payload: {
    confirmed: boolean
    url: string
    key: string
    rememberKey: boolean
    allowLoopbackRtmp: boolean
    videoBitrateKbps: number
    audioBitrateKbps: number
  }) => Promise<{
    ok: boolean
    redactedUrl?: string
    error?: string
    secretStatus?: BroadcastSecretStatus
  }>
  studioBroadcastStop: () => Promise<{ ok: boolean; secretStatus: BroadcastSecretStatus | null }>
  onStudioCapabilities: (cb: (caps: StudioCapabilities) => void) => () => void
  onStudioStats: (cb: (stats: StudioStats) => void) => () => void
  onStudioPreview: (cb: (frame: ParsedPreviewFrame) => void) => () => void
  onStudioPhonePreview: (cb: (frame: ParsedPreviewFrame) => void) => () => void
  onStudioPhonePreviewClear: (cb: () => void) => () => void
  onStudioMonitorAudio: (cb: (audio: ParsedMonitorAudio) => void) => () => void
  onStudioLayerAck: (cb: (ack: { layer: number; seq: number }) => void) => () => void
  onStudioBroadcastEvent: (cb: (ev: { state: BroadcastState; message: string }) => void) => () => void
  onStudioProcessState: (cb: (st: { running: boolean; detail: string }) => void) => () => void
  onStudioReceiverStatus: (cb: (status: PhoneReceiverStatus) => void) => () => void
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: StreamTemplateApi = {
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  },
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  pickBackground: () => ipcRenderer.invoke('background:pick'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  setWindowBounds: (width, height, center = true) =>
    ipcRenderer.invoke('window:set-bounds', width, height, center),
  onMaximizedChange: (cb) => subscribe<boolean>('window:maximized-change', cb),
  ttsSpeak: (payload) => ipcRenderer.invoke('tts:speak', payload),
  ttsInfo: () => ipcRenderer.invoke('tts:info'),
  onTtsStatus: (cb) => subscribe<string>('tts:status', cb),
  chatTikTokConfigure: (settings) => ipcRenderer.invoke('tiktok:configure', settings),
  chatTikTokStop: () => ipcRenderer.invoke('tiktok:stop'),
  onChatTikTokStatus: (cb) => subscribe<TikTokLiveStatus>('chat:tiktok-status', cb),
  onChatComment: (cb) => subscribe<ScrapedComment>('chat:comment', cb),
  llmChat: (config, messages) => ipcRenderer.invoke('llm:chat', { config, messages }),
  llmHealth: (baseUrl) => ipcRenderer.invoke('llm:health', baseUrl),
  llmCancel: () => ipcRenderer.invoke('llm:cancel'),
  studioGetState: () => ipcRenderer.invoke('studio:get-state'),
  studioConfigureProgram: (cfg) => ipcRenderer.invoke('studio:configure-program', cfg),
  studioSetScene: (scene) => ipcRenderer.invoke('studio:set-scene', scene),
  studioSetMixer: (mixer) => ipcRenderer.invoke('studio:set-mixer', mixer),
  studioClearLayer: (layer) => ipcRenderer.invoke('studio:clear-layer', layer),
  studioSendOverlay: (payload) => ipcRenderer.send('studio:send-overlay', payload),
  studioSendPcm: (payload) => ipcRenderer.send('studio:send-pcm', payload),
  studioPreviewAck: (seq) => ipcRenderer.send('studio:preview-ack', seq),
  studioPhonePreviewAck: (seq) => ipcRenderer.send('studio:phone-preview-ack', seq),
  studioListener: (action) => ipcRenderer.invoke('studio:listener', action),
  studioReceiverRestart: (aoaTarget) => ipcRenderer.invoke('studio:receiver-restart', aoaTarget),
  studioListUsb: () => ipcRenderer.invoke('studio:list-usb'),
  studioPairStatus: () => ipcRenderer.invoke('studio:pair-status'),
  studioPairAction: (action, id) => ipcRenderer.invoke('studio:pair-action', { action, id }),
  studioSecretStatus: () => ipcRenderer.invoke('studio:secret-status'),
  studioSecretSave: (payload) => ipcRenderer.invoke('studio:secret-save', payload),
  studioSecretForget: () => ipcRenderer.invoke('studio:secret-forget'),
  studioBroadcastStart: (payload) => ipcRenderer.invoke('studio:broadcast-start', payload),
  studioBroadcastStop: () => ipcRenderer.invoke('studio:broadcast-stop'),
  onStudioCapabilities: (cb) => subscribe<StudioCapabilities>('studio:capabilities', cb),
  onStudioStats: (cb) => subscribe<StudioStats>('studio:stats', cb),
  onStudioPreview: (cb) => subscribe<ParsedPreviewFrame>('studio:preview', cb),
  onStudioPhonePreview: (cb) => subscribe<ParsedPreviewFrame>('studio:phone-preview', cb),
  onStudioPhonePreviewClear: (cb) => subscribe<null>('studio:phone-preview-clear', () => cb()),
  onStudioMonitorAudio: (cb) => subscribe<ParsedMonitorAudio>('studio:monitor-audio', cb),
  onStudioLayerAck: (cb) => subscribe<{ layer: number; seq: number }>('studio:layer-ack', cb),
  onStudioBroadcastEvent: (cb) =>
    subscribe<{ state: BroadcastState; message: string }>('studio:broadcast-event', cb),
  onStudioProcessState: (cb) =>
    subscribe<{ running: boolean; detail: string }>('studio:process-state', cb),
  onStudioReceiverStatus: (cb) => subscribe<PhoneReceiverStatus>('studio:receiver-status', cb)
}

contextBridge.exposeInMainWorld('api', api)
