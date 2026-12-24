// What a timeline of many layers costs the web view, measured in the real app (art-daddy/backlog#500: sixteen HD layers
// took it past 50 GB). Each case is a project with that many layers playing at once, every layer its own stretch of a
// file and its own tile of the stage. It is opened, left alone, played, sought, scrubbed and closed, while the memory of
// the app's processes is sampled (memSampler.ps1: in all, by kind of process, and what Windows charges to the graphics
// chip), the video decoders the preview makes are counted in its worker, and the picture in each tile is read from the
// frame number it carries.
//
//   node --experimental-websocket e2e/desktop/preview/layersMemory.mjs --label after --dist <built page>
//        --exe <staged shell>/artdaddy.exe --media <clips folder> --out <run folder>
//        [--cases 1,3,6,2x1,4x1,4,9,16,16x16,1@4k,4@4k] [--play 30] [--seeks 20] [--stop-at 20000] [--most 3072] [--left 400]
//   node e2e/desktop/preview/layersMemory.mjs --read <run>/layers-before.json,<run>/layers-after.json
//   node e2e/desktop/preview/layersMemory.mjs --pairs <run 1>/layers-before.json,<run 1>/layers-after.json,<run 2>/...
//
// A case is <layers>[x<files>][@4k]: 16 is sixteen layers cut from three files (the card's project), 2x1 is two layers of
// one file, the least that shows the fault, 16x16 is sixteen layers of sixteen files. README.md says how the page and the
// shell are built; the layers' clips are made here at the first run. Run it inside the real-app slot on a PC left alone,
// the build before and the build after in turn. A build without the fix can take all the memory there is: at --stop-at MB
// the sampler ends the app, the report says so and the next case starts it again (0 takes the limit away).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { startBackend } from "../export/backend.mjs";
import { projectsRoot } from "../webdriver.mjs";
import {
  API_PORT,
  App,
  IDENTIFIER,
  Mcp,
  mcpPortHolder,
  memRows,
  openMcpDoor,
  otherApps,
  processInfo,
  startMemSampler,
  startPage,
  watchWorkers,
} from "./app.mjs";
import { ensureLayers } from "./media.mjs";
import * as S from "./stage.mjs";

const FPS = 30;
/** Layer i plays its file from i x STEP seconds on, so layers cut from one file want different pictures of it. */
const STEP = 0.5;
const CLIP_SECONDS = 60;
const LENGTH = 50;
const PHASES = ["build", "open", "rest", "play", "seeks", "drag", "back"];
/** Playing is as smooth as before when, over the pairs' middle, no more of the frames due are missing than this and no
 *  layer stands still for longer than this beyond what it did: three frames of a project at 30 a second. */
const FEWER = 0.03;
const LONGER_MS = 100;
/** Fewer pairs than this say nothing: what else the PC does makes as much of a difference. */
const LEAST_PAIRS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseCase(text) {
  const m = /^(\d+)(?:x(\d+))?(@4k)?$/.exec(text);
  if (!m || Number(m[1]) < 1 || (Number(m[1]) - 1) * STEP + LENGTH > CLIP_SECONDS)
    throw new Error(`a case is <layers>[x<files>][@4k], up to 21 layers, not "${text}"`);
  const layers = Number(m[1]);
  return {
    name: text,
    layers,
    files: Number(m[2] ?? Math.min(3, layers)),
    uhd: !!m[3],
    side: Math.ceil(Math.sqrt(layers)),
  };
}

/** The source frame layer i shows when the playhead is at `seconds`. */
export const frameOf = (i, seconds) => Math.round((i * STEP + seconds) * FPS);

// ---- what the numbers mean (pure; layersMemory.test.mjs)

/** Playback, from the stage's pictures: `frames` is one { t, n } for each picture the stage drew, n the frame number read
 *  in each tile (null: none). Play was pressed at `since` and pause at `until`, in ms by the page's clock, and the
 *  playhead went from `from` to `to` seconds between them.
 *  `shown`: the timeline's frames that reached the stage, of those due in that time, for the worst layer (a preview that
 *  plays at half speed shows half of them); `speed`: how far the playhead went in a second; `still`: the longest time a
 *  layer stood on one picture, in ms, the wait for its first one included; `together`: the share of pictures in which
 *  every layer was within one frame of the others; `unread`: the share in which a layer showed no picture that could be
 *  read. */
export function playing(frames, layers, from, to, since, until) {
  const seconds = (until - since) / 1000;
  const due = Math.max(1, Math.round(seconds * FPS));
  const at = frames.map((f) => ({
    t: f.t,
    pos: f.n.slice(0, layers).map((n, i) => (n === null ? null : n - frameOf(i, 0))),
  }));
  const whole = at.filter((f) => f.pos.every((p) => p !== null));
  let shown = Infinity;
  let still = 0;
  for (let i = 0; i < layers; i++) {
    const mine = at.filter((f) => f.pos[i] !== null);
    shown = Math.min(shown, new Set(mine.map((f) => f.pos[i])).size);
    let last = since;
    for (let k = 1; k < mine.length; k++) {
      if (mine[k].pos[i] === mine[k - 1].pos[i]) continue;
      still = Math.max(still, mine[k].t - last);
      last = mine[k].t;
    }
    still = Math.max(still, until - last);
  }
  const share = (n) => (at.length ? +(n / at.length).toFixed(3) : null);
  return {
    pictures: at.length,
    shown: +(shown / due).toFixed(3),
    speed: seconds > 0 ? +((to - from) / seconds).toFixed(3) : null,
    stillMs: Math.round(still),
    together: whole.length
      ? +(
          whole.filter((f) => Math.max(...f.pos) - Math.min(...f.pos) <= 1).length / whole.length
        ).toFixed(3)
      : null,
    unread: share(at.length - whole.length),
  };
}

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? null;

/** One case in the figures that are judged and compared: memory is what it took over the empty project before it. */
export function summary(c) {
  const seen = PHASES.map((p) => c[p]).filter((p) => p?.memory);
  if (!seen.length || !c.base) return null;
  const top = seen.reduce((a, p) => (p.memory.peakMB > a.memory.peakMB ? p : a));
  const waits = (c.seeks?.waits ?? []).filter((w) => w !== null);
  return {
    mostMB: top.memory.peakMB - c.base.privMB,
    byProcess: Object.fromEntries(
      Object.entries(top.memory.kinds)
        .map(([kind, mb]) => [kind, mb - (c.base.kinds[kind] ?? 0)])
        .filter(([kind, mb]) => kind !== "other" && Math.abs(mb) >= 20),
    ),
    gpuMB: Math.max(...seen.map((p) => p.memory.gpuMB)) - c.base.gpuMB,
    leftMB: c.close?.leftMB ?? null,
    decodersMade: seen.reduce((n, p) => n + (p.decoders?.made ?? 0), 0),
    decoderStarts: seen.reduce((n, p) => n + (p.decoders?.starts ?? 0), 0),
    decodersAtOnce: Math.max(...seen.map((p) => p.decoders?.mostOpen ?? 0)),
    seekMs: median(waits),
    seekWorstMs: waits.length ? Math.max(...waits) : null,
    seeksMissed: (c.seeks?.waits ?? []).filter((w) => w === null).length,
  };
}

/** Playing in runs of two builds taken in turn: the reports are before, after, before, after and so on. For each case, over
 *  the pairs' middle: how many fewer of the frames due the second build showed, how much longer its longest still was,
 *  and whether that is as smooth as before (null: too few pairs in which both played). */
export function pairs(reports) {
  const names = new Set(reports.flatMap((r) => Object.keys(r.cases)));
  return [...names].map((name) => {
    const both = [];
    for (let i = 0; i + 1 < reports.length; i += 2) {
      const [before, after] = [reports[i], reports[i + 1]].map((r) => r.cases[name]?.play);
      if (before?.pictures && after?.pictures)
        both.push({ fewer: before.shown - after.shown, longer: after.stillMs - before.stillMs });
    }
    const fewer = median(both.map((p) => p.fewer));
    const longerMs = median(both.map((p) => p.longer));
    const asSmooth = both.length < LEAST_PAIRS ? null : fewer <= FEWER && longerMs <= LONGER_MS;
    return {
      name,
      pairs: both.length,
      fewer: fewer === null ? null : +fewer.toFixed(3),
      longerMs,
      asSmooth,
    };
  });
}

/** The reports side by side, one line per case and build, as a Markdown table. */
export function table(reports) {
  const line = (cells) => `| ${cells.map((v) => v ?? "-").join(" | ")} |`;
  const head = [
    "case",
    "build",
    "most memory over the empty project (MB)",
    "by process (MB)",
    "graphics memory (MB)",
    "left after closing (MB)",
    "decoders made / starts / most at once",
    "frames shown of those due by the clock",
    "playhead, seconds in a second",
    "longest still (ms)",
    "layers together",
    "seek: median / worst (ms), missed",
    "note",
  ];
  const rows = [line(head), line(head.map(() => "---"))];
  for (const name of new Set(reports.flatMap((r) => Object.keys(r.cases))))
    for (const r of reports) {
      const c = r.cases[name];
      if (!c) continue;
      const s = summary(c);
      const by = Object.entries(s?.byProcess ?? {}).map(([kind, mb]) => `${kind} ${mb}`);
      rows.push(
        line([
          name,
          r.label,
          s?.mostMB,
          by.join(", ") || null,
          s?.gpuMB,
          s?.leftMB,
          s && `${s.decodersMade} / ${s.decoderStarts} / ${s.decodersAtOnce}`,
          c.play?.shown,
          c.play?.speed,
          c.play?.stillMs,
          c.play?.together,
          c.seeks && `${s?.seekMs} / ${s?.seekWorstMs}, ${s?.seeksMissed}`,
          c.stopped ? `stopped at ${c.stopped} MB` : (c.failure ?? c.error?.split("\n")[0]),
        ]),
      );
    }
  return rows.join("\n");
}

// ---- in the page and in its worker

/** Counts the video decoders the preview makes, and how often one is started (one that runs can be emptied and started
 *  again), in its worker, before the worker's own code runs. */
const COUNT_DECODERS = String.raw`(() => {
  if (self.__qaDecoders || typeof VideoDecoder !== 'function') return;
  const count = (self.__qaDecoders = { made: 0, starts: 0, open: 0, mostOpen: 0 });
  self.VideoDecoder = class VideoDecoder extends self.VideoDecoder {
    constructor(init) {
      let over = false;
      const end = () => { if (!over) { over = true; count.open -= 1; } };
      super({ output: init.output, error: (e) => { end(); init.error(e); } });
      this.qaEnd = end;
      count.made += 1;
      count.open += 1;
      count.mostOpen = Math.max(count.mostOpen, count.open);
    }
    configure(config) { count.starts += 1; super.configure(config); }
    close() { this.qaEnd(); super.close(); }
  };
})()`;
const RESET_COUNT = `self.__qaDecoders
  ? ((self.__qaDecoders.made = self.__qaDecoders.starts = 0),
     (self.__qaDecoders.mostOpen = self.__qaDecoders.open), true) : null`;
const READ_COUNT = "self.__qaDecoders ? { ...self.__qaDecoders } : null";

/** Reads the frame number in every tile of each picture the stage commits (stage.mjs reads one across the whole stage). */
const readTiles = (side, layers) => String.raw`(() => {
  const tabs = document.querySelector('[aria-label="preview tabs"]');
  const canvas = tabs && tabs.parentElement.querySelector('canvas');
  if (!canvas) return false;
  const old = window.__qaTiles;
  if (old && old.canvas === canvas && old.alive) return true;
  if (old) old.stop();
  const CELL = 6, W = ${side} * 16 * CELL;
  const off = new OffscreenCanvas(W, ${side});
  const ctx = off.getContext('2d', { willReadFrequently: true });
  const st = { canvas, log: [], alive: true, err: null };
  const decode = (cells) => {
    const white = (cells[0] + cells[15]) / 2, black = cells[14];
    if (white - black < 40) return null;
    const cut = (white + black) / 2, on = cells.map((v) => (v > cut ? 1 : 0));
    if (!on[0] || !on[15] || on[14]) return null;
    let n = 0, ones = 0;
    for (let x = 1; x <= 12; x++) { n = n * 2 + on[x]; ones += on[x]; }
    return ones % 2 === on[13] ? n : null;
  };
  const read = (src) => {
    const t = Math.round(performance.now() * 10) / 10;
    const w = src.displayWidth, h = src.displayHeight / ${side};
    for (let r = 0; r < ${side}; r++) ctx.drawImage(src, 0, (r + 1 / 48) * h, w, h / 24, 0, r, W, 1);
    const px = ctx.getImageData(0, 0, W, ${side}).data;
    const n = [];
    for (let i = 0; i < ${layers}; i++) {
      const row = Math.floor(i / ${side}), col = i % ${side}, cells = [];
      for (let k = 0; k < 16; k++) {
        const p = (row * W + (col * 16 + k) * CELL + CELL / 2) * 4;
        cells.push(0.2126 * px[p] + 0.7152 * px[p + 1] + 0.0722 * px[p + 2]);
      }
      n.push(decode(cells));
    }
    st.log.push({ t, n });
    if (st.log.length > 40000) st.log.splice(0, 10000);
  };
  const track = canvas.captureStream().getVideoTracks()[0];
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  (async () => { while (st.alive) { const { value, done } = await reader.read(); if (done) break; try { read(value); } finally { value.close(); } } })()
    .catch((e) => { st.err = String(e); st.alive = false; });
  st.stop = () => { st.alive = false; reader.cancel().catch(() => {}); track.stop(); };
  st.wait = (want, since, ms) => new Promise((resolve) => {
    const end = performance.now() + ms;
    const look = () => {
      const hit = st.log.find((f) => f.t >= since && want.every((w, i) => f.n[i] !== null && Math.abs(f.n[i] - w) <= 1));
      if (hit) return resolve(hit.t);
      if (performance.now() > end) return resolve(null);
      setTimeout(look, 15);
    };
    look();
  });
  window.__qaTiles = st;
  return true;
})()`;

// ---- one run

async function main(argv) {
  const arg = (k, d) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? argv[i + 1] : d;
  };
  const reports = (arg("read") ?? arg("pairs"))
    ?.split(",")
    .map((file) => JSON.parse(readFileSync(file, "utf8")));
  if (reports) {
    console.log(table(reports));
    if (arg("read")) return 0;
    const judged = pairs(reports);
    for (const p of judged)
      console.log(
        `${p.name}: ${p.pairs} pairs, ${p.fewer} fewer of the frames due, longest still ${p.longerMs} ms longer: ` +
          (p.asSmooth === null ? "too few pairs to say" : p.asSmooth ? "as smooth" : "LESS SMOOTH"),
      );
    return judged.every((p) => p.asSmooth) ? 0 : 1;
  }
  const [label, dist, exe, media, runDir] = ["label", "dist", "exe", "media", "out"].map((k) =>
    arg(k),
  );
  if (!label || !dist || !exe || !media || !runDir)
    throw new Error("--label, --dist, --exe, --media and --out are required");
  const cases = arg("cases", "1,3,6,2x1,4x1,4,9,16,16x16,1@4k,4@4k").split(",").map(parseCase);
  const playSeconds = Number(arg("play", "30"));
  if (!(playSeconds > 0) || playSeconds > LENGTH - 5)
    throw new Error(`--play is at most ${LENGTH - 5} seconds`);
  const seekCount = Number(arg("seeks", "20"));
  const stopAt = Number(arg("stop-at", "20000"));
  const mostMB = Number(arg("most", "3072"));
  const leftMB = Number(arg("left", "400"));
  const prefix = arg("prefix", "sweep_b500");
  if (!prefix.startsWith("sweep_")) throw new Error("--prefix must start with sweep_");

  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  const holder = mcpPortHolder();
  if (holder && /artdaddy/i.test(processInfo(holder).name))
    throw new Error(`another ArtDaddy is running (${holder} holds the MCP port)`);
  const free = Math.round(os.freemem() / 2 ** 20);
  // The sampler looks once a second, and the fault takes gigabytes in that time.
  if (stopAt > 0 && free < stopAt + 8192)
    throw new Error(
      `${free} MB of memory are free: too little for a run that may take ${stopAt} MB (--stop-at)`,
    );

  mkdirSync(runDir, { recursive: true });
  const report = {
    lane: "e2e/desktop/preview/layersMemory",
    label,
    started: new Date().toISOString(),
    pc: { memoryMB: Math.round(os.totalmem() / 2 ** 20), freeMB: free, cpu: os.cpus()[0]?.model },
    othersAtStart: otherApps(),
    build: {
      page: JSON.parse(readFileSync(path.join(dist, "qa-build.json"), "utf8")),
      shell: JSON.parse(readFileSync(path.join(path.dirname(exe), "build.json"), "utf8")),
    },
    cases: {},
    checks: [],
  };
  const save = () =>
    writeFileSync(path.join(runDir, `layers-${label}.json`), JSON.stringify(report, null, 1));
  const check = (what, ok, detail) => {
    report.checks.push({ what, ok: !!ok, detail });
    console.log(`  ${ok ? "ok  " : "FAIL"} ${what}: ${detail}`);
  };

  const memFile = path.join(runDir, `mem-layers-${label}.jsonl`);
  const app = new App(exe, runDir, `layers-${label}`);
  const made = [];
  let d;
  let mcp;
  let sampler;
  let workers;

  const start = async () => {
    await app.launch();
    d = app.d;
    sampler?.stop();
    sampler = startMemSampler(app.pid, memFile, 1000, stopAt);
    workers?.close();
    workers = await watchWorkers(undefined, { prepare: COUNT_DECODERS, network: false });
    mcp = new Mcp(await openMcpDoor(d));
    await mcp.connect();
  };

  // ---- memory: the app's own ffmpeg (copies, posters) is not the preview's and is left out

  const priv = (row) => Math.max(row.privMB, row.peakMB ?? 0) - row.kinds.other;
  const gpu = (row) => row.gpuDedMB + row.gpuShMB;
  const memory = (from, to) => {
    const rows = memRows(memFile, from, to);
    if (!rows.length) return null;
    const top = rows.reduce((a, r) => (priv(r) > priv(a) ? r : a));
    return {
      samples: rows.length,
      peakMB: priv(top),
      meanMB: Math.round(rows.reduce((n, r) => n + r.privMB - r.kinds.other, 0) / rows.length),
      kinds: top.kinds,
      gpuMB: Math.max(...rows.map(gpu)),
    };
  };
  /** Wait until no ffmpeg of the app runs and its memory has kept within 3% for some seconds, at most `ms`. */
  const settled = async (ms = 90_000) => {
    const t0 = Date.now();
    for (;;) {
      await sleep(1000);
      const now = Date.now();
      const rows = memRows(memFile, Math.max(t0, now - 9000), now);
      const all = rows.map(priv);
      const quiet =
        rows.length >= 3 &&
        rows[rows.length - 1].t - rows[0].t >= 4000 &&
        rows.every((r) => r.kinds.other < 20) &&
        Math.max(...all) - Math.min(...all) < 0.03 * Math.max(...all);
      const last = rows[rows.length - 1];
      if (last && (quiet || now - t0 > ms))
        return { quiet, ms: now - t0, privMB: priv(last), gpuMB: gpu(last), kinds: last.kinds };
      if (now - t0 > ms) throw new Error("the memory sampler gives nothing");
    }
  };

  // ---- the project

  const openIt = async (id) => {
    const r = await mcp.tool("manage_project", { action: "open", id });
    if (r?.ready !== true) throw new Error(`the project did not open: ${JSON.stringify(r)}`);
    const here = `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(id)}`;
    await d.waitFor(`${here} && !!document.querySelector('[data-track-id]')`, 60_000);
  };
  const create = async (name) => {
    const wanted = { action: "create", name: `${prefix}_${name}`, aspect: "16:9", fps: FPS };
    const r = await mcp.tool("manage_project", wanted);
    if (!r?.created || r.ready !== true)
      throw new Error(`the project did not open: ${JSON.stringify(r)}`);
    made.push(r.created);
    return r.created;
  };
  const build = async (c) => {
    const id = await create(`${label}_${c.name}`.replace(/\W/g, "_"));
    const refs = [];
    for (const file of ensureLayers(media, c.files, { uhd: c.uhd, seconds: CLIP_SECONDS })) {
      const got = await mcp.tool("import_media", { source: { path: file } });
      const ref = got?.media_ref ?? got?.imported?.[0]?.media_ref;
      if (!ref) throw new Error(`no media_ref for ${file}: ${JSON.stringify(got).slice(0, 300)}`);
      refs.push(ref);
    }
    const entries = [];
    for (let i = 0; i < c.layers; i++) {
      const { track_id } = await mcp.tool("add_track", { kind: "video" });
      const source_span = [i * STEP, i * STEP + LENGTH];
      const media_ref = refs[i % refs.length];
      entries.push({ media_ref, track_id, timeline_in: 0, source_span, with_audio: false });
    }
    const { created } = await mcp.tool("add_clips", { entries });
    for (const [i, clip] of created.entries()) {
      const position = {
        x: ((i % c.side) + 0.5) / c.side,
        y: (Math.floor(i / c.side) + 0.5) / c.side,
      };
      const transform = { position, scale: 1 / c.side };
      await mcp.tool("set_clip_properties", { clip_ids: [clip.clip_id], transform });
    }
    return id;
  };

  // ---- the stage

  const watchTiles = async (c) => {
    const end = Date.now() + 30_000;
    while (!(await d.eval(readTiles(c.side, c.layers)))) {
      if (Date.now() > end) throw new Error("no stage to watch");
      await sleep(250);
    }
  };
  /** Click the transport at `seconds` and wait until every layer shows its own picture there: ms from the click, or null. */
  const seekTo = async (c, seconds, ms = 10_000) => {
    const since = await S.pageNow(d);
    const at = await S.clickTransport(d, seconds);
    return shows(c, at, since, ms);
  };
  const shows = async (c, seconds, since, ms = 10_000) => {
    const want = Array.from({ length: c.layers }, (_, i) => frameOf(i, seconds));
    const end = Date.now() + ms;
    for (let left = ms; left > 0; left = end - Date.now()) {
      const slice = Math.min(left, 15_000);
      const t = await d.eval(
        `window.__qaTiles.wait(${JSON.stringify(want)}, ${since}, ${slice})`,
      );
      if (t !== null) return Math.round(t - since);
    }
    return null;
  };
  const failure = () =>
    d.eval("(document.body.innerText.match(/Preview unavailable:[^\\n]*/) ?? [null])[0]");

  const phase = async (out, name, work) => {
    await workers.ask(RESET_COUNT);
    const from = Date.now();
    out[name] = {};
    try {
      Object.assign(out[name], await work());
    } finally {
      out[name].seconds = Math.round((Date.now() - from) / 1000);
      out[name].memory = memory(from, Date.now());
    }
    const counts = await workers.ask(READ_COUNT);
    out[name].decoders = counts.length
      ? {
          made: counts.reduce((n, k) => n + k.made, 0),
          starts: counts.reduce((n, k) => n + k.starts, 0),
          mostOpen: Math.max(...counts.map((k) => k.mostOpen)),
        }
      : null;
    out[name].failure = await failure();
    out.failure ??= out[name].failure;
    save();
  };

  const runCase = async (c, empty) => {
    const out = (report.cases[c.name] = {
      layers: c.layers,
      files: c.files,
      size: c.uhd ? "4K" : "1080p",
    });
    await openIt(empty);
    out.base = await settled();
    let id;
    await phase(out, "build", async () => {
      id = await build(c);
      return { settled: await settled() };
    });
    await openIt(empty);
    await settled();
    await phase(out, "open", async () => {
      const t0 = Date.now();
      await openIt(id);
      await watchTiles(c);
      const right = await seekTo(c, 1, 30_000);
      return { rightAfterMs: right === null ? null : Date.now() - t0 };
    });
    await phase(out, "rest", () => sleep(10_000));
    await phase(out, "play", async () => {
      await seekTo(c, 2);
      const from = await S.playhead(d);
      const since = await S.pageNow(d);
      await S.pressPlay(d);
      await sleep(playSeconds * 1000);
      await S.pressPause(d);
      const until = await S.pageNow(d);
      const to = await S.playhead(d);
      const frames = await d.eval(
        `window.__qaTiles.log.filter((f) => f.t >= ${since} && f.t <= ${until})`,
      );
      return { from, to, since, until, ...playing(frames, c.layers, from, to, since, until) };
    });
    await phase(out, "seeks", async () => {
      const waits = [];
      for (let i = 1; i <= seekCount; i++)
        waits.push(await seekTo(c, +(1 + ((i * 17.37) % (LENGTH - 2))).toFixed(2)));
      return { waits };
    });
    const drag = async (start, end) => {
      const from = await S.pageNow(d);
      const at = await S.dragTransport(d, start, end, 3000, 60);
      const dragged = (await S.pageNow(d)) - from;
      const right = await shows(c, at, from);
      return { at, rightAfterMs: right === null ? null : Math.max(0, Math.round(right - dragged)) };
    };
    await phase(out, "drag", () => drag(5, 35));
    // Backwards every step starts a decoder at a keyframe: whether that takes more memory each time shows here.
    await phase(out, "back", () => drag(35, 5));
    await d.screenshot(path.join(runDir, `layers-${label}-${c.name.replace(/\W/g, "_")}.png`));
    await phase(out, "close", async () => {
      await openIt(empty);
      const t0 = Date.now();
      let now = await settled(20_000);
      while (now.privMB - out.base.privMB > leftMB && Date.now() - t0 < 60_000)
        now = await settled(20_000);
      return { leftMB: now.privMB - out.base.privMB, afterMs: Date.now() - t0 };
    });
  };

  const judge = (c, out) => {
    const s = summary(out);
    const missed = s?.seeksMissed ?? seekCount;
    check(
      `${c.name}: every layer shows its own picture`,
      out.open?.rightAfterMs && missed === 0,
      `right ${out.open?.rightAfterMs ?? "never"} ms after opening, ${missed} of ${seekCount} seeks missed`,
    );
    check(
      `${c.name}: the preview is alive to the end`,
      !out.failure && !out.error,
      out.failure ?? out.error ?? "yes",
    );
    check(
      `${c.name}: at most ${mostMB} MB over the empty project`,
      s && !out.stopped && s.mostMB <= mostMB,
      out.stopped
        ? `stopped at ${out.stopped} MB`
        : `${s?.mostMB} MB, ${JSON.stringify(s?.byProcess)}`,
    );
    check(
      `${c.name}: the memory comes back when the project is closed`,
      out.close && out.close.leftMB <= leftMB,
      `${out.close?.leftMB ?? "?"} MB left`,
    );
  };

  const backend = await startBackend(API_PORT);
  const page = await startPage(dist);
  try {
    await start();
    report.build.identifier = await d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    if (report.build.identifier !== IDENTIFIER)
      throw new Error(`the app says it is ${report.build.identifier}: a foreign build`);
    // What the budget is chosen from (src/preview/previewBudget.ts).
    report.build.deviceMemory = await d.eval("navigator.deviceMemory ?? null");
    report.build.userAgent = await d.eval("navigator.userAgent");
    const empty = await create(`${label}_empty`);
    for (const c of cases) {
      console.log(`\n> ${c.name}`);
      const from = Date.now();
      try {
        if (!app.running()) await start();
        await runCase(c, empty);
      } catch (e) {
        const out = (report.cases[c.name] ??= {});
        out.error = String(e?.message ?? e).slice(0, 600);
        await sleep(1500);
        const end = memRows(memFile, from, Date.now()).find((r) => r.stopped);
        if (end) out.stopped = end.peakMB;
        else await d?.screenshot(path.join(runDir, `layers-${label}-error.png`)).catch(() => {});
        // A page that no longer answers (its web view ended) is of no use to the next case: start the app again.
        if (app.running() && (await d.eval("1").catch(() => 0)) !== 1) await app.stop();
      }
      judge(c, report.cases[c.name]);
      save();
    }
  } finally {
    workers?.close();
    sampler?.stop();
    report.launches = app.launches;
    report.console = app.console.filter((l) => l.type === "error" || l.type === "exception");
    await app.stop();
    await page.close();
    await backend.close();
    await sleep(1500);
    for (const id of made)
      if (id.startsWith(prefix))
        rmSync(path.join(projectsRoot(), id), { recursive: true, force: true, maxRetries: 10 });
    report.finished = new Date().toISOString();
    save();
  }
  console.log(`\n${table([report])}`);
  return report.checks.every((k) => k.ok) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
