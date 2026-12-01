# Short answers through the voice filter (review round 2, item 5)

Captured on 2 Dec 2026 by vad-app on the patched engine of vad-engine's build 46689647623 (whisper.cpp v1.9.2 with our
patch, Windows, the chip), with the pinned filter model `ggml-silero-v6.2.0.bin`. Everything is local: the system's own
voice (SAPI) and the app's own engine; no vendor was called.

The two answers are SAPI's voice at rate 5 saying "No." and "Hi.", each given a second of quiet before and after (ffmpeg
`adelay` and `apad`) and made 16 kHz mono 16-bit, as the app extracts audio: about 2.65 s each, with about 220 ms of
voice. The music is vad-lab's M1, the #278 music recipe (32.8 s, no voice).

| File | Launch | What it shows |
| --- | --- | --- |
| `spans-no.vspd250.json`, `spans-hi.vspd250.json` | `--vad-spans-only --vad -vm <model> -vt 0.5 -vspd 250 -vsd 500 -vp 250 -vo 0.1` (the design's settings) | `found: false`: the answer is shorter than the shortest speech the filter keeps, so the file would be kept as no speech and never decoded |
| `spans-no.vspd160.json`, `spans-hi.vspd160.json` | the same with `-vspd 160` (the app's setting) | `found: true`, one span each (padding included) |
| `spans-music.vspd160.json` | M1 with `-vspd 160` | `found: false`: the music still has no voice |
| `spans-music.vspd50.json` | M1 with `-vspd 50` | `found: true`: too short a minimum hears voice in the music |
| `plain-no.json` | `-m ggml-small.bin -f <no> -ojf -of <out> -t 8 -l auto -mc 0 -bs 1 -bo 1` (the app's decode, no filter) | the decode masking keeps: " No." at 1.05 s; stderr said `auto-detected language: en (p = 0.803162)`. The model path is rewritten to `C:\Users\me\...` |

The same run on the other clips (stderr not kept: PowerShell wrapped its lines): the answers "Yes.", "No.", "Okay.",
"Yeah." and "Hi." at rates 0 and 5 were all found at `-vspd` 160 and 100; at 250, fast "No." and "Hi." were not. vad-lab's
M1, M2, M3, N1 and N2 had no voice at 250, 160 and 100; M1 had voice at 50.
