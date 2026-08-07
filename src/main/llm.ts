/**
 * llama.cpp client. Talks to a locally running `llama-server` over its
 * OpenAI-compatible REST API (`/v1/chat/completions`).
 *
 * Requests are issued from the MAIN process on purpose: the renderer's CSP
 * only allows `app://` and localhost, and keeping the HTTP call here means the
 * chat pipeline (scrape -> LLM -> TTS) never depends on renderer origin rules.
 *
 * Start the server before using the auto-reply feature, e.g.
 *   ~/.llamacpp/llama-server -m ~/.llamacpp/models/gemma-4-E4B-it-Q4_K_M.gguf \
 *     --host 127.0.0.1 --port 8080 -c 4096 -np 2
 */

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LlmConfig {
  baseUrl: string
  model?: string
  temperature?: number
  maxTokens?: number
  apiKey?: string
  timeoutMs?: number
}

export interface LlmReply {
  text: string
  ms: number
  model?: string
}

export interface LlmHealth {
  ok: boolean
  models: string[]
  error?: string
}

const DEFAULT_TIMEOUT_MS = 90_000

/** Accepts `host:port`, `http://host:port` and `.../v1`; returns the origin. */
function normalizeBase(baseUrl: string): string {
  let url = (baseUrl || 'http://127.0.0.1:8080').trim()
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  url = url.replace(/\/+$/, '')
  url = url.replace(/\/v1$/i, '')
  return url
}

function friendlyError(err: unknown, base: string): Error {
  const message = err instanceof Error ? err.message : String(err)
  if (/abort/i.test(message)) return new Error('LLM request cancelled or timed out')
  if (/ECONNREFUSED|fetch failed|network/i.test(message)) {
    return new Error(
      `Cannot reach llama-server at ${base}. Start it, e.g.\n` +
        `~/.llamacpp/llama-server -m <model.gguf> --host 127.0.0.1 --port 8080`
    )
  }
  return new Error(message)
}

/** Removes reasoning blocks and role prefixes some chat templates leak. */
function cleanCompletion(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|[^|]*\|>/g, '')
    .replace(/^\s*(assistant|model)\s*[:>]\s*/i, '')
    .trim()
}

let inflight: AbortController | null = null

export function cancelLlm(): void {
  inflight?.abort()
  inflight = null
}

export async function llmChat(config: LlmConfig, messages: LlmMessage[]): Promise<LlmReply> {
  const base = normalizeBase(config.baseUrl)
  const controller = new AbortController()
  inflight?.abort()
  inflight = controller
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const started = Date.now()

  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {})
      },
      body: JSON.stringify({
        // llama-server ignores `model` in single-model mode but requires it in
        // router mode, so always send something.
        model: config.model || 'local',
        messages,
        temperature: config.temperature ?? 0.7,
        max_tokens: config.maxTokens ?? 160,
        stream: false,
        // gemma-4 E4B reasons by default: it burns its whole token budget on
        // `reasoning_content` and returns an empty `content` (the app then skips
        // the reply as "empty"). Disable thinking so the answer is produced
        // directly; harmless on models that don't support it.
        chat_template_kwargs: { enable_thinking: false }
      }),
      signal: controller.signal
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`llama-server ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 300)}` : ''}`)
    }

    const json = (await res.json()) as {
      model?: string
      choices?: { message?: { content?: string } }[]
    }
    const text = cleanCompletion(json.choices?.[0]?.message?.content ?? '')
    return { text, ms: Date.now() - started, model: json.model }
  } catch (err) {
    throw friendlyError(err, base)
  } finally {
    clearTimeout(timeout)
    if (inflight === controller) inflight = null
  }
}

export async function llmHealth(baseUrl: string): Promise<LlmHealth> {
  const base = normalizeBase(baseUrl)
  try {
    const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` }
    const json = (await res.json()) as { data?: { id?: string }[] }
    const models = (json.data ?? []).map((m) => m.id ?? '').filter(Boolean)
    return { ok: true, models }
  } catch (err) {
    return { ok: false, models: [], error: friendlyError(err, base).message }
  }
}
