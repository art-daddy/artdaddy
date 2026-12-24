// What layersMemory.mjs says about playback and memory, on made-up readings: a build that shows one picture in every tile,
// stands still or takes too much must not read like a good one. No app is started.
//
//   node --test e2e/desktop/preview/layersMemory.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { frameOf, pairs, parseCase, playing, summary, table } from "./layersMemory.mjs";

/** Two seconds of a stage drawing 60 pictures a second, `show(i, frame)` the frame number in tile i. */
const stage = (layers, show) =>
  Array.from({ length: 121 }, (_, k) => ({
    t: (k * 1000) / 60,
    n: Array.from({ length: layers }, (_, i) => show(i, Math.floor(k / 2))),
  }));

test("layers that each show their own picture play whole and together", () => {
  const got = playing(
    stage(4, (i, frame) => frameOf(i, 0) + frame),
    4,
    0,
    2,
    0,
    2000,
  );
  assert.ok(got.shown >= 1, `shown ${got.shown}`);
  assert.equal(got.together, 1);
  assert.equal(got.unread, 0);
  assert.ok(got.stillMs < 50, `still ${got.stillMs}`);
});

test("one picture in every tile is not playing together", () => {
  const got = playing(
    stage(4, (_, frame) => frame),
    4,
    0,
    2,
    0,
    2000,
  );
  assert.equal(got.together, 0);
});

test("one layer that stands still is found among three that play", () => {
  const got = playing(
    stage(4, (i, frame) => frameOf(i, 0) + (i === 2 ? Math.min(frame, 10) : frame)),
    4,
    0,
    2,
    0,
    2000,
  );
  assert.ok(got.shown < 0.2, `shown ${got.shown}`);
  assert.ok(got.stillMs > 1500, `still ${got.stillMs}`);
});

test("a preview that plays at half speed shows half of what is due", () => {
  const half = stage(1, (i, frame) => frameOf(i, 0) + Math.floor(frame / 2));
  const got = playing(half, 1, 0, 1, 0, 2000);
  assert.ok(got.shown > 0.4 && got.shown < 0.6, `shown ${got.shown}`);
  assert.equal(got.speed, 0.5);
});

test("tiles without a picture count as unread and as standing still, not as together", () => {
  const got = playing(
    stage(2, (i, frame) => (i === 1 ? null : frame)),
    2,
    0,
    2,
    0,
    2000,
  );
  assert.equal(got.together, null);
  assert.equal(got.unread, 1);
  assert.equal(got.shown, 0);
  assert.equal(got.stillMs, 2000);
});

test("a case is judged by its worst moment, over the empty project before it", () => {
  const at = (peakMB, renderer, gpuMB) => ({
    memory: {
      peakMB,
      gpuMB,
      kinds: { app: 100, browser: 90, renderer, gpu: 300, utility: 60, other: 700 },
    },
    decoders: { made: 3, starts: 5, mostOpen: 2 },
  });
  const c = {
    base: {
      privMB: 800,
      gpuMB: 50,
      kinds: { app: 100, browser: 90, renderer: 200, gpu: 280, utility: 60 },
    },
    open: at(1500, 700, 400),
    play: at(21_000, 20_200, 900),
    seeks: { ...at(2000, 900, 500), waits: [120, null, 80, 300] },
    close: { leftMB: 35 },
    stopped: 21_000,
  };
  assert.deepEqual(summary(c), {
    mostMB: 20_200,
    byProcess: { renderer: 20_000, gpu: 20 },
    gpuMB: 850,
    leftMB: 35,
    decodersMade: 9,
    decoderStarts: 15,
    decodersAtOnce: 2,
    seekMs: 120,
    seekWorstMs: 300,
    seeksMissed: 1,
  });
  const text = table([{ label: "before", cases: { 16: c } }]);
  assert.match(text, /\| 16 \| before \| 20200 \|/);
  assert.match(text, /stopped at 21000 MB/);
});

test("two builds are compared run by run, and by the middle of three pairs at the least", () => {
  const run = (shown, stillMs) => ({ cases: { 3: { play: { pictures: 900, shown, stillMs } } } });
  const said = (...runs) => pairs(runs.map((one) => run(...one)))[0];
  const calm = [
    [0.99, 60],
    [0.98, 80],
  ];
  const noise = [
    [0.99, 60],
    [0.5, 900],
  ];
  assert.equal(said(...calm, ...calm).asSmooth, null);
  assert.equal(said(...calm, ...noise, ...calm).asSmooth, true);
  assert.equal(said(...noise, ...calm, ...noise).asSmooth, false);
  const { fewer, longerMs, asSmooth } = said(...calm, [0.99, 60], [0.99, 300], [0.99, 60], [0.99, 300]);
  assert.deepEqual({ fewer, longerMs, asSmooth }, { fewer: 0, longerMs: 240, asSmooth: false });
  const [silent] = pairs([run(0.99, 60), { cases: { 3: { error: "ended" } } }]);
  assert.deepEqual([silent.pairs, silent.asSmooth], [0, null]);
});

test("a case names its layers, its files and its size", () => {
  assert.deepEqual(parseCase("16"), { name: "16", layers: 16, files: 3, uhd: false, side: 4 });
  assert.deepEqual(parseCase("2x1"), { name: "2x1", layers: 2, files: 1, uhd: false, side: 2 });
  assert.deepEqual(parseCase("1@4k"), { name: "1@4k", layers: 1, files: 1, uhd: true, side: 1 });
  for (const bad of ["0", "x3", "4k", "40"]) assert.throws(() => parseCase(bad), /a case is/);
});
