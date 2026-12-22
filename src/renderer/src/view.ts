import { saveSetting, getSetting } from './settings'

const MIN_W = 80

export interface NormalizedRect {
  x: number
  y: number
  w: number
  h: number
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * OBS-style free transform for the preview: drag to move, corner handle
 * to scale (aspect locked), double-click to reset to fit. Position and size
 * persist to localStorage (normalized to the stage) and are restored on boot.
 */
export class PreviewTransform {
  private rect: Rect = { x: 0, y: 0, w: 320, h: 180 }
  private aspect = 16 / 9
  private userTouched = false
  private observer: ResizeObserver
  private dragging = false
  private resizing = false
  private stageW = 0
  private stageH = 0

  constructor(
    private stage: HTMLElement,
    private view: HTMLElement,
    private handle: HTMLElement,
    /** localStorage key; null disables persistence. */
    private persistKey: string | null = null,
    private onChange?: (rect: NormalizedRect) => void
  ) {
    this.stageW = stage.clientWidth
    this.stageH = stage.clientHeight
    this.observer = new ResizeObserver(() => this.onStageResize())
    this.observer.observe(stage)

    view.addEventListener('pointerdown', (e) => this.startDrag(e))
    view.addEventListener('dblclick', () => this.reset())
    handle.addEventListener('pointerdown', (e) => this.startResize(e))

    window.addEventListener('pointermove', (e) => this.onPointerMove(e))
    window.addEventListener('pointerup', () => this.endGesture())
    window.addEventListener('pointercancel', () => this.endGesture())
  }

  /** Sets the fixed width/height aspect ratio used for frame shape and resizing. */
  setAspect(aspect: number): void {
    if (Number.isFinite(aspect) && aspect > 0.01) {
      this.aspect = aspect
    }
    if (this.userTouched) {
      this.rect.h = this.rect.w / this.aspect
      this.apply()
    } else {
      this.restore()
    }
  }

  /** Current locked aspect ratio (width / height). */
  getAspect(): number {
    return this.aspect
  }

  /** Applies a saved position/size, or fits to stage when none is saved. */
  restore(): void {
    const saved = this.readSaved()
    if (saved) {
      this.rect = saved
      this.userTouched = true
      this.apply()
      return
    }
    this.fitToStage()
  }

  /** Fits to stage and persists the result (double-click handler). */
  reset(): void {
    this.fitToStage()
    this.save()
  }

  /** Returns normalized [0..1] stage coordinates for native compositor sync. */
  getNormalizedRect(): NormalizedRect {
    const sw = this.stage.clientWidth
    const sh = this.stage.clientHeight
    if (sw <= 0 || sh <= 0) {
      return { x: 0, y: 0, w: 1, h: 1 }
    }
    return {
      x: this.rect.x / sw,
      y: this.rect.y / sh,
      w: this.rect.w / sw,
      h: this.rect.h / sh
    }
  }

  /** Applies normalized stage coordinates programmatically (e.g. layout presets). */
  setNormalizedRect(norm: NormalizedRect, persist = true): void {
    const sw = this.stage.clientWidth
    const sh = this.stage.clientHeight
    if (sw <= 0 || sh <= 0) return
    this.stageW = sw
    this.stageH = sh
    this.rect = {
      x: norm.x * sw,
      y: norm.y * sh,
      // Always keep the frame locked to the current asset/video aspect ratio.
      w: Math.max(MIN_W, norm.w * sw),
      h: 0
    }
    this.rect.h = Math.max(MIN_W / this.aspect, this.rect.w / this.aspect)
    this.userTouched = true
    this.apply()
    if (persist) this.save()
  }

  private fitToStage(): void {
    const sw = this.stage.clientWidth
    const sh = this.stage.clientHeight
    if (sw === 0 || sh === 0) return
    this.stageW = sw
    this.stageH = sh
    let w = sw
    let h = w / this.aspect
    if (h > sh) {
      h = sh
      w = h * this.aspect
    }
    this.rect = { x: (sw - w) / 2, y: (sh - h) / 2, w, h }
    this.userTouched = false
    this.apply()
  }

  /** Saved rect is stored normalized to the stage; height is re-derived from
   *  the current aspect so content never stretches on resolution changes. */
  private readSaved(): Rect | null {
    if (!this.persistKey) return null
    const raw = getSetting(this.persistKey)
    if (!raw) return null
    try {
      const { x, y, w } = JSON.parse(raw) as { x: number; y: number; w: number }
      const sw = this.stage.clientWidth
      const sh = this.stage.clientHeight
      if (
        sw === 0 ||
        sh === 0 ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(w)
      ) {
        return null
      }
      const width = w * sw
      return { x: x * sw, y: y * sh, w: width, h: width / this.aspect }
    } catch {
      return null
    }
  }

  private save(): void {
    if (!this.persistKey) return
    const sw = this.stage.clientWidth
    const sh = this.stage.clientHeight
    if (sw === 0 || sh === 0) return
    saveSetting(
      this.persistKey,
      JSON.stringify({
        x: this.rect.x / sw,
        y: this.rect.y / sh,
        w: this.rect.w / sw
      })
    )
  }

  private onStageResize(): void {
    const sw = this.stage.clientWidth
    const sh = this.stage.clientHeight
    if (sw === 0 || sh === 0) return
    const prevW = this.stageW > 0 ? this.stageW : sw
    const prevH = this.stageH > 0 ? this.stageH : sh
    this.stageW = sw
    this.stageH = sh
    if (Math.abs(prevW - sw) < 0.5 && Math.abs(prevH - sh) < 0.5) return
    if (!this.userTouched) {
      this.fitToStage()
      return
    }
    // Preserve normalized position and size across stage/window/streaming-mode resizes.
    const nx = this.rect.x / prevW
    const ny = this.rect.y / prevH
    const nw = this.rect.w / prevW
    this.rect.w = Math.min(Math.max(nw * sw, MIN_W), sw * 4)
    this.rect.h = this.rect.w / this.aspect
    this.rect.x = nx * sw
    this.rect.y = ny * sh
    this.apply()
  }

  private startDrag(e: PointerEvent): void {
    if (this.resizing) return
    if (this.handle.contains(e.target as Node)) return
    this.dragging = true
    this.view.classList.add('dragging')
    try {
      this.view.setPointerCapture(e.pointerId)
    } catch {
      // synthetic events have no active pointer; drag still works via window moves
    }
    this.userTouched = true
    ;(this.view as HTMLElement & { __drag?: { sx: number; sy: number; ox: number; oy: number } }).__drag = {
      sx: e.clientX,
      sy: e.clientY,
      ox: this.rect.x,
      oy: this.rect.y
    }
  }

  private startResize(e: PointerEvent): void {
    e.stopPropagation()
    this.resizing = true
    this.view.classList.add('resizing')
    try {
      this.handle.setPointerCapture(e.pointerId)
    } catch {
      // synthetic events have no active pointer; resize still works via window moves
    }
    this.userTouched = true
    ;(this.view as HTMLElement & { __resize?: { sx: number; ow: number } }).__resize = {
      sx: e.clientX,
      ow: this.rect.w
    }
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.dragging) {
      const d = (this.view as HTMLElement & { __drag?: { sx: number; sy: number; ox: number; oy: number } }).__drag
      if (!d) return
      const nx = d.ox + (e.clientX - d.sx)
      const ny = d.oy + (e.clientY - d.sy)
      this.rect.x = this.clamp(nx, -this.rect.w + 40, this.stage.clientWidth - 40)
      this.rect.y = this.clamp(ny, -this.rect.h + 40, this.stage.clientHeight - 40)
      this.apply()
      return
    }
    if (this.resizing) {
      const r = (this.view as HTMLElement & { __resize?: { sx: number; ow: number } }).__resize
      if (!r) return
      const w = this.clamp(r.ow + (e.clientX - r.sx), MIN_W, this.stage.clientWidth * 4)
      const dx = w - this.rect.w
      this.rect.w = w
      this.rect.h = w / this.aspect
      this.rect.x -= dx
      this.apply()
    }
  }

  private endGesture(): void {
    if (this.dragging) {
      this.dragging = false
      this.view.classList.remove('dragging')
      this.save()
    }
    if (this.resizing) {
      this.resizing = false
      this.view.classList.remove('resizing')
      this.save()
    }
  }

  private clamp(v: number, lo: number, hi: number): number {
    return Math.min(Math.max(v, lo), hi)
  }

  private apply(): void {
    this.view.style.left = `${Math.round(this.rect.x)}px`
    this.view.style.top = `${Math.round(this.rect.y)}px`
    this.view.style.width = `${Math.round(this.rect.w)}px`
    this.view.style.height = `${Math.round(this.rect.h)}px`
    this.onChange?.(this.getNormalizedRect())
  }
}
