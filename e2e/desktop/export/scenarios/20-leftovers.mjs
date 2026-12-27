// What an ended export leaves in the app's export scratch must not take room from the next export, and an export that ends badly must
// never leave the queue waiting (art-daddy/artdaddy#331, art-daddy/backlog#604). Judged on what a person gets: the two files, the app's
// rows for each export, its scratch folder, and the ffmpeg it leaves running.
//
//   - q331-budget: two queued exports where the first's parts, kept, leave too little of the 18 GB of temporary files for the second
//     (a 1080p picture of strong grain: the first, 320 s drawn in segments, leaves about 15 GB while it is checked; the second, 192 s
//     in one command, writes about 4.6 GB).
//   - q331-cancel, q331-fail, q331-refused-join: the first export is cancelled, loses one segment's ffmpeg, or has its join refused (its
//     source changed under it): the queued export still runs and finishes, the scratch goes, nothing is left running.
//   - q331-restart: the app's process ends during an export: the next start deals with what it left, and a new export works.
//   - q331-healthy: a long export with a title and a crossfade (files staged into its scratch, read again by the last check) finishes,
//     right length, plays.
//   - q331-held: another program holds one of the first export's parts open: both exports still finish; the folder goes once let go.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs q331
//
// Heavy (long 1080p exports, up to about 25 GB of temporary files at once): only in the lab's real-app slot, on a PC whose graphics
// chip is AMD (the only maker drawn in segments).
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";

import { arenaDir, arenaLook, arenaWatch, isRender, ownSince } from "../arena.mjs";
import { cardState, dialogState, openExportDialog, pressInDialog, startExport } from "../journey.mjs";
import { busyClip, colourClip, decodesCleanly, endCardSeconds, ffmpeg, partialsIn, probe } from "../media.mjs";
import { outDir } from "./01-dialog.mjs";
import { addClips, clipsOn, importLinked, mcp, savedClips } from "./14-streamed-read.mjs";
import { exportJobs, exportRows, processFeed } from "./18-segments.mjs";

const FPS = 30;
const ENDED = ["done", "failed", "cancelled"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fixturesDir = (t) => path.join(path.dirname(t.dir), "..", "fixtures");
const mb = (b) => Math.round(b / 1e6);

/** A 1080p picture of strong random grain: the graphics chip spends about 24 MB a second on it at the export's usual setting, so a few
 *  minutes of it leaves gigabytes of parts. Made once per run folder. */
function grainClip(dir, seconds = 9) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `grain40_1920x1080_${FPS}_${seconds}s.mp4`);
  if (existsSync(file) && statSync(file).size > 0) return file;
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=1920x1080:r=${FPS}:d=${seconds}`,
    "-vf", "noise=alls=40:allf=t+u", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file], { windowsHide: true });
  if (r.status !== 0) throw new Error(`the grain clip did not encode: ${String(r.stderr).slice(-300)}`);
  return file;
}

/** A 1920x1080, 30 fps project of `cuts` cuts of `seconds` s each from one linked clip, built through the app's MCP door (local tools). */
async function cutsProject(t, label, { file, cuts, seconds, span, withAudio }) {
  const p = await t.project(label);
  const client = await mcp(t);
  const settings = await client.call("set_project_settings", { size: "1920x1080", fps: FPS });
  if (settings?.ok === false) throw new Error(`set_project_settings: ${JSON.stringify(settings).slice(0, 300)}`);
  const ref = await importLinked(client, file);
  await addClips(client, Array.from({ length: cuts }, (_, k) => ({ media_ref: ref, timeline_in: k * seconds * FPS, source_span: span(k), with_audio: withAudio })));
  await savedClips(p, cuts, (c) => c.trackKind === "video");
  const shown = clipsOn(p).filter((c) => c.trackKind === "video");
  t.check(`the project holds ${cuts} cuts of ${seconds} s (${cuts * seconds} s)`, shown.length === cuts, `${shown.length} video clips`);
  return { p, client, ref };
}

async function waitFor(what, look, ms, every = 500) {
  const t0 = performance.now();
  for (;;) {
    const v = await look();
    if (v) return v;
    if (performance.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(every);
  }
}

/** Answer a question the app asks before an export as a person would: Continue, never Start anyway. */
async function answerQuestion(t) {
  const q = await t.d
    .eval(`(() => { const q = document.querySelector('[data-export-question] [role=dialog]'); return q ? { title: q.getAttribute('aria-label'),
      text: q.innerText.replace(/\\s+/g, ' ').slice(0, 400), buttons: [...q.querySelectorAll('button')].map((b) => b.innerText.trim()) } : null; })()`)
    .catch(() => null);
  if (!q) return;
  const label = q.buttons.includes("Continue anyway") ? "Continue anyway" : q.buttons.includes("Continue") ? "Continue" : "Cancel";
  t.note(`the app asked "${q.title}" (${q.text.slice(0, 200)}); pressed ${label}`);
  await t.d.clickText(label, { sel: "[data-export-question] button" });
  await sleep(500);
}

/** Export the open project through the Export dialog, once its look at the graphics chip has answered (as a person reads it first). */
async function exportByDialog(t, file) {
  for (let attempt = 1; ; attempt++) {
    await openExportDialog(t.d);
    await t.d
      .waitFor(`(() => { const row = document.querySelector('[aria-label="export video"] [data-testid=chip-row]');
        return !!row && !/^Checking/.test((row.querySelector('[data-testid=chip-row-note]')?.textContent ?? '').trim()); })()`, 60_000)
      .catch(() => t.note("the chip row did not settle within 60 s"));
    await sleep(1000);
    const dialog = await dialogState(t.d);
    if (dialog.settings || attempt === 2) break;
    // Record what a person would see, then close it and open it again, as they would.
    t.note(`the Export dialog offered no settings: ${JSON.stringify(dialog).slice(0, 600)}`);
    await t.shot(`dialog-without-settings-${path.basename(file, ".mp4")}`).catch(() => {});
    await closeDialog(t);
    await sleep(5000);
  }
  return startExport(t.d, t.pid, file, { overwrite: existsSync(file) });
}

/** Put away the Export dialog, as a person would (its Close, or Hide while a render runs). */
async function closeDialog(t) {
  for (const label of ["Close", "Hide"]) {
    const open = await t.d.eval(`!!document.querySelector('[aria-label="export video"]')`).catch(() => false);
    if (!open) return;
    await pressInDialog(t.d, label).catch(() => {});
    await sleep(500);
  }
  await t.d.key("Escape").catch(() => {});
}

/** A second export, asked by an assistant (MCP `export`) while one runs, with the app's question answered. */
async function queueByMcp(t, client, file) {
  const call = client.call("export", { output_path: file });
  let settled = false;
  call.then(() => (settled = true), () => (settled = true));
  const end = Date.now() + 120_000;
  while (!settled && Date.now() < end) {
    await answerQuestion(t);
    await sleep(200);
  }
  const reply = await call;
  t.check(`the second export (${path.basename(file)}) was taken while the first ran`, reply?.ok !== false && !reply?.error, JSON.stringify(reply).slice(0, 300));
  return reply;
}

async function latestRow(t, name) {
  const rows = await exportRows(await t.app.alive(), name);
  if (typeof rows === "string") throw new Error(`the export list could not be read: ${rows}`);
  return rows.at(-1) ?? null;
}

/** Wait for `look` while `name`'s export runs: once it has ended there is nothing left to see. */
async function whileRunning(t, name, what, look) {
  return waitFor(what, async () => {
    await answerQuestion(t);
    const v = await look();
    if (v) return v;
    const state = (await latestRow(t, name))?.state;
    if (ENDED.includes(state)) throw new Error(`${name} ended (${state}) before ${what} was seen`);
    return null;
  }, 900_000, 300);
}

/** The scratch folders made since `arena` began watching that are still there, with their sizes. */
function left(arena) {
  arena.look();
  return ownSince(arena.before, arenaLook(arena.dir, isRender)).map(([name]) => ({ name, mb: mb(filesUnder(path.join(arena.dir, name)).reduce((s, f) => s + f.bytes, 0)) }));
}

/** Every file under `dir`, with its size. */
function filesUnder(dir) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return filesUnder(full);
    try {
      const s = statSync(full);
      return [{ file: full, bytes: s.size, mtime: s.mtimeMs }];
    } catch {
      return [];
    }
  });
}

/** The files in the scratch folders made since `arena` began watching (not those in `skip`). */
function leftFiles(arena, skip = new Set()) {
  return left(arena)
    .filter((f) => !skip.has(f.name))
    .flatMap((f) => filesUnder(path.join(arena.dir, f.name)).map((x) => ({ file: path.relative(arena.dir, x.file), mb: mb(x.bytes), bytes: x.bytes, mtime: x.mtime })));
}

/** Rendered parts (segments, sound, producers) among `files`. */
const parts = (files) => files.filter((f) => /\.nut$/i.test(f.file));

/** Watch until every export in `names` has ended (or `onLook` says stop): the rows, every ffmpeg the app ran with the room its write was
 *  given (`-fs`), and how much each scratch folder held at most. */
async function watch(t, names, { feed, arena, ms = 20 * 60_000, onLook = null, record }) {
  const t0 = performance.now();
  for (;;) {
    await answerQuestion(t);
    for (const p of feed.of(t.pid)) {
      if (!record.procs[p.pid]) {
        const fs = /\s-fs\s+"?(\d+)/.exec(p.cmd)?.[1];
        record.procs[p.pid] = { role: p.role, index: p.index ?? null, fsMB: fs ? mb(Number(fs)) : null, firstSeen: Math.round(performance.now() - t0),
          ...(p.role === "other" ? { cmd: String(p.cmd).slice(0, 400) } : {}) };
      }
    }
    for (const f of left(arena)) record.scratchPeakMB[f.name] = Math.max(record.scratchPeakMB[f.name] ?? 0, f.mb);
    for (const name of names) {
      const r = await latestRow(t, name);
      if (r) record.rows[name] = r;
      if (r && ENDED.includes(r.state) && record.ends[name] === undefined) record.ends[name] = performance.now();
    }
    if (onLook && (await onLook()) === "stop") break;
    // The latest row of each: an export the app starts again is not ended yet.
    if (names.every((n) => record.ends[n] !== undefined && ENDED.includes(record.rows[n]?.state))) break;
    if (performance.now() - t0 > ms) {
      t.note(`gave up after ${ms} ms: ${JSON.stringify(record.rows)}`);
      break;
    }
    await sleep(1000);
  }
  record.jobs = await Promise.race([exportJobs(await t.app.alive()), sleep(15_000).then(() => "jobs_list did not answer in 15 s")]);
  return record;
}

const newRecord = () => ({ rows: {}, ends: {}, procs: {}, scratchPeakMB: {}, jobs: null });

/** Delete checked exports (gigabytes of them). The app may still hold one open for its library: it stays until the app is closed. */
function discard(t, files) {
  for (const f of files) {
    try {
      rmSync(f, { force: true });
    } catch (e) {
      t.note(`left ${path.basename(f)} on disk (${e.code}); the app still has it open`);
    }
  }
}

function save(t, record, extra = {}) {
  writeFileSync(path.join(t.dir, "q331.json"), JSON.stringify({ ...record, ...extra }, null, 2));
}

const about = (row) => JSON.stringify(row ? { state: row.state, attempt: row.attempt, restarted: row.restarted, error: row.error, segmented: row.segmented, encoder: row.encoder } : null);

/** The delivered file plays (the whole of it, or its last 5 s for a file of gigabytes) and is the right length. */
function delivered(t, what, file, seconds, { tail = false } = {}) {
  if (!existsSync(file)) return t.check(`${what}: its file is there`, false, file);
  const meta = probe(file);
  const want = seconds + endCardSeconds(1920, 1080);
  t.check(`${what}: ${seconds} s of timeline and the end card (${want.toFixed(2)} s)`, Math.abs(meta.duration - want) < 0.2, `${meta.duration.toFixed(2)} s, ${mb(meta.size)} MB`);
  if (tail) {
    const r = spawnSync(ffmpeg(), ["-v", "error", "-sseof", "-5", "-i", file, "-f", "null", "-"], { encoding: "utf8", windowsHide: true });
    t.check(`${what}: its last 5 s decode`, r.status === 0 && !r.stderr.trim(), r.stderr.trim().slice(0, 300));
  } else {
    const d = decodesCleanly(file);
    t.check(`${what}: every frame decodes`, d.ok, d.errors);
  }
  return meta;
}

async function nothingLeft(t, what, arena, out, feed, skip = new Set()) {
  const t0 = performance.now();
  const mine = () => left(arena).filter((f) => !skip.has(f.name));
  let still = mine();
  while (still.length && performance.now() - t0 < 90_000) {
    await sleep(1000);
    still = mine();
  }
  const files = leftFiles(arena, skip);
  t.check(`${what}: no rendered part of these exports is left in the app's export scratch`, parts(files).length === 0, JSON.stringify(parts(files).slice(0, 8)));
  t.check(`${what}: these exports' folders are gone from the scratch`, still.length === 0,
    still.length ? `${JSON.stringify(still)} holding ${JSON.stringify(files.slice(0, 8).map((f) => `${f.file} ${f.bytes} B`))}` : `gone ${Math.round(performance.now() - t0)} ms after the last look`);
  t.check(`${what}: no partial file is left beside the destinations`, partialsIn(out).length === 0, partialsIn(out).join(", "));
  const running = () => feed.of(t.pid).filter((p) => exporting(p, out));
  const t1 = performance.now();
  while (running().length && performance.now() - t1 < 30_000) await sleep(500);
  t.check(`${what}: no ffmpeg of these exports is left running`, running().length === 0, JSON.stringify(running().map((p) => p.role)));
  for (const p of feed.of(t.pid)) t.note(`${what}: another ffmpeg of the app still runs (${p.role}, pid ${p.pid}): ${String(p.cmd).slice(0, 500)}`);
}

/** An ffmpeg of an export, not the library's background work (a lighter preview copy, a poster, a loudness read), which may run on. */
const exporting = (p, out) => p.role !== "other" || /ftp:\/\/export:|[\\/]render-[0-9a-f]{8}-/i.test(p.cmd) || String(p.cmd).includes(out);

// ---------------------------------------------------------------------------------------------------------------------------------------

async function budget(t) {
  const file = grainClip(fixturesDir(t));
  const { p, client } = await cutsProject(t, "q331 budget", { file, cuts: 40, seconds: 8, span: () => [0, 8], withAudio: false });
  const out = outDir(t);
  const first = path.join(out, "q331 long.mp4");
  const second = path.join(out, "q331 queued.mp4");
  const [a, b] = [path.basename(first), path.basename(second)];
  const record = newRecord();
  const arena = arenaWatch(arenaDir(), isRender);
  const feed = processFeed(500);
  try {
    const { savedAt } = await exportByDialog(t, first);
    await waitFor("the first export's segments", async () => (await answerQuestion(t), feed.of(t.pid).some((x) => x.role === "segment")), 180_000);
    // The second export: the first 24 of the 40 cuts (192 s, one command). The first export keeps the project as it was when asked.
    const drop = clipsOn(p).filter((c) => Number(c.timeline_in) >= 24 * 8 * FPS).map((c) => c.id);
    const removed = await client.call("remove_clips", { clip_ids: drop });
    t.check("16 of the 40 cuts were removed for the second export", removed?.ok !== false && !removed?.error && drop.length === 16, `${drop.length}: ${JSON.stringify(removed).slice(0, 200)}`);
    await queueByMcp(t, client, second);
    await watch(t, [a, b], { feed, arena, record });
    const [x, y] = [record.rows[a], record.rows[b]];
    if (record.ends[a]) t.time("q331.budget.first.save-to-end", record.ends[a] - savedAt);
    if (record.ends[a] && record.ends[b]) t.time("q331.budget.second.after-first-ended", record.ends[b] - record.ends[a]);
    // The app forgets a job once its export is filed, so what drew it is read from the processes seen.
    const segments = Object.values(record.procs).filter((q) => q.role === "segment").map((q) => q.index);
    t.check("the first export (320 s) was drawn in segments", segments.length > 0, `segments seen: ${[...new Set(segments)].sort((m, n) => m - n).join(", ")}`);
    t.check("the first export finished", x?.state === "done", about(x));
    const rooms = Object.values(record.procs).filter((q) => q.fsMB !== null);
    t.note(`room given to each write (-fs): ${JSON.stringify(rooms)}; scratch at most: ${JSON.stringify(record.scratchPeakMB)} MB`);
    t.check("the second export, queued behind it, finished at the first try", y?.state === "done" && (y.attempt ?? 1) === 1, about(y));
    if (x?.state === "done") delivered(t, "the first export", first, 320, { tail: true });
    if (y?.state === "done") delivered(t, "the second export", second, 192);
    await nothingLeft(t, "after both", arena, out, feed);
  } finally {
    feed.stop();
    save(t, record);
    await t.shot("budget").catch(() => {});
    await closeDialog(t);
    discard(t, [first, second]);
  }
}

/** The first export of a 144 s segmented project ends badly (`how`), with a 3 s export queued behind it. */
async function endsBadly(t, how) {
  const src = path.join(t.dir, "q331 source.mp4");
  copyFileSync(busyClip(fixturesDir(t), { seconds: 10 }), src);
  const bytes = statSync(src).size;
  const { p, client } = await cutsProject(t, `q331 ${how}`, { file: src, cuts: 36, seconds: 4, span: (k) => [k % 6, (k % 6) + 4], withAudio: true });
  const red = await importLinked(client, colourClip(fixturesDir(t), { colour: "red", seconds: 3 }));
  const out = outDir(t);
  const first = path.join(out, `q331 ${how}.mp4`);
  const second = path.join(out, `q331 ${how} queued.mp4`);
  const [a, b] = [path.basename(first), path.basename(second)];
  const record = newRecord();
  const arena = arenaWatch(arenaDir(), isRender);
  const feed = processFeed(500);
  try {
    const { savedAt } = await exportByDialog(t, first);
    await waitFor("the first export's segments", async () => (await answerQuestion(t), feed.of(t.pid).some((x) => x.role === "segment")), 180_000);
    const all = clipsOn(p).map((c) => c.id);
    const removed = await client.call("remove_clips", { clip_ids: all });
    const added = await client.call("add_clips", { entries: [{ media_ref: red, timeline_in: 0, with_audio: true }] });
    t.check("the project was replaced by a 3 s red clip for the second export", removed?.ok !== false && added?.ok !== false && !added?.error, JSON.stringify(added).slice(0, 200));
    await queueByMcp(t, client, second);
    // Act once two of the four segments are done, so the first export has parts in its scratch.
    const late = await whileRunning(t, a, "the first export's third segment", () =>
      feed.of(t.pid).find((x) => x.role === "segment" && x.index >= (how === "refused-join" ? 3 : 2)));
    const scratchNow = left(arena);
    t.note(`${how}: with segment ${late.index} running, the scratch holds ${JSON.stringify(scratchNow)}`);
    if (how === "cancel") {
      await pressInDialog(t.d, "Cancel render").catch(async (e) => {
        t.note(`no Cancel render in the dialog (${e.message}); cancelling by manage_exports`);
        await client.call("manage_exports", { action: "cancel", job_id: (await latestRow(t, a))?.job_id });
      });
    } else if (how === "fail") {
      const r = spawnSync("taskkill.exe", ["/PID", String(late.pid), "/F"], { encoding: "utf8" });
      t.note(`fail: ended segment ${late.index}'s ffmpeg (pid ${late.pid}): ${r.stdout?.trim() || r.stderr?.trim()}`);
    } else {
      appendFileSync(src, Buffer.alloc(65536));
      t.note(`refused-join: added 64 KiB to the source once the last segment (${late.index}) was running`);
    }
    // Stuck: no ffmpeg of these exports for 90 s while an export has not ended.
    let idle = null;
    await watch(t, [a, b], {
      feed,
      arena,
      record,
      onLook: () => {
        if (feed.of(t.pid).some((p) => exporting(p, out))) idle = null;
        else idle ??= performance.now();
        return idle !== null && performance.now() - idle > 90_000 ? "stop" : null;
      },
    });
    const [x0, y] = [record.rows[a], record.rows[b]];
    if (record.ends[a]) t.time(`q331.${how}.first.save-to-end`, record.ends[a] - savedAt);
    if (record.ends[a] && record.ends[b]) t.time(`q331.${how}.second.after-first-ended`, record.ends[b] - record.ends[a]);
    const stuck = !ENDED.includes(y?.state);
    const jobsThen = JSON.stringify(record.jobs);
    if (stuck) {
      await t.shot(`${how}-stuck`).catch(() => {});
      const cancelled = await client.call("manage_exports", { action: "cancel", job_id: y?.job_id });
      await watch(t, [a, b], { feed, arena, record, ms: 60_000 });
      t.note(`${how}: stuck (first ${about(x0)}, queued ${about(y)}); cancelled the queued one: ${JSON.stringify(cancelled).slice(0, 200)} -> first ${about(record.rows[a])}, queued ${about(record.rows[b])}`);
    }
    const x = record.rows[a];
    if (how === "cancel") t.check("cancel: the first export ended cancelled", x?.state === "cancelled", about(x));
    else if (how === "fail") t.check("fail: the first export ended (failed, or finished after the app started it again)", !!x && ENDED.includes(x.state), about(x));
    else t.check("refused-join: the first export failed, its join refused for the changed source", x?.state === "failed", about(x));
    t.check(`${how}: the queued export ran and finished after the first ended`, y?.state === "done",
      stuck ? `still ${y?.state} with no ffmpeg of these exports for 90 s (first: ${x0?.state}); jobs ${jobsThen}` : about(y));
    if (y?.state === "done") delivered(t, "the queued export", second, 3);
    if (how === "refused-join" && x?.state === "failed") {
      // The source as it was, the project as it was: Try again, on the card above the chat.
      truncateSync(src, bytes);
      for (let i = 0; i < 2; i++) await client.call("undo");
      await savedClips(p, 36, (c) => c.trackKind === "video");
      await closeDialog(t);
      const card = await cardState(t.d);
      const label = `try again ${a}`;
      t.check("refused-join: the card offers Try again for the failed export", !!card?.tryAgain.includes(label), JSON.stringify(card));
      if (card?.tryAgain.includes(label)) {
        const again = newRecord();
        await t.d.click(`button[aria-label=${JSON.stringify(label)}]`);
        await waitFor("Try again to start", async () => (await answerQuestion(t), ["queued", "running", "done"].includes((await latestRow(t, a))?.state)), 60_000);
        await watch(t, [a], { feed, arena, record: again });
        t.check("refused-join: Try again finished", again.rows[a]?.state === "done", about(again.rows[a]));
        if (again.rows[a]?.state === "done") delivered(t, "the retried export", first, 144);
        record.tryAgain = again;
      }
    }
    await nothingLeft(t, how, arena, out, feed);
  } finally {
    feed.stop();
    save(t, record, { sourceBytes: bytes });
    await closeDialog(t);
    discard(t, [first, second]);
  }
}

async function restart(t) {
  const file = busyClip(fixturesDir(t), { seconds: 10 });
  const label = "q331 restart";
  await cutsProject(t, label, { file, cuts: 36, seconds: 4, span: (k) => [k % 6, (k % 6) + 4], withAudio: true });
  const out = outDir(t);
  const first = path.join(out, "q331 restart.mp4");
  const again = path.join(out, "q331 after restart.mp4");
  const [a, b] = [path.basename(first), path.basename(again)];
  const record = newRecord();
  const arena = arenaWatch(arenaDir(), isRender);
  const feed = processFeed(500);
  try {
    await exportByDialog(t, first);
    await whileRunning(t, a, "the third segment", () => feed.of(t.pid).some((x) => x.role === "segment" && x.index >= 2));
    const before = left(arena);
    const beforeFiles = leftFiles(arena);
    const oldPid = t.pid;
    t.app.crash();
    await t.app.waitExit(15_000);
    t.check("the app's process ended with two segments done", !t.app.running() && parts(beforeFiles).length >= 2, JSON.stringify(parts(beforeFiles)));
    const t0 = performance.now();
    await sleep(2000);
    while (feed.of(oldPid).length && performance.now() - t0 < 30_000) await sleep(500);
    t.note(`ffmpeg of the ended app ${Math.round(performance.now() - t0)} ms after it ended: ${feed.of(oldPid).length}`);
    const killed = new Set(before.map((f) => f.name));
    const relaunchedAt = Date.now();
    const relaunch = await t.app.launch("after crash");
    t.time("q331.restart.relaunch-to-menu", relaunch.ms);
    await sleep(10_000);
    const afterStart = left(arena);
    const afterFiles = leftFiles(arena);
    const freed = before.reduce((s, f) => s + f.mb, 0) - afterStart.reduce((s, f) => s + f.mb, 0);
    t.note(`before the crash ${JSON.stringify(before)}; 10 s after the next start ${JSON.stringify(afterStart)}; freed ${freed} MB`);
    // The app may already be rendering the killed export again, into the same folder: only parts written before this start count.
    const old = parts(afterFiles).filter((f) => killed.has(f.file.split(path.sep)[0]) && f.mtime < relaunchedAt);
    t.check("after the next start, no rendered part written before it is left in the scratch", old.length === 0,
      JSON.stringify(old.map((f) => `${f.file} ${f.bytes} B`)));
    await t.d.key("Escape");
    await t.d.clickText(`sweep_qa-export ${label}`, { sel: "button", ms: 30_000 });
    await t.d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
    await sleep(2000);
    const card = await cardState(t.d);
    const rows = await exportRows(t.d, a);
    t.note(`after the next start: card ${JSON.stringify(card?.text ?? null)}; rows ${JSON.stringify(rows)}`);
    record.before = before;
    record.afterStart = afterStart;
    record.card = card;
    record.rowsAfterStart = rows;
    // Whatever the app does with the killed export (recovers it or says it failed), it ends; then a new export must work.
    const recovering = (Array.isArray(rows) && rows.some((r) => !ENDED.includes(r.state))) || feed.of(t.pid).length > 0;
    if (recovering) {
      await watch(t, [a], { feed, arena, record });
      t.check("the export the app took over ended", ENDED.includes(record.rows[a]?.state), about(record.rows[a]));
      await closeDialog(t);
    }
    await exportByDialog(t, again);
    await watch(t, [b], { feed, arena, record });
    t.check("a new export after the restart finished", record.rows[b]?.state === "done", about(record.rows[b]));
    if (record.rows[b]?.state === "done") delivered(t, "the new export", again, 144);
    const recovered = record.rows[a]?.state === "done";
    await nothingLeft(t, "after the restart", arena, out, feed, recovered ? new Set() : killed);
    record.killedLeft = leftFiles(arena).filter((f) => killed.has(f.file.split(path.sep)[0]));
    t.note(`of the killed export's folder, after the new export: ${JSON.stringify(record.killedLeft.map((f) => `${f.file} ${f.bytes} B`))}`);
    t.check("the killed export left no broken file at its destination", !existsSync(first) || decodesCleanly(first).ok, existsSync(first) ? "a file that decodes" : "no file");
  } finally {
    feed.stop();
    save(t, record);
    await closeDialog(t);
    discard(t, [first, again]);
  }
}

async function healthy(t) {
  const file = busyClip(fixturesDir(t), { seconds: 10 });
  const { p, client } = await cutsProject(t, "q331 healthy", { file, cuts: 36, seconds: 4, span: (k) => [k % 6, (k % 6) + 4], withAudio: true });
  const titles = await client.call("add_text_clips", { entries: [{ timeline_in: 1020, timeline_out: 1140, content: "Across the join", style: { preset: "headline" } }] });
  t.check("a title across the first join was placed", titles?.ok !== false && !titles?.error, JSON.stringify(titles).slice(0, 300));
  const at = clipsOn(p).find((c) => c.trackKind === "video" && Number(c.timeline_in) === 1080);
  const crossed = await client.call("set_transition", { clip_id: at?.id, transition_in: { kind: "crossfade", duration: 16 } });
  t.check("a crossfade centred on the first join was set", !!at && crossed?.ok !== false && !crossed?.error, JSON.stringify(crossed).slice(0, 300));
  await sleep(1500);
  const out = outDir(t);
  const dest = path.join(out, "q331 healthy.mp4");
  const a = path.basename(dest);
  const record = newRecord();
  const arena = arenaWatch(arenaDir(), isRender);
  const feed = processFeed(500);
  const staged = new Set();
  try {
    const { savedAt } = await exportByDialog(t, dest);
    await watch(t, [a], {
      feed,
      arena,
      record,
      onLook: () => {
        for (const f of left(arena)) {
          try {
            for (const n of readdirSync(path.join(arena.dir, f.name))) staged.add(n);
          } catch {
            /* gone */
          }
        }
        return null;
      },
    });
    if (record.ends[a]) t.time("q331.healthy.save-to-end", record.ends[a] - savedAt);
    t.note(`files seen in its export folder: ${[...staged].sort().join(", ")}`);
    t.check("the export with a title and a crossfade finished at the first try", record.rows[a]?.state === "done" && (record.rows[a].attempt ?? 1) === 1, about(record.rows[a]));
    if (record.rows[a]?.state === "done") delivered(t, "it", dest, 144);
    await nothingLeft(t, "healthy", arena, out, feed);
  } finally {
    feed.stop();
    save(t, record, { staged: [...staged].sort() });
    await closeDialog(t);
    discard(t, [dest]);
  }
}

/** Another program holds `file` open to read, without letting it be deleted, until released. */
function holdOpen(file) {
  const child = spawn("powershell", ["-NoProfile", "-Command",
    `$f = [System.IO.File]::Open('${file.replaceAll("'", "''")}', 'Open', 'Read', 'ReadWrite'); [Console]::Out.WriteLine('HELD'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $f.Close()`], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`could not hold ${file}`)), 30_000);
    child.stdout.on("data", (d) => {
      if (!String(d).includes("HELD")) return;
      clearTimeout(timer);
      resolve({ release: () => new Promise((done) => (child.once("exit", done), child.stdin.end("\n"))) });
    });
    child.on("exit", (code) => (clearTimeout(timer), reject(new Error(`the holder exited ${code}`))));
  });
}

async function held(t) {
  const file = busyClip(fixturesDir(t), { seconds: 10 });
  const { p, client } = await cutsProject(t, "q331 held", { file, cuts: 36, seconds: 4, span: (k) => [k % 6, (k % 6) + 4], withAudio: true });
  const red = await importLinked(client, colourClip(fixturesDir(t), { colour: "red", seconds: 3 }));
  const out = outDir(t);
  const first = path.join(out, "q331 held.mp4");
  const second = path.join(out, "q331 held queued.mp4");
  const [a, b] = [path.basename(first), path.basename(second)];
  const record = newRecord();
  const arena = arenaWatch(arenaDir(), isRender);
  const feed = processFeed(500);
  let hold = null;
  try {
    const { savedAt } = await exportByDialog(t, first);
    await waitFor("the first export's segments", async () => (await answerQuestion(t), feed.of(t.pid).some((x) => x.role === "segment")), 180_000);
    await client.call("remove_clips", { clip_ids: clipsOn(p).map((c) => c.id) });
    await client.call("add_clips", { entries: [{ media_ref: red, timeline_in: 0, with_audio: true }] });
    await queueByMcp(t, client, second);
    // Hold the first segment once it is finished.
    const seg0 = await whileRunning(t, a, "segment 0 finished", () => {
      if (feed.of(t.pid).some((x) => x.role === "segment" && x.index === 0)) return null;
      return leftFiles(arena).filter((f) => path.basename(f.file) === "seg0.nut" && f.bytes > 0).map((f) => path.join(arena.dir, f.file))[0] ?? null;
    });
    hold = await holdOpen(seg0);
    t.note(`held ${seg0} open (${mb(statSync(seg0).size)} MB)`);
    await watch(t, [a, b], { feed, arena, record });
    if (record.ends[a]) t.time("q331.held.first.save-to-end", record.ends[a] - savedAt);
    t.check("held: the first export finished", record.rows[a]?.state === "done", about(record.rows[a]));
    t.check("held: the queued export finished", record.rows[b]?.state === "done", about(record.rows[b]));
    if (record.rows[a]?.state === "done") delivered(t, "held: the first export", first, 144);
    if (record.rows[b]?.state === "done") delivered(t, "held: the queued export", second, 3);
    await sleep(5000);
    record.whileHeld = leftFiles(arena).map((f) => `${f.file} ${f.bytes} B`);
    t.note(`held: with the part still held, the scratch holds ${JSON.stringify(record.whileHeld)}`);
    await hold.release();
    hold = null;
    await t.app.stop();
    await t.app.launch("after release");
    await sleep(10_000);
    record.afterRestart = leftFiles(arena).map((f) => `${f.file} ${f.bytes} B`);
    t.note(`held: 10 s after letting go and a restart, the scratch holds ${JSON.stringify(record.afterRestart)}`);
    t.check("held: after letting go and a restart, the held part is gone from the scratch", !record.afterRestart.some((f) => /seg0\.nut/.test(f)), JSON.stringify(record.afterRestart));
    t.check("held: no partial file is left beside the destinations", partialsIn(out).length === 0, partialsIn(out).join(", "));
  } finally {
    await hold?.release();
    feed.stop();
    save(t, record);
    await closeDialog(t);
    discard(t, [first, second]);
  }
}

const scenario = (name, run) => ({ name, group: "q331", named: true, needsMcp: true, run });

export const scenarios = [
  scenario("q331-budget", budget),
  scenario("q331-cancel", (t) => endsBadly(t, "cancel")),
  scenario("q331-fail", (t) => endsBadly(t, "fail")),
  scenario("q331-refused-join", (t) => endsBadly(t, "refused-join")),
  scenario("q331-restart", restart),
  scenario("q331-healthy", healthy),
  scenario("q331-held", held),
];
