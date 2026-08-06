import { BrowserWindow, WebContentsView, ipcMain, shell, type Rectangle } from 'electron'
import { join } from 'node:path'
import type { ChatViewStatus, PickedSelectors, ScrapeConfig, ScrapedComment } from '../shared/chat'

/**
 * Docked chat browser. Hosts the Restream chat page inside the app in a
 * `WebContentsView` layered over the main window, positioned to cover the
 * renderer's `#chat-dock` element (the renderer reports its rect on every
 * resize — a WebContentsView is a native child view, so it cannot be laid out
 * by CSS).
 *
 * The view uses a persistent session partition so the Restream login survives
 * restarts, and a de-Electron'd user agent because several identity providers
 * refuse to sign in from a UA that advertises Electron.
 *
 * Comments are scraped in the view's isolated world by `preload/chatview.ts`
 * and arrive here over `chatview:message`; this class only validates the
 * sender and re-emits them to the app renderer.
 */

export type { ChatViewStatus, PickedSelectors }

type CommentListener = (comment: ScrapedComment) => void
type StatusListener = (status: ChatViewStatus) => void
type PickListener = (picked: PickedSelectors) => void

export const CHAT_PARTITION = 'persist:chatview'

/** Electron's default UA minus the tokens that trip up login flows. */
function browserUserAgent(defaultUa: string): string {
  return defaultUa
    .replace(/\sElectron\/[\d.]+/i, '')
    .replace(/\s[^\s/]*stream-template\/[\d.]+/i, '')
    .trim()
}

export class ChatViewHost {
  private view: WebContentsView | null = null
  private window: BrowserWindow | null = null
  private bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 }
  private config: Partial<ScrapeConfig> = {}
  private popups = new Set<BrowserWindow>()
  private readonly commentListeners = new Set<CommentListener>()
  private readonly statusListeners = new Set<StatusListener>()
  private readonly pickListeners = new Set<PickListener>()

  constructor() {
    ipcMain.on('chatview:message', (event, comment: ScrapedComment) => {
      if (!this.isOwn(event.sender.id)) return
      for (const listener of this.commentListeners) listener(comment)
    })
    ipcMain.on(
      'chatview:scrape-status',
      (event, info: { url: string; matched: number; mode: string }) => {
        if (!this.isOwn(event.sender.id)) return
        this.emitStatus({
          state: 'ready',
          url: info.url,
          title: this.view?.webContents.getTitle(),
          matched: info.matched,
          mode: info.mode
        })
      }
    )
    ipcMain.on('chatview:picked', (event, picked: PickedSelectors) => {
      if (!this.isOwn(event.sender.id)) return
      for (const listener of this.pickListeners) listener(picked)
    })
  }

  private isOwn(senderId: number): boolean {
    return this.view !== null && !this.view.webContents.isDestroyed()
      ? this.view.webContents.id === senderId
      : false
  }

  onComment(listener: CommentListener): () => void {
    this.commentListeners.add(listener)
    return () => this.commentListeners.delete(listener)
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  onPicked(listener: PickListener): () => void {
    this.pickListeners.add(listener)
    return () => this.pickListeners.delete(listener)
  }

  private emitStatus(status: ChatViewStatus): void {
    for (const listener of this.statusListeners) listener(status)
  }

  isOpen(): boolean {
    return this.view !== null
  }

  open(window: BrowserWindow, url: string, bounds: Rectangle): void {
    if (this.view) {
      this.window = window
      this.setBounds(bounds)
      this.navigate(url)
      return
    }

    const view = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, '../preload/chatview.mjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        partition: CHAT_PARTITION,
        backgroundThrottling: false
      }
    })
    this.view = view
    this.window = window

    const wc = view.webContents
    wc.setUserAgent(browserUserAgent(wc.getUserAgent()))
    view.setBackgroundColor('#0b0e14')

    wc.on('did-finish-load', () => {
      this.pushConfig()
      this.emitStatus({ state: 'ready', url: wc.getURL(), title: wc.getTitle() })
    })
    wc.on('did-start-loading', () =>
      this.emitStatus({ state: 'loading', url: wc.getURL(), title: wc.getTitle() })
    )
    wc.on('did-fail-load', (_e, code, description, validatedURL) => {
      // -3 is ERR_ABORTED, fired for ordinary in-page navigations.
      if (code === -3) return
      this.emitStatus({ state: 'error', url: validatedURL, error: `${description} (${code})` })
    })
    wc.on('render-process-gone', (_e, details) =>
      this.emitStatus({ state: 'error', error: `chat view crashed (${details.reason})` })
    )

    // OAuth/login popups must stay inside the app so they share the persistent
    // session; anything else (help links, platform pages) opens in the OS
    // browser.
    wc.setWindowOpenHandler(({ url: target, features }) => {
      if (/^https?:/i.test(target) && /login|oauth|auth|signin|sign-in/i.test(target + features)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: { partition: CHAT_PARTITION, contextIsolation: true, sandbox: true }
          }
        }
      }
      void shell.openExternal(target)
      return { action: 'deny' }
    })
    wc.on('did-create-window', (child) => {
      child.webContents.setUserAgent(browserUserAgent(child.webContents.getUserAgent()))
      this.popups.add(child)
      child.on('closed', () => this.popups.delete(child))
    })

    window.contentView.addChildView(view)
    this.setBounds(bounds)
    this.navigate(url)
  }

  navigate(url: string): void {
    if (!this.view) return
    const target = /^https?:\/\//i.test(url) ? url : `https://${url}`
    this.emitStatus({ state: 'loading', url: target })
    void this.view.webContents.loadURL(target).catch((err: unknown) => {
      this.emitStatus({
        state: 'error',
        url: target,
        error: err instanceof Error ? err.message : String(err)
      })
    })
  }

  reload(): void {
    this.view?.webContents.reload()
  }

  setBounds(bounds: Rectangle): void {
    this.bounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height))
    }
    this.view?.setBounds(this.bounds)
  }

  setVisible(visible: boolean): void {
    if (!this.view) return
    this.view.setVisible(visible)
  }

  /** Pushes scraper selectors into the view (and stores them for reloads). */
  setConfig(config: Partial<ScrapeConfig>): void {
    this.config = { ...this.config, ...config }
    this.pushConfig()
  }

  private pushConfig(): void {
    if (!this.view || this.view.webContents.isDestroyed()) return
    if (Object.keys(this.config).length === 0) return
    this.view.webContents.send('chatview:config', this.config)
  }

  rescan(): void {
    this.view?.webContents.send('chatview:rescan')
  }

  startPick(): void {
    this.view?.webContents.send('chatview:pick-start')
  }

  stopPick(): void {
    this.view?.webContents.send('chatview:pick-stop')
  }

  toggleDevTools(): void {
    const wc = this.view?.webContents
    if (!wc) return
    if (wc.isDevToolsOpened()) wc.closeDevTools()
    else wc.openDevTools({ mode: 'detach' })
  }

  close(): void {
    for (const popup of this.popups) popup.close()
    this.popups.clear()
    if (this.view) {
      this.window?.contentView.removeChildView(this.view)
      this.view.webContents.close()
      this.view = null
    }
    this.window = null
    this.emitStatus({ state: 'closed' })
  }
}
