# Short answers through the voice filter (review round 2, item 5, and QA's finding 5)

Captured on 2 Dec 2026 by vad-app on the patched engine of vad-engine's build 46689647623 (whisper.cpp v1.9.2 with our
patch, Windows, the chip), with the pinned filter model `ggml-silero-v6.2.0.bin`. Everything is local: the system's own
voice (SAPI) and the app's own engine; no vendor was called.

Every spans file is one `--vad-spans-only --vad -vm <model> -vt 0.5 -vspd <N> -vsd 500 -vp 250 -vo 0.1` launch; `<N>`
is in the file's name (`vspd100` is the app's setting, `vspd250` the design's, `vspd160` round 2's first try).

The inputs, each made 16 kHz mono 16-bit as the app extracts audio:

- `no`, `hi`: SAPI's voice at rate 5 saying "No." and "Hi.", with a second of quiet before and after (ffmpeg `adelay`
  and `apad`): about 2.65 s each, with about 220 ms of voice.
- `no-quick`, `okay-quick`: SAPI's Zira at rate 8 saying "No." and "Okay.", sped up with `atempo` to 0.154 s and 0.164 s
  of voice (ffmpeg `silencedetect` at -40 dB), with 1 s of pink room tone before and 1.5 s after, as QA's smoke makes
  its quick answer.
- `yes-qa`: QA's own quick "Yes." (qa84-vad, run of 1 Dec 20:23 UTC, `yes_short.wav`: 0.158 s of voice), the clip of
  QA's finding 5.
- `music`: vad-lab's M1, the #278 music recipe (32.8 s, no voice).

| File | What it shows |
| --- | --- |
| `spans-no.vspd250.json`, `spans-hi.vspd250.json`, `spans-yes-qa.vspd250.json` | `found: false`: the design's 250 ms lost the answers, so the file was kept as no speech and never decoded |
| `spans-no.vspd160.json`, `spans-hi.vspd160.json`, `spans-yes-qa.vspd160.json` | `found: true` at 160 |
| `spans-no-quick.vspd160.json`, `spans-okay-quick.vspd160.json` | `found: false`: 160 still lost a quick answer |
| `spans-{no,hi,no-quick,okay-quick,yes-qa}.vspd100.json` | `found: true`, one span each (padding included): the app's setting keeps every answer |
| `spans-music.vspd160.json`, `spans-music.vspd100.json` | `found: false`: the music still has no voice |
| `spans-music.vspd90.json` | `found: true`, [3780, 4380]: one step lower hears voice in the music |
| `plain-no-quick.json` | the app's decode of `no-quick` without the filter (`-m ggml-small.bin -f <in> -ojf -of <out> -t 8 -l auto -mc 0 -bs 1 -bo 1`), which masking keeps: " No." (stderr: `auto-detected language: en (p = 0.784205)`). The model path is rewritten to `C:\Users\me\...` |

Why the steps fall where they do: the engine keeps a burst of voice only when it is LONGER than the shortest speech
(`(temp_end - curr_speech_start) > min_speech_samples` in `whisper_vad_segments_from_probs`), and a burst is a whole
number of the detector's 32 ms windows. So 250 keeps 8 windows or more (256 ms), 160 keeps 6 (192 ms), 100 keeps 4
(128 ms), and 90 keeps 3 (96 ms), which is the length of the #278 music's longest burst.

The same day's sweep beside these (its records are not kept here): "Yes.", "No.", "Hi." and "Okay." at Zira rate 8, sped
to 0.08 s to 0.22 s of voice. Of the 21 answers with at
least 0.11 s of voice, 250 kept 5, 160 kept 14 and 100 kept all 21; nothing with under 0.09 s of voice was heard at any
setting. vad-lab's M1, M2, M3, N1 and N2 had no voice at 250, 160 and 100; M1 had voice at 90 and below. On vad-lab's 28
clips, the spans at 100 equal those at 160 on 27; V2 (singing) gains one span.