import type { SegmentMask } from './segmentation'

export type EffectKind = 'replace' | 'blur' | 'none'

export interface CompositeState {
  effect: EffectKind
  background: HTMLImageElement | null
  mirror: boolean
  softness: number
  /** Mask confidence cutoff. Lower keeps more of the body (0.2-0.6). */
  threshold: number
}

const FALLBACK_BG = '#20293a'
const MASK_BLUR_PX = 1.5

/**
 * Paints the current camera frame through the effect pipeline:
 *   person cutout (via soft segmentation mask) composited over a
 *   background layer. Everything stays on canvases so it can be
 *   captured by OBS (window capture).
 */
export class Compositor {
  private outCtx: CanvasRenderingContext2D
  private person: HTMLCanvasElement
  private personCtx: CanvasRenderingContext2D
  private maskCanvas: HTMLCanvasElement
  private maskCtx: CanvasRenderingContext2D
  private blur: HTMLCanvasElement
  private blurCtx: CanvasRenderingContext2D
  private maskImage: ImageData | null = null

  constructor(
    private output: HTMLCanvasElement,
    private state: CompositeState
  ) {
    const ctx = output.getContext('2d', { willReadFrequently: false })
    if (!ctx) throw new Error('2d context unavailable')
    this.outCtx = ctx

    this.person = document.createElement('canvas')
    this.personCtx = must2d(this.person)
    this.maskCanvas = document.createElement('canvas')
    this.maskCtx = must2d(this.maskCanvas)
    this.blur = document.createElement('canvas')
    this.blurCtx = must2d(this.blur)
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

    this.outCtx.clearRect(0, 0, W, H)

    if (this.state.effect === 'none') {
      this.drawVideoMirrored(this.outCtx, video, W, H)
      return
    }

    this.buildPersonLayer(video, W, H, mask)

    if (this.state.effect === 'replace') {
      this.drawBackground(this.outCtx, W, H)
    } else if (this.state.effect === 'blur') {
      this.drawBlurredBackground(this.outCtx, video, W, H)
    }

    this.outCtx.drawImage(this.person, 0, 0)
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
    if (this.state.mirror) {
      ctx.save()
      ctx.translate(W, 0)
      ctx.scale(-1, 1)
      ctx.drawImage(video, 0, 0, W, H)
      ctx.restore()
    } else {
      ctx.drawImage(video, 0, 0, W, H)
    }
  }

  private drawBackground(ctx: CanvasRenderingContext2D, W: number, H: number): void {
    const img = this.state.background
    if (!img || img.naturalWidth === 0) {
      ctx.fillStyle = FALLBACK_BG
      ctx.fillRect(0, 0, W, H)
      return
    }
    drawCover(ctx, img, W, H)
  }

  private drawBlurredBackground(
    ctx: CanvasRenderingContext2D,
    video: HTMLVideoElement,
    W: number,
    H: number
  ): void {
    this.blur.width = Math.max(1, W / 4)
    this.blur.height = Math.max(1, H / 4)
    this.blurCtx.clearRect(0, 0, this.blur.width, this.blur.height)
    this.drawVideoMirrored(this.blurCtx, video, this.blur.width, this.blur.height)
    ctx.drawImage(this.blur, 0, 0, W, H)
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
