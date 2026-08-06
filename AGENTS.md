# AGENTS.md

Electron + TypeScript streaming app: camera → AI background replacement (MediaPipe) + Live2D avatar, with an uncommitted offline TTS feature.

## Verify before committing
- **There is no lint or test script.** The only gate is `npm run typecheck` (tsc over the `node` and `web` projects), then `npm run build`. Always run typecheck after edits.
- `git status` first: the TTS feature (`src/renderer/src/tts.ts`, `resources/tts/`, `scripts/`, plus `package.json`/`electron.vite.config.ts`/`index.html`/`main.ts`/`style.css`) is **uncommitted work-in-progress on disk**, not part of the last commit.

## Commands
- `npm run dev` — electron-vite dev (renderer served over `ELECTRON_RENDERER_URL`)
- `npm run build && npm run start` — build to `out/`, preview the packaged-feel run
- `npm run typecheck` — `tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.web.json`
- `npm run copy-ort-wasm` — copies onnxruntime-web dist into `resources/ort/`. **Run after `npm install` / any `onnxruntime-web` upgrade** (ort wasm is gitignored; renderer loads it at runtime).
- Dev/debug launch without Vite: `npx electron out/main/index.js --remote-debugging-port=9222`

## Layout & wiring
- Three electron-vite processes: `src/main` (window + custom protocol), `src/preload`, `src/renderer` (UI). Build output → `out/`, entry `out/main/index.js`.
- Custom `app://` protocol (`src/main/index.ts`) serves assets the renderer fetches. `app://resources/<path>` maps to the repo `resources/` dir (dev) / `resourcesPath/resources` (packaged); `app://bg/<path>` = user backgrounds in `userData/backgrounds`. **No extra routing config needed for new `resources/` files.** MIME table is keyed by extension (no `.onnx`/`.wav` — those load via `fetch().arrayBuffer()`, fine).
- Path aliases: `@renderer` → `src/renderer/src`, `@framework` → `vendor/cubism/src` (vendored Cubism SDK TS, compiled directly). Don't hand-edit the framework.
- Renderer `index.html` loads the Live2D core as a **global `<script>`** (`app://resources/vendor/live2dcubismcore.min.js`); it is not an import.
- Renderer modules (all under `src/renderer/src/`): `main.ts` entry/wiring, `camera.ts`, `segmentation.ts` (MediaPipe selfie segmenter), `compositor.ts`, `view.ts` (drag/scale preview layers), `avatar.ts` (Live2D), `tts.ts` (TTS).

## Gotchas
- `onnxruntime-web` is excluded from Vite `optimizeDeps` (`electron.vite.config.ts`) — do not remove; its wasm is served at runtime via `app://resources/ort/`.
- `tts.ts` (renderer) is just an IPC client; inference never runs in the renderer. The F5-TTS engine runs in a **separate OS process** via Electron `utilityProcess.fork` (`src/main/tts.ts` → `out/main/tts.worker.js`), communicated over `process.parentPort`; `src/main/tts.worker.ts` also supports plain-node `worker_threads` for standalone testing via a channel shim. Don't move inference back into the main process — `ort.run()` blocks its thread.
- TTS model assets (`F5_Preprocess.onnx`, `F5_Transformer.onnx`, `F5_Decode.onnx`, `vocab.txt`, `ref_id.wav`) are **gitignored and not committed** — must be produced manually (F5-TTS→ONNX export; see `resources/tts/f5-id/README.md`). Until they exist, TTS "speak" errors. `ref_id.txt`/`tts-manifest.json` must match the export geometry (`hop_length`, `nfe_step`, `max_signal_length`).
- TTS inference runs on the **CPU EP** (`tts.worker.ts`). The WebGPU/Vulkan path was retired: this machine's iGPU is also the display GPU, and saturating it froze the desktop for the whole generation. CPU keeps the machine smooth (GPU stays 3–7% during synthesis) at the cost of slower speech. `intraOpNumThreads` = half the physical cores — leave the rest for the renderer's MediaPipe segmentation. The `F5_Transformer_webgpu.onnx` cascade variant is no longer used (WebGPU-only; can be deleted).
- Generated speech is paced at `NATURAL_CHARS_PER_SEC = 14` (tts.worker.ts) instead of inheriting the reference clip's fast tempo, which otherwise makes output rushed/mumbled. The Quality slider maps to denoising `nfeSteps` (default 8) — fewer steps = shorter freeze window but slightly rougher audio.
- Segmentation GPU delegate (`segmentation.ts`) can return zero masks in Electron/WebGL — CPU preferred, GPU only fallback.
- Live2D avatar canvas is created with `preserveDrawingBuffer: true` (`avatar.ts`) so the compositor can `drawImage` it; keep that flag.
- Segmentation/selfie model + MediaPipe wasm live in `resources/models/` and `resources/wasm/`, loaded over `app://`.
- TypeScript is `^7` (wasm tsc, `allowScripts` in `package.json`).