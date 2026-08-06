import { contextBridge, ipcRenderer } from 'electron'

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
  ttsSpeak: (
    payload: { text: string; speed?: number; nfeSteps?: number; refWav?: string; refText?: string }
  ) => Promise<{ samples: ArrayBuffer; sampleRate: number }>
  onTtsStatus: (cb: (message: string) => void) => () => void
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
  onMaximizedChange: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, maximized: boolean) => cb(maximized)
    ipcRenderer.on('window:maximized-change', listener)
    return () => ipcRenderer.removeListener('window:maximized-change', listener)
  },
  ttsSpeak: (payload) => ipcRenderer.invoke('tts:speak', payload),
  onTtsStatus: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, message: string) => cb(message)
    ipcRenderer.on('tts:status', listener)
    return () => ipcRenderer.removeListener('tts:status', listener)
  }
}

contextBridge.exposeInMainWorld('api', api)
