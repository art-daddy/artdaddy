# QA's clips through the voice filter (QA's finding 1 on art-daddy/artdaddy#84)

Captured on 2 Dec 2026 by vad-app on the patched engine of vad-engine's build 46689647623 (whisper.cpp v1.9.2 with our
patch, Windows, the chip), with the pinned filter model `ggml-silero-v6.2.0.bin` and the app's model `ggml-small.bin`.
Everything is local; no vendor was called.

The inputs are QA's own (qa84-vad, its real-app run of 1 Dec 2026, 20:03 UTC), made 16 kHz mono 16-bit as the app
extracts audio. QA built them from Windows' voice (Zira), ffmpeg's `aevalsrc` music (the #278 recipe) and pink room tone:

- `x4`: 20 s of music, about 40 s of a cooking script, 20 s of music (80.4 s). In the app, word-by-word captions lost
  "a gentle boil" with the filter (the last sentence's words were moved onto the voice's end) and none without it.
- `pauses`: the same voice with pauses of 8 s to 25 s between sentences (77.0 s). In the app, word-by-word captions
  lost 8 words with the filter and 7 without it (the 7 are words whisper stamps at one time: a shipped loss, filed apart).

| File | Launch | What it shows |
| --- | --- | --- |
| `spans-x4.json`, `spans-pauses.json` | `--vad-spans-only --vad -vm <model> -vt 0.5 -vspd 144 -vsd 500 -vp 250 -vo 0.1` (the app's filter launch; `-vspd 100` gives the same spans) | where the filter heard voice: x4 from 19.94 s to 59.93 s, pauses in eight spans |
| `plain-x4.json`, `plain-pauses.json` | `-m ggml-small.bin -f <in> -ojf -of <out> -t 8 -l auto -mc 0 -bs 1 -bo 1` (the app's decode, no filter) | today's decode, which masking keeps: x4's last sentence "everything to a gentle boil." runs from 58.12 s to 80.32 s, over the outro; stderr said `auto-detected language: en` (p 0.990922 and 0.998172) |

The model path is rewritten to `C:\Users\me\...`.
