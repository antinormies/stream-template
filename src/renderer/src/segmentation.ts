import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision'

export interface SegmentMask {
  /** Soft foreground values in row-major order, width x height. */
  data: Float32Array
  width: number
  height: number
}

export interface SegmenterHandle {
  /** Soft foreground mask, or null when the frame had no subject. */
  segment(video: HTMLVideoElement, timestampMs: number): Promise<SegmentMask | null>
  delegate: string
}

const WASM_PATH = 'app://resources/wasm'
const MODEL_PATH = 'app://resources/models/selfie_segmenter_landscape.tflite'

export async function createSegmenter(): Promise<SegmenterHandle> {
  const vision = await FilesetResolver.forVisionTasks(WASM_PATH)

  let lastError: unknown
  for (const delegate of ['CPU', 'GPU'] as const) {
    try {
      const options: Parameters<typeof ImageSegmenter.createFromOptions>[1] = {
        baseOptions: { modelAssetPath: MODEL_PATH, delegate },
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true
      }
      if (delegate === 'GPU') {
        // GPU-backed masks read back as zeros via getAsFloat32Array() in
        // several Electron/WebGL environments, so GPU is a last resort only.
        const gpuCanvas = document.createElement('canvas')
        gpuCanvas.width = 1
        gpuCanvas.height = 1
        options.canvas = gpuCanvas
      }
      const segmenter = await ImageSegmenter.createFromOptions(vision, options)

      return {
        delegate,
        segment: async (video, timestampMs) => {
          const result = segmenter.segmentForVideo(video, timestampMs)
          const mask = result.confidenceMasks?.[0]
          if (!mask) return null
          const data = mask.getAsFloat32Array()
          const out = { data, width: mask.width, height: mask.height }
          mask.close()
          return out
        }
      }
    } catch (err) {
      console.error(`[stream] ${delegate} delegate init failed:`, err)
      lastError = err
    }
  }
  throw lastError
}
