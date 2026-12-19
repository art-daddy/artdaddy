// The paid-plan branding switches (art-daddy/backlog#12) in the REAL app, judged on the delivered files' pixels: what a person
// with each kind of account sees on the Settings page, which the profile's Settings button opens, and in the Export dialog (its
// quick view and its classic 0.28.0 view, which offer no switch to anyone: art-daddy/backlog#910 and the owner's decisions of
// 19 Dec 2026), what the app asks the server, and what their exported video carries.
//
//   free          billing open, no plan: the profile asks nothing; its Settings page shows both switches ticked and locked, with
//                 "Paid plans can turn these off." and See plans, which opens Plans & credits; a click on a locked one changes
//                 nothing; none in the dialog; the export has the full mark and the end card
//   paid          a plan: both switches on the Settings page, both ticked, and none in the dialog; the export has the mark at half
//                 size and the end card; the watermark turned off on the Settings page, then the end card, both remembered across
//                 File > Exit and a new start; the mark turned back on there
//   billing-off   billing off and no plan (every account today): nothing asked, nothing drawn, no Settings button on the profile,
//                 the full branding; then an account whose plan stands while billing is switched off: its saved choice keeps
//                 applying (decided on 14 Dec 2026), with nothing asked or drawn once the app knows
//   plan-ended    a plan, the watermark off on the Settings page; the plan ends while the dialog is open: the export has the full
//                 mark and the end card again, no switch is drawn in the dialog, the Settings page shows both locked on, the
//                 choice stays saved, and comes back as it was with a new plan
//
//   node --experimental-websocket e2e/desktop/export/run.mjs branding
//
// The server: the lane's own stand-in (../brandingServer.mjs), which answers /exports/policy the way the server builds it; every
// plan here is the stand-in's word. The app is pointed at it through its own server address setting (`artdaddy.api_base`, read
// when the app starts), and signed in to an account the way the client's own branding smoke test signs one in: a session token
// of this lane's own, then the app's own check of it (/auth/verify, /me, /usage). The app is a test build under the export
// lane's identity, so no saved sign-in of a person is read or touched.
//
// The footage is one flat grey clip, so every picture element that is not grey is the brand's: the mark is read as the pixels of
// a frame that differ from the grey, and its size against the free account's full mark (half the width and height and a quarter
// of the pixels on a plan, measured 0.24 to 0.25 on this artwork). The end card is told by the file's length and by its picture.
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { record } from "../../../lib/timing.mjs";
import { exePath, root } from "../app.mjs";
import { startBrandingServer } from "../brandingServer.mjs";
import { DIALOG, nativeDialog, openMenu, pressInDialog, startExport, waitForEnd } from "../journey.mjs";
import { decodesCleanly, endCardSeconds, ffmpeg, probe, sha256 } from "../media.mjs";
import { near, outDir, projectWith } from "./01-dialog.mjs";

const GROUP = "branding";
const LABEL = "branding";
const PROJECT = `sweep_qa-export ${LABEL}`;
const W = 1920;
const H = 1080;
const FPS = 30;
/** The timeline: one grey clip this long. */
const SECONDS = 3;
/** Where the app keeps each account's switches, the server's last word on the dialog's view, and the server address. */
const SAVED_KEY = "artdaddy:export-branding";
const BASE_KEY = "artdaddy.api_base";
/** The dialog's Branding row, as the app drew it before art-daddy/backlog#910: never drawn now, and looked for as such. */
const ROW = `${DIALOG} [role="group"][aria-label="Branding"]`;
const SECTION = 'section[aria-label="Export branding"]';
const SECTION_LINE = "What your exported videos carry while your plan is active. The full branding returns when it ends.";
/** A free account's line under its locked switches, and its See plans, word for word. */
const LOCKED_LINE = "Paid plans can turn these off. See plans";
/** How many times one opening of the Settings page asks for the policy: the page is the development bundle, and React's StrictMode
 *  (src/main.tsx) mounts each component twice there on purpose, so an opening asks twice. The shipped build asks once. An opening
 *  of the profile or of the export dialog asks nothing. */
const ASKS_PER_OPENING = readFileSync(path.join(root, "src", "main.tsx"), "utf8").includes("<React.StrictMode>") ? 2 : 1;
/** How long a view is watched after the app's last answer before "nothing more was asked or drawn" is believed. */
const SETTLE_MS = 1500;
/** A pixel that differs from the footage's grey by more than this is the brand's. */
const MARK_DIFF = 24;
/** The moment of the footage a frame is read at. */
const AT = 1.5;
/** The waits a person feels, in the shared timing file. No budget has these yet: compare by hand. */
const SECTION_PAID = "branding: the Settings page's Export branding section drawn for a paid account (real app)";
const START_AFTER_EXIT = "branding: app start after File > Exit, launch to the menu (real app)";

const q = (v) => JSON.stringify(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the stand-in, the build, the project -------------------------------------------------------------------------------------

let server = null;
let projectId = null;
let buildNoted = false;
/** The free account's full mark, read from its export: what every smaller or missing mark is measured against. */
let fullMark = null;
/** When the lane last saw the app keep something on this computer: the web view writes its storage a few seconds later. */
let lastWrite = 0;
/** Where the stand-in's record stood when the scenario began. */
let scenarioFrom = 0;

async function standIn() {
  if (!server) server = await startBrandingServer();
  return server;
}

/** The flat grey footage, made once per fixtures folder with the shipped ffmpeg. */
function greyClip() {
  const dir = path.join(root, "reports", "qa", "export", "fixtures");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `grey_${W}x${H}_${FPS}_${SECONDS}s.mp4`);
  if (existsSync(file) && statSync(file).size > 0) return file;
  const r = spawnSync(
    ffmpeg(),
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `color=c=0x808080:s=${W}x${H}:r=${FPS}:d=${SECONDS}`,
      "-f", "lavfi", "-i", `sine=frequency=550:sample_rate=48000:duration=${SECONDS}`,
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", String(FPS),
      "-c:a", "aac", "-b:a", "128k", "-shortest", "-movflags", "+faststart", file,
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`the grey fixture could not be made: ${String(r.stderr).slice(-400)}`);
  return file;
}

/** The build this run drives, named from the app itself and the process (the qa skill, rule 4). Once per run. */
async function noteBuild(t, s) {
  if (buildNoted) return;
  buildNoted = true;
  const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
  const exe = exePath();
  const ask = (cmd) => t.d.eval(`window.__TAURI_INTERNALS__.invoke('${cmd}')`).catch((e) => `unreadable: ${e.message}`);
  const facts = {
    head: git("rev-parse", "HEAD"),
    changed: git("status", "--short").split(/\r?\n/).filter(Boolean),
    version: await ask("plugin:app|version"),
    identifier: await ask("plugin:app|identifier"),
    exe,
    exeBuiltAt: existsSync(exe) ? statSync(exe).mtime.toISOString() : null,
    pid: t.pid,
    commandLine: spawnSync(
      "powershell",
      ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${t.pid}").CommandLine`],
      { encoding: "utf8", windowsHide: true },
    ).stdout.trim(),
    machine: os.hostname(),
    standIn: s.url,
    asksPerOpening: ASKS_PER_OPENING,
  };
  keep(t, "build.json", facts);
  t.note(
    `build ${facts.head.slice(0, 10)} (${facts.changed.length ? `changed: ${facts.changed.join("; ")}` : "clean"}), v${facts.version}, ` +
      `${facts.identifier}, ${exe}, pid ${t.pid}; the stand-in at ${s.url}`,
  );
}

/** File > Exit, as a person quits, and the app started again. Resolves with how long the start took to the menu. */
async function restart(t, label) {
  const wait = 6000 - (Date.now() - lastWrite);
  if (wait > 0) await sleep(wait);
  await openMenu(t.d, "File", "Exit");
  let exited = await t.app.waitExit(15_000);
  if (!exited) {
    const asked = nativeDialog(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "20000"]);
    t.note(`the app asked on Exit: ${q(asked)}`);
    exited = await t.app.waitExit(15_000);
  }
  t.check(`${label}: File > Exit closes the app`, exited);
  if (!exited) await t.app.stop();
  const start = await t.app.launch(label);
  return start.ms;
}

/** The app talks to the stand-in: its server address is set to it and the app started again, once per run. */
async function pointAtStandIn(t) {
  const s = await standIn();
  const asked = () => t.d.eval(`import('/src/api/config.ts').then((m) => m.apiBase())`);
  if ((await asked()) === s.url) return s;
  await t.d.eval(`localStorage.setItem(${q(BASE_KEY)}, ${q(s.url)}); 'ok'`);
  lastWrite = Date.now();
  t.note(`the app's server address is set to the branding stand-in (${s.url}); the app reads it as it starts, so it starts again`);
  await restart(t, "pointed at the branding stand-in");
  const now = await asked();
  if (now !== s.url) throw new Error(`after the new start the app talks to ${now}, not the stand-in ${s.url}`);
  return s;
}

/** Note every Branding row and Export branding section the page draws, with its boxes, so one that came and went between two
 *  looks is still seen. Once per page; the lane empties the list as each view opens. */
function watchBranding(t) {
  return t.d.eval(`(() => {
    if (window.__qaWmSeen) return 'kept';
    const seen = [];
    window.__qaWmSeen = seen;
    const look = () => {
      for (const el of document.querySelectorAll('[role="group"][aria-label="Branding"], section[aria-label="Export branding"]')) {
        const boxes = [...el.querySelectorAll('label')].map((l) => l.textContent.trim() + (l.querySelector('input')?.checked ? ' on' : ' off'));
        const drawn = (el.getAttribute('aria-label') ?? '') + ': ' + boxes.join(', ');
        if (seen[seen.length - 1] !== drawn) seen.push(drawn);
      }
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
    return 'watching';
  })()`);
}

const forgetSeen = (t) => t.d.eval("(window.__qaWmSeen && (window.__qaWmSeen.length = 0), 'ok')");

/** Sign the app in to `key`'s account: this lane's own session token, then the app's own check of it, as it checks any session
 *  (/auth/verify, then /me and /usage). The app's start-up look for a saved session ends first: a test build has none here. */
async function signIn(t, key) {
  const s = await standIn();
  const a = s.accounts[key];
  await t.d.waitFor(`import('/src/store/auth.ts').then((m) => m.useAuth.getState().status !== 'checking')`, 60_000);
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const from = s.seen.length;
    const r = await t.d.eval(`(async () => {
      const auth = await import('/src/api/auth.ts');
      const store = await import('/src/store/auth.ts');
      store.useAuth.getState().markLocked();
      auth.setClerkTokenProvider(async () => ${q(a.token)});
      await store.useAuth.getState().verify();
      const st = store.useAuth.getState();
      return { status: st.status, user: st.profile?.user_id ?? null };
    })()`);
    const usage = await t.d
      .waitFor(`import('/src/api/usage.ts').then((m) => { const u = m.getUsage(); return u.metered ? { billing: u.billing ?? null } : null; })`, 30_000)
      .catch(() => null);
    // Still signed in a moment later: nothing the app does at its start can undo it any more.
    await sleep(2500);
    const after = await t.d.eval(`import('/src/store/auth.ts').then((m) => m.useAuth.getState().profile?.user_id ?? null)`);
    last = { ...r, usage, after, asked: s.seen.slice(from).map((x) => `${x.method} ${x.path} ${x.who} ${x.status}`) };
    if (r.status === "unlocked" && r.user === a.userId && after === a.userId && usage !== null) break;
    t.note(`sign-in attempt ${attempt} as ${a.userId} did not hold: ${q(last)}`);
  }
  const ok = last.status === "unlocked" && last.user === a.userId && last.after === a.userId && last.usage?.billing === a.billing;
  t.check(`signed in as ${a.name} (${a.userId}), billing ${a.billing ?? "off"}: the app read /auth/verify, /me and /usage with its token`, ok, q(last));
  if (!ok) throw new Error(`could not sign in as ${a.userId}`);
  await t.d.waitFor(`[...document.querySelectorAll('button[aria-haspopup="menu"]')].some((b) => b.title === ${q(a.name)})`, 15_000);
  await watchBranding(t);
}

/** The scenario's project open in the editor: already open, opened from the start screen, or made. */
async function ensureProject(t) {
  const here = await t.d.eval("location.pathname.startsWith('/p/') ? decodeURIComponent(location.pathname.slice(3)) : null");
  if (here && here === projectId && (await t.d.eval("!!document.querySelector('[data-track-id]')"))) return;
  if (projectId && !here) {
    await t.d.key("Escape");
    if (await t.d.hasText(PROJECT, "button")) {
      await t.d.clickText(PROJECT, { sel: "button", ms: 20_000 });
      await t.d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
      await sleep(1500);
      return;
    }
  }
  const { p, canvas } = await projectWith(t, LABEL, [{ file: greyClip(), at: 0 }]);
  projectId = p.id;
  t.check(
    `the project is one ${SECONDS} s grey clip on a ${W}x${H}, ${FPS} fps canvas`,
    canvas.width === W && canvas.height === H && canvas.fps === FPS && canvas.frames === SECONDS * FPS,
    q(canvas),
  );
}

/** The stand-in, the address, the build named, the account signed in and the project open. */
async function prepare(t, key) {
  const s = await pointAtStandIn(t);
  scenarioFrom = s.seen.length;
  await noteBuild(t, s);
  await signIn(t, key);
  await ensureProject(t);
  return s;
}

/** The server says which view the dialog draws (GET /client/export-flags), and the app takes it: the app asks the moment the
 *  lane tells it to, instead of at its next export or ten minutes later. */
async function setView(t, view) {
  const s = await standIn();
  s.view = view;
  const want = view === "quick";
  for (let attempt = 1; attempt <= 3; attempt++) {
    await t.d.eval(`import('/src/api/exportFlags.ts').then((m) => m.refreshExportFlags({ force: true })).then(() => 'ok')`);
    const taken = await t.d
      .waitFor(`import('/src/api/exportFlags.ts').then((m) => m.exportFlag('quick_route') === ${want})`, 10_000)
      .catch(() => false);
    if (taken) {
      lastWrite = Date.now();
      return;
    }
  }
  throw new Error(`the app did not take the server's ${view} view`);
}

// ---- what a person does and sees ------------------------------------------------------------------------------------------------

/** Open the Export dialog the way a person does: File > Export Video, or the menu bar's Export video button. */
async function openDialog(t, way) {
  await t.d.key("Escape");
  await forgetSeen(t);
  const t0 = performance.now();
  if (way === "menu") await openMenu(t.d, "File", "Export Video (.mp4)…");
  else {
    const c = await t.d.eval(`(() => { const b = document.querySelector('button[aria-label="Export video"]'); if (!b) return null;
      const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`);
    if (!c) throw new Error("the menu bar's Export video button is not on screen");
    await t.d.clickAtPoint(c.x, c.y);
  }
  await t.d.waitFor(`!!document.querySelector('${DIALOG}')`, 20_000);
  return t0;
}

/** Which view the open dialog draws: the quick view has the Advanced settings door, the classic one its Quality list. */
function viewOf(t) {
  return t.d.eval(`(() => { const d = document.querySelector('${DIALOG}'); if (!d) return null;
    if (d.querySelector('[aria-controls="export-advanced"]')) return 'quick';
    if (d.querySelector('select[aria-label="quality"]')) return 'classic';
    return 'neither'; })()`);
}

async function closeDialog(t) {
  await pressInDialog(t.d, "Cancel");
  await t.d.waitFor(`!document.querySelector('${DIALOG}')`, 10_000);
}

/** Account menu > Profile, as a person opens it. Resolves with the moment Profile was clicked. */
async function openProfile(t, key) {
  const name = (await standIn()).accounts[key].name;
  await t.d.key("Escape");
  await forgetSeen(t);
  const c = await t.d.waitFor(
    `(() => { const b = [...document.querySelectorAll('button[aria-haspopup="menu"]')].find((x) => x.title === ${q(name)});
      if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    15_000,
  );
  await t.d.clickAtPoint(c.x, c.y);
  const t0 = performance.now();
  await t.d.clickText("Profile", { sel: "[role=menuitem]" });
  await t.d.waitFor(`[...document.querySelectorAll('h2')].some((h) => h.textContent.trim() === 'Credits')`, 20_000);
  return t0;
}

/** The profile's Go back, to the open project. */
async function leaveProfile(t) {
  await t.d.click('button[aria-label="Go back"]');
  await t.d.waitFor("!!document.querySelector('[data-track-id]')", 30_000);
  await sleep(500);
}

const headingIs = (level, text) => `[...document.querySelectorAll('h${level}')].some((h) => h.textContent.trim() === ${q(text)})`;
/** Whether the open page offers a Settings button (the profile does only while paid plans are open). */
const SETTINGS_BUTTON = "[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Settings')";
const settingsButton = (t) => t.d.eval(SETTINGS_BUTTON);

/** The profile's Settings button, to the page the switches are on. Resolves with the moment it was clicked. */
async function settingsFromProfile(t) {
  const t0 = performance.now();
  await t.d.clickText("Settings", { sel: "button", ms: 20_000 });
  await t.d.waitFor(headingIs(1, "Settings"), 20_000);
  return t0;
}

/** Account menu > Profile > Settings, as a person opens it. Resolves with the moment Settings was clicked. */
async function openSettings(t, key) {
  await openProfile(t, key);
  return settingsFromProfile(t);
}

/** The Settings page's Go back, to the profile, and the profile's, to the open project. */
async function leaveSettings(t) {
  await t.d.click('button[aria-label="Go back"]');
  await t.d.waitFor(headingIs(2, "Credits"), 20_000);
  await leaveProfile(t);
}

/** The boxes `where` draws, in order, whether each is ticked and whether it is locked; null when it draws none. */
function switches(t, where) {
  return t.d.eval(`(() => { const el = document.querySelector(${q(where)}); if (!el) return null;
    return [...el.querySelectorAll('label')].map((l) => { const box = l.querySelector('input[type=checkbox]');
      return { label: l.textContent.trim(), on: box?.checked ?? null, locked: box?.disabled ?? null }; }); })()`);
}

/** The boxes `where` draws once it draws any (null when none come within `ms`). */
async function waitSwitches(t, where, ms = 30_000) {
  const drawn = await t.d
    .waitFor(`(() => { const el = document.querySelector(${q(where)}); return !!el && el.querySelectorAll('input[type=checkbox]').length > 0; })()`, ms)
    .catch(() => false);
  return drawn ? switches(t, where) : null;
}

const shown = (list) =>
  list === null ? "no switches" : list.map((b) => `${b.label} ${b.on ? "ticked" : "unticked"}${b.locked ? " and locked" : ""}`).join(", ");
/** `want` is [label, ticked, locked] for each box in order; a box is not locked unless it says so. */
const same = (list, want) =>
  Array.isArray(list) &&
  list.length === want.length &&
  want.every(([label, on, locked = false], i) => list[i].label === label && list[i].on === on && list[i].locked === locked);

/** A free account's Settings page: both boxes ticked and locked, then the line and See plans, and no paid plan's hint. */
async function expectLockedView(t, what) {
  const boxes = await waitSwitches(t, SECTION);
  t.check(`${what}: Watermark and End card shown ticked and locked`, same(boxes, [["Watermark", true, true], ["End card", true, true]]), shown(boxes));
  const words = await t.d.eval(`(() => { const s = document.querySelector(${q(SECTION)}); return s ? [...s.querySelectorAll('p')].map((p) => p.textContent.replace(/\\s+/g, ' ').trim()) : null; })()`);
  t.check(`${what}: the line under them and See plans, word for word, and nothing else`, q(words) === q([LOCKED_LINE]), q(words));
}

/** Click a box's label, as a person does, and wait for it to say `want`. */
async function toggle(t, where, label, want, what) {
  const before = await switches(t, where);
  if (!before?.some((b) => b.label === label)) {
    t.check(`${what}: ${label} can be ${want ? "ticked" : "unticked"}`, false, `the switches drawn: ${shown(before)}`);
    return false;
  }
  await t.d.clickText(label, { sel: `${where} label` });
  lastWrite = Date.now();
  const done = await t.d
    .waitFor(
      `(() => { const l = [...document.querySelectorAll(${q(`${where} label`)})].find((x) => x.textContent.trim() === ${q(label)});
        return l?.querySelector('input[type=checkbox]')?.checked === ${want}; })()`,
      5000,
    )
    .catch(() => false);
  return t.check(`${what}: a click on ${label} ${want ? "ticks" : "unticks"} it`, done, shown(await switches(t, where)));
}

/** What the app keeps of the switches on this computer, for `userId`. */
async function saved(t, userId) {
  const all = await t.d.eval(`(() => { try { return JSON.parse(localStorage.getItem(${q(SAVED_KEY)}) ?? 'null'); } catch { return 'unreadable'; } })()`);
  return { all, mine: all && typeof all === "object" ? (all[userId] ?? null) : null };
}

const savedIs = (got, watermark, endCard) => got.mine?.watermark === watermark && got.mine?.endCard === endCard;

/** The policy has been asked `n` times with `key`'s token since `from`, and by nobody else, once the asks have come and settled. */
async function expectAsked(t, key, from, n, what) {
  const s = await standIn();
  const end = Date.now() + 20_000;
  while (s.policyAsks(from, key).length < n && Date.now() < end) await sleep(200);
  await sleep(SETTLE_MS);
  const mine = s.policyAsks(from, key).length;
  const all = s.policyAsks(from).length;
  return t.check(
    `${what}: the app asked the server for the export policy ${n} time${n === 1 ? "" : "s"}, with this account's token, and no more`,
    mine === n && all === n,
    `${mine} with this account's token, ${all} in all (one opening asks ${ASKS_PER_OPENING} times in this development build)`,
  );
}

/** Nothing asked for the policy since `from`, after a wait twice the settle time. */
async function expectNotAsked(t, from, what) {
  await sleep(2 * SETTLE_MS);
  const asks = (await standIn()).policyAsks(from);
  return t.check(`${what}: the app did not ask the server for the export policy`, asks.length === 0, q(asks));
}

/** No Branding row, no Export branding section, no Watermark or End card box: not now, and not at any moment since the view
 *  opened. */
async function expectNothingDrawn(t, what) {
  const r = await t.d.eval(`({
    row: !!document.querySelector(${q(ROW)}),
    section: !!document.querySelector(${q(SECTION)}),
    boxes: [...document.querySelectorAll('label')].filter((l) => /^(Watermark|End card)$/.test(l.textContent.trim()) && l.querySelector('input[type=checkbox]')).length,
    ever: [...(window.__qaWmSeen ?? [])],
  })`);
  return t.check(
    `${what}: no Branding switches drawn, not now and not at any moment since it opened`,
    !r.row && !r.section && r.boxes === 0 && r.ever.length === 0,
    q(r),
  );
}

function timed(t, name, ms, extra = {}) {
  t.time(name, ms, extra);
  record(name, ms);
}

// ---- the delivered file ---------------------------------------------------------------------------------------------------------

/** One picture of `file` at `seconds`, as luma: one byte a pixel, W x H. */
function lumaAt(file, seconds) {
  const r = spawnSync(
    ffmpeg(),
    ["-hide_banner", "-loglevel", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  if (r.status !== 0 || r.stdout.length < W * H) throw new Error(`no picture at ${seconds} s of ${file}: ${String(r.stderr).slice(-300)}`);
  return r.stdout;
}

/** The brand's pixels in the picture at `seconds`: those that differ from the footage's grey (the middle level of the picture's
 *  top-left quarter, where nothing of the brand is drawn) by more than MARK_DIFF, how many and their box. */
export function markOf(file, seconds = AT) {
  const y = lumaAt(file, seconds);
  const levels = new Array(256).fill(0);
  let total = 0;
  for (let row = 0; row < H / 2; row += 2)
    for (let col = 0; col < W / 2; col += 2) {
      levels[y[row * W + col]]++;
      total++;
    }
  let below = 0;
  let ground = 0;
  for (let v = 0; v < 256; v++) {
    below += levels[v];
    if (below * 2 >= total) {
      ground = v;
      break;
    }
  }
  const mark = { ground, count: 0, x0: W, y0: H, x1: -1, y1: -1 };
  for (let row = 0; row < H; row++)
    for (let col = 0; col < W; col++)
      if (Math.abs(y[row * W + col] - ground) > MARK_DIFF) {
        mark.count++;
        if (col < mark.x0) mark.x0 = col;
        if (col > mark.x1) mark.x1 = col;
        if (row < mark.y0) mark.y0 = row;
        if (row > mark.y1) mark.y1 = row;
      }
  return mark;
}

/** The share of the picture at `seconds` that is not the footage's grey `ground`: near 1 on the end card, near 0 on the footage;
 *  null when no picture is there. */
function notFootage(file, seconds, ground) {
  let y;
  try {
    y = lumaAt(file, seconds);
  } catch {
    return null;
  }
  let far = 0;
  for (let i = 0; i < W * H; i++) if (Math.abs(y[i] - ground) > MARK_DIFF) far++;
  return Number((far / (W * H)).toFixed(4));
}

const boxOf = (m) => ({ w: m.x1 - m.x0 + 1, h: m.y1 - m.y0 + 1 });
const ratio = (a, b) => (b > 0 ? Number((a / b).toFixed(3)) : null);

/** Is `m` today's full mark: large, in the lower right, its right and bottom edges where the artwork puts them (MARK_CORNER: 95 %
 *  of the width, 97.5 % of the height, give or take its soft edge)? */
function fullInCorner(m) {
  return m.count > 0.005 * W * H && m.x0 > 0.6 * W && m.y0 > 0.8 * H && Math.abs(m.x1 - 0.95 * W) <= 8 && Math.abs(m.y1 - 0.975 * H) <= 8;
}

/** Export from the open dialog to a file, as a person does (Export, Save As), and read the file. */
async function exportAndLook(t, key, tag, want) {
  const s = await standIn();
  const from = s.seen.length;
  const file = path.join(outDir(t), `${tag}.mp4`);
  const view = await viewOf(t);
  const { savedAt } = await startExport(t.d, t.pid, file);
  const end = await waitForEnd(t.d, { ms: 600_000 });
  const carries = `${want.mark === "none" ? "no" : want.mark} mark, ${want.card ? "with" : "no"} end card`;
  timed(t, `branding: export of a ${SECONDS} s ${W}x${H} timeline, Save to Done, ${carries} (real app)`, performance.now() - savedAt, { variant: tag, view });
  const done = t.check(`${tag}: the export ends Done`, end.status === "Done", end.status ?? end.all);
  await pressInDialog(t.d, "Close").catch(() => {});
  await t.d.waitFor(`!document.querySelector('${DIALOG}')`, 10_000).catch(() => {});
  const asks = s.policyAsks(from);
  t.check(`${tag}: the export asked the server for the export policy once, with this account's token`, asks.length === 1 && asks[0].who === key, q(asks));
  if (!done || !existsSync(file)) return null;

  const info = probe(file);
  const card = endCardSeconds(W, H);
  const mark = markOf(file, AT);
  const tailAt = SECONDS + card / 2;
  const look = {
    tag,
    view,
    file: path.basename(file),
    bytes: statSync(file).size,
    sha256: await sha256(file),
    duration: info.duration,
    video: info.video,
    audio: info.audio,
    mark,
    box: boxOf(mark),
    tail: info.duration > tailAt ? notFootage(file, tailAt, mark.ground) : null,
    last: notFootage(file, Math.max(0, info.duration - 0.1), mark.ground),
    decoded: decodesCleanly(file).ok,
    asks: asks.length,
  };
  spawnSync(
    ffmpeg(),
    ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(AT), "-i", file, "-frames:v", "1", "-vf", "crop=820:260:1100:820", path.join(t.dir, `${tag}-corner.png`)],
    { windowsHide: true },
  );
  judge(t, look, want);
  keep(t, `${tag}.json`, look);
  return look;
}

/** The delivered file against what this account's export must carry: `mark` "full", "half" or "none", the end card or not. */
function judge(t, look, want) {
  const { tag, mark, box, video, audio } = look;
  t.check(
    `${tag}: H.264 at ${W}x${H}, ${FPS} fps, with AAC sound, every frame decodable`,
    video?.codec === "h264" && video.width === W && video.height === H && near(video.fps, FPS, 0.05) && audio?.codec === "aac" && look.decoded,
    q({ video, audio, decoded: look.decoded }),
  );
  t.check(`${tag}: the picture is the grey footage`, mark.ground >= 118 && mark.ground <= 138, `its grey reads ${mark.ground}`);
  const card = endCardSeconds(W, H);
  if (want.card)
    t.check(
      `${tag}: the end card follows the footage (${SECONDS} s plus ${card.toFixed(3)} s, and its picture after the footage)`,
      near(look.duration, SECONDS + card, 0.2) && look.tail !== null && look.tail > 0.5,
      `${look.duration} s; ${look.tail} of the picture at ${(SECONDS + card / 2).toFixed(2)} s is not the footage`,
    );
  else
    t.check(
      `${tag}: no end card (the file is the timeline's ${SECONDS} s, and its last picture is the footage)`,
      near(look.duration, SECONDS, 0.2) && look.last !== null && look.last < 0.1,
      `${look.duration} s; ${look.last} of the last picture is not the footage`,
    );
  const full = fullMark;
  const facts = q({ mark, box, full: full && { ...full, box: boxOf(full) } });
  if (want.mark === "none") {
    t.check(`${tag}: no watermark: no pixel of the picture is the brand's`, mark.count <= 20, facts);
  } else if (want.mark === "full") {
    t.check(`${tag}: the full watermark, in the lower-right corner where the artwork puts it`, fullInCorner(mark), facts);
    if (full && want.sameAs)
      t.check(
        `${tag}: the same mark as the free account's export (pixels within 10 %, box within 4 px)`,
        ratio(mark.count, full.count) >= 0.9 && ratio(mark.count, full.count) <= 1.1 &&
          ["x0", "y0", "x1", "y1"].every((k) => Math.abs(mark[k] - full[k]) <= 4),
        facts,
      );
  } else if (!full) {
    t.check(`${tag}: the half-size mark, against the free account's full mark`, false, `no full mark to measure against: ${facts}`);
  } else {
    const c = ratio(mark.count, full.count);
    const w = ratio(box.w, boxOf(full).w);
    const h = ratio(box.h, boxOf(full).h);
    t.check(
      `${tag}: the watermark at half size: half the width and height of the free account's (0.4 to 0.6), a quarter of its pixels (0.15 to 0.4)`,
      c >= 0.15 && c <= 0.4 && w >= 0.4 && w <= 0.6 && h >= 0.4 && h <= 0.6,
      `pixels ${c}, width ${w}, height ${h}; ${facts}`,
    );
    t.check(
      `${tag}: in the same corner: its right and bottom edges within 8 px of the full mark's`,
      Math.abs(mark.x1 - full.x1) <= 8 && Math.abs(mark.y1 - full.y1) <= 8,
      facts,
    );
  }
}

/** The free account's full mark to measure against: its export when the free scenario ran first in this run, else one made now
 *  (signed in as the free account, then back as `back`). */
async function reference(t, back) {
  if (fullMark) return fullMark;
  t.note("no free account's export in this run yet: one is made first, as the full mark to measure against");
  await signIn(t, "free");
  await setView(t, "quick");
  await openDialog(t, "menu");
  const look = await exportAndLook(t, "free", "reference-free", { mark: "full", card: true });
  if (look && fullInCorner(look.mark)) fullMark = look.mark;
  await signIn(t, back);
  return fullMark;
}

// ---- evidence -------------------------------------------------------------------------------------------------------------------

function keep(t, name, value) {
  writeFileSync(path.join(t.dir, name), JSON.stringify(value, null, 1));
}

/** What the stand-in saw in this scenario, and the scenario's folder copied where a run on the QA machine brings its evidence back
 *  from (QA_RUN_DIR). */
async function keepEvidence(t) {
  const s = server;
  if (s) keep(t, "stand-in.json", s.seen.slice(scenarioFrom));
  keep(t, "checks.json", t.result);
  const into = process.env.QA_RUN_DIR;
  if (!into) return;
  try {
    cpSync(t.dir, path.join(into, "branding", path.basename(t.dir)), { recursive: true });
  } catch (e) {
    t.note(`the evidence was not copied to ${into}: ${e.message}`);
  }
}

const summary = (list) => {
  const counts = {};
  for (const r of list) counts[`${r.method} ${r.path} (${r.who}, ${r.status})`] = (counts[`${r.method} ${r.path} (${r.who}, ${r.status})`] ?? 0) + 1;
  return Object.entries(counts).map(([k, n]) => `${n}x ${k}`).join("; ") || "nothing";
};

// ---- the scenarios --------------------------------------------------------------------------------------------------------------

export const scenarios = [
  {
    name: "branding-free",
    group: GROUP,
    named: true,
    async run(t) {
      try {
        const s = await prepare(t, "free");
        const uid = s.accounts.free.userId;
        // The classic view, from the menu bar's button: nothing asked, nothing drawn.
        await setView(t, "classic");
        let from = s.seen.length;
        await openDialog(t, "button");
        t.check("free: the dialog draws its classic view", (await viewOf(t)) === "classic", await viewOf(t));
        await expectNotAsked(t, from, "free, classic view");
        await expectNothingDrawn(t, "free, classic view");
        await closeDialog(t);
        // The profile page asks nothing and draws nothing; its Settings page shows both on and locked, with the way to the plans.
        from = s.seen.length;
        await openProfile(t, "free");
        await expectNotAsked(t, from, "free, profile");
        await expectNothingDrawn(t, "free, profile");
        from = s.seen.length;
        await settingsFromProfile(t);
        await expectLockedView(t, "free, Settings page");
        await expectAsked(t, "free", from, ASKS_PER_OPENING, "free, Settings page, as it opened");
        await t.shot("free-settings-locked");
        // A click on a locked box's name, as a person tries it: nothing changes and nothing is saved.
        await t.d.clickText("Watermark", { sel: `${SECTION} label` });
        await sleep(SETTLE_MS);
        const tried = await switches(t, SECTION);
        t.check("free, Settings page: a click on Watermark changes nothing", same(tried, [["Watermark", true, true], ["End card", true, true]]), shown(tried));
        t.check("free: the click saved nothing for this account", (await saved(t, uid)).mine === null);
        // See plans opens Plans & credits; its Go back comes back to the Settings page.
        await t.d.clickText("See plans", { sel: `${SECTION} button` });
        const plans = await t.d.waitFor(headingIs(1, "Plans & credits"), 20_000).catch(() => false);
        t.check("free, Settings page: See plans opens Plans & credits", plans === true);
        await t.d.click('button[aria-label="Go back"]');
        const settings = await t.d.waitFor(headingIs(1, "Settings"), 20_000).catch(() => false);
        t.check("free: Plans & credits' Go back comes back to the Settings page", settings === true);
        await expectLockedView(t, "free, Settings page again");
        await leaveSettings(t);
        // The quick view, from the File menu, and the export.
        await setView(t, "quick");
        from = s.seen.length;
        await openDialog(t, "menu");
        t.check("free: the dialog draws its quick view", (await viewOf(t)) === "quick", await viewOf(t));
        await expectNotAsked(t, from, "free, quick view");
        await expectNothingDrawn(t, "free, quick view");
        await t.shot("free-quick-view");
        const look = await exportAndLook(t, "free", "free", { mark: "full", card: true });
        if (look && fullInCorner(look.mark)) fullMark = look.mark;
        const kept = await saved(t, uid);
        t.check("free: nothing is saved for this account", kept.mine === null, q(kept.all));
      } finally {
        await keepEvidence(t);
      }
    },
  },
  {
    name: "branding-paid",
    group: GROUP,
    named: true,
    async run(t) {
      try {
        const s = await prepare(t, "paid");
        const uid = s.accounts.paid.userId;
        await reference(t, "paid");
        t.check("paid: nothing is saved for this account on this computer yet", (await saved(t, uid)).mine === null);

        // The quick view, opened with one click on the menu bar's Export video button: no switch, and nothing asked.
        await setView(t, "quick");
        let from = s.seen.length;
        await openDialog(t, "button");
        t.check("paid: the dialog draws its quick view", (await viewOf(t)) === "quick", await viewOf(t));
        await expectNotAsked(t, from, "paid, quick view");
        await expectNothingDrawn(t, "paid, quick view");
        await t.shot("paid-quick-view");
        await exportAndLook(t, "paid", "paid-both-on", { mark: "half", card: true });

        // The profile page asks nothing and draws nothing; its Settings page: both switches, both ticked; the watermark turned off
        // there with a click.
        from = s.seen.length;
        await openProfile(t, "paid");
        await expectNotAsked(t, from, "paid, profile");
        await expectNothingDrawn(t, "paid, profile");
        from = s.seen.length;
        const clicked = await settingsFromProfile(t);
        const section = await waitSwitches(t, SECTION);
        if (section) timed(t, SECTION_PAID, performance.now() - clicked);
        t.check("paid, Settings page: the Export branding section offers Watermark and End card, both ticked", same(section, [["Watermark", true], ["End card", true]]), shown(section));
        const words = await t.d.eval(`(() => { const s = document.querySelector(${q(SECTION)}); return s ? { heading: s.querySelector('h2')?.textContent.trim(), line: s.querySelector('p')?.textContent.replace(/\\s+/g, ' ').trim() } : null; })()`);
        t.check("paid, Settings page: the section's heading and line, word for word", words?.heading === "Exports" && words?.line === SECTION_LINE, q(words));
        await t.shot("paid-settings-section");
        await expectAsked(t, "paid", from, ASKS_PER_OPENING, "paid, Settings page, as it opened");
        await toggle(t, SECTION, "Watermark", false, "paid, Settings page");
        const off = await saved(t, uid);
        t.check("paid: the choice is saved for this account: watermark off, end card on", savedIs(off, false, true), q(off.all));
        await leaveSettings(t);
        // The export from the quick view (File menu), which still offers no switch.
        from = s.seen.length;
        await openDialog(t, "menu");
        await expectNotAsked(t, from, "paid, quick view, the watermark off");
        await expectNothingDrawn(t, "paid, quick view, the watermark off");
        await exportAndLook(t, "paid", "paid-watermark-off", { mark: "none", card: true });

        // The Settings page shows the same choice; the end card turned off there.
        from = s.seen.length;
        await openSettings(t, "paid");
        const chosen = await waitSwitches(t, SECTION);
        t.check("paid, Settings page: the section shows Watermark unticked and End card ticked, as chosen", same(chosen, [["Watermark", false], ["End card", true]]), shown(chosen));
        await expectAsked(t, "paid", from, ASKS_PER_OPENING, "paid, Settings page again, as it opened");
        await toggle(t, SECTION, "End card", false, "paid, Settings page");
        const both = await saved(t, uid);
        t.check("paid: saved: watermark off, end card off", savedIs(both, false, false), q(both.all));
        await leaveSettings(t);

        // Quit and start again: the choice is remembered. The classic view this time, which the app also keeps across a start.
        await setView(t, "classic");
        timed(t, START_AFTER_EXIT, await restart(t, "paid: after File > Exit"));
        await signIn(t, "paid");
        await ensureProject(t);
        const kept = await saved(t, uid);
        t.check("paid: after the new start the choice is still saved: watermark off, end card off", savedIs(kept, false, false), q(kept.all));
        from = s.seen.length;
        await openSettings(t, "paid");
        const again = await waitSwitches(t, SECTION);
        t.check("paid, Settings page after the new start: Watermark and End card both unticked, as left", same(again, [["Watermark", false], ["End card", false]]), shown(again));
        await expectAsked(t, "paid", from, ASKS_PER_OPENING, "paid, Settings page after the new start, as it opened");
        await leaveSettings(t);
        from = s.seen.length;
        await openDialog(t, "button");
        t.check("paid: after the new start the dialog draws its classic view", (await viewOf(t)) === "classic", await viewOf(t));
        await expectNotAsked(t, from, "paid, classic view after the new start");
        await expectNothingDrawn(t, "paid, classic view after the new start");
        await t.shot("paid-classic-view-after-restart");
        await exportAndLook(t, "paid", "paid-both-off", { mark: "none", card: false });

        // The watermark turned back on on the Settings page: the half mark again from the classic view, still no end card.
        await openSettings(t, "paid");
        await waitSwitches(t, SECTION);
        await toggle(t, SECTION, "Watermark", true, "paid, Settings page");
        const back = await saved(t, uid);
        t.check("paid: saved: watermark on, end card off", savedIs(back, true, false), q(back.all));
        await leaveSettings(t);
        await openDialog(t, "menu");
        await expectNothingDrawn(t, "paid, classic view, the watermark back on");
        await exportAndLook(t, "paid", "paid-watermark-back", { mark: "half", card: false });
      } finally {
        await keepEvidence(t);
      }
    },
  },
  {
    name: "branding-billing-off",
    group: GROUP,
    named: true,
    async run(t) {
      try {
        const s = await prepare(t, "off");
        await reference(t, "off");
        const u = await t.d.eval(`import('/src/api/usage.ts').then((m) => { const u = m.getUsage(); return { metered: u.metered, billing: u.billing ?? null }; })`);
        t.check("billing off: the app holds no billing for this account (its /usage reply leaves it out)", u.metered === true && u.billing === null, q(u));

        // Nothing asked or drawn: the quick view (File menu), the classic view (the menu bar's button), the profile page, which offers
        // no Settings button.
        await setView(t, "quick");
        const journey = s.seen.length;
        let from = s.seen.length;
        await openDialog(t, "menu");
        t.check("billing off: the dialog draws its quick view", (await viewOf(t)) === "quick", await viewOf(t));
        await expectNotAsked(t, from, "billing off, quick view");
        await expectNothingDrawn(t, "billing off, quick view");
        await t.shot("off-quick-view");
        await closeDialog(t);
        await setView(t, "classic");
        from = s.seen.length;
        await openDialog(t, "button");
        t.check("billing off: the dialog draws its classic view", (await viewOf(t)) === "classic", await viewOf(t));
        await expectNotAsked(t, from, "billing off, classic view");
        await expectNothingDrawn(t, "billing off, classic view");
        await closeDialog(t);
        from = s.seen.length;
        await openProfile(t, "off");
        await expectNotAsked(t, from, "billing off, profile");
        await expectNothingDrawn(t, "billing off, profile");
        t.check("billing off, profile: no Settings button", (await settingsButton(t)) === false);
        await t.shot("off-profile");
        await leaveProfile(t);
        keep(t, "billing-off-openings.json", s.seen.slice(journey));
        t.note(`what the app asked while the dialog (both views) and the profile were opened with billing off: ${summary(s.seen.slice(journey))}`);

        // The export: the full branding, and the one policy request every export has made since before plans existed.
        await setView(t, "quick");
        await openDialog(t, "menu");
        await exportAndLook(t, "off", "off-no-plan", { mark: "full", card: true, sameAs: true });

        // A plan that stands while billing is switched off: the choice made on the Settings page while billing was open keeps
        // applying.
        const kid = s.accounts.kept.userId;
        await signIn(t, "kept");
        await openSettings(t, "kept");
        const offered = await waitSwitches(t, SECTION);
        t.check("billing open, on a plan: the Settings page offers the switches, both ticked", same(offered, [["Watermark", true], ["End card", true]]), shown(offered));
        await toggle(t, SECTION, "Watermark", false, "billing open, on a plan");
        await toggle(t, SECTION, "End card", false, "billing open, on a plan");
        const chose = await saved(t, kid);
        t.check("billing open, on a plan: saved: watermark off, end card off", savedIs(chose, false, false), q(chose.all));
        await leaveSettings(t);
        from = s.seen.length;
        await openDialog(t, "menu");
        await expectNotAsked(t, from, "billing open, on a plan, quick view");
        await expectNothingDrawn(t, "billing open, on a plan, quick view");
        await closeDialog(t);
        s.set("kept", { billing: null });
        t.note("the server now leaves billing out of this account's /usage (billing switched off); its plan stands");
        // The app learns it at its next read of /usage, which opening the profile makes; the profile then drops its Settings button.
        from = s.seen.length;
        await openProfile(t, "kept");
        const closed = await t.d
          .waitFor(`import('/src/api/usage.ts').then((m) => m.getUsage().billing === undefined && m.getUsage().metered === true)`, 20_000)
          .catch(() => false);
        await sleep(SETTLE_MS);
        const first = await t.d.eval(`({ settings: ${SETTINGS_BUTTON}, section: !!document.querySelector(${q(SECTION)}), ever: [...(window.__qaWmSeen ?? [])] })`);
        t.note(
          `the first opening of the profile after the server switched billing off, before the app had read it: ${s.policyAsks(from).length} ` +
            `policy request(s), drawn on the way: ${q(first.ever)}`,
        );
        t.check(
          "billing switched off: the app reads it, and the profile then has no Settings button and no Export branding section",
          closed && !first.settings && !first.section,
          q({ closed, ...first }),
        );
        await leaveProfile(t);
        // From then on, nothing asked or drawn.
        await setView(t, "quick");
        from = s.seen.length;
        await openDialog(t, "menu");
        await expectNotAsked(t, from, "billing switched off, quick view");
        await expectNothingDrawn(t, "billing switched off, quick view");
        await closeDialog(t);
        await setView(t, "classic");
        from = s.seen.length;
        await openDialog(t, "button");
        await expectNotAsked(t, from, "billing switched off, classic view");
        await expectNothingDrawn(t, "billing switched off, classic view");
        await closeDialog(t);
        from = s.seen.length;
        await openProfile(t, "kept");
        await expectNotAsked(t, from, "billing switched off, profile");
        await expectNothingDrawn(t, "billing switched off, profile");
        t.check("billing switched off, profile: no Settings button", (await settingsButton(t)) === false);
        await leaveProfile(t);
        // The export: the saved choice still applies while the plan stands: no mark, no end card.
        await setView(t, "quick");
        await openDialog(t, "menu");
        await exportAndLook(t, "kept", "kept-billing-off", { mark: "none", card: false });
      } finally {
        await keepEvidence(t);
      }
    },
  },
  {
    name: "branding-plan-ended",
    group: GROUP,
    named: true,
    async run(t) {
      try {
        const s = await prepare(t, "ends");
        const uid = s.accounts.ends.userId;
        await reference(t, "ends");
        // On a plan: both switches ticked on the Settings page (the other accounts' choices on this computer are not this one's); the
        // watermark turned off there.
        let from = s.seen.length;
        await openSettings(t, "ends");
        const offered = await waitSwitches(t, SECTION);
        const others = await saved(t, uid);
        t.check("plan ended, on the plan: this account starts with both switches ticked", same(offered, [["Watermark", true], ["End card", true]]), `${shown(offered)}; saved on this computer: ${q(others.all)}`);
        await expectAsked(t, "ends", from, ASKS_PER_OPENING, "on the plan, Settings page, as it opened");
        await toggle(t, SECTION, "Watermark", false, "on the plan");
        await leaveSettings(t);
        await setView(t, "quick");
        from = s.seen.length;
        await openDialog(t, "menu");
        await expectNotAsked(t, from, "on the plan, quick view");
        await expectNothingDrawn(t, "on the plan, quick view");
        await exportAndLook(t, "ends", "ends-on-plan", { mark: "none", card: true });

        // The plan ends while the dialog is open.
        from = s.seen.length;
        await openDialog(t, "button");
        await expectNotAsked(t, from, "on the plan, quick view again");
        await expectNothingDrawn(t, "on the plan, quick view again");
        s.set("ends", { plan: false });
        t.note("the server now says this account has no plan (its policy is a free account's), while the dialog is open");
        await sleep(SETTLE_MS);
        await exportAndLook(t, "ends", "ends-after-plan", { mark: "full", card: true, sameAs: true });

        // Afterwards: nothing to switch in either view; the Settings page shows both on and locked, as for any free account; and the
        // choice stays saved.
        from = s.seen.length;
        await openDialog(t, "menu");
        await expectNotAsked(t, from, "plan ended, quick view");
        await expectNothingDrawn(t, "plan ended, quick view");
        await closeDialog(t);
        await setView(t, "classic");
        from = s.seen.length;
        await openDialog(t, "button");
        t.check("plan ended: the dialog draws its classic view", (await viewOf(t)) === "classic", await viewOf(t));
        await expectNotAsked(t, from, "plan ended, classic view");
        await expectNothingDrawn(t, "plan ended, classic view");
        await closeDialog(t);
        from = s.seen.length;
        await openSettings(t, "ends");
        await expectLockedView(t, "plan ended, Settings page");
        await expectAsked(t, "ends", from, ASKS_PER_OPENING, "plan ended, Settings page, as it opened");
        await leaveSettings(t);
        const kept = await saved(t, uid);
        t.check("plan ended: the choice stays saved on this computer (watermark off, end card on), though it no longer applies", savedIs(kept, false, true), q(kept.all));

        // A plan again: the switches come back on the Settings page as they were left.
        s.set("ends", { plan: true });
        await openSettings(t, "ends");
        const back = await waitSwitches(t, SECTION);
        t.check("a plan again: the switches come back as left: Watermark unticked, End card ticked", same(back, [["Watermark", false], ["End card", true]]), shown(back));
        await leaveSettings(t);
      } finally {
        await keepEvidence(t);
      }
    },
  },
];
