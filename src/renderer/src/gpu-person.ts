import type { SegmentMask } from './segmentation'

/**
 * WebGPU camera person-layer compositor.
 *
 * Renders the mirrored camera frame + MediaPipe cutout alpha on the GPU into an
 * OffscreenCanvas that the 2D preview canvas blits. The avatar is already WebGL2-GPU
 * accelerated and background replacement is drawn on a GPU-rasterized canvas; this
 * removes the CPU-heavy Canvas2D cutout path from the HD preview.
 *
 * Falls back cleanly to the existing Canvas2D compositor when WebGPU is unavailable
 * (for example on a Wayland session without XWayland/Vulkan).
 */
const PERSON_WGSL = /* wgsl */ `
struct Uniforms {
  dst: vec2f,
  flags: vec2f,
}

@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var videoTex: texture_2d<f32>;
@group(0) @binding(2) var maskTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> u: Uniforms;

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var pos = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0)
  );
  return vec4f(pos[vi], 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  var uv = pos.xy / u.dst;
  if (u.flags.x > 0.5) {
    uv.x = 1.0 - uv.x;
  }
  let color = textureSample(videoTex, samp, uv);
  var alpha = 1.0;
  if (u.flags.y > 0.5) {
    alpha = textureSample(maskTex, samp, uv).r;
  }
  return vec4f(color.rgb * alpha, alpha);
}
`

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

// Numeric WebGPU bit flags (kept local because TS DOM lib omits these globals).
const BUFFER_USAGE_UNIFORM = 0x0040
const BUFFER_USAGE_COPY_DST = 0x0008
const TEXTURE_USAGE_COPY_DST = 0x0002
const TEXTURE_USAGE_TEXTURE_BINDING = 0x0004
const TEXTURE_USAGE_RENDER_ATTACHMENT = 0x0010

export class GpuPersonCompositor {
  readonly output: HTMLCanvasElement
  private readonly device: GPUDevice
  private readonly context: GPUCanvasContext
  private readonly format: GPUTextureFormat
  private readonly pipeline: GPURenderPipeline
  private readonly sampler: GPUSampler
  private readonly uniformBuffer: GPUBuffer
  private readonly uniformData = new Float32Array(4)
  private videoTexture: GPUTexture | null = null
  private maskTexture: GPUTexture | null = null
  private bindGroup: GPUBindGroup | null = null
  private width = 0
  private height = 0
  private maskWidth = 0
  private maskHeight = 0
  private maskAlpha = new Uint8Array(0)
  private maskUpload = new Uint8Array(0)
  private lost = false

  private constructor(device: GPUDevice, format: GPUTextureFormat) {
    this.device = device
    this.format = format
    this.output = document.createElement('canvas')
    const context = this.output.getContext('webgpu') as GPUCanvasContext | null
    if (!context) throw new Error('WebGPU canvas context unavailable')
    this.context = context
    this.context.configure({ device, format, alphaMode: 'premultiplied' })
    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge'
    })
    this.uniformBuffer = device.createBuffer({
      size: 16,
      usage: BUFFER_USAGE_UNIFORM | BUFFER_USAGE_COPY_DST
    })
    const module = device.createShaderModule({ code: PERSON_WGSL })
    this.pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' }
    })
    void device.lost.then(() => {
      this.lost = true
    })
  }

  static async create(): Promise<GpuPersonCompositor | null> {
    if (!navigator.gpu) return null
    let adapter: GPUAdapter | null = null
    try {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    } catch {
      return null
    }
    if (!adapter) return null
    let device: GPUDevice
    try {
      device = await adapter.requestDevice()
    } catch {
      return null
    }
    try {
      return new GpuPersonCompositor(device, navigator.gpu.getPreferredCanvasFormat())
    } catch {
      device.destroy()
      return null
    }
  }

  render(
    video: HTMLVideoElement,
    mask: SegmentMask | null,
    mirror: boolean,
    softness: number,
    threshold: number,
    useMask: boolean
  ): boolean {
    if (this.lost) return false
    const width = video.videoWidth
    const height = video.videoHeight
    if (width <= 0 || height <= 0) return false

    if (this.width !== width || this.height !== height) {
      this.width = width
      this.height = height
      this.output.width = width
      this.output.height = height
      this.context.configure({
        device: this.device,
        format: this.format,
        alphaMode: 'premultiplied'
      })
      this.videoTexture?.destroy()
      this.videoTexture = this.device.createTexture({
        size: [width, height],
        format: 'rgba8unorm',
        usage:
          TEXTURE_USAGE_TEXTURE_BINDING |
          TEXTURE_USAGE_COPY_DST |
          TEXTURE_USAGE_RENDER_ATTACHMENT
      })
      this.bindGroup = null
    }

    const hasMask = Boolean(
      useMask && mask && mask.width > 0 && mask.height > 0 && mask.data.length >= mask.width * mask.height
    )
    if (hasMask && mask) {
      this.uploadMask(mask, softness, threshold)
    } else if (!this.maskTexture) {
      this.maskTexture = this.device.createTexture({
        size: [1, 1],
        format: 'r8unorm',
        usage: TEXTURE_USAGE_TEXTURE_BINDING | TEXTURE_USAGE_COPY_DST
      })
      this.device.queue.writeTexture(
        { texture: this.maskTexture },
        new Uint8Array(256),
        { bytesPerRow: 256, rowsPerImage: 1 },
        { width: 1, height: 1 }
      )
      this.bindGroup = null
    }

    if (!this.videoTexture || !this.maskTexture) return false
    if (!this.bindGroup) {
      this.bindGroup = this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.sampler },
          { binding: 1, resource: this.videoTexture.createView() },
          { binding: 2, resource: this.maskTexture.createView() },
          { binding: 3, resource: { buffer: this.uniformBuffer } }
        ]
      })
    }

    this.device.queue.copyExternalImageToTexture({ source: video }, { texture: this.videoTexture }, [
      width,
      height
    ])
    this.uniformData[0] = width
    this.uniformData[1] = height
    this.uniformData[2] = mirror ? 1 : 0
    this.uniformData[3] = hasMask ? 1 : 0
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformData)

    const encoder = this.device.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store'
        }
      ]
    })
    pass.setPipeline(this.pipeline)
    pass.setBindGroup(0, this.bindGroup)
    pass.draw(3)
    pass.end()
    this.device.queue.submit([encoder.finish()])
    return true
  }

  private uploadMask(mask: SegmentMask, softness: number, threshold: number): void {
    const width = mask.width
    const height = mask.height
    if (this.maskWidth !== width || this.maskHeight !== height) {
      this.maskWidth = width
      this.maskHeight = height
      this.maskTexture?.destroy()
      this.maskTexture = this.device.createTexture({
        size: [width, height],
        format: 'r8unorm',
        usage: TEXTURE_USAGE_TEXTURE_BINDING | TEXTURE_USAGE_COPY_DST
      })
      this.maskAlpha = new Uint8Array(width * height)
      this.bindGroup = null
    }
    const data = mask.data
    const count = width * height
    if (this.maskAlpha.length !== count) this.maskAlpha = new Uint8Array(count)
    const soft = clamp01(softness)
    const thr = clamp01(threshold)
    const half = soft / 2
    const lo = thr - half
    const hi = thr + half
    for (let i = 0; i < count; i++) {
      const v = clamp01(data[i] ?? 0)
      let alpha = 0
      if (v > lo) {
        alpha = v >= hi || soft === 0 ? 1 : (v - lo) / (soft || 1)
      }
      this.maskAlpha[i] = Math.round(alpha * 255)
    }
    const bytesPerRow = Math.ceil(width / 256) * 256
    let upload: Uint8Array = this.maskAlpha
    if (bytesPerRow !== width) {
      const needed = bytesPerRow * height
      if (this.maskUpload.length !== needed) this.maskUpload = new Uint8Array(needed)
      for (let y = 0; y < height; y++) {
        this.maskUpload.set(this.maskAlpha.subarray(y * width, (y + 1) * width), y * bytesPerRow)
      }
      upload = this.maskUpload
    }
    if (!this.maskTexture) return
    this.device.queue.writeTexture(
      { texture: this.maskTexture },
      upload,
      { bytesPerRow, rowsPerImage: height },
      { width, height }
    )
  }
}
