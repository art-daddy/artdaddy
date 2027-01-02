// Exports on a slow PC (art-daddy/backlog#286, #284; art-daddy/artdaddy#86): the no-progress stop must end only an
// export where nothing moves, the card and the assistant must say "stalled" only then, and the time left must not jump
// or hide a slow end. Judged in the REAL app, on the screen, over MCP from another program, and on the delivered file.
//
// The slow PC is the builder's repro (src/timeline/exportStall.smoke.e2e.ts) moved into the app: run the lane on a build
// staged with the shim (slowpc/stage.mjs --shim; ARTDADDY_QA_EXPORT_EXE names it), and every export the app starts runs
// pinned to two logical processors with -threads 2, its file reaching the app's own writer through a relay this lane
// controls (slowpc/ffmpegShim.cs): `trickle 300` (300 bytes a second), `blocked` (nothing), `suspend` (ffmpeg suspended),
// `duty <run> <period>` (ffmpeg runs <run> ms of every <period>). The app's job object, its activity marks, its writer,
// its stop rule and its words are all the app's own.
//
// Named scenarios only (none runs in a default lane run):
//   ARTDADDY_QA_EXPORT_EXE=<shim folder>\artdaddy.exe ... run.mjs stall          the slow-PC journeys (need the shim)
//   ARTDADDY_QA_EXPORT_EXE=<plain folder>\artdaddy.exe ... run.mjs normal-export-fingerprint,person-cancel-is-recorded
// A fingerprint of the normal export (its file, its frames, its words and its time) is written to the scenario's folder
// and to ARTDADDY_QA_FINGERPRINTS when set, so two builds can be compared run against run.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PAGE_ROOT, root, STAGED_EXE } from "../app.mjs";
import { cardState, DIALOG, dialogState, fileState, openExportDialog, pressExport, pressInDialog, saveAs, sleep, waitForEnd } from "../journey.mjs";
import { mcpClient } from "../mcp.mjs";
import { busyClip, decodesCleanly, endCardSeconds, ffmpeg, probe, sha256 } from "../media.mjs";
import { near, outDir, projectWith } from "./01-dialog.mjs";
import { encoderGone } from "./02-cancel.mjs";

const SLOW = STAGED_EXE ? path.join(path.dirname(STAGED_EXE), "slowpc") : null;
export const FIXTURES = path.join(root, "reports", "qa", "export", "fixtures");
export const shimmed = () => !!SLOW && existsSync(path.join(SLOW, "config.txt"));
/** The shim looks at the control file once a second, so a change takes effect up to this long after slowPc() wrote it. */
const SHIM_LOOK_SECONDS = 1;
/** The card and the dialog redrew on a 10 s clock, so for up to 10 s they said what the rule had already withdrawn (a
 *  figure, or the time left after a minute with no new picture) while the assistant did not. Staging (abac552c) has it;
 *  #86 fixed it in 1b6b4931 (they redraw the moment the words change). */
const BUG_331 =
  "art-daddy/backlog#331: The export card and dialog keep a time left for up to 10 s after it is withdrawn (they redraw on a 10 s clock; the assistant does not)";
const FIX_331 = "1b6b4931";
let fixed331Memo = null;
/** Whether the page under test (served from PAGE_ROOT's source) has the fix of #331: its worktree's HEAD descends from it.
 *  A page without it (staging) keeps the known-bug mark; one with it must agree with the assistant at every look. */
function fixed331() {
  if (fixed331Memo === null)
    fixed331Memo = spawnSync("git", ["-C", PAGE_ROOT, "merge-base", "--is-ancestor", FIX_331, "HEAD"], { encoding: "utf8" }).status === 0;
  return fixed331Memo;
}

/** What the relay and the encoder do from now on (ffmpegShim.cs). */
export function slowPc(t, mode, at) {
  writeFileSync(path.join(SLOW, "control.txt"), `${mode}\n`);
  t.note(`slow PC: ${mode}${at !== undefined ? ` at ${at.toFixed(1)} s` : ""}`);
}

/** The shim's log of the newest export (what it relayed to the app's writer, and when). */
export function shimLog() {
  const dir = path.join(SLOW, "logs");
  const logs = readdirSync(dir)
    .map((n) => path.join(dir, n))
    .filter((f) => readFileSync(f, "utf8").includes("export run"))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
  const file = logs.at(-1);
  const lines = file ? readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : [];
  const relayed = lines
    .map((l) => /^(\S+) (?:relayed|mode .*relayed so far) (\d+)/.exec(l))
    .filter(Boolean)
    .map((m) => ({ at: Date.parse(m[1]), bytes: Number(m[2]) }));
  return { file, lines, relayed };
}

/** Bytes the relay passed to the app's writer between the shim taking `mode` and its next `open` (or its last count,
 *  when the export ended first). */
function heldBytes(lines, mode) {
  const i = lines.findIndex((l) => l.includes(` mode ${mode}`));
  if (i < 0) return NaN;
  const j = lines.findIndex((l, k) => k > i && / mode open/.test(l));
  const count = (l) => Number(/relayed (?:so far )?(\d+)/.exec(l)?.[1] ?? NaN);
  const end = j >= 0 ? lines[j] : lines.slice(i + 1).filter((l) => /relayed \d+|relayed so far/.test(l)).at(-1);
  return end ? count(end) - count(lines[i]) : NaN;
}

/** The top of a grid figure's rounding cell (exportTimeLeft.ts cellOf): the most the figure can stand for. */
const cellTop = (mid) =>
  mid <= 30 ? 45 : mid === 60 ? 90 : mid < 600 ? mid + 30 : mid === 600 ? 750 : mid < 3600 ? mid + 150 : mid === 3600 ? 4050 : mid + 450;

/** "about 4 min left", "under a minute left", "about 1 h 5 min left", "Estimating time", "Finishing",
 *  "taking longer than expected": what kind, and for a figure its grid value (`mid`, what the assistant's time_left_s
 *  says for it) and the most it can stand for (`top`: the top of its rounding cell, exportTimeLeft.ts cellOf). */
export function timeLeftOf(text) {
  const t = text ?? "";
  if (/Estimating time/.test(t)) return { kind: "estimating" };
  if (/Finishing/.test(t)) return { kind: "finishing" };
  if (/taking longer than expected/.test(t)) return { kind: "longer" };
  if (/under a minute left/.test(t)) return { kind: "left", top: 45, mid: 30 };
  const m = /about (?:(\d+) h)?\s*(?:(\d+) min)? left/.exec(t);
  if (m && (m[1] || m[2])) {
    const mid = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60;
    return { kind: "left", top: cellTop(mid), mid };
  }
  return null;
}

/** What the assistant's row says of the time left, in timeLeftOf's terms: a figure (`time_left_s`), "estimating", or
 *  none (the row gives no figure for "Finishing", "taking longer than expected", or a render quiet for a minute). */
const rowTimeLeft = (row) =>
  typeof row?.time_left_s === "number"
    ? { kind: "left", mid: row.time_left_s, top: cellTop(row.time_left_s) }
    : row?.time_left === "estimating"
      ? { kind: "estimating" }
      : { kind: "none" };

export const percentOf = (text) => {
  const m = /(\d+)%/.exec(text ?? "");
  return m ? Number(m[1]) : null;
};
const STALL_WORDS = /No progress|No new picture|stopped moving/;

/** Start an export of a new project holding `file`, through the dialog and Save As, and answer a heads-up the app may
 *  put first ("This export will take a while": an earlier slow run on this PC makes it). */
export async function startExport(t, label, file) {
  await projectWith(t, label, [{ file, at: 0 }]);
  const name = `${label.replaceAll(" ", "-")}.mp4`;
  const out = path.join(outDir(t), name);
  await openExportDialog(t.d);
  await pressExport(t.d);
  // Two minutes: on this busy PC the Save As dialog has taken over a minute to appear.
  const answer = saveAs(t.pid, out, { timeoutMs: 120_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const savedAt = performance.now();
  const notice = await waitNotice(t.d, 6000);
  if (notice) {
    t.note(`the app asked first: ${notice}`);
    await t.d.clickText("Continue", { sel: "button" });
  }
  return { out, name, savedAt, notice };
}

const NOTICE = `(() => { const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const b = [...document.querySelectorAll('button')].find((b) => /^(Continue|Continue anyway)$/.test((b.innerText ?? '').trim()) && shown(b));
  if (!b) return null;
  const box = b.closest('[role=dialog],[role=alertdialog],[aria-label="export question"]') ?? b.parentElement;
  return (box?.innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 300) || 'a question'; })()`;

export async function waitNotice(d, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const n = await d.eval(NOTICE).catch(() => null);
    if (n) return n;
    const s = await dialogState(d);
    if (/Rendering|%/.test(s.status ?? "")) return null;
    await sleep(250);
  }
  return null;
}

/** The assistant's row for this export, as another program reads it over MCP. */
export async function rowOf(mcp, name) {
  const t0 = performance.now();
  const r = await mcp.call("manage_exports", { action: "list" });
  const row = (r?.exports ?? []).find((e) => e.filename === name || String(e.filename ?? "").endsWith(name)) ?? null;
  return { row, ms: Math.round(performance.now() - t0) };
}

/** Look at the export every `every` ms (a number, or a function asked before each wait) until the dialog says how it
 *  ended: the dialog's lines, the card's line, and every `mcpEvery`-th look the assistant's row, read between two looks at
 *  the card so the two can be compared. */
async function watch(t, { name, savedAt, mcp, every = 2000, mcpEvery = 3, ms = 1_800_000, onLook }) {
  const looks = [];
  const end = Date.now() + ms;
  for (let i = 0; ; i++) {
    const at = (performance.now() - savedAt) / 1000;
    const s = await dialogState(t.d);
    const cardBefore = (await cardState(t.d))?.status?.[0] ?? null;
    // The dialog's time left again, after the card: a look where it changed around the card read (a redraw between the
    // two reads) is not one where the two can be compared.
    const paceAfter = await t.d
      .eval(`document.querySelector('${DIALOG} [data-testid=export-pace]')?.innerText?.trim() ?? ''`)
      .catch(() => null);
    // The grey line under the card's status (a busy quiet of five minutes or more says what is busy).
    const quietNote = await t.d
      .eval(`document.querySelector('[aria-label="exports"] [data-testid=export-card-quiet-note]')?.innerText?.trim() ?? null`)
      .catch(() => null);
    let row = null;
    let mcpMs = null;
    let cardAfter = cardBefore;
    if (mcp && i % mcpEvery === 0) {
      ({ row, ms: mcpMs } = await rowOf(mcp, name));
      cardAfter = (await cardState(t.d))?.status?.[0] ?? null;
    }
    const look = { at: Math.round(at * 10) / 10, status: s.status ?? "", pace: s.pace ?? "", paceAfter, card: cardBefore, cardAfter, quietNote, row, mcpMs };
    // What the page itself holds for the export (the store's live feed: ffmpeg's frame count as parsed, the share made,
    // the output's size), so a bar that goes back can be told from a count that went back.
    look.live = await t.d
      .eval(`import('/src/store/exportJob.ts').then((m) => { const l = m.useExportJob.getState().live;
        return l ? { frame: l.frame, fraction: l.fraction, bytes: l.bytes ?? null, step: l.step ?? null, steps: l.steps ?? null, speed: l.speed } : null; }, () => null)`)
      .catch(() => null);
    looks.push(look);
    await onLook?.(look);
    if (s.open && ["Done", "Failed", "Cancelled"].includes(s.status)) return { looks, end: s };
    if (Date.now() > end) return { looks, end: s, timedOut: true };
    await sleep(typeof every === "function" ? every() : every);
  }
}

/** Time-left checks over the looks of one export that ended Done at `doneAt` seconds. `lowFrom`: from when (seconds
 *  after Save) a figure under half of what was really left counts as wrong; null notes them only. A rule cannot know
 *  that a phase it has not seen yet will be slow, so a scenario starts this 20 s (the rule's window) after its slow
 *  phase began. */
function judgeTimeLeft(t, looks, doneAt, { lowFrom = null } = {}) {
  const fixed = fixed331();
  t.note(`art-daddy/backlog#331: ${fixed ? `judged as fixed (the page's worktree has ${FIX_331})` : `kept as a known bug (the page's worktree lacks ${FIX_331})`}`);
  // What each says of the time left at a look: the card's line, the Export dialog's right side, the assistant's row.
  const sources = [
    ["the card", (l) => timeLeftOf(l.card)],
    ["the dialog", (l) => timeLeftOf(l.pace)],
    ["the assistant", (l) => (l.row ? rowTimeLeft(l.row) : null)],
  ];
  const figures = (of) => looks.map((l) => ({ at: l.at, left: of(l) })).filter((x) => x.left?.kind === "left");
  t.note(`time_left_s said: ${JSON.stringify(figures(sources[2][1]).map((x) => `${x.at}s:${x.left.mid}`))}`);
  // 1. Never more than twice up within a minute, read as the grid figure each says.
  for (const [who, of] of sources) {
    const said = figures(of);
    let worst = { ratio: 0 };
    for (const b of said)
      for (const a of said)
        if (a.at < b.at && b.at - a.at <= 60 && b.left.mid / a.left.mid > worst.ratio) worst = { ratio: b.left.mid / a.left.mid, a, b };
    t.check(`${who}'s time left never went up more than twice within a minute`, worst.ratio <= 2,
      worst.a ? `largest rise ${worst.ratio.toFixed(2)}x (${worst.a.left.mid} s at ${worst.a.at} s, then ${worst.b.left.mid} s at ${worst.b.at} s)` : "no rise");
  }
  // 2. No figure far below what was really left: never under half of it (a figure read at the top of its cell).
  const low = sources
    .flatMap(([who, of]) => figures(of).map((x) => ({ ...x, who })))
    .filter((x) => x.left.top < (doneAt - x.at) / 2)
    .sort((a, b) => a.at - b.at);
  const lowText = (list) => list.slice(0, 6).map((x) => `${x.at} s: ${x.who} said up to ${x.left.top} s, ${Math.round(doneAt - x.at)} s were left`).join("; ");
  if (lowFrom === null) t.note(`figures under half of what was left (not judged here): ${lowText(low) || "none"}`);
  else {
    const before = low.filter((x) => x.at < lowFrom);
    if (before.length) t.note(`not judged (before the rule's first 20 s of the slow phase, when it cannot know the phase is slow): ${lowText(before)}`);
    const judged = low.filter((x) => x.at >= lowFrom);
    t.check("no time left on the card, in the dialog or to the assistant was under half of what was really left", judged.length === 0, lowText(judged));
  }
  // 3. All three say the same thing at every look: the card and the assistant read on either side of the same call, the
  // card and the dialog read in one look with the dialog read again after the card.
  const none = { kind: "none" };
  const sameOnScreens = (a, b) => (a ?? none).kind === (b ?? none).kind && ((a ?? none).kind !== "left" || a.mid === b.mid);
  const rowSays = (screen, row) => {
    const kind = (screen ?? none).kind;
    return kind === "left" ? row.kind === "left" && row.mid === screen.mid : kind === "estimating" ? row.kind === "estimating" : row.kind === "none";
  };
  // #331, on a page without its fix: a screen still saying what the clock has since withdrawn: a figure where the other
  // says "Estimating time", or a time left where the other has given it up after a minute with no new picture.
  const behind = (screen, other, otherQuiet) => {
    const s = (screen ?? none).kind;
    const o = (other ?? none).kind;
    return (s === "left" && o === "estimating") || (s !== "none" && o === "none" && otherQuiet);
  };
  const quietRow = (row) => row.quiet_for_s >= 60 || "stalled_for_s" in row;
  const quietLine = (text) => /no new picture for|No progress for/i.test(text ?? "");
  const withRow = looks.filter((l) => l.row && l.row.state === "running" && l.card === l.cardAfter);
  const rowDiffer = withRow.filter((l) => !rowSays(timeLeftOf(l.card), rowTimeLeft(l.row)));
  const rowLag = (l) => !fixed && behind(timeLeftOf(l.card), rowTimeLeft(l.row), quietRow(l.row));
  const rendering = (text) => /Rendering|Encoding/.test(text ?? "");
  const withDialog = looks.filter((l) => rendering(l.status) && rendering(l.card) && (l.paceAfter === undefined || l.paceAfter === l.pace));
  const dialogDiffer = withDialog.filter((l) => !sameOnScreens(timeLeftOf(l.card), timeLeftOf(l.pace)));
  const dialogLag = (l) =>
    !fixed &&
    (behind(timeLeftOf(l.card), timeLeftOf(l.pace), quietLine(l.status)) || behind(timeLeftOf(l.pace), timeLeftOf(l.card), quietLine(l.card)));
  const showRow = (list) => list.slice(0, 4).map((l) => `${l.at} s: card "${l.card}", row ${JSON.stringify({ time_left_s: l.row.time_left_s, time_left: l.row.time_left, quiet_for_s: l.row.quiet_for_s })}`).join("; ");
  const showDialog = (list) => list.slice(0, 4).map((l) => `${l.at} s: card "${l.card}", dialog "${l.status} | ${l.pace}"`).join("; ");
  const rowRest = rowDiffer.filter((l) => !rowLag(l));
  const dialogRest = dialogDiffer.filter((l) => !dialogLag(l));
  t.check("the assistant's time_left_s / time_left matched the card at every look", rowRest.length === 0, showRow(rowRest) || `${withRow.length} looks compared`);
  t.check("the Export dialog's time left matched the card at every look", dialogRest.length === 0, showDialog(dialogRest) || `${withDialog.length} looks compared`);
  // On a page without the fix the lag is seen only when a look falls inside a 10 s redraw window: a run that does not see
  // it proves nothing, so the mark is recorded only when it is seen.
  const lagged = [...rowDiffer.filter(rowLag), ...dialogDiffer.filter(dialogLag)];
  if (lagged.length)
    t.knownBug(BUG_331, "a screen said what the rule had already withdrawn, for up to 10 s", false,
      [showRow(rowDiffer.filter(rowLag)), showDialog(dialogDiffer.filter(dialogLag))].filter(Boolean).join("; "));
  else if (!fixed) t.note("art-daddy/backlog#331 was not seen (only a look inside a 10 s redraw window can see it)");
}

/** The rows the assistant got while the export was quiet, by kind. */
function quietRows(looks) {
  const rows = looks.map((l) => l.row).filter((r) => r && r.state === "running");
  return {
    working: rows.filter((r) => r.working === true),
    stalled: rows.filter((r) => "stalled_for_s" in r),
    quietOnly: rows.filter((r) => "quiet_for_s" in r && r.working !== true),
  };
}

/** Before the first picture (the page's own frame count still 0) nothing has been made: the bar is at 0 % and no time
 *  is claimed, on the card, in the dialog or to the assistant. The sound runs ahead of the pictures, so a share or a
 *  figure read then is not one. */
function beforeFirstPicture(t, looks) {
  const early = looks.filter((l) => l.live && l.live.frame === 0 && /Rendering and encoding/.test(l.status ?? ""));
  t.note(`looks while rendering and before the first picture: ${early.length} (to ${early.at(-1)?.at ?? "-"} s)`);
  const bar = early.filter((l) => (percentOf(l.status) ?? 0) > 0);
  t.check("before the first picture the bar is at 0 %", bar.length === 0, bar.slice(0, 3).map((l) => `${l.at} s: ${l.status} (share ${l.live.fraction})`).join("; "));
  const claimed = early.filter((l) => timeLeftOf(`${l.card ?? ""} ${l.pace}`)?.kind === "left" || typeof l.row?.time_left_s === "number");
  t.check("before the first picture no time left is claimed", claimed.length === 0, claimed.slice(0, 3).map((l) => `${l.at} s: "${l.pace}" row ${l.row?.time_left_s ?? "-"}`).join("; "));
}

/** While it renders, the share made only goes up (lane 04's rule): the dialog's percentage and the page's own share. A
 *  drop is reported with what the page held on either side of it. */
function neverBack(t, looks) {
  const rendering = looks.filter((l) => /Rendering and encoding · \d+%/.test(l.status ?? ""));
  const drops = [];
  for (let i = 1; i < rendering.length; i++) {
    const a = percentOf(rendering[i - 1].status);
    const b = percentOf(rendering[i].status);
    if (a !== null && b !== null && b < a)
      drops.push(`${rendering[i].at} s: ${a}% -> ${b}% (page frame ${rendering[i - 1].live?.frame} -> ${rendering[i].live?.frame}, share ${rendering[i - 1].live?.fraction?.toFixed?.(3)} -> ${rendering[i].live?.fraction?.toFixed?.(3)})`);
  }
  t.check("while it rendered, the percentage never went back", drops.length === 0, drops.slice(0, 3).join("; "));
}

export function fileChecks(t, out, seconds, w, h) {
  if (!t.check("the file was delivered", !!fileState(out), out)) return;
  const info = probe(out);
  t.check("the file is the whole timeline plus the end card", near(info.duration, seconds + endCardSeconds(w, h), 0.2), `${info.duration} s`);
  t.check("it has a picture and a sound", info.streams.includes("video") && info.streams.includes("audio"), info.streams.join(","));
  const decoded = decodesCleanly(out);
  t.check("every frame decodes without an error", decoded.ok, decoded.errors);
}

/** The processor, not the graphics chip: the Graphics chip switch (Advanced settings) at Off, as this PC remembers it
 *  (chipPref.ts; the setup 11-turning-photos.mjs uses). The field's frozen exports ran on the processor, and a stop on the
 *  chip is followed by the app's own restart on the processor (a stall cannot be told from a chip fault). */
export async function onTheProcessor(t) {
  await t.d.eval(`localStorage.setItem('artdaddy.chipPref.v1', 'off')`);
}

/** An export that will be quiet or stopped part-way: a vertical section like the field's, slowed by the shim. Looks
 *  every 250 ms until the slowdown starts, then every `every` ms. `initial` is what the shim does from the start. */
async function slowRun(t, { label, seconds, at, mode, initial = "open", holdS = null, ms = 1_800_000, every = 2000 }) {
  slowPc(t, initial);
  await onTheProcessor(t);
  const file = busyClip(FIXTURES, { seconds, width: 1080, height: 1920 });
  const started = await startExport(t, label, file);
  const mcp = await mcpClient();
  let phase = "before";
  let from = null;
  let to = null;
  const run = await watch(t, {
    name: started.name,
    savedAt: started.savedAt,
    mcp,
    every: () => (phase === "before" ? 250 : every),
    ms,
    onLook: (l) => {
      const p = percentOf(l.status);
      if (phase === "before" && p !== null && p >= at) {
        slowPc(t, mode, l.at);
        from = l.at;
        phase = "held";
      } else if (phase === "held" && holdS !== null && l.at - from >= holdS) {
        slowPc(t, "open", l.at);
        to = l.at;
        phase = "after";
      }
    },
  });
  slowPc(t, "open");
  const doneAt = run.looks.at(-1).at;
  // How the assistant's row reads once the export ended (the last look's row may be from before the end).
  await sleep(1500);
  const after = await rowOf(mcp, started.name);
  writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(run.looks, null, 1));
  return { ...started, ...run, from, to, doneAt, mcp, after: after.row };
}

/** What a person saw, by stage (numbers left out), in order. */
export function stages(looks, key) {
  const out = [];
  for (const l of looks) {
    const s = String(l[key] ?? "").replace(/\d+(\.\d+)?/g, "#");
    if (out.at(-1) !== s) out.push(s);
  }
  return out;
}

function stopChecks(t, run, kind) {
  const { looks, end, from } = run;
  t.check(`the app stopped the ${kind} export`, end.status === "Failed", end.all?.slice(0, 300));
  const stoppedAt = looks.find((l) => l.status === "Failed")?.at ?? null;
  const after = stoppedAt !== null && from !== null ? stoppedAt - from : null;
  if (after !== null) t.time(`export.slowpc.${kind}.held-to-stopped`, after * 1000);
  t.check("it was stopped about three minutes after it stopped moving (170 to 240 s)", after !== null && after >= 170 && after <= 240, `${after} s`);
  t.note(`the dialog said: ${end.error ?? ""} ${end.details ? `(details: ${end.details.slice(0, 200)})` : ""}`);
  t.check("the dialog says why it stopped", !!end.error && end.error.length > 10, end.error ?? "nothing");
  const held = looks.filter((l) => from !== null && l.at >= from && l.status !== "Failed");
  const idle = held.filter((l) => /No progress for/.test(l.card ?? ""));
  t.check('before the stop the card said "No progress for …" (nothing moved)', idle.length > 0, stages(held, "card").slice(-4).join(" | "));
  t.check('the card never said "Still working" once nothing moved for a minute', !held.some((l) => l.at - from > 70 && /Still working · no new picture/.test(l.card ?? "")),
    stages(held, "card").join(" | "));
  const q = quietRows(held);
  t.check("the assistant's row said stalled_for_s while nothing moved", q.stalled.length > 0, JSON.stringify(q.stalled.at(-1) ?? q.quietOnly.at(-1) ?? null));
  t.check("it never said working once nothing moved for a minute", !q.working.some((r) => r.quiet_for_s > 70), JSON.stringify(q.working.find((r) => r.quiet_for_s > 70) ?? ""));
  const last = run.after;
  t.check("afterwards the assistant's row is failed and says why (failure, failure_code)", last?.state === "failed" && !!last.failure && !!last.failure_code, JSON.stringify(last ?? null));
  return { stoppedAt, after, last };
}

/** The reports the app hands its reporter (src/api/exportEvents.ts reportExport), as it hands them: a debugger pause on
 *  the function's entry reads its argument and goes on. The QA app has no account, so a report is built but never
 *  queued or sent; this reads the same object the server would get. */
export async function watchReports(d) {
  const { cdp } = d;
  await cdp.send("Debugger.enable");
  const fn = await cdp.send("Runtime.evaluate", { expression: "import('/src/api/exportEvents.ts').then((m) => m.reportExport)", awaitPromise: true });
  const objectId = fn.result?.objectId;
  if (!objectId) throw new Error("reportExport was not found in the page");
  const { breakpointId } = await cdp.send("Debugger.setBreakpointOnFunctionCall", { objectId });
  const seen = [];
  const before = d.onEvent;
  d.onEvent = (m) => {
    if (m.method !== "Debugger.paused") return before?.(m);
    const frame = m.params.callFrames?.[0];
    cdp
      .send("Debugger.evaluateOnCallFrame", {
        callFrameId: frame.callFrameId,
        expression: "JSON.stringify({ status: arguments[0]?.status, trace: arguments[0]?.trace })",
        returnByValue: true,
      })
      .then((r) => seen.push(r.result?.value ?? null), (e) => seen.push(`unreadable: ${e.message}`))
      .finally(() => cdp.send("Debugger.resume").catch(() => {}));
  };
  return {
    seen,
    async stop() {
      d.onEvent = before;
      await cdp.send("Debugger.removeBreakpoint", { breakpointId }).catch(() => {});
      await cdp.send("Debugger.disable").catch(() => {});
    },
  };
}

export const scenarios = [
  {
    name: "slow-pc-keeps-working",
    group: "stall",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun("needs a build staged with the slow-PC shim (ARTDADDY_QA_EXPORT_EXE)");
      const seconds = 30;
      // Five and a half minutes: the card's grey line comes after five minutes of a busy quiet (QUIET_BUSY_NOTE_SECONDS).
      const holdS = 330;
      const run = await slowRun(t, { label: "keeps working", seconds, at: 30, mode: "trickle 300", holdS });
      const { looks, end, from, to } = run;
      t.time("export.slowpc.slow-disk.save-to-done", (run.doneAt) * 1000, { timelineSeconds: seconds, held: `300 B/s for ${holdS} s` });
      t.note(`card, by stage: ${JSON.stringify(stages(looks, "card"))}`);
      t.note(`dialog pace, by stage: ${JSON.stringify(stages(looks, "pace"))}`);
      t.check(`the slow disk was held for ${holdS} s`, from !== null && to !== null && to - from >= holdS - 5, `${from} s to ${to} s`);
      t.check("the export was not stopped: it finished", end.status === "Done", end.all?.slice(0, 300));
      const quiet = looks.map((l) => /no new picture for (\d+) (s|min)/.exec(l.card ?? "")).filter(Boolean).map((m) => Number(m[1]) * (m[2] === "min" ? 60 : 1));
      const longest = Math.max(0, ...quiet);
      t.note(`longest quiet the card counted: ${longest} s`);
      t.check('the card said "Still working · no new picture for …" through the quiet stretch', looks.some((l) => /Still working · no new picture for/.test(l.card ?? "")), stages(looks, "card").join(" | "));
      t.check("the quiet stretch passed the stop's three minutes (so the old rule would have stopped it)", longest >= 180, `${longest} s`);
      t.check('neither the card nor the dialog ever said "No progress"', !looks.some((l) => /No progress/.test(`${l.card ?? ""} ${l.status} ${l.cardAfter ?? ""}`)), "");
      const q = quietRows(looks);
      t.check("the assistant's row said working (with quiet_for_s) during the quiet stretch", q.working.length > 0 && q.working.every((r) => typeof r.quiet_for_s === "number"), JSON.stringify(q.working.at(-1) ?? null));
      t.check("the assistant's row never said stalled_for_s", q.stalled.length === 0, JSON.stringify(q.stalled[0] ?? ""));
      t.note(`a working row's note: ${q.working.at(-1)?.note ?? "none"}`);
      // What made it busy is the file still being written (the processor is all but idle: ffmpeg waits on the disk), and
      // that is what the assistant and the person are told, not that the processor is busy.
      const notes = [...new Set(q.working.map((r) => r.note ?? ""))];
      t.check("the assistant's note says the file is still being written", notes.length > 0 && notes.every((n) => /the file is still being written/.test(n)), notes.join(" | "));
      t.check("and never that the processor is busy", !notes.some((n) => /processor/i.test(n)), notes.join(" | "));
      const greys = [...new Set(looks.map((l) => l.quietNote).filter(Boolean))];
      t.note(`the card's grey line: ${greys.join(" | ") || "never shown"}`);
      t.check("after five minutes of quiet the card's grey line says the file is still being written", greys.length > 0 && greys.every((g) => /the file is still being written/i.test(g)), greys.join(" | ") || "never shown");
      t.check("and never that the processor is busy", !greys.some((g) => /processor/i.test(g)), greys.join(" | "));
      // The grey line comes the moment five minutes of quiet are reached, as the assistant's quiet_for_s says (a page with
      // #331's fix redraws the card when its words change by the clock alone); read a second either side of that moment.
      const busyRows = looks.filter((l) => l.row?.working === true && typeof l.row.quiet_for_s === "number");
      const fromFive = busyRows.filter((l) => l.row.quiet_for_s >= 301);
      const late = fromFive.filter((l) => !l.quietNote);
      const early = busyRows.filter((l) => l.row.quiet_for_s <= 298 && l.quietNote);
      const showGrey = (list) => list.slice(0, 3).map((l) => `${l.at} s: quiet_for_s ${l.row.quiet_for_s}, grey line ${l.quietNote ? "shown" : "not shown"}`).join("; ");
      t.check("the grey line was not shown before five minutes of quiet", early.length === 0, showGrey(early));
      if (fixed331())
        t.check("the grey line was shown at every look from five minutes of quiet (the assistant's quiet_for_s)", fromFive.length > 0 && late.length === 0,
          showGrey(late) || `${fromFive.length} looks from 301 s of quiet`);
      else if (late.length) t.knownBug(BUG_331, "the grey line came up to 10 s after five minutes of quiet", false, showGrey(late));
      const mcpTimes = looks.map((l) => l.mcpMs).filter((x) => x !== null).sort((a, b) => a - b);
      t.time("mcp.manage_exports.list", mcpTimes.at(-1), { median: mcpTimes[Math.floor(mcpTimes.length / 2)], calls: mcpTimes.length });
      judgeTimeLeft(t, looks, run.doneAt);
      neverBack(t, looks);
      const log = shimLog();
      writeFileSync(path.join(t.dir, "shim.log"), log.lines.join("\n"));
      // What reached the app's writer while the disk was slow: the relay's count when the trickle began and ended.
      const tricklePassed = heldBytes(log.lines, "trickle");
      t.note(`the app's writer took ${tricklePassed} bytes in the slow stretch (${(tricklePassed / Math.max(1, to - from)).toFixed(0)} B/s): ${log.lines.filter((l) => /mode|exited/.test(l)).map((l) => l.slice(11, 19) + " " + l.slice(29)).join(" / ")}`);
      t.check("bytes kept reaching the app's writer through the slow stretch (a slow disk, not a stopped one)", tricklePassed > 1000, `${tricklePassed} bytes`);
      fileChecks(t, run.out, seconds, 1080, 1920);
    },
  },
  {
    name: "slow-pc-hung-encoder",
    group: "stall",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun("needs a build staged with the slow-PC shim (ARTDADDY_QA_EXPORT_EXE)");
      const run = await slowRun(t, { label: "hung", seconds: 30, at: 30, mode: "suspend", ms: 900_000 });
      t.note(`card, by stage: ${JSON.stringify(stages(run.looks, "card"))}`);
      stopChecks(t, run, "hung");
      const card = await cardState(t.d);
      t.note(`the card afterwards: ${card?.text ?? "no card"}`);
      writeFileSync(path.join(t.dir, "shim.log"), shimLog().lines.join("\n"));
      t.check("no file was left at the destination", !fileState(run.out), run.out);
    },
  },
  {
    name: "slow-pc-disk-takes-nothing",
    group: "stall",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun("needs a build staged with the slow-PC shim (ARTDADDY_QA_EXPORT_EXE)");
      const run = await slowRun(t, { label: "disk takes nothing", seconds: 30, at: 30, mode: "blocked", ms: 900_000 });
      t.note(`card, by stage: ${JSON.stringify(stages(run.looks, "card"))}`);
      stopChecks(t, run, "blocked-disk");
      t.note(`the card afterwards: ${(await cardState(t.d))?.text ?? "no card"}`);
      const log = shimLog();
      writeFileSync(path.join(t.dir, "shim.log"), log.lines.join("\n"));
      t.note(`shim: ${log.lines.filter((l) => /mode|exited/.test(l)).map((l) => l.slice(11, 19) + " " + l.slice(29)).join(" / ")}`);
      t.check("no file was left at the destination", !fileState(run.out), run.out);
    },
  },
  {
    name: "slow-end-time-left",
    group: "stall",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun("needs a build staged with the slow-PC shim (ARTDADDY_QA_EXPORT_EXE)");
      // 8 s of timeline and the 2.033 s end card: 240 + 61 pictures, the card from 80 %. The reviewer's case: 240 pictures
      // in about 80 s, then the end card at one per 4 s. Here the encoder runs 100 ms of every second until the end card
      // (about 4 pictures a second on this PC's pinned encoder), then 25 ms of every 4 s.
      // The switch is made when the page's share reaches `at` %. The encoder delivers its pictures in bursts and, on a
      // quiet PC, runs ahead of its own reports, so a switch at 79 % can land after the end card's costly pictures and
      // leave a slow end of seconds (round 4 of #86: 6 of 8 runs under two minutes). ARTDADDY_QA_SLOW_END_AT moves it
      // earlier: the slow end then begins in the last of the clip, still after a fast start.
      const seconds = 8;
      const at = Number(process.env.ARTDADDY_QA_SLOW_END_AT || 79);
      if (!(at > 0 && at < 100)) throw new Error(`ARTDADDY_QA_SLOW_END_AT must be a share in % between 0 and 100, not ${process.env.ARTDADDY_QA_SLOW_END_AT}`);
      t.note(`the slowdown starts at ${at} %`);
      const run = await slowRun(t, { label: "slow end", seconds, initial: "duty 100 1000", at, mode: "duty 25 4000", ms: 1_200_000, every: 2000 });
      const { looks, end, from } = run;
      t.time("export.slowpc.slow-end.save-to-done", run.doneAt * 1000, { timelineSeconds: seconds });
      t.note(`dialog pace, by stage: ${JSON.stringify(stages(looks, "pace"))}`);
      t.note(`card, by stage: ${JSON.stringify(stages(looks, "card"))}`);
      t.check("the export finished", end.status === "Done", end.all?.slice(0, 300));
      t.check("the slow end lasted over two minutes", from !== null && run.doneAt - from >= 120, `${from} s to ${run.doneAt} s`);
      const slow = looks.filter((l) => from !== null && l.at >= from && l.status !== "Done");
      t.check('"Estimating time" was shown during the slow end', slow.some((l) => /Estimating time/.test(`${l.card ?? ""} ${l.pace}`)), stages(slow, "pace").join(" | "));
      beforeFirstPicture(t, looks);
      const before = looks.filter((l) => from !== null && l.at < from);
      const earlyLonger = before.filter((l) => /taking longer than expected/.test(`${l.card ?? ""} ${l.pace}`));
      t.check('"taking longer than expected" was not said before the slow end', earlyLonger.length === 0, earlyLonger.slice(0, 2).map((l) => `${l.at} s: ${l.pace}`).join("; "));
      const lateLonger = slow.filter((l) => /taking longer than expected/.test(`${l.card ?? ""} ${l.pace}`));
      t.note(`"taking longer than expected" in the slow end: ${lateLonger.length ? `from ${lateLonger[0].at} s (${lateLonger.length} looks)` : "never"}`);
      judgeTimeLeft(t, looks, run.doneAt, { lowFrom: from === null ? null : from + 20 + SHIM_LOOK_SECONDS });
      // How far the card and the dialog trail the assistant when the clock alone withdraws a figure (the row is worked
      // out at the call; the card and the dialog are redrawn on a clock, STATUS_REFRESH_MS).
      const firstAt = (pred) => slow.find(pred)?.at ?? null;
      const rowAt = firstAt((l) => l.row?.time_left === "estimating");
      const cardAt = firstAt((l) => /Estimating time/.test(l.card ?? ""));
      const paceAt = firstAt((l) => /Estimating time/.test(l.pace ?? ""));
      t.note(`"Estimating time" in the slow end, first seen: assistant ${rowAt ?? "-"} s, card ${cardAt ?? "-"} s, dialog ${paceAt ?? "-"} s (slow phase from ${from} s)`);
      neverBack(t, looks);
      writeFileSync(path.join(t.dir, "shim.log"), shimLog().lines.join("\n"));
      fileChecks(t, run.out, seconds, 1080, 1920);
    },
  },
  {
    name: "mcp-export-confirm-notice",
    group: "stall",
    named: true,
    needsMcp: true,
    async run(t) {
      // art-daddy/backlog#320, outside #86: an export asked for over MCP when the app wants to say "this will take a
      // while" first (an MCP export is asked about a slow or long estimate; the Export menu is not). Noted, not judged:
      // what the window shows, how long the MCP call waits and what it answers. The project has the shape of the slow-end
      // export earlier in the run (8 s, vertical), so this PC's own history makes the estimate slow.
      if (shimmed()) slowPc(t, "open");
      await onTheProcessor(t);
      await projectWith(t, "over mcp", [{ file: busyClip(FIXTURES, { seconds: 8, width: 1080, height: 1920 }), at: 0 }]);
      const mcp = await mcpClient();
      const out = path.join(outDir(t), "over-mcp.mp4");
      const t0 = performance.now();
      const call = mcp.call("export", { output_path: out });
      let shown = null;
      while (performance.now() - t0 < 230_000) {
        const n = await t.d.eval(NOTICE).catch(() => null);
        if (n && !shown) {
          shown = { at: Math.round(performance.now() - t0), text: n };
          t.note(`the window showed a question ${shown.at} ms after the MCP call: ${n}`);
          await t.shot("question-in-window");
        }
        const settled = await Promise.race([call.then(() => true), sleep(1000).then(() => false)]);
        if (settled) break;
      }
      const reply = await Promise.race([call, sleep(1000).then(() => ({ pending: true }))]);
      const waited = Math.round(performance.now() - t0);
      t.time("mcp.export.reply", waited, { question: !!shown });
      t.note(`the MCP export call answered after ${waited} ms: ${JSON.stringify(reply).slice(0, 600)}`);
      const still = await t.d.eval(NOTICE).catch(() => null);
      t.note(`after the call: the question is ${still ? "still shown" : "gone"}`);
      const list = await mcp.call("manage_exports", { action: "list" });
      const row = (list?.exports ?? []).find((e) => String(e.filename ?? "").endsWith("over-mcp.mp4")) ?? null;
      t.note(`its row: ${JSON.stringify(row)}`);
      if (row && ["running", "queued"].includes(row.state)) {
        const c = await mcp.call("manage_exports", { action: "cancel", job_id: row.job_id });
        t.note(`cancelled it to clean up: ${JSON.stringify(c)}`);
        await encoderGone(30_000);
      }
      t.check("observed (outside this change, art-daddy/backlog#320)", true, shown ? "a question was shown in the window" : "no question was shown");
    },
  },
  {
    name: "person-cancel-is-recorded",
    group: "cancel-record",
    named: true,
    needsMcp: true,
    async run(t) {
      const seconds = 30;
      const started = await startExport(t, "person cancels", t.fixtures.busy(seconds));
      await t.d.waitFor(`(() => { const s = document.querySelector('[aria-label="export video"] [data-testid=export-status]')?.innerText ?? '';
        const m = /(\\d+)%/.exec(s); return m && Number(m[1]) >= 15; })()`, 300_000, 200);
      await pressInDialog(t.d, "Hide");
      await sleep(600);
      const reports = await watchReports(t.d);
      const c0 = performance.now();
      await t.d.click(`button[aria-label="cancel ${started.name}"]`);
      const gone = await encoderGone(30_000);
      const toGone = gone === null ? null : performance.now() - c0;
      if (toGone !== null) t.time("export.cancel.card-to-encoder-stopped", toGone);
      t.check("the encode stopped within 10 s of the card's Cancel", toGone !== null && toGone < 10_000, toGone === null ? "still running after 30 s" : `${Math.round(toGone)} ms`);
      await sleep(3000);
      await reports.stop();
      const mcp = await mcpClient();
      const { row } = await rowOf(mcp, started.name);
      t.check("the assistant's row says cancelled", row?.state === "cancelled", JSON.stringify(row));
      writeFileSync(path.join(t.dir, "reports.json"), JSON.stringify(reports.seen, null, 1));
      const events = reports.seen.flatMap((s) => {
        try {
          return JSON.parse(s).trace ?? [];
        } catch {
          return [];
        }
      });
      const cancelled = events.filter((e) => e?.e === "cancelled").map((e) => e.v);
      t.note(`the report the app built: ${reports.seen.length} report(s); its trace's cancel: ${cancelled.join(", ") || "none"}; outcome: ${events.filter((e) => e?.e === "outcome").map((e) => e.v).join(", ")}`);
      t.check("the export's report says the person cancelled it on the card (cancelled:person_card)", cancelled.includes("person_card"), cancelled.join(", ") || "no cancel in the trace");
      t.check("and nothing was left at the destination", !fileState(started.out), started.out);
    },
  },
  {
    name: "normal-export-fingerprint",
    group: "normal",
    named: true,
    async run(t) {
      const seconds = 20;
      // On the processor, as every fingerprint so far (839bbeb6… on staging and #86): it was inherited from the slow runs
      // before it on the same app identity, so a fresh identity could have exported on the graphics chip instead.
      await onTheProcessor(t);
      const before = await t.machine();
      const started = await startExport(t, "normal", t.fixtures.busy(seconds));
      const looks = [];
      const end = await waitForEnd(t.d, {
        ms: 900_000,
        every: 250,
        onSample: (s) => looks.push({ at: (performance.now() - started.savedAt) / 1000, status: s.status ?? "", pace: s.pace ?? "" }),
      });
      const ms = performance.now() - started.savedAt;
      const after = await t.machine();
      t.check("the export finished", end.status === "Done", end.all?.slice(0, 200));
      t.time("export.normal.save-to-done", ms, { timelineSeconds: seconds, before, after });
      const words = { status: stages(looks, "status"), pace: stages(looks, "pace").map((p) => p.replace(/#×/g, "N×")) };
      t.note(`the dialog said, by stage: ${JSON.stringify(words)}`);
      t.check("nothing was said of a stall", !looks.some((l) => STALL_WORDS.test(`${l.status} ${l.pace}`) || /Still working · no new picture/.test(l.status)), "");
      fileChecks(t, started.out, seconds, 1920, 1080);
      const frames = spawnSync(ffmpeg(), ["-v", "error", "-i", started.out, "-map", "0", "-f", "framemd5", "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      const framesText = frames.stdout.split(/\r?\n/).filter((l) => l && !l.startsWith("#")).join("\n");
      const print = {
        page: PAGE_ROOT,
        exe: STAGED_EXE,
        build: STAGED_EXE ? JSON.parse(readFileSync(path.join(path.dirname(STAGED_EXE), "build.json"), "utf8")) : null,
        at: new Date().toISOString(),
        ms: Math.round(ms),
        before,
        after,
        notice: started.notice,
        sha256: await sha256(started.out),
        bytes: statSync(started.out).size,
        framesMd5: createHash("sha256").update(framesText).digest("hex"),
        frames: framesText.split("\n").length,
        words,
      };
      writeFileSync(path.join(t.dir, "fingerprint.json"), JSON.stringify(print, null, 2));
      if (process.env.ARTDADDY_QA_FINGERPRINTS) {
        mkdirSync(process.env.ARTDADDY_QA_FINGERPRINTS, { recursive: true });
        writeFileSync(path.join(process.env.ARTDADDY_QA_FINGERPRINTS, `${path.basename(path.dirname(STAGED_EXE ?? PAGE_ROOT))}-${Date.now()}.json`), JSON.stringify(print, null, 2));
      }
      t.note(`fingerprint: ${print.sha256.slice(0, 16)} frames ${print.framesMd5.slice(0, 16)} (${print.frames} frame lines), ${Math.round(ms)} ms`);
    },
  },
];
