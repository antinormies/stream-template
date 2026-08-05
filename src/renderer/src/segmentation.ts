import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision'

export interface SegmenterHandle {
  /** Soft foreground mask at model output resolution, or null when frame had no subject. */
  segment(video: HTMLVideoElement, timestampMs: number): Promise<Float32Array | null>
  delegate: string
}

const WASM_PATH = 'app://resources/wasm'
const MODEL_PATH = 'app://resources/models/selfie_segmenter.tflite'

export async function createSegmenter(): Promise<SegmenterHandle> {
  const vision = await FilesetResolver.forVisionTasks(WASM_PATH)

  let lastError: unknown
  for (const delegate of ['GPU', 'CPU'] as const) {
    try {
      const gpuCanvas = document.createElement('canvas')
      gpuCanvas.width = 1
      gpuCanvas.height = 1
      const segmenter = await ImageSegmenter.createFromOptions(vision, {
        baseOptions: { modelAssetPath: MODEL_PATH, delegate },
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true,
        canvas: gpuCanvas
      })

      return {
        delegate,
        segment: async (video, timestampMs) => {
          const result = segmenter.segmentForVideo(video, timestampMs)
          const mask = result.confidenceMasks?.[0]
          if (!mask) return null
          const out = mask.getAsFloat32Array()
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
