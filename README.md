# bench/compare-1223 (temporary)

A Fast vs Quality comparison for choosing the default export mode (23 Dec 2026), on GitHub's standard Linux runner, a PC with no graphics chip.
This branch holds nothing but the bench and is deleted when the comparison is done. It never merges anywhere.

- `.github/workflows/compare-linux.yml`: four jobs (J1 to J4), each a fresh runner; every export of a job runs one at a time, so times compare
  only within one job.
- `bench/cmp.smoke.e2e.ts`: builds one kind of project through the app's own tools and exports it once through the app's real export door
  (the export tool, the queue and the native render program on the shipped ffmpeg). Copied into each version's `src/timeline/` for the run.
- `bench/run.sh`: the order of the exports in each job; `bench/media.sh`: public-domain NASA media (images.nasa.gov) cut on the runner;
  `bench/score.py`: VMAF (or SSIM and PSNR) against Quality made smaller, 100% crops, a moving side-by-side clip and a caption check.
- `bench/cand.patch`: staging 495cc387 to 282769b0 (art-daddy/artdaddy#255 merged with staging); the workflow checks that the patched tree is
  exactly 282769b0's.

| Arm | Version | What it exports |
| --- | --- | --- |
| Q | v0.32.1 | Quality as the Export window sends it |
| FT | v0.32.1 | the Fast people have today |
| FN | #255 | the new Fast, drawn at Fast's size from the start |
| B | #255 | the new Fast with rule B (drawn at the canvas when the project has a zoom), by a test switch |

| Job | Projects, in order |
| --- | --- |
| J1 | P1 short vertical with captions: Q FT FN FN FT Q; P5 heavy edit: Q FT FN B B FN FT Q |
| J2 | P2 10-minute talk with captions and zooms: Q FT FN B, then B FN FT Q |
| J3 | P3 one-hour plain recording: Q FT FN |
| J4 | P4 4K: Q FT FN FN FT Q; P6 photos with zooms and music: Q FT FN B B FN FT Q |

No app, chat or model starts; no paid service is called and no secret is used.
