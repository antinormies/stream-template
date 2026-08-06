# AGENTS.md

Electron + TypeScript streaming app: camera → AI background replacement (MediaPipe) + Live2D avatar, offline TTS, and an AI live-chat responder (docked chat browser → llama.cpp → TTS). Both AI features are uncommitted work-in-progress.

## Verify before committing
- **There is no lint or test script.** The only gate is `npm run typecheck` (tsc over the `node`, `preload` and `web` projects), then `npm run build`. Always run typecheck after edits.
- `git status` first: the TTS feature (`src/renderer/src/tts.ts`, `resources/tts/`, `scripts/`, plus `package.json`/`electron.vite.config.ts`/`index.html`/`main.ts`/`style.css`) and the live-chat feature (`src/main/chatview.ts`, `src/main/llm.ts`, `src/preload/chatview.ts`, `src/shared/chat.ts`, `src/renderer/src/chatbot.ts`) are **uncommitted work-in-progress on disk**, not part of the last commit.

## Commands
- `npm run dev` — electron-vite dev (renderer served over `ELECTRON_RENDERER_URL`)
- `npm run build && npm run start` — build to `out/`, preview the packaged-feel run
- `npm run typecheck` — three tsc projects: `tsconfig.node.json` (main + shared), `tsconfig.preload.json` (preloads, DOM+Node libs), `tsconfig.web.json` (renderer)
- `npm run copy-ort-wasm` — copies onnxruntime-web dist into `resources/ort/`. **Run after `npm install` / any `onnxruntime-web` upgrade** (ort wasm is gitignored; renderer loads it at runtime).
- Dev/debug launch without Vite: `npx electron out/main/index.js --remote-debugging-port=9222`
- LLM backend (not started by the app): `~/.llamacpp/llama-server -m ~/.llamacpp/models/gemma-4-E4B-it-Q4_K_M.gguf --host 127.0.0.1 --port 8080 -c 4096 -np 2`

## Layout & wiring
- Three electron-vite processes: `src/main` (window + custom protocol), `src/preload`, `src/renderer` (UI). Build output → `out/`, entry `out/main/index.js`.
- **Two preload bundles** (`electron.vite.config.ts` `preload.rollupOptions.input`): `index` for the main window, `chatview` for the docked chat page. Preloads are typechecked by their own tsconfig because they need DOM *and* Node libs; `src/main` must not import them (only `src/shared/chat.ts`).
- Custom `app://` protocol (`src/main/index.ts`) serves assets the renderer fetches. `app://resources/<path>` maps to the repo `resources/` dir (dev) / `resourcesPath/resources` (packaged); `app://bg/<path>` = user backgrounds in `userData/backgrounds`. **No extra routing config needed for new `resources/` files.** MIME table is keyed by extension (no `.onnx`/`.wav` — those load via `fetch().arrayBuffer()`, fine).
- Path aliases: `@renderer` → `src/renderer/src`, `@framework` → `vendor/cubism/src` (vendored Cubism SDK TS, compiled directly), `@shared` → `src/shared`. Don't hand-edit the framework.
- Renderer `index.html` loads the Live2D core as a **global `<script>`** (`app://resources/vendor/live2dcubismcore.min.js`); it is not an import.
- Renderer modules (all under `src/renderer/src/`): `main.ts` entry/wiring, `camera.ts`, `segmentation.ts` (MediaPipe selfie segmenter), `compositor.ts`, `view.ts` (drag/scale preview layers), `avatar.ts` (Live2D), `tts.ts` (TTS IPC client), `chatbot.ts` (comment → LLM → speech queue).
- **Two TTS engines** selected by `#sel-tts-engine` (renderer, persisted): `online` (Fish Audio, `src/main/fish-tts.ts`) and `local` (F5-TTS ONNX worker, `src/main/tts.ts`). `tts:speak` IPC carries `engine` and routes in `src/main/index.ts`; both return the same `{ samples, sampleRate }` so renderer playback/lip-sync are engine-agnostic. `tts:info` reports whether the online engine is configured.

## Live chat AI pipeline
- Flow: docked `WebContentsView` (Restream chat page) → `src/preload/chatview.ts` MutationObserver → `chatview:message` IPC → `src/main/chatview.ts` → `chat:comment` → renderer `chatbot.ts` → `llm:chat` IPC → `src/main/llm.ts` (llama-server HTTP) → `tts:speak` → audio + Live2D lip-sync.- The chat browser is a **native child view, not a DOM element**: CSS cannot position or hide it. The renderer measures `#chat-dock` and pushes the rect via `chatSetBounds` (a `ResizeObserver` + `resize` listener keep it in sync), and streaming mode must call `chatSetVisible(false)` or the view is captured by OBS.
- Scraper selector order: explicit selectors (Restream defaults `.message-item`/`.message-sender`/`.message-text` in `src/shared/chat.ts`) → structural auto-detect when they match nothing → element picker. Messages already on screen at attach are marked seen so the backlog is never answered, and emission is debounced 250 ms because chat UIs insert an empty row before filling its text.
- The chat view uses the `persist:chatview` partition (login survives restarts) and a UA with the Electron token stripped, or identity providers refuse the sign-in.
- **llama-server is not spawned by the app** — it must already be running. `src/main/llm.ts` normalizes `host:port`, bare hosts and trailing `/v1`, and returns setup instructions on ECONNREFUSED.
- LLM calls live in the **main** process: the renderer CSP only allows `app://` and localhost, and this keeps the pipeline independent of renderer origin rules.

## Gotchas
- `onnxruntime-web` is excluded from Vite `optimizeDeps` (`electron.vite.config.ts`) — do not remove; its wasm is served at runtime via `app://resources/ort/`.
- `tts.ts` (renderer) is just an IPC client; inference never runs in the renderer. The F5-TTS engine runs in a **separate OS process** via Electron `utilityProcess.fork` (`src/main/tts.ts` → `out/main/tts.worker.js`), communicated over `process.parentPort`; `src/main/tts.worker.ts` also supports plain-node `worker_threads` for standalone testing via a channel shim. Don't move inference back into the main process — `ort.run()` blocks its thread and saturates the iGPU.
- **TTS is the pipeline bottleneck — for the local engine only**: ~18 s per short utterance on the CPU EP (measured, 8 nfe steps, ~3–4 s of audio) versus ~2 s for a gemma reply. The **online (Fish Audio) engine** flips this: measured TTFB ~0.3–0.5 s, full render ~1.2 s (21 ch) / ~2.5 s (96 ch) / ~6–7 s (267 ch), and near-zero app memory (no onnx model in RAM). The local worker is only ever spawned when the `local` engine is actually used — Keep the online engine selected unless offline. `chatbot.ts` is deliberately lossy: shallow queue (`queueMax: 2`), drop-oldest, per-viewer cooldown, and a `maxAgeSec` staleness check applied both on submit and on dequeue. Do not "fix" the skipped comments by growing the queue — replies would land long after the moment passed.
- Need internet for online TTS. Fish `s2.1-pro-free` key lives in `.env` (`fish_audio_key`, gitignored) as env `FISH_AUDIO_KEY`; `src/main/fish-tts.ts` loads it (dev cwd). No key → online option is disabled in the UI → local F5 is used. No voice `reference_id` is sent yet (Fish default voice; auto-detects language incl. Indonesian).
- The TTS worker intermittently dies with **exit 133 (SIGTRAP)** under heavy combined load (camera + segmentation + Live2D + docked chat page). It did not reproduce with TTS alone. `TtsEngine.recover()` re-forks and retries each in-flight job once (`MAX_ATTEMPTS`) — verified by `kill -TRAP`ing the worker mid-synthesis; the main window also reloads on `render-process-gone`. This only applies to the local engine.
- TTS model assets (`F5_Preprocess.onnx`, `F5_Transformer.onnx`, `F5_Transformer_webgpu.onnx`, `F5_Decode.onnx`, `vocab.txt`, `ref_id.wav`) are **gitignored and not committed** — must be produced manually (F5-TTS→ONNX export; see `resources/tts/f5-id/README.md`). Until they exist, TTS "speak" errors. `ref_id.txt`/`tts-manifest.json` must match the export geometry (`hop_length`, `nfe_step`, `max_signal_length`).
- TTS inference runs on the **CPU EP** (`tts.worker.ts`). The WebGPU/Vulkan path was retired: the iGPU is also the display GPU, and a saturated inference pass froze the desktop for the whole generation. `F5_Transformer_webgpu.onnx` is now unused (it exists only for the WebGPU EP); the plain transformer is loaded.
- Replies are constrained twice: the system prompt (`SPEECH_GUARDRAILS`, no emoji/markdown/digits — the TTS front-end cannot pronounce them) and `sanitizeForSpeech()`. `max_tokens` is derived from the character budget so gemma stops early instead of producing text that is then truncated.
- Segmentation GPU delegate (`segmentation.ts`) can return zero masks in Electron/WebGL — CPU preferred, GPU only fallback.
- Live2D avatar canvas is created with `preserveDrawingBuffer: true` (`avatar.ts`) so the compositor can `drawImage` it; keep that flag.
- Segmentation/selfie model + MediaPipe wasm live in `resources/models/` and `resources/wasm/`, loaded over `app://`.
- TypeScript is `^7` (wasm tsc, `allowScripts` in `package.json`).
