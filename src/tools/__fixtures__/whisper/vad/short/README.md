# Short answers through the voice filter (review round 2, item 5, and QA's finding 5)

Captured on 2 Dec 2026 by vad-app on the patched engine of vad-engine's build 46689647623 (whisper.cpp v1.9.2 with our
patch, Windows, the chip), with the pinned filter model `ggml-silero-v6.2.0.bin`. Everything is local: the system's own
voice (SAPI), ffmpeg and the app's own engine; no vendor was called.

Every spans file is one `--vad-spans-only --vad -vm <model> -vt 0.5 -vspd <N> -vsd 500 -vp 250 -vo 0.1` launch; `<N>`
is in the file's name (`vspd144` is the app's setting, `vspd250` the design's, `vspd160` round 2's first try and
`vspd100` its second).

The inputs, each made 16 kHz mono 16-bit as the app extracts audio:

- `no`, `hi`: SAPI's voice at rate 5 saying "No." and "Hi.", with a second of quiet before and after (ffmpeg `adelay`
  and `apad`): about 2.65 s each, with about 220 ms of voice.
- `no-quick`, `okay-quick`: SAPI's Zira at rate 8 saying "No." and "Okay.", sped up with `atempo` to 0.154 s and 0.164 s
  of voice (ffmpeg `silencedetect` at -40 dB), with 1 s of pink room tone before and 1.5 s after, as QA's smoke makes
  its quick answer.
- `yes-qa`: QA's own quick "Yes." (qa84-vad, run of 1 Dec 20:23 UTC, `yes_short.wav`: 0.158 s of voice), the clip of
  QA's finding 5.
- `music`: vad-lab's M1, the #278 music recipe (32.8 s, no voice).
- `music-aac`: the same recipe as `speechMusic.smoke.e2e.ts` makes it (ffmpeg `aevalsrc` at 48 kHz, stereo, AAC at
  160 kb/s), read back to 16 kHz mono as the app does.

| File | What it shows |
| --- | --- |
| `spans-{no,hi,no-quick,okay-quick,yes-qa}.vspd144.json` | `found: true`, one span each (padding included): the app's setting keeps every answer |
| `spans-music.vspd144.json`, `spans-music-aac.vspd144.json` | `found: false`: neither music has voice |
| `spans-no.vspd250.json`, `spans-hi.vspd250.json`, `spans-yes-qa.vspd250.json` | `found: false`: the design's 250 lost the answers, so each file was kept as no speech and never decoded |
| `spans-no-quick.vspd160.json`, `spans-okay-quick.vspd160.json` | `found: false`: 160 still lost a quick answer |
| `spans-music-aac.vspd100.json` | `found: true`, [3750, 4380]: at 100 a burst of four windows in the music is voice, and the smoke's music was decoded twice (#278) |
| `plain-no-quick.json` | the app's decode of `no-quick` without the filter (`-m ggml-small.bin -f <in> -ojf -of <out> -t 8 -l auto -mc 0 -bs 1 -bo 1`), which masking keeps: " No." (stderr: `auto-detected language: en (p = 0.784205)`). The model path is rewritten to `C:\Users\me\...` |

Why the steps fall where they do: the engine keeps a burst of voice only when it is LONGER than the shortest speech
(`(temp_end - curr_speech_start) > min_speech_samples` in `whisper_vad_segments_from_probs`; a last check removes one
shorter than it), and a burst is a whole number of the detector's 32 ms windows. So 250 keeps 8 windows or more
(256 ms), 160 keeps 6, any setting from 128 to 159 keeps 5 (160 ms), and 100 keeps 4. vad-lab's M1 has a burst of 3
windows; the smoke's AAC copy of the same music has one of 4.

The same day's sweep beside these (its records are not kept here): "Yes.", "No.", "Hi." and "Okay." at Zira rate 8, sped
to 0.08 s to 0.22 s of voice. Of the 21 answers with at least 0.11 s of voice, 250 kept 5, 160 kept 14, 144 keeps 19
and 100 kept 21; every answer with 0.14 s of voice or more is kept at 144, and nothing with under 0.09 s of voice was
heard at any setting. 127, 128, 144 and 159 gave the same result on every clip. vad-lab's M1, M2, M3, N1 and N2 and
the room tone had no voice at 250, 160 and 144. On vad-lab's 28 clips the spans at 144 equal those at 160.