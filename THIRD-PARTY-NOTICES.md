# Third-party components

ArtDaddy ships several programs it did not write. They keep their own licenses, and
those licenses are why this application is distributed under the GPL: the bundled
ffmpeg builds are GPL, and a work that conveys them must be GPL-compatible.

Apart from the one library under "A library inside the application" below, nothing here is linked into the application. Each is an independent
executable that ArtDaddy launches as a subprocess ("sidecar") and communicates with
over its command line and standard streams.

## Bundled executables

| Component | Upstream | License |
| --- | --- | --- |
| ffmpeg / ffprobe (Windows, Linux) | [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) — `*-gpl` builds | **GPL-3.0-or-later** (these builds enable GPL components such as libx264) |
| ffmpeg / ffprobe (macOS) | [ffmpeg.martin-riedl.de](https://ffmpeg.martin-riedl.de/) | GPL or LGPL depending on the build; see the upstream page |
| whisper.cpp (`whisper-cli`) | [ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp) | MIT |
| yt-dlp | [yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp) | Unlicense |

`scripts/fetch-sidecars.mjs` downloads these at build time from the URLs above; they
are not committed to this repository.

## Speech model

The model weights the app downloads are OpenAI's Whisper models converted to the ggml format by the whisper.cpp
project and published at [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp), whose model card
declares the MIT license. Whisper is MIT, Copyright (c) 2022 OpenAI; whisper.cpp is MIT, Copyright (c) 2023-2026 The
ggml authors.

The weights are not bundled in the installer and are not committed to this repository. The app downloads them on first
use from that upstream repository or, when it is unavailable, from an unmodified copy that ArtDaddy hosts at
`models.artdaddy.app`. Wherever the bytes come from, the app uses a file only after its size and SHA-256 equal the
values pinned in `src/tools/modelManifest.ts`.

## Voice filter model

Before the speech engine transcribes, a voice filter marks where someone is talking. It is Silero VAD v6.2.0
([snakers4/silero-vad](https://github.com/snakers4/silero-vad)), MIT, Copyright (c) 2020-present Silero Team, converted
to the ggml format by the whisper.cpp project and published at
[ggml-org/whisper-vad](https://huggingface.co/ggml-org/whisper-vad), whose model card declares the MIT license.

The file, `ggml-silero-v6.2.0.bin`, is bundled in the installer unmodified, under `resources/speech/`, and is not
committed to this repository. `scripts/fetch-sidecars.mjs` downloads it at build time from that upstream repository and
stages it only when its size and SHA-256 equal the values pinned in `src/tools/speechVoiceFilter.ts`.

The `whisper-cli` that runs it is built from whisper.cpp's source by this repository's workflows, with the small changes
in `scripts/smoke-whisper.mjs`.

## A library inside the application

| Component | Upstream | License |
| --- | --- | --- |
| pdf.js 5.4.624, legacy build (`pdf.min.mjs`, `pdf.worker.min.mjs`) | [mozilla/pdf.js](https://github.com/mozilla/pdf.js), as published in the npm package `pdfjs-dist` | Apache-2.0 |

The assistant's `read_file` tool uses pdf.js to read the text of a PDF. The two files ship unmodified in
`public/pdfjs/` with pdf.js's license beside them (`public/pdfjs/LICENSE`); their SHA-256 hashes equal those of the
same files in `pdfjs-dist@5.4.624`. The app loads them only when a PDF is read. Word files are read by the app's own
code on top of `fflate` (MIT), which the app already uses for project bundles.
## Obtaining the source of bundled GPL components

The ffmpeg builds are unmodified upstream releases. Their corresponding source is
published by the projects linked above, which is where these binaries come from.
If you need a copy and cannot obtain it from upstream, open an issue and we will
point you at the exact release the build came from.

## Fonts and assets

Fonts bundled for captions and titles carry their own licenses; see
`src-tauri/resources/` for the files shipped with a release.
