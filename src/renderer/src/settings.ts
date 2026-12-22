/**
 * Last-used UI configuration persistence. Listens for `input`/`change` on any
 * element with an `id` (selects, ranges, checkboxes, textareas, text inputs)
 * and stores the value in localStorage, then restores all saved values on
 * startup. Elements created dynamically are covered by event delegation on
 * `document`.
 */

const KEY = 'stream-template.settings.v1'

function read(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, string>
  } catch {
    return {}
  }
}

function write(settings: Record<string, string>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings))
  } catch {
    /* storage unavailable */
  }
}

function shouldSkipPersistence(el: HTMLElement): boolean {
  if (el.hasAttribute('data-no-persist')) return true
  if (el instanceof HTMLInputElement && el.type === 'password') return true
  if (el.closest('[data-no-persist-scope]') !== null) return true
  return false
}

/** Sliders draw their filled part from --fill, which CSS cannot read from the value. */
function paintSlider(el: HTMLInputElement): void {
  const min = Number(el.min || 0)
  const max = Number(el.max || 100)
  const ratio = max > min ? (el.valueAsNumber - min) / (max - min) : 0
  el.style.setProperty('--fill', `${ratio * 100}%`)
}

/** Applies every saved value to its element. Idempotent; call as elements appear. */
export function restoreSettings(): void {
  const saved = read()
  let cleaned = false
  for (const [id, value] of Object.entries(saved)) {
    const el = document.getElementById(id)
    if (!el) continue
    if (shouldSkipPersistence(el)) {
      delete saved[id]
      cleaned = true
      continue
    }
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      el.checked = value === 'true'
    } else if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      el.value = value
    }
  }
  if (cleaned) {
    write(saved)
  }
  document.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(paintSlider)
}

/** Persists a single element's value immediately. */
export function saveSetting(id: string, value: string | boolean): void {
  const settings = read()
  settings[id] = String(value)
  write(settings)
}

/** Reads a single saved value (or null). */
export function getSetting(id: string): string | null {
  return read()[id] ?? null
}

/** Wires global delegation so any element with an id auto-saves on change. */
export function bindSettingsPersistence(): void {
  const handler = (e: Event): void => {
    const el = e.target as HTMLElement | null
    if (el instanceof HTMLInputElement && el.type === 'range') paintSlider(el)
    if (!el || !el.id || shouldSkipPersistence(el)) return
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      saveSetting(el.id, el.checked)
    } else if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      saveSetting(el.id, el.value)
    }
  }
  document.addEventListener('input', handler)
  document.addEventListener('change', handler)
}
