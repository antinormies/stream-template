import { ControlEvent, TikTokLiveConnection, WebcastEvent } from 'tiktok-live-connector'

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

type Listener = (event: TikTokEvent) => void

function userLite(user: { uniqueId?: string; nickname?: string; avatarThumb?: { urlList?: string[] } } | undefined): TikTokUserLite {
  return {
    uniqueId: user?.uniqueId ?? 'unknown',
    nickname: user?.nickname ?? user?.uniqueId ?? 'unknown',
    profilePictureUrl: user?.avatarThumb?.urlList?.[0]
  }
}

/**
 * Wraps a single TikTok LIVE connection and forwards sanitized events to the
 * renderer. Mirrors the reconnect/backoff behaviour of TikTok-Chat-Reader's
 * connectionWrapper.
 */
export class TikTokChatManager {
  private connection: TikTokLiveConnection | null = null
  private listeners = new Set<Listener>()
  private clientDisconnected = false
  private reconnectEnabled = true
  private reconnectCount = 0
  private reconnectWaitMs = 1000
  private readonly maxReconnectAttempts = 5
  private readonly uniqueId: string

  constructor(uniqueId: string) {
    this.uniqueId = uniqueId
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: TikTokEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  connect(): void {
    if (this.connection) return
    this.clientDisconnected = false
    this.reconnectEnabled = true

    this.connection = new TikTokLiveConnection(this.uniqueId, {
      enableExtendedGiftInfo: true
    })

    this.connection.on(ControlEvent.CONNECTED, (state) => {
      this.reconnectCount = 0
      this.reconnectWaitMs = 1000
      this.emit({ kind: 'connected', roomId: String(state.roomId), uniqueId: this.uniqueId })
    })

    this.connection.on(ControlEvent.DISCONNECTED, ({ reason }) => {
      this.emit({ kind: 'disconnected', reason })
      this.scheduleReconnect()
    })

    this.connection.on(ControlEvent.ERROR, (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      this.emit({ kind: 'error', message })
      this.scheduleReconnect()
    })

    this.connection.on(WebcastEvent.STREAM_END, () => {
      this.emit({ kind: 'streamEnd' })
      this.reconnectEnabled = false
    })

    this.connection.on(WebcastEvent.CHAT, (data: { user?: any; content?: string }) => {
      this.emit({
        kind: 'chat',
        user: userLite(data.user),
        content: data.content ?? ''
      })
    })

    this.connection.on(WebcastEvent.MEMBER, (data: { user?: any; memberCount?: number }) => {
      this.emit({ kind: 'member', user: userLite(data.user), memberCount: data.memberCount })
    })

    this.connection.on(WebcastEvent.GIFT, (data: any) => {
      this.emit({
        kind: 'gift',
        user: userLite(data.user),
        giftName: data.gift?.name ?? data.extendedGiftInfo?.name,
        giftId: String(data.giftId ?? ''),
        repeatCount: data.repeatCount ?? 0,
        repeatEnd: Boolean(data.repeatEnd),
        diamondCount: data.gift?.diamondCount ?? data.extendedGiftInfo?.diamonds ?? 0,
        describe: data.gift?.describe ?? data.extendedGiftInfo?.description
      })
    })

    this.connection.on(WebcastEvent.LIKE, (data: { user?: any; likeCount?: number; totalLikeCount?: number }) => {
      this.emit({
        kind: 'like',
        user: userLite(data.user),
        likeCount: data.likeCount ?? 0,
        totalLikeCount: data.totalLikeCount ?? 0
      })
    })

    this.connection.on(WebcastEvent.SOCIAL, (data: { user?: any; action?: string }) => {
      this.emit({ kind: 'social', user: userLite(data.user), action: data.action ?? 'follow' })
    })

    this.connection.on(WebcastEvent.ROOM_USER, (data: any) => {
      const viewerCount = Number(data.viewerCount ?? data.totalUser ?? 0)
      this.emit({ kind: 'roomUser', viewerCount })
    })

    this.connection
      .connect()
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        this.emit({ kind: 'error', message })
        if (!this.clientDisconnected) {
          this.emit({ kind: 'disconnected', reason: message })
          this.scheduleReconnect()
        }
      })
  }

  private scheduleReconnect(): void {
    if (!this.reconnectEnabled || this.clientDisconnected || !this.connection) return
    if (this.reconnectCount >= this.maxReconnectAttempts) {
      this.emit({ kind: 'disconnected', reason: 'Connection lost. Max reconnect attempts exceeded.' })
      return
    }
    setTimeout(() => {
      if (!this.reconnectEnabled || this.clientDisconnected || !this.connection) return
      if (this.reconnectCount >= this.maxReconnectAttempts) return
      this.reconnectCount += 1
      this.reconnectWaitMs *= 2
      void this.connection?.connect()
    }, this.reconnectWaitMs)
  }

  disconnect(): void {
    this.clientDisconnected = true
    this.reconnectEnabled = false
    const conn = this.connection
    this.connection = null
    void conn?.disconnect()
  }
}
