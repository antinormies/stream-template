import type { SegmentMask } from './segmentation'
import { GpuPersonCompositor } from './gpu-person'

export type EffectKind = 'replace' | 'blur' | 'none'

export type FilterKind =
  | 'none'
  | 'grayscale'
  | 'sepia'
  | 'invert'
  | 'vibrant'
  | 'warm'
  | 'cool'
  | 'vintage'

export interface CompositeState {
  effect: EffectKind
  background: HTMLImageElement | null
  mirror: boolean
  softness: number
  /** Mask confidence cutoff. Lower keeps more of the body (0.2-0.6). */
  threshold: number
  /** Color filter applied to the camera frame. */
  filter: FilterKind
}

const FALLBACK_BG = '#20293a'
const MASK_BLUR_PX = 1.5

/** CSS filter strings keyed by FilterKind. */
const FILTER_CSS: Record<FilterKind, string> = {
  none: 'none',
  grayscale: 'grayscale(1)',
  sepia: 'sepia(0.9)',
  invert: 'invert(1)',
  vibrant: 'saturate(1.6) contrast(1.05)',
  warm: 'sepia(0.35) saturate(1.3) hue-rotate(-12deg)',
  cool: 'saturate(1.1) hue-rotate(170deg) brightness(1.05)',
  vintage: 'sepia(0.55) contrast(0.9) brightness(1.05)'
}

/**
 * Paints the current camera frame through the effect pipeline as two
 * separate layers:
 *   - background layer (`bgLayer`): full-stage, fixed, never moves. Holds
 *     the scene image (replace) or the blurred camera (blur).
 *   - person layer (`output`): the camera cutout over transparency, lives
 *     inside the draggable preview so only the person moves/resizes.
 * Everything stays on canvases so OBS window capture grabs it as-is.
 */
export class Compositor {
  private outCtx: CanvasRenderingContext2D
  private bgCtx: CanvasRenderingContext2D
  private person: HTMLCanvasElement
  private personCtx: CanvasRenderingContext2D
  private maskCanvas: HTMLCanvasElement
  private maskCtx: CanvasRenderingContext2D
  private blur: HTMLCanvasElement
  private blurCtx: CanvasRenderingContext2D
  private maskImage: ImageData | null = null
  private bgObserver: ResizeObserver
  private gpuPerson: GpuPersonCompositor | null = null
  private gpuInitStarted = false

  constructor(
    private output: HTMLCanvasElement,
    bgLayer: HTMLCanvasElement,
    stage: HTMLElement,
    private state: CompositeState
  ) {
    const ctx = output.getContext('2d', { willReadFrequently: false })
    if (!ctx) throw new Error('2d context unavailable')
    this.outCtx = ctx
    const bctx = bgLayer.getContext('2d')
    if (!bctx) throw new Error('2d context unavailable')
    this.bgCtx = bctx

    this.person = document.createElement('canvas')
    this.personCtx = must2d(this.person)
    this.maskCanvas = document.createElement('canvas')
    this.maskCtx = must2d(this.maskCanvas)
    this.blur = document.createElement('canvas')
    this.blurCtx = must2d(this.blur)

    const fitBg = () => {
      // Backing store follows devicePixelRatio (capped at 2x) so the preview is
      // genuinely HD on HiDPI displays instead of upscaled CSS-pixel canvases.
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const bw = Math.max(1, Math.round(stage.clientWidth * dpr))
      const bh = Math.max(1, Math.round(stage.clientHeight * dpr))
      if (bgLayer.width !== bw || bgLayer.height !== bh) {
        bgLayer.width = bw
        bgLayer.height = bh
      }
    }
    fitBg()
    this.bgObserver = new ResizeObserver(fitBg)
    this.bgObserver.observe(stage)
    document.documentElement.dataset.cameraPreview = 'canvas2d'
    void this.initGpuPerson()
  }

  private async initGpuPerson(): Promise<void> {
    if (this.gpuInitStarted) return
    this.gpuInitStarted = true
    try {
      const gpu = await GpuPersonCompositor.create()
      if (gpu) {
        this.gpuPerson = gpu
        document.documentElement.dataset.cameraPreview = 'webgpu'
        console.info('[preview] WebGPU camera compositor active')
      } else {
        console.info('[preview] WebGPU adapter unavailable — using Canvas2D camera compositor')
      }
    } catch (err) {
      console.warn('[preview] WebGPU init failed — using Canvas2D camera compositor', err)
    }
  }

  private tryRenderGpuPerson(
    video: HTMLVideoElement,
    mask: SegmentMask | null,
    W: number,
    H: number,
    useMask: boolean
  ): boolean {
    if (!this.gpuPerson || this.state.filter !== 'none') return false
    try {
      if (
        this.gpuPerson.render(
          video,
          mask,
          this.state.mirror,
          this.state.softness,
          this.state.threshold,
          useMask
        )
      ) {
        this.outCtx.drawImage(this.gpuPerson.output, 0, 0, W, H)
        return true
      }
    } catch (err) {
      console.warn('[preview] WebGPU render failed — falling back to Canvas2D', err)
      this.gpuPerson = null
      document.documentElement.dataset.cameraPreview = 'canvas2d'
    }
    return false
  }

  setState(patch: Partial<CompositeState>): void {
    Object.assign(this.state, patch)
  }

  /**
   * @param video ready-to-draw video frame
   * @param mask soft mask, or null when the effect does not need one /
   *             no subject detected
   */
  render(video: HTMLVideoElement, mask: SegmentMask | null): void {
    const W = video.videoWidth
    const H = video.videoHeight
    if (W === 0 || H === 0) return
    this.resize(W, H)

    this.renderBackground(video, W, H)

    this.outCtx.clearRect(0, 0, W, H)
    if (this.state.effect === 'none') {
      if (this.tryRenderGpuPerson(video, null, W, H, false)) return
      this.drawVideoMirrored(this.outCtx, video, W, H)
      return
    }
    if (this.tryRenderGpuPerson(video, mask, W, H, true)) return
    this.buildPersonLayer(video, W, H, mask)
    this.outCtx.drawImage(this.person, 0, 0)
  }

  /** Paints the fixed, full-stage scene behind the draggable preview. */
  private renderBackground(video: HTMLVideoElement, W: number, H: number): void {
    const bw = this.bgCtx.canvas.width
    const bh = this.bgCtx.canvas.height
    if (bw === 0 || bh === 0) return
    this.bgCtx.clearRect(0, 0, bw, bh)

    if (this.state.effect === 'replace') {
      const img = this.state.background
      if (!img || img.naturalWidth === 0) {
        this.bgCtx.fillStyle = FALLBACK_BG
        this.bgCtx.fillRect(0, 0, bw, bh)
      } else {
        drawCover(this.bgCtx, img, bw, bh)
      }
    } else if (this.state.effect === 'blur') {
      this.blur.width = Math.max(1, W / 4)
      this.blur.height = Math.max(1, H / 4)
      this.blurCtx.clearRect(0, 0, this.blur.width, this.blur.height)
      this.drawVideoMirrored(this.blurCtx, video, this.blur.width, this.blur.height)
      this.bgCtx.drawImage(this.blur, 0, 0, bw, bh)
    } else {
      this.bgCtx.fillStyle = '#000'
      this.bgCtx.fillRect(0, 0, bw, bh)
    }
  }

  private buildPersonLayer(
    video: HTMLVideoElement,
    W: number,
    H: number,
    mask: SegmentMask | null
  ): void {
    this.personCtx.clearRect(0, 0, W, H)
    this.drawVideoMirrored(this.personCtx, video, W, H)

    if (mask) {
      this.paintMask(mask.data, mask.width, mask.height)
      this.personCtx.save()
      if (this.state.mirror) {
        this.personCtx.translate(W, 0)
        this.personCtx.scale(-1, 1)
      }
      this.personCtx.globalCompositeOperation = 'destination-in'
      this.personCtx.filter = `blur(${MASK_BLUR_PX}px)`
      this.personCtx.drawImage(this.maskCanvas, 0, 0, W, H)
      this.personCtx.filter = 'none'
      this.personCtx.globalCompositeOperation = 'source-over'
      this.personCtx.restore()
    }
  }

  private paintMask(data: Float32Array, mw: number, mh: number): void {
    if (!this.maskImage || this.maskImage.width !== mw || this.maskImage.height !== mh) {
      this.maskCanvas.width = mw
      this.maskCanvas.height = mh
      this.maskImage = this.maskCtx.createImageData(mw, mh)
    }

    const px = this.maskImage.data
    const soft = clamp01(this.state.softness)
    const threshold = clamp01(this.state.threshold)
    const half = soft / 2
    const lo = threshold - half
    const hi = threshold + half
    const n = mw * mh
    for (let i = 0; i < n; i++) {
      const v = clamp01(data[i])
      let alpha = 0
      if (v > lo) {
        if (v >= hi || soft === 0) {
          alpha = 1
        } else {
          alpha = (v - lo) / (soft || 1)
        }
      }
      const j = i * 4
      px[j] = 255
      px[j + 1] = 255
      px[j + 2] = 255
      px[j + 3] = Math.round(alpha * 255)
    }
    this.maskCtx.putImageData(this.maskImage, 0, 0)
  }

  private drawVideoMirrored(
    ctx: CanvasRenderingContext2D,
    video: HTMLVideoElement,
    W: number,
    H: number
  ): void {
    const filter = FILTER_CSS[this.state.filter] ?? 'none'
    ctx.save()
    if (this.state.mirror) {
      ctx.translate(W, 0)
      ctx.scale(-1, 1)
    }
    ctx.filter = filter
    ctx.drawImage(video, 0, 0, W, H)
    ctx.filter = 'none'
    ctx.restore()
  }

  private resize(W: number, H: number): void {
    if (this.output.width !== W || this.output.height !== H) {
      this.output.width = W
      this.output.height = H
    }
    if (this.person.width !== W || this.person.height !== H) {
      this.person.width = W
      this.person.height = H
    }
  }
}

function must2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = c.getContext('2d')
  if (!ctx) throw new Error('2d context unavailable')
  return ctx
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/** Draw img covering WxH, centered, preserving aspect ratio. */
function drawCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  W: number,
  H: number
): void {
  const iw = img.naturalWidth
  const ih = img.naturalHeight
  const scale = Math.max(W / iw, H / ih)
  const dw = iw * scale
  const dh = ih * scale
  ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh)
}
