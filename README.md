# Stream Template & XiaScreen PC Studio

Desktop streaming studio built with **Electron + TypeScript** combining webcam MediaPipe background cutout, custom backgrounds, Live2D avatar, live chat AI + Indonesian/Edge TTS, and optional integrated **XiaScreen** mobile screen capture + native C++20 RTMPS broadcasting. The PC Studio shows the **Phone Preview** and **Camera + Avatar Preview** as two separate views — the phone is never composited into the camera/avatar frame or the livestream output.

The Camera + Avatar preview is rendered by the **local GPU pipeline at HiDPI/device-pixel resolution**: a **WebGPU** camera cutout compositor (mirrored video + MediaPipe mask, automatic Canvas2D fallback), **WebGL2** Live2D avatar, and GPU-rasterized background/camera canvases. Electron is launched with `WebGPU`, `CanvasOopRasterization`, GPU rasterization, zero-copy and `ignore-gpu-blocklist` so the webcam/avatar preview stays sharp; the native helper emits only the separate phone preview frames and handles RTMPS encoding.

## Standalone Operation (Camera + Background + Live2D + OBS)

`stream-template` works completely standalone without XiaScreen native binaries:

```bash
npm ci
npm run typecheck
npm run build
npm run start
```

Press **F12** (or click **Clean view**) to hide the private side menu/titlebar and capture the clean stage in OBS via Window Capture. Press **Esc** or **F12** to bring the menu back.

## Side Menu

The studio menu sits on the side of the window instead of the top, so the area above the previews stays clean while the window is shared. Each item opens one panel; choose the open item again, or **Hide**, to leave only the narrow menu.

| Group | Menu | What it holds |
| --- | --- | --- |
| Sources | **Android** | Phone connection, approvals, pairing, paired phones, USB cable |
| Sources | **Camera** | Device, resolution, filter, mirror, background effect and image |
| Sources | **Avatar** | Motions and expressions |
| Program | **Scene** | Output size, layers, layout |
| Program | **Audio** | Microphone, AI voice and master mixer |
| Assistant | **Chat AI** | Auto-reply, TikTok LIVE source, persona, model |
| Assistant | **Voice** | Speech engine, voice, speed, test text |
| Output | **Livestream** | Go Live, destination, stream key, bitrate |
| Output | **Monitor** | FPS, program output, compositor, camera and avatar stats |

The look follows [shadcn/ui](https://ui.shadcn.com) (neutral, dark) without React or Tailwind: `src/renderer/src/style.css` starts with shadcn's own token names (`--background`, `--primary`, `--border`, `--radius`, …), so a dark theme generated for shadcn can be pasted over that block.

A dot on a menu item shows activity (for example a phone waiting for approval) without opening it. While live, **Stop** stays in the menu even when the panel is hidden. The pairing QR is shown only after opening **Android → Pair a new phone**.

## Integrated XiaScreen Studio Mode (Phone + Camera + Avatar + RTMPS)

When used inside the parent `XiaScreen` repository (or when `XIASCREEN_BIN` and `XIASCREEN_STUDIO_BIN` point to built binaries), launching the studio automatically discovers and supervises:

1. **Local XiaScreen phone receiver (`xiascreen --viewer browser --host 127.0.0.1`)** — runs in no-ADB direct consumer TLS 1.3 mode. USB cable AOA is opt-in and explicitly targeted by `<bus>:<address>` discovered safely via `--list-usb` (never blanket-probing unrelated USB devices).
2. **Isolated C++20 studio media pipeline (`xiascreen-studio`)** — receives compressed phone envelopes directly over private anonymous pipes, decodes phone video/audio natively (HW-first with SW fallback), emits a separate **PhonePreviewFrame** stream for the Phone Preview pane plus the **PreviewFrame** stream for the Camera + Avatar program, composites only Background + Camera cutout + Live2D avatar (GPU-preferred SDL3 target with CPU `libswscale` fallback), mixes program audio from opt-in Mic + TTS (phone audio stays muted/local-only), and broadcasts H.264 + AAC via TLS-verified `libavformat` RTMPS.

### Single-App Launch (from parent XiaScreen repo)

```bash
./scripts/run-studio.sh
```

Or build everything and launch:

```bash
./scripts/run-studio.sh --build-if-missing
```

### Binary Discovery Order

1. Explicit environment overrides: `XIASCREEN_BIN` and `XIASCREEN_STUDIO_BIN`
2. Parent XiaScreen build directories: `../build/{linux,windows}-{release,debug}/pc-bridge/`
3. Packaged app `resourcesPath/bin/`

If either native binary is missing, the app stays usable in standalone camera/background/avatar mode without crashing.

## Security & Privacy Guarantees

- **Clean program output**: Pairing QR codes, 6-digit SAS verification codes, paired device lists, USB device pickers, and stream key inputs live strictly in the private side menu panels and never appear in the composed program stream or OBS Window Capture (`F12`). The Phone Preview is a separate local view and is never part of the Camera + Avatar program or RTMPS broadcast.
- **Offline privacy**: Disconnecting or stopping phone capture immediately clears the Phone Preview pane to a neutral placeholder instead of freezing a private screen frame. The Camera + Avatar program never includes phone pixels, so a phone disconnect cannot leave stale phone content on air.
- **Stream key protection**:
  - RTMPS (`rtmps://`) with TLS certificate verification is enforced by default; unencrypted `rtmp://` is blocked for remote hosts and allowed only on explicit loopback (`127.0.0.1`) for local tests.
  - Stream keys and RTMPS URLs are excluded from `localStorage` (`data-no-persist` + `type="password"`), never placed in `argv`, environment variables, logs, or AI/chat/TTS requests, and delivered only just-in-time over private stdin pipes on explicit two-step **Go Live** confirmation.
  - Optional key saving uses Electron `safeStorage` (real OS keychain only; Linux `basic_text` fallback counts as unavailable) encrypting both destination URL and stream key in V2 format and strictly binding blank-key reuse to the exact intended destination; otherwise keys remain in volatile session memory with zero cleartext disk fallback.

## Testing & Verification

```bash
npm run typecheck
npm run build
npm test
```

`npm test` runs Node's built-in test runner against `tests/studio.test.ts` (protocol framing, bounded phone queue with IDR recovery, RTMPS/redaction rules, `safeStorage`-only secret store, binary discovery, loopback receiver bridge, and live native `xiascreen-studio` pipe tests when built).

## Optional Integrations

- **Live Chat AI**: Local `llama.cpp` server (`http://127.0.0.1:8080`) + optional TikTok LIVE relay.
- **TTS**: Online Edge TTS (free) or offline F5-TTS ONNX models in `resources/tts/f5-id/`.
- **Hardware Acceleration**: VA-API / NVENC / QSV / AMF / MediaFoundation encoders & decoders when supported by the host OS/FFmpeg, with automatic software fallback (`libx264` + CPU `libswscale`). `1080p @ 60 fps` is a tested synthetic/loopback target, not an operational guarantee; actual live throughput depends on host hardware and network conditions.

## Cross-Repo Branch Workflow

When modifying both `stream-template/` and the parent `XiaScreen` repository together:

1. Work on matching feature branches (e.g. `feat/stream-studio`) in both repos.
2. Commit changes in `stream-template/` first.
3. Update the submodule gitlink pin in the parent `XiaScreen` repository and commit parent changes together.
