# Third-party components

ArtDaddy ships programs and libraries it did not write. They keep their own licenses, and
those licenses are why this application is distributed under the GPL: the bundled
ffmpeg builds are GPL, and a work that conveys them must be GPL-compatible.

Every installer carries the exact license text of each program, library, font and model in it, under
`resources/licences/`; the app shows them under **Help → About → Open-source licenses**. The list is written at build
time by `scripts/licences.mjs` from what is really staged, and the build stops when something has no text
(`scripts/licenceComponents.mjs` names the programs, fonts and models).

The programs below are independent executables that ArtDaddy launches as subprocesses ("sidecars") and talks to over
their command lines and standard streams. The libraries of the app itself are npm packages and Rust crates, listed in
the app.

## Bundled executables

| Component | Upstream | License |
| --- | --- | --- |
| ffmpeg / ffprobe (Windows, Linux) | [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) — `*-gpl` builds | **GPL-3.0-or-later** (these builds enable GPL components such as libx264) |
| ffmpeg / ffprobe (macOS) | [ffmpeg.martin-riedl.de](https://ffmpeg.martin-riedl.de/) | GPL (the build the app ships is checked for it) |
| whisper.cpp (`whisper-cli`) | [ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp) | MIT |
| yt-dlp | [yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp) | Unlicense, with bundled parts under their own licenses |
| Node.js (`artdaddy-browser`, runs the page browser) | [nodejs/node](https://github.com/nodejs/node) | MIT, with bundled parts under their own licenses |
| Playwright and its headless Chromium and ffmpeg | [microsoft/playwright](https://github.com/microsoft/playwright) | Apache-2.0; Chromium BSD-3-Clause and others; ffmpeg LGPL-2.1-or-later |
| Microsoft Visual C++ runtime (Windows, beside whisper-cli) | Microsoft | Microsoft's redistribution terms |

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

## A library the assistant uses

| Component | Upstream | License |
| --- | --- | --- |
| pdf.js 5.4.624, legacy build | [mozilla/pdf.js](https://github.com/mozilla/pdf.js), the npm package `pdfjs-dist` | Apache-2.0 |

The assistant's `read_file` tool uses pdf.js to read the text of a PDF. It is an npm dependency, built into the app
unmodified as a part the app loads only when a PDF is read, with its worker as a file of its own; its license ships in
the package (`node_modules/pdfjs-dist/LICENSE`). Word files are read by the app's own code on top of `fflate` (MIT),
which the app already uses for project bundles.

## Obtaining the source of bundled GPL components

The ffmpeg builds are unmodified upstream releases. The exact source of each bundled GPL program is linked in the app
(Help → About → Open-source licenses), at the projects above, which is where these binaries come from. If you cannot
get it there, open an issue at [art-daddy/artdaddy](https://github.com/art-daddy/artdaddy/issues) and we will give it
to you.

## Fonts and assets

The five fonts bundled for captions and titles (Anton, Bebas Neue, Oswald, Playfair Display, Poppins) are under the SIL
Open Font License 1.1; their texts are in the app's list.
