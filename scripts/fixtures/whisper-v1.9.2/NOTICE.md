# Notice: the whisper.cpp files in this folder

`scripts/smoke-whisper.test.mjs` checks the voice-filter JSON patch (`patchWhisperVadJson` in `scripts/smoke-whisper.mjs`) against these two files. Both are whisper.cpp at tag `v1.9.2` (commit `306c88f4d1286aec1bf96e544632897886af5501`), byte for byte, with LF line endings (`.gitattributes` keeps git from changing them):

| file | upstream file | lines | SHA-256 of the whole upstream file |
| --- | --- | --- | --- |
| `cli.cpp.upstream` | `examples/cli/cli.cpp` | the whole file | `840f331f80a98c41fc21eb4cf109c4c6a5496b8f248e9bbce58dd733dece76b2` |
| `whisper.cpp.excerpt` | `src/whisper.cpp` (the start of `whisper_vad`) | 6651 to 6673 | `00d02d64b6818ef24ab97cc2184794634668e7cb0343ede2791d78a3f651dc45` |

The excerpt of `src/whisper.cpp` cannot show that its anchors occur only once in the whole file. The workflows that build the engine apply the same patch to the whole files, and it refuses there unless every anchor occurs exactly once.

whisper.cpp is under the MIT License, Copyright (c) 2023-2026 The ggml authors (https://github.com/ggml-org/whisper.cpp/blob/v1.9.2/LICENSE).

## `vad/`: what real engines wrote

`scripts/whisperVadProof.test.mjs` checks the proof's checks against these. Each is the JSON a CPU build of v1.9.2 (Windows x64, MSVC, static) wrote with `ggml-tiny.bin` and `-t 4 -l auto -ojf`, the voice filter `ggml-silero-v6.2.0.bin` at its defaults (`--vad -vm`), on the audio `scripts/whisperVadProof.mjs` makes from whisper.cpp's `samples/jfk.wav`. Only `params.model` was changed, to `models/ggml-tiny.bin`; nothing else names a person, a PC or a path.

| file | engine | audio |
| --- | --- | --- |
| `filtered-speech.json` | patched | jfk.wav after 20 s of silence |
| `filtered-music.json` | patched | 10 s of synthetic music, after that speech in the same run |
| `control-speech.json` | not patched | jfk.wav after 20 s of silence |
| `no-batch-clear-music.json` | patched without the reset of the filter's spans (the third edit) | the music, after the speech in the same run |
| `spans-only-speech.json`, `spans-only-music.json` | patched, `--vad-spans-only` (no `-m`, no `-t`) | the same two files in one run |
