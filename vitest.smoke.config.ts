import { defineConfig } from "vitest/config";

// Standalone config for the E2E smoke (real ffmpeg/ffprobe/yt-dlp). Kept out of
// the unit suite: `npx vitest run --config vitest.smoke.config.ts`.
// `npm run smoke` runs it in two passes: every file but src/timeline/exportFast.smoke.e2e.ts first, then that file
// alone. The streamed cases of that file (H and H2: three renders through the native test program) are OFF unless
// ARTDADDY_SMOKE_STREAMED_FAST=1: their third render, x264 veryfast on the processor, stalls now and then in its
// final encode. In four failed runs (two whole smoke runs, one run of the file as a pass of its own, one probe) the
// output sink held the same 60452 bytes (the finished file is 66735) with its one upload still open when the wait
// ran out; the file's other 12 cases pass, and the cause is not known. The streamed engine's crossfade, caption and
// sound are still checked by exportRange.smoke.e2e.ts. With the flag on, the second pass runs these cases by
// themselves. CI runs the suite in parts, each on its own runner with --maxWorkers=2 (scripts/ci/ciParts.mjs), and the
// release workflows run the one whole run with --maxWorkers=2: neither sets the flag, so both skip these cases too.
// Network tools require ARTDADDY_SMOKE_NET=1.
// The global setup compiles the native test program once before any case starts (only for a run
// that holds native render cases; ARTDADDY_SMOKE_NO_WARMUP=1 skips it): see src/test/nativeWarmup.ts.
export default defineConfig({
  define: { __ARTDADDY_RELEASE__: JSON.stringify("artdaddy@test") },
  test: {
    environment: "node",
    // The shipped server address, which the network guard refuses (vitest.config.ts says why).
    env: {
      VITE_SENTRY_DSN: "",
      VITE_API_BASE_URL: "https://api.artdaddy.app",
    },
    globalSetup: ["./src/test/smokeGlobalSetup.ts"],
    setupFiles: ["./src/test/smokeSetup.ts"],
    include: ["src/**/*.e2e.ts"],
    testTimeout: 180_000,
    hookTimeout: 30_000,
  },
});
