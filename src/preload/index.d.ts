import type { StreamTemplateApi } from './index'

declare global {
  interface Window {
    api: StreamTemplateApi
  }
}

export {}
