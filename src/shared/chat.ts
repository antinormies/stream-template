/**
 * Types shared by the main process, the preloads and the renderer for the live
 * chat pipeline (native TikTok WebSocket -> renderer -> LLM -> TTS).
 *
 * Kept free of DOM and Node globals so every tsconfig project can include it.
 */

/** One live chat comment, emitted by any chat source. */
export interface ScrapedComment {
  author: string
  text: string
  ts: number
}

/** TikTok LIVE source settings (persisted by the renderer). */
export interface TikTokLiveSettings {
  username: string
  /** Tik.Tools relay API key (free tier: https://tik.tools). */
  apiKey: string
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
