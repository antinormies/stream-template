import { getSetting, saveSetting } from './settings'

/** `off` hides the dot; every other status shows one with a readable label. */
export type MenuStatus = 'off' | 'on' | 'busy' | 'attention' | 'error'

const OPEN_KEY = 'side-menu.open'
const LAST_KEY = 'side-menu.last'
const DEFAULT_MENU = 'android'

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`missing menu element #${id}`)
  return el as T
}

/**
 * Vertical menu bar on the side of the window. It replaces a top menu so the
 * area above the previews stays clean while the window is screen-shared. Each
 * item opens one panel; choosing the open item again (or Hide) closes it and
 * leaves only the narrow menu on screen.
 */
export class SideMenu {
  private readonly panelsRoot = $('menu-panels')
  private readonly panelScroll: HTMLElement
  private readonly toggle = $<HTMLButtonElement>('btn-menu-toggle')
  private readonly toggleLabel = $('menu-toggle-label')
  private readonly items = new Map<string, HTMLButtonElement>()
  private readonly panels = new Map<string, HTMLElement>()
  private openId: string | null = null
  private lastId = DEFAULT_MENU

  constructor() {
    this.panelScroll = this.panelsRoot.querySelector<HTMLElement>('.panel-scroll') ?? this.panelsRoot
    document.querySelectorAll<HTMLButtonElement>('#side-menu [data-menu]').forEach((item) => {
      const id = item.dataset.menu ?? ''
      this.items.set(id, item)
      this.panels.set(id, $(`panel-${id}`))
      item.addEventListener('click', () => this.show(this.openId === id ? null : id))
    })
    this.toggle.addEventListener('click', () => this.show(this.openId ? null : this.lastId))

    const last = getSetting(LAST_KEY)
    if (last && this.items.has(last)) this.lastId = last
    const open = getSetting(OPEN_KEY)
    // An empty saved value means the panel was hidden on purpose.
    this.show(open === null ? this.lastId : this.items.has(open) ? open : null)
  }

  /** Opens one menu's panel, or hides the panel area when `id` is null. */
  show(id: string | null): void {
    this.openId = id
    if (id) this.lastId = id
    for (const [key, item] of this.items) item.setAttribute('aria-expanded', String(key === id))
    for (const [key, panel] of this.panels) panel.hidden = key !== id
    this.panelsRoot.hidden = id === null
    this.panelScroll.scrollTop = 0
    this.toggle.setAttribute('aria-expanded', String(id !== null))
    this.toggleLabel.textContent = id ? 'Hide' : 'Show'
    saveSetting(OPEN_KEY, id ?? '')
    saveSetting(LAST_KEY, this.lastId)
  }

  /** Shows what a menu is doing without opening it, e.g. a phone waiting for approval. */
  setStatus(id: string, status: MenuStatus, label = ''): void {
    const item = this.items.get(id)
    if (!item || (item.dataset.status === status && item.title === label)) return
    item.dataset.status = status
    item.title = label
  }

  /** Marks the Show button when an error is waiting inside the hidden panel. */
  setAlert(active: boolean): void {
    this.toggle.classList.toggle('has-alert', active)
    this.toggle.title = active ? 'There is an error message in the panel' : ''
  }
}
