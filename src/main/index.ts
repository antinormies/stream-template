import { app, shell, BrowserWindow, ipcMain, dialog, protocol, net, screen, safeStorage } from 'electron'
import { join, resolve, sep } from 'node:path'
import { mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { TtsEngine } from './tts'
import { EdgeTts } from './edge-tts'
import { TikTokRelaySource } from './tiktok-relay'
import { llmChat, llmHealth, cancelLlm, type LlmConfig, type LlmMessage } from './llm'
import { discoverXiaScreenBinaries } from './xiascreen-discovery'
import { BroadcastSecretStore, type BroadcastSecretStatus } from './secret-store'
import { StudioProcessManager } from './studio-process'
import { XiaScreenReceiverBridge } from './xiascreen-receiver'
import {
  redactSecrets,
  validateBroadcastUrl,
  type BroadcastState,
  type ExternalAudioSourceId,
  type OverlayLayerId,
  type ListenerAction,
  type PhoneReceiverStatus,
  type StudioCapabilities,
  type StudioMixerConfig,
  type StudioProgramConfig,
  type StudioSceneConfig,
  type StudioStats
} from '../shared/studio-protocol'
import type { ScrapedComment, Emotion } from '../shared/chat'

// Enable GPU/WebGPU acceleration for the HD camera + avatar preview.
// Chromium enables WebGPU + hardware rasterization; the renderer also uses
// WebGPU for the camera cutout compositor and WebGL2 for the Live2D avatar.
// If no GPU adapter is available the renderer falls back safely to Canvas2D.
function configureGpuAcceleration(): void {
  // WebGPU + hardware rasterization for the WebGPU camera compositor,
  // WebGL2 Live2D avatar and HiDPI canvas preview.
  app.commandLine.appendSwitch('enable-features', 'WebGPU,CanvasOopRasterization')
  if (process.platform === 'linux') {
    app.commandLine.appendSwitch('enable-unsafe-webgpu')
  }
  app.commandLine.appendSwitch('ignore-gpu-blocklist')
  app.commandLine.appendSwitch('enable-gpu-rasterization')
  app.commandLine.appendSwitch('enable-zero-copy')
}

configureGpuAcceleration()

let mainWindow: BrowserWindow | null = null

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
    backgroundColor: '#0a0a0a',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  // Camera + segmentation + Live2D + the docked chat page all share one iGPU;
  // under memory pressure the renderer can be killed. Recover automatically
  // instead of leaving a blank window (the chat view is a separate process and
  // survives, so it must be re-attached to the reloaded UI).
  mainWindow.webContents.on('did-start-loading', () => {
    rendererReadyForMedia = false
    studioProcess?.pausePreview()
  })

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[stream] renderer gone: ${details.reason} (${details.exitCode})`)
    rendererReadyForMedia = false
    studioProcess?.pausePreview()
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
    rendererReadyForMedia = false
    studioProcess?.pausePreview()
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

// ---------- live chat: native TikTok LIVE source ----------

const recentComments = new Map<string, number>()
function dedupeComment(comment: ScrapedComment): boolean {
  const key = `${comment.author}|${comment.text}`.toLowerCase()
  const now = Date.now()
  if (recentComments.has(key) && now - (recentComments.get(key) ?? 0) < 1500) return false
  recentComments.set(key, now)
  if (recentComments.size > 512) recentComments.delete(recentComments.keys().next().value as string)
  return true
}

const tikTokSource = new TikTokRelaySource()
tikTokSource.onComment((comment) => {
  if (!dedupeComment(comment)) return
  mainWindow?.webContents.send('chat:comment', comment)
})
tikTokSource.onStatus((status) => {
  mainWindow?.webContents.send('chat:tiktok-status', status)
})

ipcMain.handle(
  'tiktok:configure',
  (_e, settings: { username: string; apiKey: string; enabled: boolean }) => {
    tikTokSource.configure(settings)
  }
)
ipcMain.handle('tiktok:stop', () => tikTokSource.disconnect())

ipcMain.handle(
  'llm:chat',
  async (_e, payload: { config: LlmConfig; messages: LlmMessage[] }) =>
    llmChat(payload.config, payload.messages)
)
ipcMain.handle('llm:health', (_e, baseUrl: string) => llmHealth(baseUrl))
ipcMain.handle('llm:cancel', () => cancelLlm())

// ---------- XiaScreen C++20 Studio Pipeline & Local Receiver ----------

let secretStore: BroadcastSecretStore | null = null
let studioProcess: StudioProcessManager | null = null
let receiverBridge: XiaScreenReceiverBridge | null = null
let rendererReadyForMedia = false
let studioRunning = false
let studioDetail = 'Initializing native studio pipeline…'
let latestStudioStats: StudioStats | null = null
let latestCapabilities: StudioCapabilities | null = null
let latestBroadcastEvent: { state: BroadcastState; message: string } = { state: 'idle', message: '' }
let activeSecretsForRedaction: string[] = []

function safeSendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

function initStudioServices(): void {
  const appRoot = resolve(__dirname, '../..')
  const discovered = discoverXiaScreenBinaries({
    appRoot,
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined
  })

  secretStore = new BroadcastSecretStore(
    join(app.getPath('userData'), 'broadcast-secret.json'),
    safeStorage
  )

  studioProcess = new StudioProcessManager(discovered.studioBin, {
    onCapabilities: (caps) => {
      latestCapabilities = caps
      safeSendToRenderer('studio:capabilities', caps)
    },
    onStats: (stats) => {
      latestStudioStats = stats
      safeSendToRenderer('studio:stats', stats)
    },
    onPreviewFrame: (frame) => {
      if (!rendererReadyForMedia) return
      safeSendToRenderer('studio:preview', {
        seq: frame.seq,
        width: frame.width,
        height: frame.height,
        ptsUs: frame.ptsUs,
        rgba: frame.rgba
      })
    },
    onPhonePreviewFrame: (frame) => {
      if (!rendererReadyForMedia) return
      safeSendToRenderer('studio:phone-preview', {
        seq: frame.seq,
        width: frame.width,
        height: frame.height,
        ptsUs: frame.ptsUs,
        rgba: frame.rgba
      })
    },
    onPhonePreviewClear: () => {
      if (!rendererReadyForMedia) return
      safeSendToRenderer('studio:phone-preview-clear', null)
    },
    onMonitorAudio: (audio) => {
      if (!rendererReadyForMedia) return
      safeSendToRenderer('studio:monitor-audio', {
        seq: audio.seq,
        ptsUs: audio.ptsUs,
        samples: audio.samples
      })
    },
    onLayerAck: (layer, seq) => {
      safeSendToRenderer('studio:layer-ack', { layer, seq })
    },
    onBroadcastEvent: (state, message) => {
      const safeMsg = redactSecrets(message, activeSecretsForRedaction)
      latestBroadcastEvent = { state, message: safeMsg }
      if (state === 'idle' || state === 'error') {
        activeSecretsForRedaction = []
      }
      safeSendToRenderer('studio:broadcast-event', latestBroadcastEvent)
    },
    onRequestPhoneKeyframe: () => {
      receiverBridge?.requestKeyframe()
    },
    onProcessState: (running, detail) => {
      studioRunning = running
      studioDetail = redactSecrets(detail, activeSecretsForRedaction)
      safeSendToRenderer('studio:process-state', { running: studioRunning, detail: studioDetail })
    },
    onStdinDrain: () => {
      receiverBridge?.notifyDrain()
    }
  })

  const httpPort = Number(process.env.XIASCREEN_HTTP_PORT || 8765)
  receiverBridge = new XiaScreenReceiverBridge(
    discovered.receiverBin,
    discovered.studioBin !== null,
    {
      onStatus: (status: PhoneReceiverStatus) => {
        safeSendToRenderer('studio:receiver-status', status)
      },
      canAcceptPhoneEnvelope: () => studioProcess?.canWriteMedia() ?? false,
      onPhoneEnvelope: (envelope) => studioProcess?.sendPhoneEnvelope(envelope) ?? false,
      onPhoneStateChanged: (state, transport) => {
        studioProcess?.sendPhoneState(state, transport)
      }
    },
    Number.isFinite(httpPort) && httpPort > 0 && httpPort <= 65535 ? httpPort : 8765
  )

  if (process.env.XIASCREEN_DISABLE_NATIVE_STUDIO !== '1') {
    studioProcess.start()
  }
  if (process.env.XIASCREEN_DISABLE_AUTO_RECEIVER !== '1') {
    void receiverBridge.start()
  }
}

function shutdownStudioServices(): void {
  activeSecretsForRedaction = []
  secretStore?.clearSession()
  studioProcess?.stop()
  receiverBridge?.stop()
}

ipcMain.handle('studio:get-state', () => {
  // Renderer invokes studio:get-state only AFTER subscribing all onStudio* IPC listeners
  // (on initial boot and after any reload). Mark ready and reattach preview ACK state cleanly.
  rendererReadyForMedia = true
  studioProcess?.reattachPreview()

  const defaultSecret: BroadcastSecretStatus = {
    encryptionAvailable: false,
    hasSavedKey: false,
    hasSessionKey: false,
    savedUrl: ''
  }
  return {
    studioRunning,
    studioDetail,
    studioAvailable: studioProcess?.available ?? false,
    capabilities: latestCapabilities,
    stats: latestStudioStats,
    broadcastEvent: latestBroadcastEvent,
    receiverStatus: receiverBridge?.currentStatus ?? null,
    secretStatus: secretStore?.status() ?? defaultSecret
  }
})

ipcMain.handle('studio:configure-program', (_e, cfg: Partial<StudioProgramConfig>) =>
  studioProcess?.configureProgram(cfg) ?? false
)

ipcMain.handle('studio:set-scene', (_e, scene: StudioSceneConfig) =>
  studioProcess?.setScene(scene) ?? false
)

ipcMain.handle('studio:set-mixer', (_e, mixer: StudioMixerConfig) =>
  studioProcess?.setMixer(mixer) ?? false
)

ipcMain.handle(
  'studio:clear-layer',
  (_e, layer: 'background' | 'camera' | 'avatar' | 'phone') =>
    studioProcess?.clearLayer(layer) ?? false
)

ipcMain.on(
  'studio:send-overlay',
  (
    _e,
    payload: {
      layer: OverlayLayerId
      width: number
      height: number
      rgba: Uint8Array
      isBgra?: boolean
    }
  ) => {
    const accepted =
      studioProcess?.sendOverlayRgba(
        payload.layer,
        payload.width,
        payload.height,
        payload.rgba,
        Boolean(payload.isBgra)
      ) ?? false
    if (!accepted && rendererReadyForMedia) {
      // Inform renderer immediately that this dynamic overlay was skipped due to backpressure
      // so renderer flow-control stays synchronized without timing out.
      safeSendToRenderer('studio:layer-ack', { layer: payload.layer, seq: 0 })
    }
  }
)

ipcMain.on(
  'studio:send-pcm',
  (
    _e,
    payload: {
      source: ExternalAudioSourceId
      channels: 1 | 2
      sampleRate: number
      ptsUs: number
      samples: Float32Array
    }
  ) => {
    studioProcess?.sendExternalPcm(
      payload.source,
      payload.channels,
      payload.sampleRate,
      payload.ptsUs,
      payload.samples
    )
  }
)

ipcMain.on('studio:preview-ack', (_e, seq: number) => {
  studioProcess?.ackPreview(seq)
})

ipcMain.on('studio:phone-preview-ack', (_e, seq: number) => {
  studioProcess?.ackPhonePreview(seq)
})

ipcMain.handle('studio:listener', async (_e, action: ListenerAction) => {
  if (!receiverBridge) return null
  await receiverBridge.listenerAction(action)
  return receiverBridge.currentStatus
})

ipcMain.handle('studio:receiver-restart', async (_e, aoaTarget: string | null) => {
  if (!receiverBridge) return null
  await receiverBridge.restartWithAoa(aoaTarget)
  return receiverBridge.currentStatus
})

ipcMain.handle('studio:list-usb', async () => {
  if (!receiverBridge) return { devices: [], error: 'Receiver not initialized' }
  return receiverBridge.listUsbDevices()
})

ipcMain.handle('studio:pair-status', async () => {
  if (!receiverBridge) {
    return {
      available: false,
      pcName: 'XiaScreen PC',
      shortFingerprint: '',
      certSha256: '',
      host: '',
      port: 0,
      token: '',
      qrSvgDataUri: '',
      expiresInSeconds: 0,
      pending: [],
      paired: [],
      error: 'Local receiver unavailable'
    }
  }
  return receiverBridge.fetchPairingState()
})

ipcMain.handle(
  'studio:pair-action',
  async (
    _e,
    payload: { action: 'new' | 'approve' | 'reject' | 'forget' | 'forget-all'; id?: string }
  ) => {
    if (!receiverBridge) return null
    return receiverBridge.pairAction(payload.action, payload.id)
  }
)

ipcMain.handle('studio:secret-status', () => secretStore?.status() ?? null)

ipcMain.handle(
  'studio:secret-save',
  (_e, payload: { url: string; key: string; remember: boolean }) => {
    if (!secretStore) return { saved: false, error: 'Secret store not initialized' }
    if (!payload.remember) {
      secretStore.setSessionCredentials(payload.url, payload.key)
      return { saved: false, status: secretStore.status() }
    }
    const res = secretStore.saveEncrypted(payload.url, payload.key)
    return { ...res, status: secretStore.status() }
  }
)

ipcMain.handle('studio:secret-forget', () => {
  secretStore?.forgetSaved()
  return secretStore?.status() ?? null
})

ipcMain.handle(
  'studio:broadcast-start',
  (
    _e,
    payload: {
      confirmed: boolean
      url: string
      key: string
      rememberKey: boolean
      allowLoopbackRtmp: boolean
      videoBitrateKbps: number
      audioBitrateKbps: number
    }
  ): { ok: boolean; redactedUrl?: string; error?: string; secretStatus?: BroadcastSecretStatus } => {
    if (!payload.confirmed) {
      return { ok: false, error: 'Explicit Go Live confirmation is required.' }
    }
    if (!studioProcess || !studioProcess.running) {
      return { ok: false, error: 'Native xiascreen-studio pipeline is not running.' }
    }
    if (!secretStore) {
      return { ok: false, error: 'Credential store unavailable.' }
    }

    const resolved = secretStore.resolveForBroadcast(payload.url, payload.key)
    const validation = validateBroadcastUrl(
      resolved.url,
      resolved.key,
      Boolean(payload.allowLoopbackRtmp)
    )
    if (!validation.ok) {
      return { ok: false, error: validation.error }
    }

    if (payload.rememberKey) {
      secretStore.saveEncrypted(resolved.url, resolved.key)
    } else {
      secretStore.setSessionCredentials(resolved.url, resolved.key)
    }

    activeSecretsForRedaction = [resolved.key]
    const sent = studioProcess.startBroadcast({
      url: resolved.url,
      streamKey: resolved.key,
      allowLoopbackRtmp: Boolean(payload.allowLoopbackRtmp),
      videoBitrateKbps: Math.max(800, Math.min(25000, Math.round(payload.videoBitrateKbps || 6000))),
      audioBitrateKbps: Math.max(64, Math.min(320, Math.round(payload.audioBitrateKbps || 160))),
      keyframeIntervalSec: 2
    })
    if (!sent) {
      activeSecretsForRedaction = []
      return { ok: false, error: 'Failed to send broadcast command to native studio helper.' }
    }

    console.info(`[studio] broadcast start requested -> ${validation.redactedUrl}`)
    return {
      ok: true,
      redactedUrl: validation.redactedUrl,
      secretStatus: secretStore.status()
    }
  }
)

ipcMain.handle('studio:broadcast-stop', () => {
  studioProcess?.stopBroadcast()
  activeSecretsForRedaction = []
  // Clear volatile session key once stopped if user did not save persistently.
  if (secretStore && !secretStore.status().hasSavedKey) {
    secretStore.clearSession()
  }
  return { ok: true, secretStatus: secretStore?.status() ?? null }
})

registerAppProtocol()

app.whenReady().then(() => {
  installProtocolHandlers()
  initStudioServices()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  shutdownStudioServices()
})

app.on('window-all-closed', () => {
  shutdownStudioServices()
  app.quit()
})
