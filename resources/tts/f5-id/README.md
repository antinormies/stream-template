# TTS model assets (offline, Bahasa Indonesia)

This folder holds the F5-TTS ONNX model exported for offline Indonesian TTS.
Nothing here is committed except this README and `tts-manifest.json` — the large
binaries are fetched during setup (see steps below) and are git-ignored.

## Required files

| File | Source | Notes |
|------|--------|-------|
| `F5_Preprocess.onnx` | Exported via `DakeQQ/F5-TTS-ONNX` | 3-graph export of the Indo fine-tune |
| `F5_Transformer.onnx` | same | int8-quantized recommended to cut RAM |
| `F5_Transformer_webgpu.onnx` | `F5_Transformer.onnx` after cascade graph surgery | needed for WebGPU EP (see below) |
| `F5_Decode.onnx`      | same | Vocos decoder |
| `vocab.txt`           | from the fine-tune checkpoint | char -> id map (one token per line) |
| `ref_id.wav`          | short 3–10 s, 24 kHz, mono, 16-bit | default reference voice |
| `ref_id.txt`          | exact transcript of `ref_id.wav` | MUST match the audio |
| `tts-manifest.json`   | (committed) | model geometry + voice list |

## Why `F5_Transformer_webgpu.onnx` exists

**No longer used.** TTS now runs on the CPU EP (`src/main/tts.worker.ts`): this
machine's iGPU is also the display GPU, and a near-saturated WebGPU/Vulkan
inference pass froze the desktop for the whole generation. CPU inference keeps
the machine smooth. The `_webgpu` file is only needed if you re-enable the
WebGPU EP (it rewrites the transformer's 23-way `Split` into a chain of ≤8-wide
splits to fit WebGPU's 16 storage-buffers/shader limit). It can be deleted.

## How to produce them (one-time, Python + torch)

1. Pick a checkpoint: `PapaRazi/Ijazah_Palsu_V1` (stable Beta) or
   `Eempostor/F5-TTS-INDO-FINETUNE-V2`. Decide by ear.
2. Export to ONNX with `DakeQQ/F5-TTS-ONNX`
   (`Export_ONNX/F5_TTS/Export_F5.py`). Use `--prepro-input-type i16`,
   `--decoder-output-type f32`, `--nfe-step 32`, and int8 quantization to keep
   the transformer ~hundreds of MB instead of 1–1.5 GB fp32.
3. Drop the three `.onnx` files, `vocab.txt`, `ref_id.wav` and `ref_id.txt` here.
4. Verify `tts-manifest.json` values match the export (especially `hop_length`,
   `nfe_step`, `max_signal_length`, and the model file names).

The default reference voice must be license-compatible. Source it from the
fine-tune repo's example clip or a public-domain Indonesian recording, and log
the source/license here:

> ref_id.wav source: ___  license: ___

## Licensing

F5 base weights and the Indonesian fine-tunes are **CC-BY-NC**. Personal use
only — NOT commercial. The runtime code in `src/renderer/src/tts.ts` is MIT/this
repo's license; the model weights carry their own license.

## app:// wiring

In dev, the renderer fetches `app://resources/tts/f5-id/...`. `src/main/index.ts`
already serves `resources/` over the `app://` protocol, so no extra config is
needed. The `onnxruntime-web` wasm is bundled by Vite like any other dependency
(no separate copy step), and `resources/ort/` is no longer used. For a packaged
build you may need `extraResources` for `resources/` (models + ref voice).
