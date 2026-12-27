// The window's "Not Responding" during one big import (200 films), head and base in alternating pairs run back to back,
// for art-daddy/backlog#740 (client PR art-daddy/artdaddy#348):
//   node --experimental-websocket e2e/desktop/media-library/notResponding.mjs [pairs] [until<HHMM UTC>]
// Same environment as manyThumbnails.mjs (QA_RUN_DIR, QA_SCRATCH, ARTDADDY_QA_EXPORT_EXE, QA_BASE_ROOT, QA_BOOST). Each
// run: a fresh app and project, the same import_media call, then a passive watch of QA_WATCH_MS from its start. Per run:
// the longest "Not Responding" (hang-pid.ps1), the machine's CPU load and the window thread (uiSample.ps1), page long
// tasks, and the page's calls into the app (IPC), by command.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { makeFilms } from "./films.mjs";
import * as kit from "./kit.mjs";

const { appLane, sleep } = kit;
const HEAD_SHA = "1af888b458bfca0f62ad3ceeef0437c3841ca9b1";
const BASE_SHA = "bd4156311fa1cb17141e454900e1d0de06718fc1";
const pairs = Number(process.argv[2]) || 2;
const until = /until(\d{4})/.exec(process.argv.join(" "))?.[1] ?? "0440";
const deadline = (() => {
  const t = new Date();
  t.setUTCHours(Number(until.slice(0, 2)), Number(until.slice(2)), 0, 0);
  if (t.getTime() < Date.now() - 12 * 3600_000) t.setUTCDate(t.getUTCDate() + 1);
  return t.getTime();
})();
const WATCH_MS = Number(process.env.QA_WATCH_MS) || 210_000;

const scratch = process.env.QA_SCRATCH;
const runDir = process.env.QA_RUN_DIR;
const BASE = process.env.QA_BASE_ROOT;
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
for (const k of Object.keys(process.env)) if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(k)) delete process.env[k];
mkdirSync(runDir, { recursive: true });
const say = kit.logger(runDir);
git(appLane.root, "diff", "--quiet", HEAD_SHA, "HEAD", "--", "src");
if (git(BASE, "rev-parse", "HEAD") !== BASE_SHA || git(BASE, "status", "--porcelain", "--", "src")) throw new Error("base is not the merge base");
const version = JSON.parse(readFileSync(path.join(appLane.root, "package.json"), "utf8")).version;
const stage = path.dirname(appLane.exePath());
const ffmpeg = path.join(stage, "artdaddy-ffmpeg.exe");

const films = path.join(scratch, "films");
await makeFilms(ffmpeg, films, { big: 200, more: 0 });
const big = path.join(films, "big");
const bigFiles = readdirSync(big).sort();
// Read every film once, so no run pays for a colder disk cache than another.
const bigBytes = bigFiles.reduce((n, f) => n + readFileSync(path.join(big, f)).length, 0);
if (bigFiles.length !== 200 || bigFiles.some((f) => !statSync(path.join(big, f)).size)) throw new Error(`films: ${bigFiles.length}`);
say(`films ${bigFiles.length}, ${bigBytes} bytes; exe ${appLane.exePath()}; watch ${WATCH_MS} ms; pairs ${pairs}`);

const results = { startedAt: new Date().toISOString(), head: HEAD_SHA, base: BASE_SHA, watchMs: WATCH_MS, bigFiles: bigFiles.length, bigBytes, runs: [] };
const save = () => kit.writeJson(path.join(runDir, "results.json"), results);

// Every call from the page into the app goes through fetch to ipc.localhost, so the resource timeline lists them all.
const IPC_JS = `(() => {
  if (window.__ipc) return 'there';
  const ipc = window.__ipc = { origin: performance.timeOrigin, total: 0, n: {}, ms: {}, max: {}, sec: {}, secMs: {} };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (!e.name.startsWith('http://ipc.localhost/')) continue;
      const cmd = decodeURIComponent(e.name.slice('http://ipc.localhost/'.length).split('?')[0]);
      ipc.total += 1;
      ipc.n[cmd] = (ipc.n[cmd] || 0) + 1;
      ipc.ms[cmd] = (ipc.ms[cmd] || 0) + e.duration;
      ipc.max[cmd] = Math.max(ipc.max[cmd] || 0, e.duration);
      const s = Math.floor((performance.timeOrigin + e.startTime) / 1000);
      ipc.sec[s] = (ipc.sec[s] || 0) + 1;
      ipc.secMs[s] = (ipc.secMs[s] || 0) + e.duration;
    }
  }).observe({ type: 'resource' });
  return 'installed';
})()`;

function samples(file, from, to) {
  if (!existsSync(file)) return [];
  const [head, ...lines] = readFileSync(file, "utf8").trim().split(/\r?\n/);
  const keys = head.split(",");
  return lines
    .map((l) => Object.fromEntries(l.split(",").map((v, i) => [keys[i], v])))
    .filter((r) => Date.parse(r.utc) >= from && Date.parse(r.utc) <= to);
}
const mean = (a) => (a.length ? Math.round((a.reduce((s, x) => s + x, 0) / a.length) * 10) / 10 : null);
const num = (rows, k) => rows.map((r) => r[k]).filter((v) => v !== "").map(Number);

async function run(label, pageRoot) {
  const r = { label, pageRoot };
  results.runs.push(r);
  const q = new kit.Qa({ label, pageRoot, scratch, runDir, say, ffmpeg, version });
  const children = [];
  try {
    await q.start();
    Object.assign(r, { pid: q.pid, title: q.title, launchMs: q.launchMs });
    const id = await q.newProject("nr");
    await q.eval(kit.PROBE_JS);
    say(`${label} ipc probe: ${await q.eval(IPC_JS)}`);
    const hangFile = path.join(q.dir, "hang.txt");
    const sampleFile = path.join(q.dir, "sample.csv");
    children.push(kit.psSpawn("uiSample.ps1", ["-Id", String(q.pid), "-Out", sampleFile, "-Stage", stage]));
    children.push(kit.psSpawn("hang-pid.ps1", ["-Id", String(q.pid), "-Out", hangFile]));
    if (process.env.QA_BOOST === "1") children.push(kit.psSpawn("boost.ps1", ["-Stage", stage, "-Out", path.join(q.dir, "boost.txt")]));
    const before = Date.now();
    await sleep(12_000);
    const t0 = Date.now();
    r.startedAt = new Date(t0).toISOString();
    const imported = q.call("import_media", { source: { path: big } }).then((x) => {
      r.importMs = Date.now() - t0;
      r.importReply = { count: x?.count, failed: x?.failed?.length ?? 0, error: x?.error ?? x?.raw };
      say(`${label} import_media ${r.importMs} ms ${JSON.stringify(r.importReply)}`);
    });
    const series = [];
    while (Date.now() - t0 < WATCH_MS) {
      await sleep(1500);
      const t = Date.now();
      const c = await q.eval(kit.COUNT_JS).catch(() => null);
      series.push({ s: Math.round((t - t0) / 1000), drawn: c?.[2] ?? null, tiles: c?.[0] ?? null, posters: q.posterCount(id), rtt: Date.now() - t });
      if (series.length % 16 === 1) say(`${label} ${JSON.stringify(series.at(-1))}`);
    }
    await Promise.race([imported, sleep(60_000)]);
    const end = Date.now();
    r.watchedS = Math.round((end - t0) / 1000);
    r.firstDrawnS = series.find((x) => x.drawn >= 1)?.s ?? null;
    r.drawnAt150 = series.filter((x) => x.s <= 150).at(-1)?.drawn ?? null;
    r.drawnEnd = series.at(-1)?.drawn ?? null;
    r.postersEnd = q.posterCount(id);
    r.maxRttMs = Math.max(0, ...series.map((x) => x.rtt));
    const probe = await q.eval("JSON.stringify({ q: window.__qa, ipc: window.__ipc })").catch((e) => say(`${label} probe: ${e}`));
    for (const c of children.splice(0)) c.kill();
    await sleep(1000);
    if (probe) {
      const { q: page, ipc } = JSON.parse(probe);
      kit.writeJson(path.join(q.dir, "probe.json"), { page, ipc });
      const d = page.long.map(([, ms]) => ms);
      r.page = { longTasks: d.length, longestMs: Math.max(0, ...d), blockedMs: Math.round(d.reduce((s, ms) => s + Math.max(0, ms - 50), 0)) };
      const top = Object.entries(ipc.n).sort((a, b) => b[1] - a[1]).slice(0, 8);
      r.ipc = {
        total: ipc.total,
        perSecondMax: Math.max(0, ...Object.values(ipc.sec)),
        top: top.map(([cmd, n]) => ({ cmd, n, meanMs: Math.round(ipc.ms[cmd] / n), maxMs: Math.round(ipc.max[cmd]) })),
      };
    }
    const all = samples(sampleFile, t0, end);
    const pre = samples(sampleFile, before, t0);
    const hungRows = all.filter((x) => x.hung === "1");
    const count = (rows, key) => rows.reduce((m, x) => ((m[x[key] || "-"] = (m[x[key] || "-"] || 0) + 1), m), {});
    r.load = {
      samples: all.length,
      cpuMean: mean(num(all, "cpuPct")),
      cpuBeforeImport: mean(num(pre, "cpuPct")),
      cpuWhileHung: mean(num(hungRows, "cpuPct")),
      queueMean: mean(num(all, "queue")),
      availMBMin: Math.min(...num(all, "availMB")),
      appCpuPctOfCore: mean(all.filter((x) => x.appMs !== "").map((x) => (Number(x.appMs) * 100) / Number(x.elapsedMs))),
    };
    r.uiThread = {
      cpuMsPerSecond: mean(all.filter((x) => x.uiMs !== "").map((x) => (Number(x.uiMs) * 1000) / Number(x.elapsedMs))),
      cpuMsPerSecondWhileHung: mean(hungRows.filter((x) => x.uiMs !== "").map((x) => (Number(x.uiMs) * 1000) / Number(x.elapsedMs))),
      states: count(all, "uiState"),
      statesWhileHung: count(hungRows, "uiState"),
      waitsWhileHung: count(hungRows.filter((x) => x.uiState === "Wait"), "uiWait"),
    };
    const hang = existsSync(hangFile) ? readFileSync(hangFile, "utf8").trim() : "";
    r.hang = {
      longestS: Number(/longestHangSec=([\d.]+)/.exec(hang)?.[1] ?? NaN),
      raw: hang,
      episodes: existsSync(`${hangFile}.episodes`)
        ? readFileSync(`${hangFile}.episodes`, "utf8").trim().split(/\r?\n/).map((l) => {
            const [at, s] = l.split(" ");
            return { atS: Math.round((Date.parse(at) - t0) / 1000), s: Number(s) };
          })
        : [],
    };
    kit.writeJson(path.join(q.dir, "series.json"), series);
    say(`${label} RESULT longest ${r.hang.longestS}s episodes ${JSON.stringify(r.hang.episodes)} load ${JSON.stringify(r.load)} ui ${JSON.stringify(r.uiThread)} ipc ${JSON.stringify(r.ipc)} page ${JSON.stringify(r.page)}`);
  } catch (e) {
    r.error = String(e?.stack ?? e).slice(0, 1500);
    say(`${label}: ${r.error}`);
  } finally {
    for (const c of children) c.kill();
    r.backendPaidLooking = (q.backend?.seen ?? []).filter((s) => /inference|generate|vision|transcribe|search/i.test(s));
    await q.stop().catch((e) => say(`${label} stop: ${e}`));
    save();
  }
}

for (let p = 1; p <= pairs; p++) {
  // A pair only starts if both of its runs fit before the deadline, and nobody asked to stop after the last one.
  if (existsSync(path.join(runDir, "STOP")) || deadline - Date.now() < 2 * (WATCH_MS + 90_000)) {
    say(`not starting pair ${p}`);
    break;
  }
  await run(`head${p}`, appLane.root);
  await run(`base${p}`, BASE);
}
results.finishedAt = new Date().toISOString();
save();
say("done");
process.exit(0);
