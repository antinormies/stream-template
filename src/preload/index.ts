import { contextBridge, ipcRenderer } from 'electron'

export interface TikTokUserLite {
  uniqueId: string
  nickname: string
  profilePictureUrl?: string
}

export type TikTokEvent =
  | { kind: 'connected'; roomId: string; uniqueId: string }
  | { kind: 'disconnected'; reason?: string }
  | { kind: 'error'; message: string }
  | { kind: 'chat'; user: TikTokUserLite; content: string }
  | { kind: 'member'; user: TikTokUserLite; memberCount?: number }
  | {
      kind: 'gift'
      user: TikTokUserLite
      giftName?: string
      giftId?: string
      repeatCount: number
      repeatEnd: boolean
      diamondCount: number
      describe?: string
    }
  | { kind: 'like'; user: TikTokUserLite; likeCount: number; totalLikeCount: number }
  | { kind: 'social'; user: TikTokUserLite; action: string }
  | { kind: 'roomUser'; viewerCount: number }
  | { kind: 'streamEnd' }

export interface StreamTemplateApi {
  platform: string
  versions: { electron: string; chrome: string; node: string }
  minimizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>
  toggleMaximize: () => Promise<boolean>
  pickBackground: () => Promise<string | null>
  isMaximized: () => Promise<boolean>
  onMaximizedChange: (cb: (maximized: boolean) => void) => () => void
  setWindowBounds: (width: number, height: number, center?: boolean) => Promise<boolean>
  tiktokConnect: (uniqueId: string) => Promise<boolean>
  tiktokDisconnect: () => Promise<boolean>
  onTikTokEvent: (cb: (event: TikTokEvent) => void) => () => void
}

const api: StreamTemplateApi = {
  platform: process.platform,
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
  tiktokConnect: (uniqueId) => ipcRenderer.invoke('tiktok:connect', uniqueId),
  tiktokDisconnect: () => ipcRenderer.invoke('tiktok:disconnect'),
  onTikTokEvent: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, event: TikTokEvent) => cb(event)
    ipcRenderer.on('tiktok:event', listener)
    return () => ipcRenderer.removeListener('tiktok:event', listener)
  },
  onMaximizedChange: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, maximized: boolean) => cb(maximized)
    ipcRenderer.on('window:maximized-change', listener)
    return () => ipcRenderer.removeListener('window:maximized-change', listener)
  }
}

contextBridge.exposeInMainWorld('api', api)
