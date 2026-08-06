import { app, shell, BrowserWindow, ipcMain, dialog, protocol, net, screen, type Rectangle } from 'electron'
import { join, resolve, sep } from 'node:path'
import { mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { TtsEngine } from './tts'
import { EdgeTts } from './edge-tts'
import { ChatViewHost } from './chatview'
import { TikTokLiveSource } from './tiktok-live'
import { llmChat, llmHealth, cancelLlm, type LlmConfig, type LlmMessage } from './llm'
import type { ScrapeConfig, ScrapedComment, Emotion } from '../shared/chat'

let mainWindow: BrowserWindow | null = null

/** Docked chat browser; created eagerly so window handlers can close it. */
const chatView = new ChatViewHost()

export function resourceRoot(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'resources')
  }
  return join(__dirname, '../../resources')
}

function backgroundsRoot(): string {
  return join(app.getPath('userData'), 'backgrounds')
}

function registerAppProtocol(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
    }
  ])
}

async function serveFile(request: Request, root: string): Promise<Response> {
  const url = new URL(request.url)
  const rel = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  const target = resolve(root, rel)
  if (target !== root && !target.startsWith(root + sep)) {
    return new Response('forbidden', { status: 403 })
  }
  if (!existsSync(target)) {
    return new Response('not found', { status: 404 })
  }
  const resp = await net.fetch(pathToFileURL(target).toString())
  const mime = MIME_BY_EXT[extOf(target)] ?? resp.headers.get('content-type') ?? 'application/octet-stream'
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache',
      'Content-Type': mime,
      // Cross-origin isolation so the renderer has SharedArrayBuffer, which
      // onnxruntime-web's threaded wasm backend requires to initialize.
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless'
    }
  })
}

const MIME_BY_EXT: Record<string, string> = {
  wasm: 'application/wasm',
  tflite: 'application/octet-stream',
  js: 'text/javascript',
  mjs: 'text/javascript',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  bmp: 'image/bmp',
  json: 'application/json'
}

function installProtocolHandlers(): void {
  const resources = resourceRoot()
  const backgrounds = backgroundsRoot()
  const renderer = join(__dirname, '../renderer')
  mkdirSync(backgrounds, { recursive: true })

  protocol.handle('app', (request) => {
    const url = new URL(request.url)
    const host = url.host
    if (host === 'resources') {
      return serveFile(request, resources)
    }
    if (host === 'bg') {
      return serveFile(request, backgrounds)
    }
    if (host === 'renderer') {
      return serveFile(request, renderer)
    }
    return new Response('unknown host', { status: 404 })
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    backgroundColor: '#0b0e14',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  // Camera + segmentation + Live2D + the docked chat page all share one iGPU;
  // under memory pressure the renderer can be killed. Recover automatically
  // instead of leaving a blank window (the chat view is a separate process and
  // survives, so it must be re-attached to the reloaded UI).
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[stream] renderer gone: ${details.reason} (${details.exitCode})`)
    chatView.close()
    if (details.reason !== 'clean-exit' && details.reason !== 'killed') {
      mainWindow?.webContents.reload()
    }
  })

  mainWindow.on('maximize', () => mainWindow?.webContents.send('window:maximized-change', true))
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window:maximized-change', false))

  mainWindow.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    // Load via app:// so the document carries COOP/COEP headers (set in
    // serveFile), enabling cross-origin isolation / SharedArrayBuffer for the
    // onnxruntime-web WASM backend.
    void mainWindow.loadURL('app://renderer/index.html')
  }

  mainWindow.on('closed', () => {
    chatView.close()
    mainWindow = null
  })
}

function winOf(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender)
}

ipcMain.handle('window:minimize', (e) => winOf(e)?.minimize())
ipcMain.handle('window:close', (e) => winOf(e)?.close())
ipcMain.handle('window:is-maximized', (e) => winOf(e)?.isMaximized() ?? false)
ipcMain.handle('window:set-bounds', (e, width: number, height: number, center = true): boolean => {
  const win = winOf(e)
  if (!win) return false
  // Clamp to the primary display's work area (keeps a small margin) so the
  // streaming window never overflows the screen.
  const work = screen.getPrimaryDisplay().workArea
  const scale = Math.min(
    1,
    (work.width - 80) / Math.max(width, 1),
    (work.height - 80) / Math.max(height, 1)
  )
  const w = Math.max(320, Math.round(width * scale))
  const h = Math.max(240, Math.round(height * scale))
  const cur = win.getBounds()
  const x = center ? Math.round(work.x + (work.width - w) / 2) : cur.x
  const y = center ? Math.round(work.y + (work.height - h) / 2) : cur.y
  win.setBounds({ x, y, width: w, height: h })
  return true
})
ipcMain.handle('window:toggle-maximize', (e) => {
  const win = winOf(e)
  if (!win) return false
  if (win.isMaximized()) {
    win.unmaximize()
  } else {
    win.maximize()
  }
  return win.isMaximized()
})

ipcMain.handle('background:pick', async (): Promise<string | null> => {
  if (!mainWindow) return null
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose background image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const src = result.filePaths[0]
  const name = `bg-${Date.now()}${extOf(src)}`
  const dest = join(backgroundsRoot(), name)
  copyFileSync(src, dest)
  return `app://bg/${name}`
})

ipcMain.handle('background:list', (): string[] => {
  return []
})

const ttsEngine = new TtsEngine(join(resourceRoot(), 'tts', 'f5-id'))
const edgeTts = new EdgeTts()

/** Edge TTS needs no key, so the online engine is available whenever online. */
ipcMain.handle('tts:info', (): { onlineAvailable: boolean } => ({
  onlineAvailable: true
}))

ipcMain.handle(
  'tts:speak',
  async (
    event: Electron.IpcMainInvokeEvent,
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
  ): Promise<{ samples: ArrayBuffer; sampleRate: number }> => {
    const engine = payload.engine ?? 'local'
    if (engine === 'online') {
      const result = await edgeTts.synthesize(payload.text, {
        speed: payload.speed,
        voice: payload.voice,
        emotion: payload.emotion as Emotion | undefined,
        onStatus: (message) => event.sender.send('tts:status', message)
      })
      return { samples: result.samples.buffer as ArrayBuffer, sampleRate: result.sampleRate }
    }
    const result = await ttsEngine.synthesize(payload.text, {
      speed: payload.speed,
      nfeSteps: payload.nfeSteps,
      refWav: payload.refWav,
      refText: payload.refText,
      onStatus: (message) => event.sender.send('tts:status', message)
    })
    return { samples: result.samples.buffer as ArrayBuffer, sampleRate: result.sampleRate }
  }
)

function extOf(path: string): string {
  const match = /(\.[a-z0-9]+)$/i.exec(path)
  return match ? match[1] : '.img'
}

// ---------- live chat: docked browser + local LLM ----------

const recentComments = new Map<string, number>()
function dedupeComment(comment: ScrapedComment): boolean {
  const key = `${comment.author}|${comment.text}`.toLowerCase()
  const now = Date.now()
  if (recentComments.has(key) && now - (recentComments.get(key) ?? 0) < 1500) return false
  recentComments.set(key, now)
  if (recentComments.size > 512) recentComments.delete(recentComments.keys().next().value as string)
  return true
}

chatView.onComment((comment) => {
  if (!dedupeComment(comment)) return
  mainWindow?.webContents.send('chat:comment', comment)
})
chatView.onStatus((status) => {
  mainWindow?.webContents.send('chat:view-status', status)
})
chatView.onPicked((picked) => {
  mainWindow?.webContents.send('chat:picked', picked)
})

const tikTokSource = new TikTokLiveSource()
tikTokSource.onComment((comment) => {
  if (!dedupeComment(comment)) return
  mainWindow?.webContents.send('chat:comment', comment)
})
tikTokSource.onStatus((status) => {
  mainWindow?.webContents.send('chat:tiktok-status', status)
})

ipcMain.handle(
  'tiktok:configure',
  (_e, settings: { username: string; signApiKey: string; enabled: boolean }) => {
    tikTokSource.configure(settings)
  }
)
ipcMain.handle('tiktok:stop', () => tikTokSource.disconnect())

ipcMain.handle(
  'chatview:open',
  (event, payload: { url: string; bounds: Rectangle; config?: Partial<ScrapeConfig> }): boolean => {
    const win = winOf(event)
    if (!win) return false
    if (payload.config) chatView.setConfig(payload.config)
    chatView.open(win, payload.url, payload.bounds)
    return true
  }
)
ipcMain.handle('chatview:close', () => chatView.close())
ipcMain.handle('chatview:navigate', (_e, url: string) => chatView.navigate(url))
ipcMain.handle('chatview:reload', () => chatView.reload())
ipcMain.handle('chatview:set-bounds', (_e, bounds: Rectangle) => chatView.setBounds(bounds))
ipcMain.handle('chatview:set-visible', (_e, visible: boolean) => chatView.setVisible(visible))
ipcMain.handle('chatview:set-config', (_e, config: Partial<ScrapeConfig>) => chatView.setConfig(config))
ipcMain.handle('chatview:rescan', () => chatView.rescan())
ipcMain.handle('chatview:pick', (_e, active: boolean) =>
  active ? chatView.startPick() : chatView.stopPick()
)
ipcMain.handle('chatview:devtools', () => chatView.toggleDevTools())

ipcMain.handle(
  'llm:chat',
  async (_e, payload: { config: LlmConfig; messages: LlmMessage[] }) =>
    llmChat(payload.config, payload.messages)
)
ipcMain.handle('llm:health', (_e, baseUrl: string) => llmHealth(baseUrl))
ipcMain.handle('llm:cancel', () => cancelLlm())

registerAppProtocol()

app.whenReady().then(() => {
  installProtocolHandlers()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})
