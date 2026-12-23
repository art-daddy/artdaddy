# Voice-filter fixtures (art-daddy/backlog#318, #278)

Real output of the speech engine with its voice filter on, captured once on 1 Dec 2026, for the unit tests that
script the engine. Each case has the engine's JSON (`-ojf`) and its stderr.

| Files | Input | Engine | What it shows |
| --- | --- | --- | --- |
| `music.json`, `music.stderr.txt` | M1: 32.8 s of music with no voice | patched, graphics chip | `speech.found` false, `spans` [], `result.language` null, no sentences, one launch |
| `music.cpu.json`, `music.cpu.stderr.txt` | M1 | patched, processor (`-ng`) | the same on the processor path |
| `speech.json`, `speech.stderr.txt` | S1: 64.6 s of English speech over faint room tone | patched, chip | `found` true; word times on the file's own clock |
| `intro-outro.json`, `intro-outro.stderr.txt` | X4: 20 s of M1, 40 s of S1, 20 s of M1 | patched, chip | the first word at 21.78 s (the voice starts at 21.72 s); spans on the file's clock |
| `batch.1-S2.json`, `batch.2-M1.json`, `batch.3-S3a.json`, `batch.stderr.txt` | one engine run of three files: S2, M1, S3a | patched, chip | a file with no voice in the middle of a batch: its own `found` false and language null, and the next file reports its own spans |
| `unpatched-intro-outro.json`, `unpatched-intro-outro.stderr.txt` | X4 | unpatched, chip | the control: no `speech` block, and word times on the filter's shortened clock (the first word at 0.14 s instead of 21.78 s) |
| `unpatched-music.json`, `unpatched-music.stderr.txt` | M1 | unpatched, chip | the control: no `speech` block and `result.language` "en" for a file with no voice |

## MASK (`mask/`): the filter's spans alone, and today's decode

For the other way to use the filter (the scrum master's MASK, 1 Dec): a first launch with `--vad-spans-only` runs the
filter alone (no model, no decode) and writes only `{"speech": {"filter", "found", "spans"}}`; a file with no voice
stops there. A file with voice is then decoded exactly as today (no `--vad`), and a sentence is kept when it overlaps
a span.

| Files | Input | What it shows |
| --- | --- | --- |
| `mask/spans-music.json`, `.stderr.txt` | M1 | `found` false, `spans` [], no model loaded, nothing decoded |
| `mask/spans-speech.json`, `.stderr.txt` | S1 | one span [1480, 63260], the same as `--vad` writes |
| `mask/spans-intro-outro.json`, `.stderr.txt` | X4 | [[21640, 59390], [59720, 61310]] |
| `mask/spans-batch.{1-S2,2-M1,3-S3a}.json`, `mask/spans-batch.stderr.txt` | S2, M1, S3a in one run | each file its own record; the music in the middle `found` false |
| `mask/plain-speech.json`, `mask/plain-intro-outro.json`, `mask/plain-batch.{1-S2,2-S3a}.json` (+ `.stderr.txt`) | S1, X4, S2 and S3a | today's decode of the same files (no filter), to be masked with the spans above |
| `mask/dl-speech.json`, `.stderr.txt` | S1 | the filter's launch of a run whose language is left to the engine (art-daddy/backlog#325): `-oj -l auto -dl` with the filter. The same span as the filter alone, `result.language` "en", no sentences; stderr says `auto-detected language: en (p = 0.998311)` |
| `mask/dl-music.json`, `.stderr.txt` | M1 | the same launch: `found` false, `result.language` null, and no detection line |

The `dl-*` files were captured on 23 Dec 2026 with the engine the app ships (`artdaddy-whisper-cli` of the app's 0.32.1,
whisper.cpp v1.9.2 with our patch), the app's `ggml-small.bin` on the graphics chip (AMD Radeon 780M) at `-t 4`, the
filter's settings of the app (`-vspd 144`), and the app's own arguments for that launch (`-m`, `-f`, `-of`, `-t`, then
`voiceLanguageArgs` of `speechVoiceFilter.ts`); one launch for each file, S1 16.2 s and M1 5.2 s on a busy computer.

Made with the engine of `whisper-windows.yml` run 46689647623 (branch `work/vad-engine` at d4784e14: the filter on
one thread and `--vad-spans-only`), the same filter settings, and the app's own arguments for the decode. They were
captured with the design's `-vspd 250`; the same launches at the app's `-vspd 144` (and at 160 and 100) give the very
same spans for S1, X4, S2, M1 and S3a (checked 2 Dec 2026), so they hold for the setting the app ships.

## How they were made

- **Patched engine:** whisper.cpp v1.9.2 with the voice-filter JSON patch (`patchWhisperVadJson` in
  `scripts/smoke-whisper.mjs`), built by `.github/workflows/whisper-windows.yml` (run 46659844150, branch
  `work/vad-engine` at 4bd9ed38, not published).
- **Unpatched engine:** the build the app ships today, release `whisper-vulkan-v1.9.2-sdk1.4.357.0-b3`.
- **Models:** `ggml-small.bin` (the app's), and the voice filter `ggml-silero-v6.2.0.bin` (885,098 bytes).
- **Arguments:** the app's own, as `transcribe.ts` builds them (`-m`, each `-f`, `-ojf`, each `-of`, `-t 8 -l auto
  -mc 0 -bs 1 -bo 1`), plus the filter's: `--vad -vm <filter> -vt 0.5 -vspd 250 -vsd 500 -vp 250 -vo 0.1`, and
  `-ng` for the processor case.
- **Inputs:** 16 kHz mono WAV, as the app extracts it. M1 is the music recipe of `speechMusic.smoke.e2e.ts`. S1 is
  ffmpeg's `flite` voice `slt` reading a short cooking script over pink room tone. X4 joins them. S2 is
  `__fixtures__/speech/spoken.ogg`. S3a is `flite` sentences after 2 s of faint pink room tone.
- **Paths** are rewritten to the app's own layout (`C:\Users\me\...`, `C:\Program Files\ArtDaddy\resources\...`).
- **Timings** in the stderr files come from a busy computer (AMD Radeon 780M). They are not timing evidence.
