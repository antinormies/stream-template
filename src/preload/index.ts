import { contextBridge, ipcRenderer } from 'electron'
import type { ScrapedComment, TikTokLiveSettings, TikTokLiveStatus } from '../shared/chat'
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
  // ---- native TikTok LIVE Webcast source ----
  chatTikTokConfigure: (settings: TikTokLiveSettings) => Promise<void>
  chatTikTokStop: () => Promise<void>
  onChatTikTokStatus: (cb: (status: TikTokLiveStatus) => void) => () => void
  onChatComment: (cb: (comment: ScrapedComment) => void) => () => void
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
  chatTikTokConfigure: (settings) => ipcRenderer.invoke('tiktok:configure', settings),
  chatTikTokStop: () => ipcRenderer.invoke('tiktok:stop'),
  onChatTikTokStatus: (cb) => subscribe<TikTokLiveStatus>('chat:tiktok-status', cb),
  onChatComment: (cb) => subscribe<ScrapedComment>('chat:comment', cb),
  llmChat: (config, messages) => ipcRenderer.invoke('llm:chat', { config, messages }),
  llmHealth: (baseUrl) => ipcRenderer.invoke('llm:health', baseUrl),
  llmCancel: () => ipcRenderer.invoke('llm:cancel')
}

contextBridge.exposeInMainWorld('api', api)
