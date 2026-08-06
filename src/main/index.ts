import { app, shell, BrowserWindow, ipcMain, dialog, protocol, net, screen } from 'electron'
import { join, resolve, sep } from 'node:path'
import { mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { TikTokChatManager, type TikTokEvent } from './tiktok'

let mainWindow: BrowserWindow | null = null
let tiktokManager: TikTokChatManager | null = null

function resourceRoot(): string {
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
      'Content-Type': mime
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

  mainWindow.on('maximize', () => mainWindow?.webContents.send('window:maximized-change', true))
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window:maximized-change', false))

  mainWindow.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

ipcMain.handle('window:minimize', () => mainWindow?.minimize())
ipcMain.handle('window:close', () => mainWindow?.close())
ipcMain.handle('window:is-maximized', () => mainWindow?.isMaximized() ?? false)
ipcMain.handle('window:set-bounds', (_e, width: number, height: number, center = true): boolean => {
  if (!mainWindow) return false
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
  const cur = mainWindow.getBounds()
  const x = center ? Math.round(work.x + (work.width - w) / 2) : cur.x
  const y = center ? Math.round(work.y + (work.height - h) / 2) : cur.y
  mainWindow.setBounds({ x, y, width: w, height: h })
  return true
})
ipcMain.handle('window:toggle-maximize', () => {
  if (!mainWindow) return false
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow.maximize()
  }
  return mainWindow.isMaximized()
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

function forwardTikTokEvent(event: TikTokEvent): void {
  mainWindow?.webContents.send('tiktok:event', event)
}

ipcMain.handle('tiktok:connect', (_e, uniqueId: string): boolean => {
  const username = String(uniqueId ?? '').trim().replace(/^@/, '')
  if (!username) return false
  tiktokManager?.disconnect()
  tiktokManager = new TikTokChatManager(username)
  tiktokManager.on(forwardTikTokEvent)
  tiktokManager.connect()
  return true
})

ipcMain.handle('tiktok:disconnect', (): boolean => {
  tiktokManager?.disconnect()
  tiktokManager = null
  return true
})

function extOf(path: string): string {
  const match = /(\.[a-z0-9]+)$/i.exec(path)
  return match ? match[1] : '.img'
}

registerAppProtocol()

app.whenReady().then(() => {
  installProtocolHandlers()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
