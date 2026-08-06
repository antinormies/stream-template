/**
 * Types shared by the main process, the preloads and the renderer for the live
 * chat pipeline (docked chat browser -> scraper -> LLM -> TTS).
 *
 * Kept free of DOM and Node globals so every tsconfig project can include it.
 */

/** One comment scraped out of the chat page. */
export interface ScrapedComment {
  author: string
  text: string
  ts: number
}

/** How the scraper finds messages inside the chat page. */
export interface ScrapeConfig {
  messageSelector: string
  authorSelector: string
  textSelector: string
  /** Fall back to structural detection when the selectors match nothing. */
  autoDetect: boolean
}

/** Selectors derived by clicking a message in the docked view. */
export interface PickedSelectors {
  messageSelector: string
  authorSelector: string
  textSelector: string
}

export interface ChatViewStatus {
  state: 'closed' | 'loading' | 'ready' | 'error'
  url?: string
  title?: string
  /** Number of nodes currently matching the message selector. */
  matched?: number
  mode?: string
  error?: string
}

/** Rect (CSS px, relative to the window content area) the chat view covers. */
export interface DockBounds {
  x: number
  y: number
  width: number
  height: number
}

/** Selector defaults for Restream's chat page and OBS chat embed. */
export const RESTREAM_SCRAPE_CONFIG: ScrapeConfig = {
  messageSelector: '.message-item',
  authorSelector: '.message-sender',
  textSelector: '.message-text',
  autoDetect: true
}

/** Homegrown TikTok Webcast source settings (persisted by the renderer). */
export interface TikTokLiveSettings {
  username: string
  signApiKey: string
  enabled: boolean
}

/** Connection state of the TikTok Webcast source, mirrored to the renderer. */
export interface TikTokLiveStatus {
  state: 'disabled' | 'connecting' | 'connected' | 'offline' | 'error'
  username?: string
  title?: string
  viewers?: number
  error?: string
}

/**
 * Emotion tags the LLM puts at the start of the spoken reply. Drives the
 * avatar's facial expression and Edge TTS prosody (rate/pitch/volume).
 */
export const EMOTIONS = [
  'happy',
  'excited',
  'sad',
  'angry',
  'surprised',
  'laughing',
  'neutral'
] as const

export type Emotion = (typeof EMOTIONS)[number]
