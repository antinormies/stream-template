import { ipcRenderer } from 'electron'
import { RESTREAM_SCRAPE_CONFIG, type ScrapeConfig, type ScrapedComment } from '../shared/chat'

/**
 * Chat scraper preload, injected into the docked chat `WebContentsView`
 * (src/main/chatview.ts) that hosts the Restream chat page.
 *
 * It runs in the view's ISOLATED world: it has full DOM access but shares no
 * globals with the page, so it survives the page's own bundling/CSP and cannot
 * be seen by the site. Nothing is injected into the page's main world — the
 * MutationObserver below lives here and pushes each new comment to the main
 * process over IPC (`chatview:message`), which forwards it to the app renderer.
 *
 * Selector strategy, in order:
 *  1. Explicit selectors (defaults target Restream's chat/embed markup:
 *     `.message-item` / `.message-sender` / `.message-text`).
 *  2. Auto-detect: any newly inserted element that sits in a list-like parent
 *     (>= 3 similar siblings) is treated as a message and split into
 *     author/text with generic class-name heuristics. Restream ships several
 *     chat skins, so this keeps working when class names change.
 *  3. Element picker: the user clicks a message in the view and we derive
 *     selectors from the clicked node.
 */

const DEFAULT_CONFIG: ScrapeConfig = { ...RESTREAM_SCRAPE_CONFIG }

/** Class-name fragments used by the generic author/text split. */
const AUTHOR_HINTS = ['sender', 'author', 'username', 'user-name', 'nickname', 'nick', 'name']
const TEXT_HINTS = ['message-text', 'text', 'content', 'body', 'comment']
/** Never treat these as chat messages. */
const NOISE_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'SVG', 'PATH', 'IMG', 'BR', 'HR'])

let config: ScrapeConfig = { ...DEFAULT_CONFIG }
let observer: MutationObserver | null = null
/** Elements already reported; prevents re-emitting on re-render. */
let seen = new WeakSet<Element>()
/** author|text -> last emit time, guards React double-mounts and list recycling. */
const recent = new Map<string, number>()
const RECENT_WINDOW_MS = 20_000
/** Messages rendered before/at attach are backlog and must not be answered. */
let quietUntil = 0
let pending = new Set<Element>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let matchedCount = 0

function textOf(el: Element | null | undefined): string {
  if (!el) return ''
  const raw = (el as HTMLElement).innerText ?? el.textContent ?? ''
  return raw.replace(/\s+/g, ' ').trim()
}

function classHints(el: Element, hints: string[]): Element | null {
  for (const hint of hints) {
    const hit = el.querySelector(`[class*="${hint}" i]`)
    if (hit && textOf(hit)) return hit
  }
  return null
}

/** True when `el` looks like one row of a repeated list (a chat message). */
function looksLikeListItem(el: Element): boolean {
  if (NOISE_TAGS.has(el.tagName)) return false
  if (el === document.body || el === document.documentElement) return false
  const parent = el.parentElement
  if (!parent) return false
  if (parent === document.documentElement) return false
  const siblings = Array.from(parent.children)
  if (siblings.length < 3) return false
  const similar = siblings.filter((s) => s.tagName === el.tagName).length
  if (similar < 3) return false
  const t = textOf(el)
  return t.length > 0 && t.length < 800
}

/** Splits a message row into author + text. */
function extract(el: Element): ScrapedComment | null {
  let author = textOf(el.querySelector(config.authorSelector))
  let text = textOf(el.querySelector(config.textSelector))

  if (!text) {
    author = author || textOf(classHints(el, AUTHOR_HINTS))
    const textEl = classHints(el, TEXT_HINTS)
    text = textOf(textEl)
  }

  if (!text) {
    // Last resort: "Name: message" in one blob, or the author node followed by
    // the rest of the row's text.
    const whole = textOf(el)
    if (!whole) return null
    if (author && whole.startsWith(author)) {
      text = whole.slice(author.length).replace(/^[\s:•·\-–—]+/, '')
    } else {
      const m = /^([^:]{1,40}):\s*(.+)$/.exec(whole)
      if (m) {
        author = author || m[1].trim()
        text = m[2].trim()
      } else {
        text = whole
      }
    }
  }

  // Strip a trailing/leading timestamp such as "12:04 PM".
  text = text.replace(/^\s*\d{1,2}:\d{2}(\s?[AP]M)?\s*/i, '').trim()
  author = author.replace(/[:：]\s*$/, '').trim()

  if (!text) return null
  return { author: author || 'penonton', text, ts: Date.now() }
}

function emit(el: Element): void {
  if (seen.has(el)) return
  seen.add(el)
  const comment = extract(el)
  if (!comment) return
  if (Date.now() < quietUntil) return

  const key = `${comment.author}\u0000${comment.text}`
  const now = Date.now()
  const last = recent.get(key)
  if (last !== undefined && now - last < RECENT_WINDOW_MS) return
  recent.set(key, now)
  if (recent.size > 400) {
    for (const [k, t] of recent) {
      if (now - t > RECENT_WINDOW_MS) recent.delete(k)
    }
  }

  ipcRenderer.send('chatview:message', comment)
}

/**
 * Messages are collected, then flushed on a short delay: frameworks insert an
 * empty row first and fill its text on a later tick, so reading immediately
 * would yield blanks.
 */
function schedule(el: Element): void {
  pending.add(el)
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    const batch = Array.from(pending)
    pending = new Set()
    for (const node of batch) {
      if (!node.isConnected) continue
      emit(node)
    }
  }, 250)
}

function collect(node: Node): void {
  if (node.nodeType !== Node.ELEMENT_NODE) return
  const el = node as Element

  if (config.messageSelector) {
    try {
      if (el.matches(config.messageSelector)) {
        schedule(el)
        return
      }
      const inner = el.querySelectorAll(config.messageSelector)
      if (inner.length > 0) {
        inner.forEach((child) => schedule(child))
        return
      }
      const owner = el.closest(config.messageSelector)
      if (owner) {
        schedule(owner)
        return
      }
    } catch {
      /* invalid selector typed by the user; fall through to auto-detect */
    }
  }

  if (config.autoDetect && matchedCount === 0 && looksLikeListItem(el)) {
    schedule(el)
  }
}

function countMatches(): number {
  if (!config.messageSelector) return 0
  try {
    return document.querySelectorAll(config.messageSelector).length
  } catch {
    return 0
  }
}

function sendStatus(): void {
  ipcRenderer.send('chatview:scrape-status', {
    url: location.href,
    matched: matchedCount,
    mode: matchedCount > 0 ? 'selector' : config.autoDetect ? 'auto-detect' : 'selector'
  })
}

function start(): void {
  observer?.disconnect()
  seen = new WeakSet<Element>()
  pending = new Set()
  if (!document.body) {
    document.addEventListener('DOMContentLoaded', start, { once: true })
    return
  }

  // Everything already on screen is history: mark it seen and stay quiet while
  // the page finishes its first render burst.
  matchedCount = countMatches()
  if (matchedCount > 0) {
    document.querySelectorAll(config.messageSelector).forEach((el) => seen.add(el))
  } else {
    document.body.querySelectorAll('*').forEach((el) => {
      if (looksLikeListItem(el)) seen.add(el)
    })
  }
  quietUntil = Date.now() + 1200

  observer = new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach(collect)
      // Some chat UIs mutate an existing row's text instead of adding a node.
      if (record.type === 'characterData' && record.target.parentElement) {
        const owner = config.messageSelector
          ? record.target.parentElement.closest(config.messageSelector)
          : null
        if (owner) schedule(owner)
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })
  sendStatus()
}

// ---------- element picker ----------

let picking = false
let highlighted: HTMLElement | null = null
let savedOutline = ''

function highlight(el: HTMLElement | null): void {
  if (highlighted) highlighted.style.outline = savedOutline
  highlighted = el
  if (el) {
    savedOutline = el.style.outline
    el.style.outline = '2px solid #4f8cff'
  }
}

/** Walks up from the click target to the repeated row that contains it. */
function messageRootOf(el: Element): Element | null {
  let node: Element | null = el
  let best: Element | null = null
  let depth = 0
  while (node && depth < 8) {
    if (looksLikeListItem(node)) best = node
    node = node.parentElement
    depth++
  }
  return best
}

function stableClassSelector(el: Element, minMatches: number): string | null {
  const classes = Array.from(el.classList).filter(
    // Skip obvious build hashes (css-1a2b3c, sc-XyZ12, hash-like blobs).
    (c) => c.length > 2 && !/^(css|sc)-/.test(c) && !/^[a-z]*[0-9a-f]{6,}$/i.test(c)
  )
  for (const cls of classes) {
    const sel = `.${CSS.escape(cls)}`
    try {
      if (document.querySelectorAll(sel).length >= minMatches) return sel
    } catch {
      /* unusable class */
    }
  }
  return null
}

function relativeSelector(root: Element, child: Element | null): string {
  if (!child || child === root) return ''
  const cls = Array.from(child.classList).find((c) => {
    try {
      return root.querySelectorAll(`.${CSS.escape(c)}`).length > 0
    } catch {
      return false
    }
  })
  return cls ? `.${CSS.escape(cls)}` : child.tagName.toLowerCase()
}

/** Returns false when the click did not land on something message-shaped. */
function pickFrom(target: Element): boolean {
  const root = messageRootOf(target)
  if (!root) return false
  const messageSelector = stableClassSelector(root, 2) ?? root.tagName.toLowerCase()
  const authorEl = classHints(root, AUTHOR_HINTS) ?? root.querySelector('strong, b')
  const textEl = classHints(root, TEXT_HINTS)
  ipcRenderer.send('chatview:picked', {
    messageSelector,
    authorSelector: relativeSelector(root, authorEl),
    textSelector: relativeSelector(root, textEl)
  })
  return true
}

function onPickMove(e: MouseEvent): void {
  if (!picking) return
  const el = e.target as HTMLElement | null
  const root = el && el.nodeType === Node.ELEMENT_NODE ? messageRootOf(el) : null
  highlight(root as HTMLElement | null)
}

function onPickClick(e: MouseEvent): void {
  if (!picking) return
  e.preventDefault()
  e.stopPropagation()
  const el = e.target as Element | null
  // A miss (page background, toolbar, …) keeps pick mode armed so the user can
  // simply click again on an actual message.
  if (el && pickFrom(el)) stopPicking()
}

function startPicking(): void {
  if (picking) return
  picking = true
  document.addEventListener('mousemove', onPickMove, true)
  document.addEventListener('click', onPickClick, true)
}

function stopPicking(): void {
  picking = false
  highlight(null)
  document.removeEventListener('mousemove', onPickMove, true)
  document.removeEventListener('click', onPickClick, true)
}

// ---------- IPC surface ----------

ipcRenderer.on('chatview:config', (_e, next: Partial<ScrapeConfig>) => {
  config = { ...DEFAULT_CONFIG, ...config, ...next }
  start()
})
ipcRenderer.on('chatview:rescan', () => start())
ipcRenderer.on('chatview:pick-start', () => startPicking())
ipcRenderer.on('chatview:pick-stop', () => stopPicking())

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => start(), { once: true })
} else {
  start()
}
// Single-page navigations inside the chat app rebuild the list without a page
// load, so re-arm periodically until the selector starts matching.
setInterval(() => {
  const now = countMatches()
  if (now !== matchedCount) {
    matchedCount = now
    sendStatus()
  }
}, 4000)
