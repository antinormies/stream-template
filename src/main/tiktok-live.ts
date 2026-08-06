import {
  ControlEvent,
  TikTokLiveConnection,
  UserOfflineError,
  WebcastEvent
} from 'tiktok-live-connector'
import type { WebcastChatMessage } from 'tiktok-live-connector'
import type { ScrapedComment, TikTokLiveStatus } from '../shared/chat'

/**
 * Native TikTok LIVE chat source. Connects straight to TikTok's Webcast
 * WebSocket (via `tiktok-live-connector`) instead of scraping a docked chat
 * page, and converts each ``WebcastChatMessage`` into a ``ScrapedComment`` for
 * the existing renderer pipeline (LLM -> TTS).
 *
 * Reverse-engineered protocol: the connection is signed through the free Euler
 * Stream sign server, so a `signApiKey` is required. The streamer only needs to
 * be publicly live; we never read credentials. This is genuinely best-effort —
 * if TikTok changes the Webcast handshake the source degrades to a clear error
 * while the DOM-scraped Restream path keeps working untouched.
 *
 * Lifecycle: `configure()` is the only entry point — pass the persisted
 * username/key/enabled. It connects when enabled, polls again while the
 * streamer is offline (OBS-style "not live" is an error, not silence), and
 * re-arms itself when the stream ends. A generation counter guards against
 * stale connections outliving a reconnect/teardown.
 */

const RECONNECT_OFFLINE_MS = 30_000
const RECONNECT_ERROR_MS = 10_000

type CommentListener = (comment: ScrapedComment) => void
type StatusListener = (status: TikTokLiveStatus) => void

export class TikTokLiveSource {
  private conn: TikTokLiveConnection | null = null
  private username = ''
  private signApiKey = ''
  private enabled = false
  private connecting = false
  private retryTimer: NodeJS.Timeout | null = null
  private generation = 0
  private readonly commentListeners = new Set<CommentListener>()
  private readonly statusListeners = new Set<StatusListener>()

  onComment(listener: CommentListener): () => void {
    this.commentListeners.add(listener)
    return () => this.commentListeners.delete(listener)
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  /** Push fresh settings; connect (or tear down / reconnect) accordingly. */
  configure(settings: { username: string; signApiKey: string; enabled: boolean }): void {
    const nextUser = settings.username.trim().replace(/^@/, '').trim()
    const nextKey = settings.signApiKey.trim()
    const changed = nextUser !== this.username || nextKey !== this.signApiKey

    this.username = nextUser
    this.signApiKey = nextKey
    this.enabled = settings.enabled && nextUser.length > 0 && nextKey.length > 0

    // Identity changed mid-flight: drop the old socket so the new one can bind.
    if (changed && this.conn) this.teardown()
    this.sync()
  }

  /** Force-stop and forget the connection. */
  disconnect(): void {
    this.generation += 1
    this.clearRetry()
    this.enabled = false
    this.teardown()
    this.emitStatus({ state: 'disabled' })
  }

  private sync(): void {
    if (!this.enabled) {
      this.teardown()
      this.emitStatus({ state: 'disabled' })
      return
    }
    if (this.conn?.isConnected) return
    void this.connect()
  }

  private async connect(): Promise<void> {
    if (this.connecting || !this.enabled) return
    this.connecting = true
    this.clearRetry()
    this.emitStatus({ state: 'connecting', username: this.username })

    const gen = this.generation
    const conn = new TikTokLiveConnection(this.username, { signApiKey: this.signApiKey })
    this.conn = conn

    const stale = (): boolean => this.conn !== conn || this.generation !== gen

    conn.on(WebcastEvent.CHAT, (msg: WebcastChatMessage) => {
      if (stale()) return
      this.emitComment(msg)
    })
    conn.on(ControlEvent.CONNECTED, () => {
      if (stale()) return
      const room = conn.roomInfo as { title?: string; userCount?: number } | null
      this.emitStatus({
        state: 'connected',
        username: this.username,
        title: room?.title,
        viewers: room?.userCount
      })
    })
    conn.on(WebcastEvent.STREAM_END, () => {
      if (stale()) return
      this.emitStatus({ state: 'offline', username: this.username, error: 'stream ended' })
      this.scheduleRetry(RECONNECT_OFFLINE_MS)
    })
    conn.on(ControlEvent.DISCONNECTED, () => {
      if (stale()) return
      this.emitStatus({ state: 'offline', username: this.username })
      this.scheduleRetry(RECONNECT_OFFLINE_MS)
    })
    conn.on(ControlEvent.ERROR, (err: unknown) => {
      if (stale()) return
      this.emitStatus({
        state: 'error',
        username: this.username,
        error: err instanceof Error ? err.message : String(err)
      })
      this.scheduleRetry(RECONNECT_ERROR_MS)
    })

    try {
      await conn.connect()
    } catch (err) {
      if (stale()) return
      const offline = err instanceof UserOfflineError
      this.emitStatus({
        state: offline ? 'offline' : 'error',
        username: this.username,
        error: err instanceof Error ? err.message : String(err)
      })
      this.scheduleRetry(offline ? RECONNECT_OFFLINE_MS : RECONNECT_ERROR_MS)
    } finally {
      this.connecting = false
    }
  }

  private emitComment(msg: WebcastChatMessage): void {
    const author = msg.user?.nickname || msg.user?.displayId || 'anon'
    const text = msg.content ?? ''
    if (!text) return
    const ts = msg.common ? Number(msg.common.createTime) || Date.now() : Date.now()
    const comment: ScrapedComment = { author, text, ts }
    for (const listener of this.commentListeners) listener(comment)
  }

  private teardown(): void {
    const conn = this.conn
    this.conn = null
    if (conn) void conn.disconnect().catch(() => undefined)
  }

  private scheduleRetry(delayMs: number): void {
    if (!this.enabled) return
    this.clearRetry()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.connect()
    }, delayMs)
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private emitStatus(status: TikTokLiveStatus): void {
    for (const listener of this.statusListeners) listener(status)
  }
}