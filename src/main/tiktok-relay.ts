import { WebSocket } from 'ws'
import type { ScrapedComment, TikTokLiveStatus } from '../shared/chat'

/**
 * TikTok LIVE chat source backed by the Tik.Tools managed relay
 * (https://tik.tools). Replaces the old `tiktok-live-connector` + Euler Stream
 * path: the relay signs and proxies TikTok's Webcast stream server-side, so no
 * signature engine runs on this machine, TikTok never sees this host's IP, and
 * nothing breaks when TikTok re-tunes its anti-bot — the relay absorbs the
 * churn.
 *
 * Connection: `wss://api.tik.tools?uniqueId=<user>&apiKey=<key>`. Messages are
 * JSON envelopes `{ event, data }`; a chat comment is
 * `{ event: 'chat', data: { type: 'chat', user: { nickname, uniqueId }, comment } }`.
 * The relay closes the socket with specific codes (see `classifyClose`), most
 * notably 4404 when the streamer is offline.
 *
 * Lifecycle mirrors the old source: `configure()` is the only entry point, a
 * generation counter guards against stale sockets, and retries are scheduled
 * per close-code class (offline -> slow poll, auth errors -> slow retry,
 * transient session drops -> fast retry). Free-tier sessions are short-lived
 * (Sandbox ~5 min), so reconnects on close are expected, not exceptional.
 */

const RECONNECT_OFFLINE_MS = 30_000
const RECONNECT_ERROR_MS = 10_000
const RECONNECT_AUTH_MS = 60_000
const CONNECT_TIMEOUT_MS = 15_000

const WS_BASE = 'wss://api.tik.tools'

/** Relayed WebSocket close codes (from the Tik.Tools docs). */
const CLOSE = {
  STREAM_END: 4005,
  NO_MESSAGES_TIMEOUT: 4006,
  INVALID_OPTIONS: 4400,
  INVALID_AUTH: 4401,
  NO_PERMISSION: 4403,
  NOT_LIVE: 4404,
  TOO_MANY_CONNECTIONS: 4429,
  TIKTOK_CLOSED: 4500,
  MAX_LIFETIME: 4555
} as const

/** One relayed message; every chat payload carries these fields. */
interface RelayEnvelope {
  event?: string
  data?: {
    type?: string
    user?: { nickname?: string; uniqueId?: string; id?: string }
    comment?: string
    viewerCount?: number
  }
}

type CommentListener = (comment: ScrapedComment) => void
type StatusListener = (status: TikTokLiveStatus) => void

export class TikTokRelaySource {
  private ws: WebSocket | null = null
  private username = ''
  private apiKey = ''
  private enabled = false
  private connecting = false
  private connectTimer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private generation = 0
  private lastViewerCount: number | undefined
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
  configure(settings: { username: string; apiKey: string; enabled: boolean }): void {
    const nextUser = settings.username.trim().replace(/^@/, '').trim()
    const nextKey = settings.apiKey.trim()
    const changed = nextUser !== this.username || nextKey !== this.apiKey

    this.username = nextUser
    this.apiKey = nextKey
    this.enabled = settings.enabled && nextUser.length > 0 && nextKey.length > 0

    // Identity changed mid-flight: drop the old socket so the new one can bind.
    if (changed && this.ws) this.teardown()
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
    if (this.ws?.readyState === WebSocket.OPEN) return
    void this.connect()
  }

  private async connect(): Promise<void> {
    if (this.connecting || !this.enabled) return
    this.connecting = true
    this.clearRetry()
    this.emitStatus({ state: 'connecting', username: this.username })

    const gen = this.generation
    const url = `${WS_BASE}?uniqueId=${encodeURIComponent(this.username)}&apiKey=${encodeURIComponent(this.apiKey)}`
    const ws = new WebSocket(url)
    this.ws = ws

    const stale = (): boolean => this.ws !== ws || this.generation !== gen
    let closed = false
    const closeOnce = (): void => {
      closed = true
      if (this.connectTimer) {
        clearTimeout(this.connectTimer)
        this.connectTimer = null
      }
    }

    this.connectTimer = setTimeout(() => {
      if (stale() || closed) return
      ws.terminate()
    }, CONNECT_TIMEOUT_MS)

    ws.on('open', () => {
      if (stale()) return
      if (this.connectTimer) {
        clearTimeout(this.connectTimer)
        this.connectTimer = null
      }
      this.emitStatus({
        state: 'connected',
        username: this.username,
        viewers: this.lastViewerCount
      })
    })

    ws.on('message', (data) => {
      if (stale()) return
      this.handleMessage(data)
    })

    ws.on('close', (code, reason) => {
      closeOnce()
      if (stale()) return
      const kind = classifyClose(code)
      const reasonText = reason?.toString() ?? ''
      this.emitStatus({
        state: kind === 'offline' ? 'offline' : 'error',
        username: this.username,
        error: kind === 'offline' ? 'not live (stream ended?)' : relayCloseMessage(code, reasonText)
      })
      this.scheduleRetry(msForClose(kind))
    })

    ws.on('error', (err) => {
      if (stale()) return
      // `close` always follows `error`; the close handler owns status + retry.
      void err
    })
  }

  private handleMessage(raw: unknown): void {
    const buf = Array.isArray(raw)
      ? Buffer.concat(raw.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))))
      : Buffer.isBuffer(raw)
        ? raw
        : Buffer.from(raw as ArrayBuffer)
    let envelope: RelayEnvelope
    try {
      envelope = JSON.parse(buf.toString('utf8')) as RelayEnvelope
    } catch {
      return
    }
    const data = envelope.data
    if (data && typeof data.viewerCount === 'number') {
      this.lastViewerCount = data.viewerCount
    }
    const isChat = envelope.event === 'chat' || data?.type === 'chat'
    if (!isChat) return
    const text = (data?.comment ?? '').trim()
    if (!text) return
    const author = data?.user?.nickname || data?.user?.uniqueId || data?.user?.id || 'anon'
    const comment: ScrapedComment = { author, text, ts: Date.now() }
    for (const listener of this.commentListeners) listener(comment)
  }

  private teardown(): void {
    const ws = this.ws
    this.ws = null
    this.connecting = false
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      ws.removeAllListeners()
      ws.terminate()
    }
  }

  private scheduleRetry(delayMs: number): void {
    if (!this.enabled) return
    this.clearRetry()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connecting = false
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

type CloseKind = 'offline' | 'auth' | 'transient'

function classifyClose(code: number): CloseKind {
  if (code === CLOSE.NOT_LIVE || code === CLOSE.STREAM_END) return 'offline'
  if (code === CLOSE.INVALID_OPTIONS || code === CLOSE.INVALID_AUTH || code === CLOSE.NO_PERMISSION) {
    return 'auth'
  }
  return 'transient'
}

function msForClose(kind: CloseKind): number {
  if (kind === 'offline') return RECONNECT_OFFLINE_MS
  if (kind === 'auth') return RECONNECT_AUTH_MS
  return RECONNECT_ERROR_MS
}

function relayCloseMessage(code: number, reason: string): string {
  const known: Record<number, string> = {
    [CLOSE.NO_MESSAGES_TIMEOUT]: 'no messages for 60s',
    [CLOSE.TOO_MANY_CONNECTIONS]: 'too many concurrent connections',
    [CLOSE.TIKTOK_CLOSED]: 'TikTok closed the upstream stream',
    [CLOSE.MAX_LIFETIME]: 'relay session max lifetime reached',
    1000: 'relay session ended'
  }
  return known[code] ?? (reason || `relay closed (code ${code})`)
}
