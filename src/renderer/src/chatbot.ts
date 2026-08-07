import type { Emotion, ScrapedComment } from '@shared/chat'

/**
 * Auto-reply pipeline: scraped chat comment -> local llama.cpp (gemma) -> TTS.
 *
 * Runs in the renderer because the last stage (speech playback + Live2D
 * lip-sync) lives here and every stage must be serialized: one comment is
 * answered and fully spoken before the next is dequeued, otherwise replies
 * would talk over each other. The LLM call itself is an IPC round-trip to the
 * main process (src/main/llm.ts).
 *
 * Live chat is bursty, so the queue is deliberately lossy: it keeps the newest
 * comments and drops the backlog rather than falling minutes behind the stream.
 */

export interface LlmSettings {
  baseUrl: string
  model: string
  temperature: number
  maxTokens: number
}

export interface ChatbotSettings {
  enabled: boolean
  persona: string
  /** Hard cap on the spoken reply; long answers stall the TTS queue. */
  maxReplyChars: number
  /** Minimum seconds between two replies to the same viewer. */
  cooldownSec: number
  /** Comments waiting at once; older ones are dropped when exceeded. */
  queueMax: number
  /**
   * Comments older than this are dropped instead of answered. Speech synthesis
   * costs tens of seconds per reply, so without this the bot would answer
   * comments that scrolled off the stream minutes ago.
   */
  maxAgeSec: number
  minChars: number
  /** Comment/reply pairs kept as LLM context. */
  historyTurns: number
  /** Lowercase usernames that never get a reply (yourself, bots). */
  ignore: string[]
  llm: LlmSettings
}

export type ChatbotEvent =
  | { kind: 'comment'; comment: ScrapedComment }
  | { kind: 'skipped'; comment: ScrapedComment; reason: string }
  | { kind: 'thinking'; comment: ScrapedComment }
  | {
      kind: 'reply'
      comment: ScrapedComment
      /** Text shown in the chat feed. */
      reply: string
      /** Text fed to TTS (starts with `[emotion]` as produced by the model). */
      tts: string
      emotion: Emotion
      ms: number
    }
  | {
      kind: 'speaking'
      comment: ScrapedComment
      reply: string
      tts: string
      emotion: Emotion
    }
  | { kind: 'done'; comment: ScrapedComment }
  | { kind: 'error'; message: string; comment?: ScrapedComment }
  | { kind: 'queue'; size: number }

/**
 * The LLM produces two versions of each answer: `reply` (what the stream shows)
 * and `tts` (what gets spoken), and `tts` starts with an `[emotion]` tag so the
 * avatar and TTS can act it out. gemma 4 needs the format spelled out.
 */
export const SPEECH_GUARDRAILS = [
  'Selalu jawab dalam Bahasa Indonesia yang santai dan ramah.',
  'Jawab dalam format JSON dengan dua kolom: "reply" untuk teks yang ditampilkan di layar, dan "tts" untuk teks yang dibacakan mesin suara.',
  '"tts" diawali tag emosi dalam kurung siku: [happy], [excited], [sad], [angry], [surprised], [laughing], atau [neutral]. Pilih yang paling cocok dengan nada komentarnya.',
  'Isi "reply" dan "tts" maksimal dua kalimat pendek, tanpa emoji, tanda bintang, markdown, tautan, atau tulisan dalam kurung.',
  'Tulis angka dan singkatan dalam bentuk kata karena "tts" akan dibacakan mesin suara.',
  'Sebut nama penonton sesekali, jangan setiap kalimat.',
  'Contoh: {"reply": "Terima kasih Rina!", "tts": "[happy] Terima kasih Rina, kamu membuatku senang!"}'
].join(' ')

export const DEFAULT_PERSONA =
  'Kamu adalah host siaran langsung yang ceria dan sopan. ' +
  'Kamu menjawab komentar dan sapaan penonton secara singkat, hangat, dan natural.'

export const DEFAULT_SETTINGS: ChatbotSettings = {
  enabled: false,
  persona: DEFAULT_PERSONA,
  maxReplyChars: 140,
  cooldownSec: 20,
  // Speech synthesis dominates the pipeline (tens of seconds per reply), so the
  // queue is intentionally shallow: answering the newest comments beats working
  // through a backlog the stream has already moved past.
  queueMax: 2,
  maxAgeSec: 90,
  minChars: 2,
  historyTurns: 4,
  ignore: [],
  llm: {
    baseUrl: 'http://127.0.0.1:8080',
    model: 'gemma-4-E4B-it-Q4_K_M',
    temperature: 0.7,
    maxTokens: 160
  }
}

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{20E3}]/gu
const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+/gi
const EMOTION_RE = /\[(happy|excited|sad|angry|surprised|laughing|neutral)\]/i

/** Strips everything the F5 TTS front-end cannot pronounce and trims length. */
export function sanitizeForSpeech(input: string, maxChars: number): string {
  let text = input
    .replace(EMOJI, ' ')
    .replace(URL_RE, ' ')
    .replace(/[*_`#>|~\[\]{}<>^]/g, ' ')
    .replace(/["“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (text.length <= maxChars) return text
  // Prefer cutting on a sentence end, else on a word boundary.
  const window = text.slice(0, maxChars)
  const sentenceEnd = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '))
  if (sentenceEnd > maxChars * 0.5) return window.slice(0, sentenceEnd + 1).trim()
  const wordEnd = window.lastIndexOf(' ')
  text = (wordEnd > maxChars * 0.5 ? window.slice(0, wordEnd) : window).trim()
  return text.endsWith('.') ? text : `${text}.`
}

/** Extracts the leading `[emotion]` tag, defaulting to neutral. */
function extractEmotion(input: string): Emotion {
  const m = EMOTION_RE.exec(input)
  return m ? (m[1].toLowerCase() as Emotion) : 'neutral'
}

export interface BotReply {
  reply: string
  tts: string
  emotion: Emotion
}

/**
 * Splits the model's JSON answer into the on-screen reply and the spoken text
 * (with its `[emotion]` tag). Falls back to using the whole answer for both
 * when the model does not produce valid JSON.
 */
export function parseBotReply(raw: string, maxChars: number): BotReply {
  const text = raw.trim()
  let reply = ''
  let tts = ''

  const jsonMatch = /\{[\s\S]*\}/.exec(text)
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]) as { reply?: unknown; tts?: unknown }
      if (typeof obj.reply === 'string') reply = obj.reply
      if (typeof obj.tts === 'string') tts = obj.tts
    } catch {
      /* malformed JSON — fall through to the whole-answer fallback */
    }
  }
  if (!reply && !tts) {
    reply = text
    tts = text
  }

  const emotion = extractEmotion(tts)
  // Drop the emotion tag from what is actually spoken/displayed — the known
  // ones anywhere, and any other leading [tag] the model invents (e.g.
  // [friendly]), which would otherwise be read aloud as a stray word.
  const cleanTts = tts
    .replace(EMOTION_RE, ' ')
    .replace(/^\s*\[[^\]]*\]/, ' ')
    .replace(/^["'“”\s]+/, '')
  return {
    reply: sanitizeForSpeech(reply, maxChars) || sanitizeForSpeech(cleanTts, maxChars),
    tts: sanitizeForSpeech(cleanTts, maxChars),
    emotion
  }
}

/** Normalizes a viewer comment before it reaches the model. */
function sanitizeComment(text: string): string {
  return text.replace(URL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
}

type Listener = (event: ChatbotEvent) => void
/** Produces speech for a reply and resolves when playback has finished. */
export type SpeakFn = (
  text: string,
  comment: ScrapedComment,
  emotion: Emotion
) => Promise<void>

export class Chatbot {
  private settings: ChatbotSettings = { ...DEFAULT_SETTINGS }
  private readonly listeners = new Set<Listener>()
  private readonly queue: ScrapedComment[] = []
  private readonly lastReplyAt = new Map<string, number>()
  private history: { role: 'user' | 'assistant'; content: string }[] = []
  private running = false
  private speak: SpeakFn

  constructor(speak: SpeakFn) {
    this.speak = speak
  }

  configure(partial: Partial<ChatbotSettings>): void {
    this.settings = { ...this.settings, ...partial, llm: { ...this.settings.llm, ...partial.llm } }
  }

  get config(): ChatbotSettings {
    return this.settings
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: ChatbotEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  /** Feeds one scraped comment into the pipeline. */
  submit(raw: ScrapedComment): void {
    const comment: ScrapedComment = {
      author: raw.author.trim().slice(0, 60) || 'penonton',
      text: sanitizeComment(raw.text),
      ts: raw.ts || Date.now()
    }
    this.emit({ kind: 'comment', comment })

    if (!this.settings.enabled) return
    if (comment.text.length < this.settings.minChars) {
      this.emit({ kind: 'skipped', comment, reason: 'too short' })
      return
    }
    if (this.settings.ignore.includes(comment.author.toLowerCase())) {
      this.emit({ kind: 'skipped', comment, reason: 'ignored user' })
      return
    }
    const last = this.lastReplyAt.get(comment.author.toLowerCase())
    if (last !== undefined && Date.now() - last < this.settings.cooldownSec * 1000) {
      this.emit({ kind: 'skipped', comment, reason: 'cooldown' })
      return
    }

    this.queue.push(comment)
    while (this.queue.length > this.settings.queueMax) {
      const dropped = this.queue.shift()
      if (dropped) this.emit({ kind: 'skipped', comment: dropped, reason: 'queue full' })
    }
    this.emit({ kind: 'queue', size: this.queue.length })
    void this.pump()
  }

  /** Drops everything pending and aborts the in-flight generation. */
  stop(): void {
    this.queue.length = 0
    void window.api.llmCancel()
    this.emit({ kind: 'queue', size: 0 })
  }

  clearHistory(): void {
    this.history = []
    this.lastReplyAt.clear()
  }

  private buildMessages(comment: ScrapedComment): {
    role: 'system' | 'user' | 'assistant'
    content: string
  }[] {
    const system = `${this.settings.persona.trim()}\n\n${SPEECH_GUARDRAILS}`
    return [
      { role: 'system', content: system },
      ...this.history.slice(-this.settings.historyTurns * 2),
      { role: 'user', content: `${comment.author} menulis di live chat: "${comment.text}"` }
    ]
  }

  private async pump(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.queue.length > 0) {
        const comment = this.queue.shift()!
        this.emit({ kind: 'queue', size: this.queue.length })
        if (!this.settings.enabled) continue
        // Re-check age here, not only on submit: a comment can sit in the queue
        // for a full synthesis cycle before it is picked up.
        if (Date.now() - comment.ts > this.settings.maxAgeSec * 1000) {
          this.emit({ kind: 'skipped', comment, reason: 'too old' })
          continue
        }
        try {
          this.emit({ kind: 'thinking', comment })
          const res = await window.api.llmChat(
            {
              baseUrl: this.settings.llm.baseUrl,
              model: this.settings.llm.model,
              temperature: this.settings.llm.temperature,
              // JSON + emotion tag make the output ~1.5-2x the spoken text, so give
              // the model headroom over the reply character budget.
              maxTokens: Math.max(160, Math.ceil(this.settings.maxReplyChars * 1.5))
            },
            this.buildMessages(comment)
          )
          const { reply, tts, emotion } = parseBotReply(res.text, this.settings.maxReplyChars)
          if (!tts) {
            this.emit({ kind: 'skipped', comment, reason: 'empty reply' })
            continue
          }
          this.emit({ kind: 'reply', comment, reply, tts, emotion, ms: res.ms })

          this.history.push({ role: 'user', content: `${comment.author}: ${comment.text}` })
          this.history.push({ role: 'assistant', content: reply })
          this.history = this.history.slice(-this.settings.historyTurns * 2)
          this.lastReplyAt.set(comment.author.toLowerCase(), Date.now())

          this.emit({ kind: 'speaking', comment, reply, tts, emotion })
          await this.speak(tts, comment, emotion)
          this.emit({ kind: 'done', comment })
        } catch (err) {
          this.emit({
            kind: 'error',
            comment,
            message: err instanceof Error ? err.message : String(err)
          })
        }
      }
    } finally {
      this.running = false
    }
  }
}
