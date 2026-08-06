import type { TikTokEvent } from '../../preload'
import type { TikTokUserLite } from '../../preload'

/**
 * TikTok LIVE comment reader UI. The main process owns the TikTok LIVE
 * connection (tiktok-live-connector) and forwards sanitized events over IPC;
 * this module only renders them. Mirrors the chat feed of TikTok-Chat-Reader:
 * comments, member joins, gifts, likes and follows with the user's avatar,
 * username and message, capped to keep the DOM small.
 */

export interface TiktokPanelElements {
  username: HTMLInputElement
  connect: HTMLButtonElement
  disconnect: HTMLButtonElement
  status: HTMLSpanElement
  feed: HTMLDivElement
}

interface Entry {
  element: HTMLElement
  streakId?: string
  temporary?: boolean
  expireAt?: number
}

class TiktokChat {
  private panel: TiktokPanelElements | null = null
  private entries: Entry[] = []
  private streaming = false
  private nextJoinAt = 0

  mount(root: HTMLElement): TiktokPanelElements {
    root.innerHTML = `
      <div class="control">
        <label for="tk-username">TikTok username</label>
        <div class="tk-connect-row">
          <form class="tk-connect-form" autocomplete="off">
            <input id="tk-username" type="text" placeholder="@username" />
            <button id="tk-connect" class="secondary" type="submit">Connect</button>
          </form>
        </div>
        <div class="tk-actions">
          <button id="tk-disconnect" class="secondary" type="button" hidden>Disconnect</button>
        </div>
        <div class="tts-status tk-status">Status: <span id="tk-status">&mdash;</span></div>
      </div>
      <div class="tk-feed" id="tk-feed"></div>
    `
    const panel: TiktokPanelElements = {
      username: root.querySelector<HTMLInputElement>('#tk-username')!,
      connect: root.querySelector<HTMLButtonElement>('#tk-connect')!,
      disconnect: root.querySelector<HTMLButtonElement>('#tk-disconnect')!,
      status: root.querySelector<HTMLSpanElement>('#tk-status')!,
      feed: root.querySelector<HTMLDivElement>('#tk-feed')!
    }
    this.panel = panel
    this.entries = []

    const chat = root.querySelector<HTMLFormElement>('.tk-connect-form')!
    chat.addEventListener('submit', (e) => {
      e.preventDefault()
      void this.connectUser()
    })
    panel.disconnect.addEventListener('click', () => void this.disconnect())

    window.api.onTikTokEvent((ev) => this.onEvent(ev))
    document.getElementById('btn-streaming')?.addEventListener('click', () => {
      this.streaming = document.body.classList.contains('streaming')
    })
    return panel
  }

  private async connectUser(): Promise<void> {
    if (!this.panel) return
    const username = this.panel.username.value.trim()
    if (!username) return
    this.panel.connect.disabled = true
    this.panel.status.textContent = 'connecting\u2026'
    await window.api.tiktokConnect(username)
  }

  private async disconnect(): Promise<void> {
    await window.api.tiktokDisconnect()
    if (this.panel) this.panel.status.textContent = 'disconnected'
  }

  private onEvent(ev: TikTokEvent): void {
    if (!this.panel) return
    switch (ev.kind) {
      case 'connected':
        this.panel.connect.disabled = true
        this.panel.disconnect.hidden = false
        this.panel.status.textContent = `connected \u00b7 room ${ev.roomId}`
        break
      case 'disconnected':
        this.panel.connect.disabled = false
        this.panel.disconnect.hidden = true
        this.panel.status.textContent = ev.reason ? `disconnected: ${ev.reason}` : 'disconnected'
        break
      case 'error':
        this.panel.status.textContent = `error: ${ev.message}`
        break
      case 'chat':
        this.addChat(ev.user, ev.content)
        break
      case 'member':
        this.addMember(ev.user)
        break
      case 'gift':
        this.addGift(ev)
        break
      case 'like':
        this.addChat(ev.user, `\u2764 ${ev.likeCount} likes`)
        break
      case 'social':
        this.addChat(ev.user, ev.action === 'share' ? 'shared the live' : 'followed')
        break
      case 'roomUser':
        this.panel.status.textContent = `viewers: ${ev.viewerCount.toLocaleString()}`
        break
      case 'streamEnd':
        this.panel.status.textContent = 'stream ended'
        break
    }
  }

  // ---- feed rendering ----

  private colorFor(seed: string): string {
    let hash = 0
    for (let i = 0; i < seed.length; i++) hash = (hash << 5) - hash + seed.charCodeAt(i)
    const hue = Math.abs(hash) % 360
    return `hsl(${hue}, 65%, 70%)`
  }

  private avatarHtml(user: TikTokUserLite): string {
    if (user.profilePictureUrl) {
      return `<img class="tk-avatar" src="${escapeAttr(user.profilePictureUrl)}" alt="" />`
    }
    return `<span class="tk-avatar tk-avatar-fallback" style="background:${this.colorFor(user.uniqueId)}">${escapeHtml(
      (user.nickname[0] ?? '?').toUpperCase()
    )}</span>`
  }

  private addChat(user: TikTokUserLite, text: string): void {
    const line = document.createElement('div')
    line.className = 'tk-line'
    line.innerHTML = `${this.avatarHtml(user)}<span class="tk-msg"><b class="tk-user">${escapeHtml(
      user.uniqueId
    )}</b> \u00b7 <span class="tk-text">${escapeHtml(text)}</span></span>`
    this.push(line)
  }

  private addMember(user: TikTokUserLite): void {
    // Throttle joins so a raid can't flood the screen, like TikTok-Chat-Reader.
    const now = Date.now()
    if (now < this.nextJoinAt) return
    this.nextJoinAt = now + 1200
    const line = document.createElement('div')
    line.className = 'tk-line tk-line-dim'
    line.innerHTML = `${this.avatarHtml(user)}<span class="tk-msg"><b>${escapeHtml(
      user.uniqueId
    )}</b> <span class="tk-meta">joined</span></span>`
    this.push(line, { temporary: true, expireAt: now + 4000 })
  }

  private addGift(ev: Extract<TikTokEvent, { kind: 'gift' }>): void {
    // Streaks update an existing line instead of appending a new one.
    const streakId = ev.user.uniqueId + '_' + (ev.giftId ?? '')
    const existing = this.entries.find((e) => e.streakId === streakId && !e.temporary)
    if (existing) {
      const giftSpan = existing.element.querySelector('.tk-gift')
      if (giftSpan) {
        giftSpan.textContent = this.giftText(ev)
        giftSpan.classList.toggle('tk-gift-final', ev.repeatEnd)
      }
      return
    }
    const line = document.createElement('div')
    line.className = 'tk-line'
    line.innerHTML = `${this.avatarHtml(ev.user)}<span class="tk-msg"><b>${escapeHtml(
      ev.user.uniqueId
    )}</b> \u00b7 <span class="tk-gift ${ev.repeatEnd ? 'tk-gift-final' : ''}">${escapeHtml(this.giftText(ev))}</span></span>`
    this.push(line, { streakId: ev.repeatEnd ? undefined : streakId })
  }

  private giftText(ev: Extract<TikTokEvent, { kind: 'gift' }>): string {
    const name = ev.giftName || 'gift'
    const diamonds = ev.diamondCount > 0 ? ` \u00b7 \u2661${(ev.diamondCount * ev.repeatCount).toLocaleString()}` : ''
    return `${name} x${ev.repeatCount.toLocaleString()}${diamonds}`
  }

  private push(line: HTMLElement, opts: { streakId?: string; temporary?: boolean; expireAt?: number } = {}): void {
    if (!this.panel) return
    this.panel.feed.appendChild(line)
    this.entries.push({ element: line, streakId: opts.streakId, temporary: opts.temporary, expireAt: opts.expireAt })
    this.prune()

    if (this.streaming) {
      this.panel.feed.scrollTop = this.panel.feed.scrollHeight
    }
  }

  private prune(): void {
    if (this.entries.length <= 500) {
      const now = Date.now()
      const expired = this.entries.filter((e) => e.temporary && e.expireAt !== undefined && e.expireAt < now)
      for (const e of expired) {
        e.element.remove()
        this.entries.splice(this.entries.indexOf(e), 1)
      }
      return
    }
    const removed = this.entries.splice(0, 200)
    for (const e of removed) e.element.remove()
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function escapeAttr(value: string): string {
  return value.replace(/["\\]/g, (c) => (c === '"' ? '&quot;' : '&#92;'))
}

export const tiktokChat = new TiktokChat()