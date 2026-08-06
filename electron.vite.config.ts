import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'out/main',
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'tts.worker': resolve('src/main/tts.worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          // Main window bridge.
          index: resolve('src/preload/index.ts'),
          // Scraper injected into the docked chat WebContentsView; runs in the
          // isolated world of a third-party page (Restream), so it must stay a
          // separate bundle with no shared globals.
          chatview: resolve('src/preload/chatview.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    build: {
      outDir: 'out/renderer'
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@framework': resolve('vendor/cubism/src'),
        '@shared': resolve('src/shared')
      }
    },
    // Cross-origin isolation (COOP/COEP) is required so the renderer gets
    // SharedArrayBuffer, which onnxruntime-web's (only) threaded wasm build
    // needs to initialize its WebAssembly backend.
    server: {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless'
      }
    }
  }
})
