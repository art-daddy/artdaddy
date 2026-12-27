// Many finished thumbnails in the library (art-daddy/backlog#740, client PR art-daddy/artdaddy#348), on the real app,
// at the PR's head and at its merge base:
//   node --experimental-websocket e2e/desktop/media-library/manyThumbnails.mjs until<HHMM UTC>
// QA_RUN_DIR (results, screenshots), QA_SCRATCH (films, the base page), ARTDADDY_QA_EXPORT_EXE (a staged shell; without
// it the shell is built from this checkout), QA_BASE_ROOT (a checkout of the merge base; without it one is made from
// git), QA_BOOST=1 (hold the app's ffmpeg at normal priority on a loaded PC). The server is the export lane's stand-in,
// so nothing reaches a model. A generation is a test double that hands back a local picture.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { DUP_A, DUP_B, makeFilms } from "./films.mjs";
import * as kit from "./kit.mjs";

const { appLane, sleep } = kit;
const HEAD_SHA = "1af888b458bfca0f62ad3ceeef0437c3841ca9b1";
const BASE_SHA = "bd4156311fa1cb17141e454900e1d0de06718fc1";
const until = /until(\d{4})/.exec(process.argv.join(" "))?.[1] ?? "0245";
const deadline = (() => {
  const t = new Date();
  t.setUTCHours(Number(until.slice(0, 2)), Number(until.slice(2)), 0, 0);
  if (t.getTime() < Date.now() - 12 * 3600_000) t.setUTCDate(t.getUTCDate() + 1);
  return t.getTime();
})();
const left = () => deadline - Date.now();
// "focused": the PR's scenarios on a fresh app first (no big-import backlog), then the base's big import and relink.
const focused = process.argv.includes("focused");

const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
const scratch = process.env.QA_SCRATCH || path.join("C:\\qa\\work\\qa348", stamp);
const runDir = process.env.QA_RUN_DIR || path.join(scratch, "run");
mkdirSync(scratch, { recursive: true });
const say = kit.logger(runDir);
const results = { startedAt: new Date().toISOString(), deadline: new Date(deadline).toISOString(), builds: {} };
const save = () => kit.writeJson(path.join(runDir, "results.json"), results);
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

say(`lane ${process.argv.slice(2).join(" ")} deadline ${results.deadline} scratch ${scratch}`);
for (const k of Object.keys(process.env)) if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(k)) delete process.env[k];

// The head page is this checkout: its src must be the PR's.
results.headCheckout = { root: appLane.root, head: git(appLane.root, "rev-parse", "HEAD"), status: git(appLane.root, "status", "--porcelain") };
git(appLane.root, "diff", "--quiet", HEAD_SHA, "HEAD", "--", "src");
const version = JSON.parse(readFileSync(path.join(appLane.root, "package.json"), "utf8")).version;
results.version = version;

if (!process.env.ARTDADDY_QA_EXPORT_EXE) {
  say("building the shell");
  results.build = appLane.buildShell(path.join(runDir, "cargo-build.log"));
  say(`built ${JSON.stringify(results.build)}`);
}
results.exe = appLane.exePath();
const ffmpeg = path.join(path.dirname(appLane.exePath()), "artdaddy-ffmpeg.exe");

function baseRoot() {
  if (process.env.QA_BASE_ROOT) return process.env.QA_BASE_ROOT;
  const dir = path.join(scratch, "base");
  if (existsSync(path.join(dir, "node_modules"))) return dir;
  mkdirSync(dir, { recursive: true });
  const tar = path.join(scratch, "base.tar");
  try {
    git(appLane.root, "cat-file", "-e", `${BASE_SHA}^{commit}`);
  } catch {
    git(appLane.root, "fetch", "origin", BASE_SHA);
  }
  git(appLane.root, "archive", "--format=tar", "-o", tar, BASE_SHA);
  execFileSync("tar", ["-xf", tar, "-C", dir]);
  execFileSync("cmd", ["/c", "mklink", "/J", path.join(dir, "node_modules"), path.join(appLane.root, "node_modules")]);
  return dir;
}
const BASE = baseRoot();
if (process.env.QA_BASE_ROOT) results.baseCheckout = { root: BASE, head: git(BASE, "rev-parse", "HEAD"), status: git(BASE, "status", "--porcelain") };
else results.baseCheckout = { root: BASE, head: BASE_SHA, status: "git archive" };

const films = path.join(scratch, "films");
const t0films = Date.now();
const manifest = await makeFilms(ffmpeg, films, { big: 200, more: 0 });
const refsFile = path.join(films, "refs.json");
const refs = existsSync(refsFile) ? JSON.parse(readFileSync(refsFile, "utf8")) : {};
{
  const entries = Object.entries(manifest).filter(([key]) => !refs[key]);
  let at = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (at < entries.length) {
        const [key, m] = entries[at++];
        refs[key] = m.rel && m.colour && !m.rel.endsWith(".svg") ? await kit.colourOfFile(ffmpeg, path.join(films, m.rel)) : m.colour;
      }
    }),
  );
  writeFileSync(refsFile, JSON.stringify(refs));
}
say(`films ready in ${Math.round((Date.now() - t0films) / 1000)} s: ${Object.keys(manifest).length}; unreadable ${Object.entries(refs).filter(([k, c]) => !c && manifest[k].colour).map(([k]) => k)}`);
const realMouse = process.env.QA_REAL_MOUSE === "1" || Number(kit.psFile("window.ps1", ["-Do", "idle"])) > 600;
results.realMouse = realMouse;
save();

// ------------------------------------------------------------------------------------------------ checks
async function rowsOf(q) {
  const rows = await Promise.race([q.library(), sleep(8000).then(() => null)]);
  if (rows) q.rows = new Map(rows.map((r) => [r.id, r]));
  return q.rows ?? new Map();
}
function keyOf(q, tile) {
  const row = q.rows?.get(tile.path);
  const p = row?.path ?? tile.path ?? "";
  if (/[\\/]dup_a[\\/]/.test(p)) return DUP_A;
  if (/[\\/]dup_b[\\/]/.test(p)) return DUP_B;
  const base = p.split(/[\\/]/).pop();
  if (manifest[base]) return base;
  if (row && manifest[row.filename]) return row.filename;
  return manifest[tile.name] ? tile.name : null;
}
async function pictureCheck(q, src, key) {
  const file = kit.fileOfSrc(src);
  const colour = file ? await kit.colourOfFile(q.ffmpeg, file) : null;
  const d = kit.dist(colour, refs[key]);
  return { ok: d <= 24, d, colour, file, shows: d <= 24 ? key : kit.nearest(refs, colour)?.key ?? null };
}
/** Every library tile: has a picture (audio aside), and it is its own film's. */
async function checkTiles(q) {
  let tiles = await q.tiles();
  if (tiles.some((t) => !q.rows?.get(t.path))) await rowsOf(q);
  tiles = await q.tiles();
  const out = { tiles: tiles.length, pictures: 0, blank: [], wrong: [], offline: [] };
  for (const t of tiles) {
    const key = keyOf(q, t);
    if (t.offline) {
      out.offline.push(t.name);
      continue;
    }
    if (key === "tone.wav") continue;
    if (!t.src || !t.drawn) {
      out.blank.push(t.name);
      continue;
    }
    out.pictures++;
    const r = await pictureCheck(q, t.src, key);
    if (!r.ok) out.wrong.push({ name: t.name, key, shows: r.shows, d: r.d, file: r.file });
  }
  return out;
}
/** What is on the screen: the visible tiles' own pixels, away from their number and their darkened left. */
async function screenCheck(q, label) {
  const before = await q.tiles();
  const file = await q.shot(label);
  if (!file) return null;
  const after = await q.tiles();
  const img = await kit.decodeShot(q.ffmpeg, file);
  const scale = img.w / (await q.eval("innerWidth"));
  const out = { checked: 0, wrong: [], file: path.basename(file) };
  for (const [i, t] of before.entries()) {
    const u = after[i];
    if (!u || u.path !== t.path || u.src !== t.src || Math.abs(u.y - t.y) > 1) continue;
    if (!t.seen || !t.drawn || !t.img || t.preparing) continue;
    const key = keyOf(q, t);
    if (!refs[key]) continue;
    const r = t.img;
    const got = kit.meanOf(img, (r.x + 0.8 * r.w) * scale, (r.y + 0.12 * r.h) * scale, (r.x + 0.92 * r.w) * scale, (r.y + 0.3 * r.h) * scale);
    const want = refs[key].map((v) => Math.round(0.78 * v + 3));
    const d = kit.dist(got, want);
    out.checked++;
    if (d > 26) out.wrong.push({ name: t.name, got, want, d });
  }
  return out;
}
const tileByName = (name) => (t) => t.name === name;
/** A rename that waits out a reader holding the file (ffmpeg opens without delete sharing). */
async function moveFile(from, to) {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (i >= 240 || !["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e;
      await sleep(250);
    }
  }
}
/** The tile scrolled into view, with its place on screen. */
async function tileAt(q, match) {
  let tiles = await q.tiles();
  const i = tiles.findIndex(match);
  if (i < 0) return null;
  await q.eval(`document.querySelectorAll('.library-grid > button')[${i}].scrollIntoView({ block: 'center' })`);
  await sleep(200);
  tiles = await q.tiles();
  return tiles[i] ?? null;
}
async function waitPicture(q, match, key, ms) {
  return q.waitUntil(async () => {
    const t = await q.tile(match);
    if (!t?.drawn) return null;
    const r = await pictureCheck(q, t.src, key ?? keyOf(q, t));
    return r.ok ? { t, r } : null;
  }, ms);
}
async function tileSays(q, match, key, w) {
  if (w.ok) return "";
  const t = await q.tile(match);
  if (!t) return "no tile";
  if (t.offline) return "Media Offline";
  if (!t.src) return "no picture";
  if (!t.drawn) return "picture broken";
  return `shows ${(await pictureCheck(q, t.src, key ?? keyOf(q, t))).shows}`;
}
async function clipShows(q, id, key, ms = 30_000) {
  const w = await q.waitUntil(async () => {
    const c = (await q.clips()).find((c) => c.id === id);
    if (!c?.drawn) return null;
    return (await pictureCheck(q, c.src, key)).ok ? c : null;
  }, ms);
  if (w.ok) return { ok: true, ms: w.ms, width: Math.round(w.v.w) };
  const c = (await q.clips()).find((c) => c.id === id);
  if (!c) return { ok: false, says: "no such clip" };
  if (!c.src) return { ok: false, says: `no picture, the clip reads "${c.text}"` };
  return { ok: false, says: `shows ${(await pictureCheck(q, c.src, key)).shows}`, drawn: c.drawn };
}
async function addClips(q, entries) {
  const before = new Set((await q.clips()).map((c) => c.id));
  const reply = await q.call("add_clips", { entries });
  await q.waitUntil(async () => (await q.clips()).length >= before.size + entries.length, 15_000);
  const ids = (await q.clips())
    .filter((c) => !before.has(c.id))
    .sort((a, b) => a.x - b.x)
    .map((c) => c.id);
  return { reply, ids };
}
async function openTab(q, match, { pin = false } = {}) {
  const t = await tileAt(q, match);
  if (!t) throw new Error("no tile to open");
  const c = kit.rectCentre(t);
  await q.click(c.x, c.y, { count: pin ? 2 : 1 });
  return t;
}
async function closeTab(q, name) {
  const c = await q.eval(`(() => { const b = [...document.querySelectorAll('button[aria-label^="close "]')].find((b) => b.getAttribute('aria-label') === ${JSON.stringify(`close ${name}`)});
    if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (c) await q.click(c.x, c.y);
  return !!c;
}
async function closeAllTabs(q) {
  for (let i = 0; i < 12; i++) {
    const m = await q.monitor();
    const label = m.tabs.find((t) => t.label !== "Live preview")?.label;
    if (!label || !(await closeTab(q, label))) break;
  }
}
async function monitorShows(q, key, ms, shotName) {
  const w = await q.waitUntil(async () => {
    const m = await q.monitor();
    if (!m.open) return null;
    if (m.video && m.video.ready >= 2 && m.video.vw) return m;
    return m.img?.drawn ? m : null;
  }, ms);
  if (!w.ok) return { ok: false, says: `no picture after ${ms} ms: ${JSON.stringify(await q.monitor()).slice(0, 300)}` };
  await sleep(700);
  const m = await q.monitor();
  const src = m.video?.src ?? m.img?.src;
  const onFile = await pictureCheck(q, src, key);
  const file = await q.shot(shotName);
  let screen = null;
  if (file && m.video) {
    const img = await kit.decodeShot(q.ffmpeg, file);
    const scale = img.w / (await q.eval("innerWidth"));
    const r = m.rect;
    const k = Math.min(r.w / m.video.vw, r.h / m.video.vh);
    const cw = m.video.vw * k;
    const ch = m.video.vh * k;
    const x = r.x + (r.w - cw) / 2;
    const y = r.y + (r.h - ch) / 2;
    const got = kit.meanOf(img, (x + 0.08 * cw) * scale, (y + 0.1 * ch) * scale, (x + 0.2 * cw) * scale, (y + 0.22 * ch) * scale);
    screen = { got, want: refs[key], d: kit.dist(got, refs[key]) };
  }
  const ok = onFile.ok && (!screen || screen.d <= 45);
  return { ok, ms: w.ms, shows: onFile.shows, file: path.basename(onFile.file ?? ""), screen, ...(ok ? {} : { says: `shows ${onFile.shows} (screen ${JSON.stringify(screen)})` }) };
}
const NOTICES_JS = `[...document.querySelectorAll('[role=status], [role=alert], button.absolute.inset-x-2.bottom-2')].map((e) => e.innerText.trim()).filter(Boolean)`;

async function runScenario(q, out, id, what, ms, fn) {
  // The head's scenarios stop in time for the base's big import; the most important run first.
  const reserve = q.label !== "head" ? 30_000 : focused ? min(9) : watch + min(2.5);
  if (left() < reserve) {
    out.push({ id, what, status: "not run", detail: "out of time" });
    return;
  }
  const t0 = Date.now();
  let entry;
  try {
    const r = await Promise.race([
      fn(),
      sleep(Math.min(ms, Math.max(30_000, left()))).then(() => {
        throw new Error(`time box of ${ms} ms`);
      }),
    ]);
    entry = { id, what, status: r.ok ? "pass" : "FAIL", ms: Date.now() - t0, ...r };
  } catch (e) {
    entry = { id, what, status: "error", ms: Date.now() - t0, says: String(e?.stack ?? e).slice(0, 600) };
  }
  out.push(entry);
  say(`${q.label} ${id} ${entry.status} ${JSON.stringify(entry).slice(0, 600)}`);
  await q.shot(id);
  save();
}

// ------------------------------------------------------------------------------------------- the small library
const PRIORITY = ["A04", "A05", "A07", "A09", "A11", "A08", "A14", "A12", "A10", "A06", "A02", "A03", "A15", "A13", "A01"];
async function phaseA(q, out) {
  const queued = [];
  const scenario = (...args) => queued.push(args);
  const dir = path.join(scratch, `phA-${q.label}${focused ? "-focused" : ""}`);
  rmSync(dir, { recursive: true, force: true });
  for (const d of ["small", "replace", "special"]) cpSync(path.join(films, d), path.join(dir, d), { recursive: true });
  const f = (...p) => path.join(dir, ...p);
  const id = await q.newProject("a");
  q.rows = null;
  await q.eval(kit.PROBE_JS);
  const zone = await q.eval(`(() => { const r = document.querySelector('[data-artdaddy-drop="library"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height * 0.6 }; })()`);

  await scenario(q, out, "A01-drop-folder", "drag a folder onto the library", 60_000, async () => {
    const d = await q.drop(f("special", "folderdrop"), zone.x, zone.y, { realMouse });
    await sleep(5000);
    const tiles = await q.tiles();
    return { ok: true, how: d.how, dropOut: d.out, tiles: tiles.map((t) => t.name), notices: await q.eval(NOTICES_JS), note: "record only" };
  });
  await scenario(q, out, "A02-drop-file", "drag a film from the desktop onto the library", 90_000, async () => {
    const d = await q.drop(f("special", "dropped_1.mp4"), zone.x, zone.y, { realMouse });
    const w = await waitPicture(q, tileByName("dropped_1.mp4"), "dropped_1.mp4", 60_000);
    return { ok: w.ok, how: d.how, dropOut: d.out, thumbMs: w.ms, says: await tileSays(q, tileByName("dropped_1.mp4"), "dropped_1.mp4", w) };
  });
  await scenario(q, out, "A03-import-dialog", "the library + button, pick a film in the Windows dialog", 120_000, async () => {
    const c = await q.eval(`(() => { const r = document.querySelector('button[aria-label="import media"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await q.click(c.x, c.y);
    const answered = await q.dialog("Import media", f("special", "dialog_1.mp4"));
    const w = await waitPicture(q, tileByName("dialog_1.mp4"), "dialog_1.mp4", 60_000);
    if (!w.ok) await q.sweepDialogs();
    return { ok: w.ok, dialog: answered.out.slice(0, 200), thumbMs: w.ms, says: await tileSays(q, tileByName("dialog_1.mp4"), "dialog_1.mp4", w) };
  });
  await scenario(q, out, "A04-import-small", "a small library: 6 films, PNG/JPG/TIFF/SVG stills, audio, a black film, two films of one name", 180_000, async () => {
    const t = Date.now();
    const replies = [];
    // Six films, four stills, the audio, the black film and the two of one name.
    const want = (await q.tiles()).length + 14;
    for (const p of [f("small"), f("special", "still_png.png"), f("special", "still_jpg.jpg"), f("special", "still_tiff.tif"), f("special", "still_svg.svg"), f("special", "tone.wav"), f("special", "black_all.mp4"), f("special", "dup_a", "library", "same.mp4"), f("special", "dup_b", "library", "same.mp4")]) {
      const r = await q.call("import_media", { source: { path: p } });
      replies.push({ p: path.basename(p), count: r?.count, failed: r?.failed?.length ?? 0, error: r?.error ?? r?.raw });
    }
    const importMs = Date.now() - t;
    const w = await q.waitUntil(async () => {
      const c = await checkTiles(q);
      return c.tiles >= want && !c.blank.length && !c.wrong.length ? c : null;
    }, 120_000);
    const final = w.ok ? w.v : await checkTiles(q);
    return { ok: w.ok, importMs, allThumbsMs: w.ms + importMs, final, replies: replies.filter((r) => r.failed || r.error), screen: await screenCheck(q, "A04-screen") };
  });
  let clip = {};
  await scenario(q, out, "A05-timeline", "drag a tile onto the timeline and add clips", 120_000, async () => {
    await rowsOf(q);
    const byName = (n) => [...q.rows.values()].find((r) => r.filename === n)?.id;
    const t = await tileAt(q, tileByName("s_1.mp4"));
    const track = await q.eval(`(() => { const e = document.querySelector("[data-artdaddy-drop='track']"); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + 120, y: r.y + r.height / 2 }; })()`);
    let dragged = false;
    const before = (await q.clips()).map((c) => c.id);
    if (t && track) {
      await q.drag(kit.rectCentre(t), track);
      const w = await q.waitUntil(async () => (await q.clips()).find((c) => !before.includes(c.id)), 10_000);
      if (w.ok) {
        clip.s1 = w.v.id;
        dragged = true;
      }
    }
    const end = 3000;
    const entries = ["s_2.mp4", "s_3.mp4", "s_4.mp4", "copy_me.mp4"].map((n, i) => ({ media_ref: byName(n) ?? n, timeline_in: end + i * 150 }));
    const need = entries.filter((e) => !q.rows.has(e.media_ref));
    if (need.length) {
      await q.call("import_media", { source: { path: f("special", "copy_me.mp4") } });
      await rowsOf(q);
      for (const e of entries) e.media_ref = byName(e.media_ref) ?? e.media_ref;
    }
    const added = await addClips(q, entries);
    [clip.s2, clip.s3, clip.s4, clip.copy] = added.ids;
    if (!clip.s1) clip.s1 = (await addClips(q, [{ media_ref: byName("s_1.mp4"), timeline_in: 2400 }])).ids[0];
    const checks = {
      s1: await clipShows(q, clip.s1, "s_1.mp4"),
      s2: await clipShows(q, clip.s2, "s_2.mp4"),
      s3: await clipShows(q, clip.s3, "s_3.mp4"),
      s4: await clipShows(q, clip.s4, "s_4.mp4"),
      copy_me: await clipShows(q, clip.copy, "copy_me.mp4"),
    };
    return { ok: Object.values(checks).every((c) => c.ok), dragged, checks, reply: JSON.stringify(added.reply).slice(0, 200), clip: { ...clip } };
  });
  await scenario(q, out, "A06-monitor", "click a tile to preview it, another one, double-click to keep, close", 90_000, async () => {
    await closeAllTabs(q);
    await openTab(q, tileByName("s_5.mp4"));
    const a = await monitorShows(q, "s_5.mp4", 30_000, "A06-s5");
    await openTab(q, tileByName("s_6.mp4"));
    const b = await monitorShows(q, "s_6.mp4", 30_000, "A06-s6");
    const tabs = (await q.monitor()).tabs.map((t) => t.label);
    await closeTab(q, "s_6.mp4");
    return { ok: a.ok && b.ok, s5: a, s6: b, tabs };
  });
  await scenario(q, out, "A07-relink", "a film's file moved away, then relinked to another film", 180_000, async () => {
    await closeAllTabs(q);
    await openTab(q, tileByName("s_2.mp4"), { pin: true });
    const open = await monitorShows(q, "s_2.mp4", 30_000, "A07-before");
    await moveFile(f("small", "s_2.mp4"), f("small", "s_2.gone"));
    await q.focusNews();
    const off = await q.waitUntil(async () => (await q.tile(tileByName("s_2.mp4")))?.offline, 30_000);
    await q.shot("A07-offline");
    const offlineMonitor = await q.monitor();
    const offlineClip = (await q.clips()).find((c) => c.id === clip.s2);
    const t = await tileAt(q, tileByName("s_2.mp4"));
    const c = kit.rectCentre(t);
    await q.click(c.x, c.y, { button: "right" });
    const items = await q.menuItems();
    await q.menu("Relink…");
    const answered = await q.dialog("Locate *", f("replace", "repl_1.mp4"));
    const tileNow = await q.waitUntil(async () => {
      const t = (await q.tiles()).find((x) => ["s_2.mp4", "repl_1.mp4"].includes(x.name) && !x.offline);
      if (!t?.drawn) return null;
      return (await pictureCheck(q, t.src, "repl_1.mp4")).ok ? t : null;
    }, 60_000);
    await q.sweepDialogs();
    await rowsOf(q);
    const notices = await q.eval(NOTICES_JS);
    await q.shot("A07-relinked");
    const clipAfter = await clipShows(q, clip.s2, "repl_1.mp4", 30_000);
    const monAfter = await monitorShows(q, "repl_1.mp4", 30_000, "A07-monitor-after");
    const tileSaid = tileNow.ok ? "" : await tileSays(q, (x) => ["s_2.mp4", "repl_1.mp4"].includes(x.name), "repl_1.mp4", tileNow);
    return {
      ok: off.ok && tileNow.ok && clipAfter.ok && monAfter.ok,
      before: open.ok, offline: off.ok, offlineClipText: offlineClip?.text, offlineMonitor: offlineMonitor.text, items,
      dialog: answered.out.slice(0, 200), tile: { ok: tileNow.ok, ms: tileNow.ms, says: tileSaid, name: tileNow.v?.name },
      clip: clipAfter, monitor: monAfter, notices,
    };
  });
  await scenario(q, out, "A08-copy-into-project", "right-click a film, Copy into project (it also needs a preview copy)", 240_000, async () => {
    await closeAllTabs(q);
    const t = await tileAt(q, tileByName("copy_me.mp4"));
    const c = kit.rectCentre(t);
    await q.click(c.x, c.y, { button: "right" });
    await q.menu("Copy into project");
    const said = await q.waitUntil(async () => (await q.eval(NOTICES_JS)).find((n) => /Copied|couldn|fail/i.test(n)), 60_000);
    await rowsOf(q);
    const copyRow = [...q.rows.values()].find((r) => r.filename === "copy_me.mp4");
    const match = (x) => x.name === "copy_me.mp4" || (copyRow && x.path === copyRow.id);
    const w = await waitPicture(q, match, "copy_me.mp4", 60_000);
    const clipC = await clipShows(q, clip.copy, "copy_me.mp4", 30_000);
    if (!(await q.tile(match))) return { ok: false, says: "no tile for the copy", tiles: (await q.tiles()).map((t) => t.name), row: copyRow, said: said.v, clip: clipC };
    await openTab(q, match);
    const early = await q.monitor();
    const mon = await monitorShows(q, "copy_me.mp4", 150_000, "A08-monitor");
    return { ok: w.ok && clipC.ok && mon.ok, said: said.v, row: copyRow, tile: { ok: w.ok, says: await tileSays(q, match, "copy_me.mp4", w) }, clip: clipC, early: early.text, monitor: mon };
  });
  await scenario(q, out, "A09-delete-undo", "delete a film from the library (as the agent does) and Ctrl+Z; delete its clip and Ctrl+Z", 150_000, async () => {
    await closeAllTabs(q);
    await rowsOf(q);
    const s3 = [...q.rows.values()].find((r) => r.filename === "s_3.mp4");
    const del = await q.call("library_op", { action: "delete", id: s3.id });
    const gone = await q.waitUntil(async () => !(await q.tile(tileByName("s_3.mp4"))), 20_000);
    const clipGone = !(await q.clips()).some((c) => c.id === clip.s3);
    await (await q.d()).key("Control+z");
    const back = await waitPicture(q, tileByName("s_3.mp4"), "s_3.mp4", 30_000);
    const clipBack = await clipShows(q, clip.s3, "s_3.mp4", 30_000);
    let agentUndo = null;
    if (!back.ok) agentUndo = await q.call("undo", {});
    const k = (await q.clips()).find((c) => c.id === clip.s1);
    await q.click(k.x + Math.min(8, k.w / 2), k.y + k.h / 2);
    await (await q.d()).key("Delete");
    const removed = await q.waitUntil(async () => !(await q.clips()).some((c) => c.id === clip.s1), 10_000);
    await (await q.d()).key("Control+z");
    const restored = await clipShows(q, clip.s1, "s_1.mp4", 30_000);
    return {
      ok: gone.ok && back.ok && clipBack.ok && restored.ok, reply: JSON.stringify(del).slice(0, 200), tileGone: gone.ok, clipGone,
      tileBack: { ok: back.ok, says: await tileSays(q, tileByName("s_3.mp4"), "s_3.mp4", back) }, clipBack, agentUndo, clipRemoved: removed.ok, clipRestored: restored,
    };
  });
  await scenario(q, out, "A10-copy-paste", "copy a timeline clip and paste it", 60_000, async () => {
    const k = (await q.clips()).find((c) => c.id === clip.s4);
    await q.click(k.x + Math.min(8, k.w / 2), k.y + k.h / 2);
    await (await q.d()).key("Control+c");
    const before = new Set((await q.clips()).map((c) => c.id));
    await (await q.d()).key("Control+v");
    const w = await q.waitUntil(async () => (await q.clips()).find((c) => !before.has(c.id)), 15_000);
    if (!w.ok) return { ok: false, says: "no pasted clip" };
    const pasted = await clipShows(q, w.v.id, "s_4.mp4", 30_000);
    return { ok: pasted.ok, pasted };
  });
  await scenario(q, out, "A11-found-again", "a film's file moved away and put back", 150_000, async () => {
    await closeAllTabs(q);
    await openTab(q, tileByName("s_4.mp4"), { pin: true });
    await monitorShows(q, "s_4.mp4", 30_000, "A11-before");
    await moveFile(f("small", "s_4.mp4"), f("small", "s_4.gone"));
    let off;
    try {
      await q.focusNews();
      off = await q.waitUntil(async () => (await q.tile(tileByName("s_4.mp4")))?.offline, 30_000);
      await q.shot("A11-offline");
    } finally {
      await moveFile(f("small", "s_4.gone"), f("small", "s_4.mp4"));
    }
    await sleep(500);
    await q.focusNews();
    const w = await waitPicture(q, tileByName("s_4.mp4"), "s_4.mp4", 45_000);
    const clipC = await clipShows(q, clip.s4, "s_4.mp4", 30_000);
    const mon = await monitorShows(q, "s_4.mp4", 30_000, "A11-after");
    return { ok: off.ok && w.ok && clipC.ok && mon.ok, offline: off.ok, tile: { ok: w.ok, says: await tileSays(q, tileByName("s_4.mp4"), "s_4.mp4", w) }, clip: clipC, monitor: mon };
  });
  await scenario(q, out, "A12-reopen-preparing", "open a film that needs a preview copy, close it and open it again while it is prepared", 300_000, async () => {
    await closeAllTabs(q);
    const t = Date.now();
    const imported = q.call("import_media", { source: { path: f("special", "long_mpeg4.mp4") } });
    const seen = await q.waitUntil(() => q.tile(tileByName("long_mpeg4.mp4")), 60_000, 200);
    if (!seen.ok) return { ok: false, says: "no tile" };
    await openTab(q, tileByName("long_mpeg4.mp4"));
    await sleep(600);
    const first = await q.monitor();
    const firstTile = await q.tile(tileByName("long_mpeg4.mp4"));
    await q.shot("A12-first");
    await closeTab(q, "long_mpeg4.mp4");
    await sleep(800);
    await openTab(q, tileByName("long_mpeg4.mp4"));
    const second = await q.monitor();
    const mon = await monitorShows(q, "long_mpeg4.mp4", 210_000, "A12-shown");
    const shownMs = Date.now() - t;
    await imported;
    const w = await waitPicture(q, tileByName("long_mpeg4.mp4"), "long_mpeg4.mp4", 60_000);
    return { ok: mon.ok && w.ok, preparingAtFirst: { text: first.text, video: !!first.video, tile: firstTile?.preparing }, atReopen: second.text, shownMs, monitor: mon, tile: { ok: w.ok } };
  });
  await scenario(q, out, "A13-mkv-pinned", "double-click an MKV and wait until it plays", 240_000, async () => {
    await closeAllTabs(q);
    await q.call("import_media", { source: { path: f("special", "long_mkv.mkv") } });
    await q.waitUntil(() => q.tile(tileByName("long_mkv.mkv")), 60_000);
    await openTab(q, tileByName("long_mkv.mkv"), { pin: true });
    const early = await q.monitor();
    const mon = await monitorShows(q, "long_mkv.mkv", 180_000, "A13-shown");
    const w = await waitPicture(q, tileByName("long_mkv.mkv"), "long_mkv.mkv", 60_000);
    return { ok: mon.ok && w.ok, early: early.text, monitor: mon, tile: { ok: w.ok, says: await tileSays(q, tileByName("long_mkv.mkv"), "long_mkv.mkv", w) } };
  });
  await scenario(q, out, "A14-generated", "a generated picture (test double, no paid call) placed while generating, then ready", 120_000, async () => {
    await closeAllTabs(q);
    const b64 = readFileSync(path.join(films, "gen", "qa_generated.png")).toString("base64");
    const sub = await q.eval(`(async () => {
      const { submitGeneration } = await import('/src/tools/genJobs.ts');
      const { useEditor } = await import('/src/store/editor.ts');
      const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
      let release; const gate = new Promise((r) => (release = r)); window.__qaRelease = release;
      const done = submitGeneration({ store: useEditor.getState().store, tool: 'generate_image', label: 'an image', mediaKind: 'image', count: 1,
        filename: () => 'qa_generated.png', source: { origin: 'generated', model: 'test-double', prompt: 'qa' }, work: undefined,
        run: async () => { await gate; return [{ bytes, ext: 'png' }]; } });
      return JSON.stringify(await Promise.race([done, new Promise((r) => setTimeout(() => r({ hung: true }), 20000))]));
    })()`);
    const ref = JSON.parse(sub).media_refs?.[0];
    if (!ref) return { ok: false, says: `not drivable: ${sub}` };
    const isGen = (t) => t.path === ref || t.name === "qa_generated.png";
    const added = await addClips(q, [{ media_ref: ref, timeline_in: 3900, duration: 90 }]);
    await sleep(1500);
    const pendingClip = (await q.clips()).find((c) => c.id === added.ids[0]);
    const pendingTile = await q.tile(isGen);
    await q.shot("A14-generating");
    await q.eval("window.__qaRelease()");
    const clipC = await clipShows(q, added.ids[0], "qa_generated.png", 45_000);
    const w = await waitPicture(q, isGen, "qa_generated.png", 45_000);
    const names = w.ok ? undefined : (await q.tiles()).map((t) => `${t.name}@${t.path}`);
    return { ok: clipC.ok && w.ok, pending: { clip: pendingClip?.text, tile: pendingTile ? { src: !!pendingTile.src, name: pendingTile.name } : null }, clip: clipC, tile: { ok: w.ok, says: await tileSays(q, isGen, "qa_generated.png", w) }, names, ref };
  });
  await scenario(q, out, "A15-end", "the whole small library at the end, on screen", 90_000, async () => {
    await closeAllTabs(q);
    await rowsOf(q);
    const c = await checkTiles(q);
    await q.eval(`document.querySelector('.library-grid')?.parentElement.scrollTo(0, 0)`);
    const top = await screenCheck(q, "A15-top");
    await q.eval(`document.querySelector('.library-grid')?.parentElement.scrollTo(0, 1e6)`);
    const bottom = await screenCheck(q, "A15-bottom");
    const clips = (await q.clips()).map((c) => ({ id: c.id, text: c.text, drawn: c.drawn }));
    return { ok: !c.blank.length && !c.wrong.length && !top.wrong.length && !bottom.wrong.length, tiles: c, top, bottom, clips };
  });
  const order = !focused ? PRIORITY : q.label === "head" ? ["A04", "A05", "A07", "A09", "A11", "A10", "A14", "A08", "A12", "A15"] : ["A04", "A05", "A07"];
  const rank = (args) => order.indexOf(args[2].slice(0, 3));
  for (const args of queued.filter((a) => rank(a) >= 0).sort((a, b) => rank(a) - rank(b))) await runScenario(...args);
  return id;
}

// ------------------------------------------------------------------------------------------- the big import
async function phaseB(q, capMs) {
  const out = { capMs };
  const id = await q.newProject("b");
  q.rows = null;
  const big = path.join(films, "big");
  const names = Array.from({ length: 200 }, (_, i) => `clip_${String(i + 1).padStart(3, "0")}.mp4`);
  await q.eval(kit.PROBE_JS);
  const hangFile = path.join(q.dir, "hang.txt");
  const watcher = kit.psSpawn("hang-pid.ps1", ["-Id", String(q.pid), "-Out", hangFile]);
  const booster = process.env.QA_BOOST === "1" ? kit.psSpawn("boost.ps1", ["-Stage", path.dirname(appLane.exePath()), "-Out", path.join(q.dir, "boost.txt")]) : null;
  await sleep(4000);
  const t0 = Date.now();
  out.startedAt = new Date(t0).toISOString();
  const imported = q.call("import_media", { source: { path: big } }).then((r) => {
    out.importMs = Date.now() - t0;
    out.importReply = { count: r?.count, failed: r?.failed?.length ?? 0, error: r?.error ?? r?.raw };
    say(`${q.label} import_media returned after ${out.importMs} ms: ${JSON.stringify(out.importReply)}`);
  });
  const series = [];
  const marks = {};
  const violations = [];
  let lastColour = 0;
  let lastProgress = Date.now();
  let best = 0;
  const done = new Set();
  // Each step runs once enough thumbnails are in, or after this long, whichever comes first.
  const DUE = { place: 20_000, scroll: 35_000, listView: 55_000, hideShow: 75_000, folder: 95_000, awayAndBack: 115_000 };
  const at = async (name, fraction, drawn, fn) => {
    const due = drawn >= fraction * 200 || Date.now() - t0 >= DUE[name];
    if (done.has(name) || !due || drawn < (name === "place" ? 2 : 1)) return;
    done.add(name);
    const t = Date.now();
    try {
      out[name] = { at: Math.round((t - t0) / 1000), ...(await Promise.race([fn(), sleep(40_000).then(() => ({ timedOut: true }))])) };
    } catch (e) {
      out[name] = { at: Math.round((t - t0) / 1000), error: String(e).slice(0, 300) };
    }
    say(`${q.label} ${name}: ${JSON.stringify(out[name]).slice(0, 700)}`);
    lastProgress = Date.now();
  };
  while (Date.now() - t0 < capMs && left() > 30_000) {
    await sleep(1500);
    const t = Date.now();
    let c = null;
    try {
      c = await q.eval(kit.COUNT_JS);
    } catch (e) {
      say(`${q.label} count: ${String(e).slice(0, 200)}`);
    }
    const posters = q.posterCount(id);
    const [tiles, imgs, drawn] = c ?? [null, null, 0];
    const s = Math.round((Date.now() - t0) / 1000);
    series.push({ s, tiles, imgs, drawn, posters, rtt: Date.now() - t });
    for (const [m, need] of [["first", 1], ["p25", 50], ["p50", 100], ["p75", 150], ["all", 200]]) {
      if (marks[m] === undefined && drawn >= need) marks[m] = Date.now() - t0;
      if (marks[`${m}Posters`] === undefined && posters >= need) marks[`${m}Posters`] = Date.now() - t0;
    }
    if (drawn + posters > best) {
      best = drawn + posters;
      lastProgress = Date.now();
    }
    if (series.length % 8 === 1) say(`${q.label} ${JSON.stringify(series.at(-1))}`);
    if (drawn > 0 && Date.now() - lastColour > 15_000) {
      lastColour = Date.now();
      const chk = await checkTiles(q).catch((e) => ({ error: String(e).slice(0, 200) }));
      if (chk.wrong?.length) violations.push({ s, wrong: chk.wrong });
    }
    await at("place", 0.03, drawn, async () => {
      const t = await tileAt(q, (x) => x.drawn);
      const t2 = (await q.tiles()).filter((x) => x.drawn && x.seen)[1];
      const track = await q.eval(`(() => { const e = document.querySelector("[data-artdaddy-drop='track']"); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + 80, y: r.y + r.height / 2 }; })()`);
      const before = (await q.clips()).length;
      if (t && track) await q.drag(kit.rectCentre(t), track);
      const added = await q.waitUntil(async () => (await q.clips()).length > before, 8000);
      if (t2) await openTab(q, (x) => x.path === t2.path);
      const mon = t2 ? await monitorShows(q, t2.name, 15_000, "B-monitor") : null;
      return { dragged: t?.name, clipAdded: added.ok, opened: t2?.name, monitor: mon };
    });
    await at("scroll", 0.2, drawn, async () => {
      const box = await q.eval(`(() => { const r = document.querySelector('.library-grid').parentElement.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      let checks = [];
      for (let i = 0; i < 5; i++) await q.wheel(box.x, box.y, 600);
      checks.push(await screenCheck(q, "B-scrolled"));
      for (let i = 0; i < 12; i++) await q.wheel(box.x, box.y, 600);
      checks.push(await screenCheck(q, "B-bottom"));
      for (let i = 0; i < 20; i++) await q.wheel(box.x, box.y, -600);
      return { wrong: checks.flatMap((c) => c?.wrong ?? []), checked: checks.reduce((n, c) => n + (c?.checked ?? 0), 0) };
    });
    await at("listView", 0.35, drawn, async () => {
      const header = await q.eval(`(() => { const r = document.querySelector('[data-artdaddy-drop="library"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.bottom - 6 }; })()`);
      await q.click(header.x, header.y, { button: "right" });
      await q.menu("List");
      await sleep(3000);
      await q.shot("B-list");
      await q.click(header.x, header.y, { button: "right" });
      await q.menu("Thumbnails");
      await sleep(1500);
      return { after: await q.eval(kit.COUNT_JS) };
    });
    await at("hideShow", 0.45, drawn, async () => {
      await q.eval(`(() => { document.querySelector('button[aria-label="hide Library"]')?.click(); })()`);
      await sleep(3000);
      const hidden = !(await q.eval(`!!document.querySelector('.library-grid')`));
      await q.eval(`import('/src/store/panes.ts').then(({ usePanes }) => usePanes.getState().setVisible("library", true))`);
      await q.waitUntil(() => q.eval(`!!document.querySelector('.library-grid')`), 10_000);
      await sleep(1500);
      return { hidden, after: await q.eval(kit.COUNT_JS) };
    });
    await at("folder", 0.55, drawn, async () => {
      await rowsOf(q);
      const made = await q.call("library_op", { action: "create_folder", folder: "QA folder" });
      const movers = [...q.rows.values()].filter((r) => /^clip_1[5-6]\d/.test(r.filename)).slice(0, 8);
      for (const r of movers) await q.call("library_op", { action: "move", id: r.id, folder: "QA folder" });
      await sleep(1000);
      return { made: made?.ok ?? made?.raw, moved: movers.length, after: await q.eval(kit.COUNT_JS) };
    });
    await at("awayAndBack", 0.6, drawn, async () => {
      const waiting = (await q.tiles()).filter((x) => !x.drawn && !x.offline).map((x) => x.name);
      const name = waiting.at(-1) ?? names[199];
      await moveFile(path.join(big, name), path.join(big, `${name}.gone`));
      let off;
      try {
        await q.focusNews();
        off = await q.waitUntil(async () => (await q.tile(tileByName(name)))?.offline, 15_000);
      } finally {
        await moveFile(path.join(big, `${name}.gone`), path.join(big, name));
      }
      await q.focusNews();
      out.awayName = name;
      return { name, hadNoPicture: waiting.includes(name), wentOffline: off.ok };
    });
    if (drawn >= 200 && out.importMs !== undefined && ["place", "scroll", "listView", "hideShow", "folder", "awayAndBack"].every((n) => done.has(n))) break;
    if (out.importMs !== undefined && Date.now() - lastProgress > 120_000) {
      say(`${q.label} no progress for 120 s`);
      break;
    }
  }
  if (out.importMs === undefined) await Promise.race([imported, sleep(Math.max(0, Math.min(120_000, left() - 60_000)))]);
  out.watchedMs = Date.now() - t0;
  out.marksMs = marks;
  await sleep(2000);
  await rowsOf(q);
  out.final = await checkTiles(q);
  out.finalScreen = [];
  for (const [label, y] of [["B-end-top", 0], ["B-end-middle", 3000], ["B-end-bottom", 1e6]]) {
    await q.eval(`document.querySelector('.library-grid')?.parentElement.scrollTo(0, ${y})`);
    await sleep(500);
    out.finalScreen.push(await screenCheck(q, label));
  }
  await q.eval(`document.querySelector('.library-grid')?.parentElement.scrollTo(0, 0)`);
  if (out.awayName) {
    const w = await waitPicture(q, tileByName(out.awayName), out.awayName, 30_000);
    out.awayResult = { ok: w.ok, says: await tileSays(q, tileByName(out.awayName), out.awayName, w) };
  }
  out.clips = [];
  for (const c of await q.clips()) out.clips.push({ title: c.title.split("\n")[0], drawn: c.drawn, ...(c.src ? { check: await pictureCheck(q, c.src, c.title.split("\n")[0]) } : {}) });
  out.violations = violations;
  const probe = await q.eval("JSON.stringify(window.__qa)").catch(() => null);
  if (probe) {
    const { long, gaps, vis, loads } = JSON.parse(probe);
    kit.writeJson(path.join(q.dir, "probe.json"), JSON.parse(probe));
    const d = long.map(([, ms]) => ms);
    out.page = {
      visibility: vis, longTasks: d.length, longestMs: Math.max(0, ...d), over200ms: d.filter((ms) => ms >= 200).length,
      over1s: d.filter((ms) => ms >= 1000).length, blockedMs: Math.round(d.reduce((s, ms) => s + Math.max(0, ms - 50), 0)),
      longestGapMs: Math.max(0, ...gaps.map(([, ms]) => ms)), gaps: gaps.length, mediaLoads: loads.length,
    };
  }
  watcher.kill();
  booster?.kill();
  out.hang = existsSync(hangFile) ? readFileSync(hangFile, "utf8").trim() : null;
  out.hangEpisodes = existsSync(`${hangFile}.episodes`) ? readFileSync(`${hangFile}.episodes`, "utf8").trim().split(/\r?\n/) : [];
  out.maxRttMs = Math.max(0, ...series.map((r) => r.rtt));
  kit.writeJson(path.join(q.dir, "series.json"), series);
  return out;
}

// ------------------------------------------------------------------------------------------- the runs
async function withApp(label, pageRoot, fn) {
  const q = new kit.Qa({ label, pageRoot, scratch, runDir, say, ffmpeg, version });
  const b = (results.builds[label] ??= { pageRoot, scenarios: [] });
  try {
    await q.start();
    Object.assign(b, { launchMs: q.launchMs, pid: q.pid, cmdline: q.cmdline, title: q.title });
    await fn(q, b);
  } catch (e) {
    b.error = String(e?.stack ?? e).slice(0, 1500);
    say(`${label}: ${b.error}`);
    await q.shot("error").catch(() => {});
  } finally {
    b.backendPaidLooking = (q.backend?.seen ?? []).filter((s) => /inference|generate|vision|transcribe|search/i.test(s));
    await q.stop().catch((e) => say(`${label} stop: ${e}`));
    save();
  }
}
const min = (m) => m * 60_000;
// One window for every big import, so head and base are watched for as long as each other.
const watch = focused ? min(2.5) : Math.round(Math.min(min(5), Math.max(min(2.5), left() * 0.12)));
results.watchMs = watch;
const both = async (q, b) => {
  b.big = await phaseB(q, watch);
  save();
  await phaseA(q, b.scenarios);
};

if (focused) {
  await withApp("head", appLane.root, (q, b) => phaseA(q, b.scenarios));
  await withApp("base", BASE, both);
} else {
  await withApp("head", appLane.root, both);
  if (left() > min(5)) await withApp("base", BASE, both);
  for (const [label, root] of [["base2", BASE], ["head2", appLane.root]]) {
    if (left() > watch + min(2))
      await withApp(label, root, async (q, b) => {
        b.big = await phaseB(q, watch);
      });
  }
}
results.endedAt = new Date().toISOString();
save();
const headFails = results.builds.head?.scenarios.filter((s) => s.status !== "pass") ?? [];
say(`done; head scenarios not passing: ${headFails.map((s) => s.id).join(", ") || "none"}; big measured: ${Object.keys(results.builds).filter((k) => results.builds[k].big).join(", ") || "none"}`);
process.exit(0);
