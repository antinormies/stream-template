import { contextBridge, ipcRenderer } from 'electron'
import type {
  ChatViewStatus,
  DockBounds,
  PickedSelectors,
  ScrapeConfig,
  ScrapedComment,
  TikTokLiveSettings,
  TikTokLiveStatus
} from '../shared/chat'
import type { LlmConfig, LlmHealth, LlmMessage, LlmReply } from '../main/llm'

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
  // ---- docked chat browser (Restream / TikTok live chat) ----
  chatOpen: (url: string, bounds: DockBounds, config?: Partial<ScrapeConfig>) => Promise<boolean>
  chatClose: () => Promise<void>
  chatNavigate: (url: string) => Promise<void>
  chatReload: () => Promise<void>
  chatSetBounds: (bounds: DockBounds) => Promise<void>
  chatSetVisible: (visible: boolean) => Promise<void>
  chatSetConfig: (config: Partial<ScrapeConfig>) => Promise<void>
  chatRescan: () => Promise<void>
  chatPick: (active: boolean) => Promise<void>
  chatDevTools: () => Promise<void>
  onChatComment: (cb: (comment: ScrapedComment) => void) => () => void
  onChatViewStatus: (cb: (status: ChatViewStatus) => void) => () => void
  onChatPicked: (cb: (picked: PickedSelectors) => void) => () => void
  // ---- native TikTok LIVE Webcast source ----
  chatTikTokConfigure: (settings: TikTokLiveSettings) => Promise<void>
  chatTikTokStop: () => Promise<void>
  onChatTikTokStatus: (cb: (status: TikTokLiveStatus) => void) => () => void
  // ---- local llama.cpp ----
  llmChat: (config: LlmConfig, messages: LlmMessage[]) => Promise<LlmReply>
  llmHealth: (baseUrl: string) => Promise<LlmHealth>
  llmCancel: () => Promise<void>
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
  chatOpen: (url, bounds, config) => ipcRenderer.invoke('chatview:open', { url, bounds, config }),
  chatClose: () => ipcRenderer.invoke('chatview:close'),
  chatNavigate: (url) => ipcRenderer.invoke('chatview:navigate', url),
  chatReload: () => ipcRenderer.invoke('chatview:reload'),
  chatSetBounds: (bounds) => ipcRenderer.invoke('chatview:set-bounds', bounds),
  chatSetVisible: (visible) => ipcRenderer.invoke('chatview:set-visible', visible),
  chatSetConfig: (config) => ipcRenderer.invoke('chatview:set-config', config),
  chatRescan: () => ipcRenderer.invoke('chatview:rescan'),
  chatPick: (active) => ipcRenderer.invoke('chatview:pick', active),
  chatDevTools: () => ipcRenderer.invoke('chatview:devtools'),
  onChatComment: (cb) => subscribe<ScrapedComment>('chat:comment', cb),
  onChatViewStatus: (cb) => subscribe<ChatViewStatus>('chat:view-status', cb),
  onChatPicked: (cb) => subscribe<PickedSelectors>('chat:picked', cb),
  chatTikTokConfigure: (settings) => ipcRenderer.invoke('tiktok:configure', settings),
  chatTikTokStop: () => ipcRenderer.invoke('tiktok:stop'),
  onChatTikTokStatus: (cb) => subscribe<TikTokLiveStatus>('chat:tiktok-status', cb),
  llmChat: (config, messages) => ipcRenderer.invoke('llm:chat', { config, messages }),
  llmHealth: (baseUrl) => ipcRenderer.invoke('llm:health', baseUrl),
  llmCancel: () => ipcRenderer.invoke('llm:cancel')
}

contextBridge.exposeInMainWorld('api', api)
