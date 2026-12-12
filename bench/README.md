# Export speed bench on GitHub's Linux and Windows runners (temporary)

This branch exists for one run on 12 Dec 2026 and is deleted afterwards. It holds only this bench: no app code.

- **What it times:** the app's own export door (the call the export suite makes, the native render program, the ffmpeg the app
  ships) on projects made of synthetic media generated in the job, on GitHub's standard Linux and Windows runners (4 vCPU, 16 GB,
  no graphics chip): an hour of HD (360 cuts), 10 minutes of 4K at 60 fps, 8K for 60 s and for 5 minutes; the Export quality at its
  default against High ("Near-lossless, large file") on 30 s of 4K, 20 s of 4K at 60 fps, 10 s of 8K and 10 minutes of 4K; and version
  0.30.1 (`a3b4351e`) against version 0.31.0 (`347cfb81`) on 30 s of 4K, 20 s of 4K at 60 fps, 10 s of 8K and a 10-minute edit of 180
  cuts. Paired runs are A, B, B, A sets in one job, one export at a time. One job per long export.
- **One change in each version's checkout, made by the workflow and printed in its log:** the export suite's native-render test
  fixture (`src-tauri/src/jobs.rs`, the test `render_sequence_real_artifact`, which is not part of the app) waits at most 2 minutes for
  a render and fails after that. Its two limits are raised to 6 hours; the app's export code is not touched, and the step fails if
  anything else changed.
- **Every delivered file is checked:** picture size, length, frame count, and every frame decoded with the app's own ffmpeg.
- **Time limits:** GitHub stops a job at 6 hours. Each long export gets 280 minutes after its set-up; one that has not finished by then
  is reported as "cannot finish within the runner limit", with the last progress the render program printed, never stretched.
- **It never uses the chat inside any ArtDaddy app** (installed or test build): this bench never starts the app, its chat or any model;
  it calls the export door directly and talks to no service.
- **What it is not:** a measurement of a person's PC. GitHub's runners are shared virtual machines; the numbers are indicative, and
  only the pairs inside one job are compared.

Files: `bench/benchReport.smoke.e2e.ts` (the bench, copied into each version's checkout), `bench/run.sh` (each job's runs, and a
memory sampler), `bench/sampler.ps1` (the sampler on Windows), `.github/workflows/bench-linux-export.yml` and
`.github/workflows/bench-windows-export.yml` (each runs on a push to this branch only). Results: each job's artifact
`bench-gh-export-1212-<os>-<job>`.
