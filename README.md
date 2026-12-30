# TinyASR voice input for DeepSeek Harness

[![CI](https://github.com/mr-grant/dsh-voice-input/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mr-grant/dsh-voice-input/actions/workflows/ci.yml)
[![Security](https://github.com/mr-grant/dsh-voice-input/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/mr-grant/dsh-voice-input/actions/workflows/security.yml)
[![Dependency Review](https://github.com/mr-grant/dsh-voice-input/actions/workflows/dependency-review.yml/badge.svg?branch=main)](https://github.com/mr-grant/dsh-voice-input/actions/workflows/dependency-review.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[![TinyASR](https://img.shields.io/badge/model-TinyASR%20INT4-1f6f5c)](https://github.com/dkaraush/tinyasr)

A DeepSeek Harness (DSH) bundle that registers **TinyASR** as a local speech-to-text
provider (`tinyasr-local`) with the official **Voice Input** feature.

It does **not** fork or patch the official voice-input plugins. The official
`@deepseek-ai/dsh-experimental-voice-input-bundle` keeps ownership of the microphone
button, recording UI, settings and Remote API; this package only registers one more
`SpeechProvider` with `ctx.speechToText` and launches a private native worker process
built on TinyASR's Rust/C library and INT4 models.

```
@deepseek-ai/dsh-experimental-voice-input-bundle   (official UI + API + registry)
  ├─ speech-to-text-sensevoice    (official local provider)
  ├─ speech-to-text-deepseek      (official cloud provider)
  └─ speech-to-text-tinyasr       (this package, id: tinyasr-local)
@mr-grant/dsh-voice-input
```

## Features

- Local CPU transcription through a native Rust worker, with no Python or ONNX
  Runtime dependency for the plugin itself.
- TinyASR INT4 models (~30–38 MiB compressed per language pack), pinned to the
  Hugging Face revision `0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239` with SHA-256
  verification of both compressed and decompressed files.
- Default pack `en-ru-uk` covers English, Russian and Ukrainian; 38 packs / 75
  languages are listed in [`models.json`](models.json) (change `pack` in config).
- Spoken language identification through `tinylid` for the `auto` hint, with a
  configured fallback language.
- Optional paragraph formatting via `tinypar`.
- Preparation UI integration: download sources (`huggingface.co` / `hf-mirror.com`),
  byte progress, verify and load steps, cancellation and retry with cached files.
- Supports the official Voice Input provider picker and language menu unchanged.

## Requirements

- DeepSeek Harness `0.4.0-rc.2` (the voice-input API is experimental and may change).
- The official **Voice Input** bundle enabled in the profile
  (**Plugins → Voice Input**). It supplies the `speechToText` service, `/remote`
  speech API and UI.
- A native TinyASR worker for the host platform at an **explicit absolute path**
  configured through `workerPath`. The plugin does not guess a runtime path or
  bundle platform binaries; the worker source and platform builds live in a
  separate repository. A local Windows x64 dev build is kept at
  `<plugin-dir>\runtime\win32-x64\tinyasr-worker.exe` for verification;
  see [Native worker](#native-worker).
- ~45 MiB of disk after preparation for the default pack and support models
  (~80 MiB peak during download and decompression).

## Installation

### Desktop application

1. In **Plugins**, make sure **Voice Input** is enabled (if it is not listed yet,
   enable it from Plugins first).
2. **Plugins → Add plugin** and pick (or paste) this directory:
   `<plugin-dir>`.
3. Enable **TinyASR voice input** in the plugin list.
   Make sure the profile's `speech-to-text-tinyasr` config has `workerPath`
   pointing to the platform worker binary. The bundle patch ships a placeholder, so
   add an override in the profile's `cordis.patch.yml` with `providerId`, `pack`,
   `dataRoot` and the full `workerPath` (see [Configuration](#configuration)).
4. Open the TinyASR voice input details and click **Download and prepare**.
   The provider downloads `en-ru-uk.tzf`, `silero_vad.onnx`, `tinylid.bin` and
   `tinypar.tpar` into `<dsh-home>\speech-to-text\tinyasr\models\`, verifies them,
   and loads the native worker. `<dsh-home>` is the DSH home directory
   (`%USERPROFILE%\.dsh` on Windows, or `$DSH_HOME` if set).
5. In the Voice Input settings, choose **TinyASR (en-ru-uk)** in the provider list.
   With **Automatic**, the official bundle's `autoOrder` still lists only
   `deepseek-asr` and `sensevoice-local`; to include TinyASR in automatic selection,
   override the `speech-to-text` row in the profile's `cordis.patch.yml`:

```yaml
- id: speech-to-text
  config:
    defaultProvider: auto
    autoOrder: [tinyasr-local, sensevoice-local, deepseek-asr]
    language: auto
```

or simply persist the explicit choice with `defaultProvider: tinyasr-local`.

### Web/CLI profile

```powershell
dsh plugin --profile web add <plugin-dir>
```

Then add `@deepseek-ai/dsh-experimental-voice-input-bundle` and
`@mr-grant/dsh-voice-input` to `dsh.profile.bundles` in the profile's `package.json`
(if the official bundle is not selected yet), restart DSH, and use the same
**Download and prepare** flow in the UI. Set
`speech-to-text-tinyasr.config.workerPath` in the profile's `cordis.patch.yml` to
the full path of the matching worker binary for your platform.

### Verified test profile

A disposable profile used during development can be created with:

```powershell
dsh plugin --profile tinyasr-test add <plugin-dir>
# add @deepseek-ai/dsh-web-app and @deepseek-ai/dsh-experimental-voice-input-bundle
# to <dsh-home>\profiles\tinyasr-test\package.json bundles, add the
# speech-to-text-tinyasr workerPath override to its cordis.patch.yml, then:
dsh --profile tinyasr-test --no-open --port 0 --host 127.0.0.1
```

The provider was verified through the live DSH `speech/catalog`, `speech/prepare`
and `speech/transcribe` RPC methods with real `en-ru-uk` models and synthesized
English/Russian WAV recordings.

## Configuration

Defaults are in `lib/provider.js`. `workerPath` is **required** and must be an
absolute path; a missing or relative value rejects plugin activation. The bundle
patch inserts:

```yaml
- insert:
    - id: speech-to-text-tinyasr
      name: '@mr-grant/dsh-voice-input'
      config:
        providerId: tinyasr-local
        pack: en-ru-uk
        dataRoot: !!js dshHomePath('speech-to-text', 'tinyasr')
        workerPath: '<absolute-path-to-tinyasr-worker>'
```

The bundle patch ships a placeholder for `workerPath`; every profile must override
it with the full path of its platform worker binary.

Profile patch overrides replace the whole `config` object (not a field merge), so
an override that changes `workerPath` must repeat `providerId`, `pack` and
`dataRoot`. Example for a worker moved to another repository/platform:

```yaml
- id: speech-to-text-tinyasr
  name: '@mr-grant/dsh-voice-input'
  config:
    providerId: tinyasr-local
    pack: en-ru-uk
    dataRoot: !!js dshHomePath('speech-to-text', 'tinyasr')
    workerPath: '<absolute-path-to-tinyasr-worker>'
```

| Option | Default | Meaning |
|---|---|---|
| `providerId` | `tinyasr-local` | Registered provider id (must be unique; `auto` is reserved). |
| `pack` | `en-ru-uk` | One of the 38 pack names in `models.json`. |
| `languages` | pack languages | Advertised language hints; `auto` is always prepended. |
| `defaultLanguage` | first pack language | Fallback when `auto` + `tinylid` finds no speech. |
| `dataRoot` | required absolute path | Managed cache root (`models/`, `manifest.json`, `tmp/`). |
| `modelDirectory` | — | Existing directory containing `<pack>.tzf`; skips model downloads. |
| `vadModelPath` | — | Existing `silero_vad.onnx`; skips VAD download. |
| `lidModelPath` | — | Existing `tinylid.bin`; skips LID download. |
| `paraModelPath` | — | Existing `tinypar.tpar`; skips paragraph model download. |
| `workerPath` | **required** | Absolute path to the existing platform worker binary (for example `C:\tools\tinyasr-worker.exe` or `/opt/tinyasr-worker/tinyasr-worker`). Missing/relative values fail config validation; a missing file puts the provider in `failed`. |
| `beam` | `4` | TinyASR full-context beam width (1 = greedy, fastest). |
| `threads` | `2` | CPU worker threads. |
| `useLid` / `usePara` | `true` | Download and use `tinylid` / `tinypar`. |
| `modelOrigin` | — | Single explicit HTTP(S) origin; disables probing and fallback. |
| `modelOrigins` | HF + HF-Mirror | Origins probed before each download. |
| `modelProbeTimeoutMs` | `3000` | HEAD probe deadline per origin. |
| `maxAudioBytes` | `4194304` | Maximum WAV bytes accepted. |
| `prepareTimeoutMs` | `3600000` | Preparation deadline. |
| `inferenceTimeoutMs` | `120000` | One transcription deadline. |
| `graceMs` | `1000` | Worker termination grace period. |
| `maxPending` | `4` | Maximum queued transcriptions. |
| `maxLogBytes` | `65536` | Worker stderr tail retained for diagnostics. |
| `maxResponseBytes` | `131072` | Maximum worker stdout bytes. |
| `progressIntervalMs` | `100` | Download progress notification interval. |

## How it works

1. **Provider registration** — `index.js` injects `speechToText` and `subprocess`,
   then registers `{ info, preparation, transcribe }`. The client UI discovers the
   provider and its languages from the standard `SpeechSnapshot`; no official plugin
   is modified.
2. **Preparation** — `inspect()` on activation checks the cache without writing or
   downloading and publishes `standby` (cached) or `unprepared`. `prepare()` downloads
   `.gz` files into `dataRoot/tmp`, verifies the pinned compressed SHA-256, gunzips
   them while hashing, verifies the pinned decompressed SHA-256, publishes each file
   atomically, and runs the native worker `--check` (model + VAD + LID + paragraph
   load) before publishing `ready`. Partial files are removed on failure/cancel.
3. **Transcription** — the browser records a canonical 16 kHz mono PCM16 WAV and
   sends it through the official speech Remote. The provider validates the WAV and
   language hint, then spawns the configured absolute `workerPath` binary through
   `ctx.subprocess.spawn`, writes the WAV to stdin, and parses one JSON line from
   stdout. A fresh worker process is used per recording, so cancellation or timeout
   terminates the process cleanly; model load + inference for a 6.8 s clip takes
   ~0.5 s total and inference alone ~0.07 s on the test machine.
4. **Language** — TinyASR recognizes exactly one language per call. For `auto` the
   worker runs `tinylid` with the VAD-isolated speech and the model's languages; if no
   speech is detected it falls back to `defaultLanguage` (pack's first language).
   For explicit hints it passes the code directly to TinyASR.

## Native worker

The worker's Rust source (the `tinyasr-worker` wrapper plus its TinyASR dependency)
lives in a **separate repository**. This plugin repository contains the helper
build script [`scripts/build-tinyasr-worker.ps1`](scripts/build-tinyasr-worker.ps1)
and a local Windows x64 development binary at
`runtime/win32-x64/tinyasr-worker.exe` (excluded from the npm package `files`).
The plugin consumes the worker strictly through the required absolute `workerPath`
option and has no implicit runtime-path fallback. Set it in the profile config to
the full path of the platform binary, for example `C:\tools\tinyasr-worker.exe` or
`/opt/tinyasr-worker/tinyasr-worker`.

The helper script builds the worker from its external Cargo project. Upstream
[`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) provides the Rust library,
C API and models, but no such worker wrapper/build script:

```powershell
# -WorkerSource: Cargo project containing tinyasr-worker's Cargo.toml.
# Default output: <plugin>/runtime/<platform>-<arch>/ unless -OutputDirectory is supplied.
.\scripts\build-tinyasr-worker.ps1 -WorkerSource <path-to-worker-repo>
# Place the binary beside that repo and use the printed absolute path as workerPath:
.\scripts\build-tinyasr-worker.ps1 -WorkerSource <path-to-worker-repo> -OutputDirectory <path-to-worker-repo>\bin
```

- If `-WorkerSource` is omitted, the script looks for a `Cargo.toml` in `native/`
  beside the plugin root or in the script's own repo root, so it also works when
  copied into the worker repository's `scripts/` directory.
- `-Cargo` defaults to `%USERPROFILE%\.cargo\bin\cargo.exe`.
- Platform keys follow Node's `process.platform` / `process.arch`
  (`win32-x64`, `linux-x64`, `darwin-arm64`, ...).
- After building, set `workerPath` in the DSH profile to the printed absolute path.

The external worker must implement this CLI contract:

```
tinyasr-worker --check --asr <model.tzf> --vad <silero_vad.onnx> [--para <tinypar.tpar>] [--lid <tinylid.bin>] [--threads N]
tinyasr-worker --asr <model.tzf> --vad <silero_vad.onnx> --language <code|auto> [--default-language <code>] [--beam N] [--threads N] [--max-audio-bytes N] < recording.wav
```

- `--check` loads the models and prints
  `{"ok":true,"check":true,"languages":["en","ru","uk"],"lid":true,"para":true,"version":10}`.
- Transcription reads canonical 16 kHz mono PCM16 WAV from stdin and prints
  `{"ok":true,"text":"...","language":"en","requestedLanguage":"auto","audioSeconds":6.855,"inferenceSeconds":0.07,...}`.
- Handled failures print `{"ok":false,"code":"invalid-input"|"service-error","error":"..."}`
  and still exit 0; unexpected aborts leave stdout empty and are reported through the
  process outcome/stderr.

For cross-platform deployment, build the worker for each target in CI
(`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`) and
distribute the binaries separately (for example as release assets or a
platform-specific package), then point each profile's full `workerPath` at the
matching binary.

## Models

`models.json` is generated from the Hugging Face model tree at revision
`0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239`:

- `packs`: 38 `.tzf.gz` language packs with compressed size/SHA-256 and language codes.
- `assets`: `silero_vad.onnx.gz` (VAD, required), `tinylid.bin.gz` (spoken LID,
  optional via `useLid: false`), `tinypar.tpar.gz` (paragraph formatting, optional
  via `usePara: false`).
- Pinned decompressed hashes are recorded for `en-ru-uk.tzf`, `silero_vad.onnx`,
  `tinylid.bin` and `tinypar.tpar`; other packs record their decompressed digest in
  `dataRoot/manifest.json` on first verified download.

Model cache layout:

```
<dsh-home>\speech-to-text\tinyasr\
  models\
    en-ru-uk.tzf
    silero_vad.onnx
    tinylid.bin
    tinypar.tpar
  manifest.json
  tmp\
```

## Tests

```powershell
# Unit tests always run; integration tests need downloaded models + a canonical WAV.
$env:TINYASR_TEST_ASSETS = "$env:TEMP\tinyasr-assets"   # en-ru-uk.tzf(.gz), silero_vad.onnx(.gz), tinylid.bin(.gz), tinypar.tpar(.gz), sample-en-canonical.wav
$env:TINYASR_TEST_WORKER = "<plugin-dir>\runtime\win32-x64\tinyasr-worker.exe" # optional; defaults to runtime/<platform>-<arch>/
node --test test/provider.test.js
```

The suite covers config validation, catalog pinning, WAV validation, provider
registration, required absolute `workerPath` validation (missing file → `failed`),
cached inspection and real transcription, full download/verify/decompress/load
preparation from a local HTTP origin, and preparation cancellation.

## CI and security

Every push to `main` and every pull request runs:

- **CI** (`ci.yml`) — `npm test` on Ubuntu, Windows and macOS with Node 22 and 24
  (integration tests skip when the external worker/models are not present), plus
  JavaScript syntax, JSON metadata and PowerShell build-script syntax checks.
- **Security** (`security.yml`) — gitleaks secret scan, `npm audit` dependency
  audit and CodeQL (`javascript-typescript`, `security-and-quality`).
- **Dependency Review** (`dependency-review.yml`) — reviews dependency changes in
  pull requests.

Dependabot (`.github/dependabot.yml`) keeps GitHub Actions versions up to date.

## Limitations

- The official DSH voice-input UI is **record → stop → insert transcript**; streaming
  captions or always-on microphone are not part of the official provider interface
  and this plugin does not add them.
- One provider row handles one model pack at a time. To expose several packs at once,
  add more plugin rows with distinct ids/packs (for example `speech-to-text-tinyasr-zh`
  with `providerId: tinyasr-zh`, `pack: zh`).
- Only build or install a worker binary you trust; it runs as a host process outside
  the workspace sandbox, like the official local provider.
- The worker source and platform builds are maintained in a separate repository.
  This checkout keeps only the helper build script and a local
  `runtime/win32-x64/tinyasr-worker.exe` dev artifact for verification; point
  `workerPath` at the matching binary for every other platform.
- The DSH voice-input API is experimental (`0.4.0-rc.2`); a future DSH update may
  require changes in the provider implementation.

## Licenses

- Plugin source: MIT (see [LICENSE](LICENSE)).
- TinyASR models: Apache-2.0
  ([TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR));
  the TinyASR library in the separate worker repository is Apache-2.0
  ([dkaraush/tinyasr](https://github.com/dkaraush/tinyasr)).
- The upstream `mrfakename/tinyasr` Hugging Face Space README claims GPL-3.0 for its
  WASM demo files; this plugin does not copy those files and uses the Apache-2.0
  models from `TelegramMessenger/TinyASR` and the external worker's Apache-2.0
  TinyASR library.
