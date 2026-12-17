// A streamed export that fails names the failure that came first (art-daddy/backlog#591, art-daddy/artdaddy#188), in the REAL app.
//
// The streamed engine runs several processes at once: producers that draw the parts, one that carries the music through the whole
// export, and the final encoder that writes the file. When one of them fails, the app stops the others, and those stops fail too
// ("streaming pipe cancelled", "The pipe has been ended"). What the person is told, what the assistant reads, whether the graphics
// chip is blamed (and set aside for a day) and what the export report files must come from the failure that came first, never from
// what the app's own stop did to the others. Each scenario makes one thing fail first, the way it happens on a person's PC, and judges
// what the person gets: the dialog (its sentence and Show details), the card above the chat, the chip row, what `manage_exports` says
// to an assistant, the export report the app keeps for sending, and the PC (no process or partial file left):
//
//   - fc-normal:         nothing fails. The file is whole, and byte for byte the file another build of the app made of the same project
//                        when ARTDADDY_QA_FC_REFERENCE names that run's first-cause.json (a normal export is unchanged). A long export on
//                        a PC of two processors can end by itself part-way (the field's failure of art-daddy/backlog#591): the scenario
//                        then fails, and says whether the app named what came first or a knock-on of its own stop.
//   - fc-kill-producer:  a producer ends while the music is carried (Task Manager's End task, or a crash). The app names that producer.
//   - fc-kill-final:     the final encoder ends first. The app names the final encoder. On the processor (x264) the export fails. On a
//                        graphics chip, an encoder that ends is something the chip can cause: the app may set the chip aside and start
//                        the same export again on the processor, and then the first attempt's report names the final encoder and the
//                        restart delivers the file.
//   - fc-source-gone:    a clip's file is moved away while the export runs (a drive unplugged, a folder tidied). The app says some clips
//                        could not be read, names the part whose file was missing, and does not blame the chip; once the file is back,
//                        Try again delivers on the same encoder (on a PC too slow to export it again within 4 minutes, Try again is
//                        followed until it reads the file that was missing).
//   - fc-cancel:         Cancel part-way. The dialog says Cancelled and the report files a cancel, not a knock-on of it.
//   - fc-quit:           File > Exit part-way, OK, then the app started again: nothing half-made is left, and the report says how it ended.
//   The group first-cause-small-pc (a PC of 16 GiB or less: the QA machine; on a bigger PC the line below is reached only by taking
//   tens of GiB from everything else running, so it is not run there). Since art-daddy/artdaddy#217 the app never stops, pauses or
//   refuses an export because the PC is low on memory; other programs take the PC's free memory under the line its old floor kept
//   (budget.rs `pc_floor`, memorySqueeze.mjs `pcFloor`), and only a real out-of-memory failure stops it:
//   - fc-memory-held:    under the line before Export is pressed and for the whole export: no "Not enough free memory" question, no
//                        stop; the file is whole (slower is fine: the wall time is kept).
//   - fc-memory-dip:     under the line for a minute part-way, then given back: no stop, no question, no restart; the file is whole.
//   - fc-memory-oom:     the final encoder ends with Windows' out-of-memory code (0xC0000017, what a failed allocation ends it with)
//                        after the first quarter: the dialog says the PC ran short of memory and the report files memory_limit.
//   - fc-memory-cancel, fc-memory-quit: fc-cancel and fc-quit with the PC held under the line from before Export is pressed.
//   node --experimental-websocket e2e/desktop/export/run.mjs fc-memory   (every one of them, in this order: oom, cancel, quit, held, dip)
//   - fc-disk-full:      (group first-cause-disk, only with ARTDADDY_QA_FC_SMALL_DRIVE naming a folder on a spare drive: a USB stick,
//                        a small partition) the drive the export writes to fills up part-way. The app says a drive ran out of space,
//                        offers Save somewhere else and files storage_full. The lane fills that drive with a file of its own and
//                        removes it after; never the system drive or the lane's own.
//
// The project: a 4K canvas of 80 s in four cuts from two linked files (one per part: the streamed engine draws at most 60 s a part, so
// this export is streamed on the processor and on the graphics chip alike, in two parts of 40 s) and 80 s of music on its own track.
// Each failure comes after the first quarter of the export, where the app starts no export again by itself; on a PC too slow to reach
// it in 90 s (the QA machine's two processors draw 4K on the processor), it comes after 90 s, while the first part is drawn.
//
// The export report: the app writes each report into its outbox (src/api/exportOutbox.ts) before it sends it, under the account that
// ran the export. The lane's app has no account (the stand-in server answers no sign-in) and would keep nothing, so the lane names
// the outbox's last-seen account first (a test name, never a person's), and reads the report the app keeps there. Nothing is sent:
// with no session the app sends no report.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs first-cause
//
// Each scenario writes what it saw to <run>/<scenario>/first-cause.json. Run it on two builds (slowpc/stage.mjs stages each) to
// compare them: this change against the build before it.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PAGE_ROOT } from "../app.mjs";
import {
  canvas,
  cardState,
  dialogState,
  nativeDialog,
  openExportDialog,
  openMenu,
  pressInDialog,
  startExport,
} from "../journey.mjs";
import { busyClip, ffmpeg, partialsIn } from "../media.mjs";
import { foreignEncoders, pcFloor } from "../memorySqueeze.mjs";
import { outDir } from "./01-dialog.mjs";
import {
  addClips,
  appEncoders,
  chipKnown,
  encoderOf,
  encodersGone,
  importLinked,
  judged,
  killPid,
  mcp,
  savedClips,
} from "./14-streamed-read.mjs";

const SECONDS = 80;
const FPS = 30;
const OUTBOX_KEY = "artdaddy.exportReports.v1";
/** The account the lane names in the outbox: a test name, so a report the lane's app keeps is never anyone's. */
const LANE_ACCOUNT = "qa-first-cause-lane";
/** How the app process starts its own account of a failed native render (src-tauri/src/jobs/stream.rs). */
const ACCOUNT = /native (?:streaming )?render failed: /;
/** What the app's own stop does to the other processes: never the failure to name when something else came first. */
const KNOCK_ON =
  /continuous audio producer failed: streaming pipe cancelled|streaming pipe cancelled|The pipe has been ended|worker stopped by the app/;

/** The sentences the app says (src/timeline/exportWords.ts, PLAIN), as a person reads them. */
const SAYS = {
  source:
    "Some clips couldn't be read. They may have been moved or renamed, or are on a drive that is disconnected.",
  failed: "Something went wrong while exporting. Your project was not changed.",
  memory: "Your PC ran short of memory. Close other programs and try again.",
  storageFull: "A drive ran out of space. Free up some space and try again.",
};
const CHIP_SET_ASIDE = "set aside for a day";
/** The title of the question the app asked before #217 when the PC's free memory looked short of an export's need. */
const MEMORY_QUESTION = "Not enough free memory";
/** The graphics chips' encoders (the app's CHIP_MAKERS): a final encoder of these that ends may be taken for the chip's failure. */
const CHIP_ENCODER = /^h264_(?:amf|nvenc|qsv)\b/;
/** Reported today when a clip's file goes missing part-way, on Windows: the reason and the person's words do not say that a clip could
 *  not be read. The app's account says "producer 2 could not start: The system cannot find the file specified. (os error 2)", and
 *  neither that nor the line the page adds after it ("media offline: clip ... is not on disk") is what exportReason.ts reads as a
 *  missing source. Seen with art-daddy/artdaddy#188 (2a48c374, 14 Dec) and without it (client staging 089060f9 on the QA machine,
 *  15 Dec: the same words and reason while the file was missing, and Show details naming it), so it is older than that change. */
const SOURCE_GONE_BUG =
  "Exports: a clip whose file goes missing during an export is reported as 'Something went wrong', not as clips that couldn't be read";
const MiB = 2 ** 20;
const GiB = 2 ** 30;

/** When a scenario makes its failure: after the first quarter (where the app starts no export again by itself), or, on a PC too slow
 *  to get there in 90 s, after 90 s, while the first part is drawn; `need` names the processes that must be running then. The music's
 *  own process can be missed by the lane's look at the processes (a busy PC of two processors answers it slowly, and the QA machine's
 *  first normal export of 15 Dec never saw it): after 150 s the scenario acts without it, and what it did says whether it ran. */
function partWay(need) {
  return ({ percent, procs, elapsedMs }) =>
    need.every(
      (role) => procs.some((x) => x.role === role) || (role === "sound" && elapsedMs >= 150_000),
    ) &&
    (percent >= 30 || (elapsedMs >= 90_000 && percent >= 1 && percent < 45));
}

/** What one run of the scenarios shares: the project (built once), and what the normal export made. */
const shared = { project: null, media: null, normal: null, chip: null };

function keep(t, name, value) {
  const file = path.join(t.dir, "first-cause.json");
  let all = {};
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* first */
  }
  all[name] = value;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

function fixtureDir(t) {
  return path.join(path.dirname(t.dir), "..", "fixtures");
}

/** The commit the app under test was built from (the page and the shell come from the same one: run.mjs checks it). */
function build() {
  return spawnSync("git", ["-C", PAGE_ROOT, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
}

function tone(dir, seconds) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `music_${seconds}s.m4a`);
  if (existsSync(file)) return file;
  const r = spawnSync(
    ffmpeg(),
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=392:sample_rate=48000:duration=${seconds}`,
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      file,
    ],
    { windowsHide: true },
  );
  if (r.status !== 0) throw new Error(`the music did not encode: ${String(r.stderr).slice(-300)}`);
  return file;
}

/** The project every scenario exports: a 4K canvas of 80 s, two cuts from `first part.mp4` (the first part) and two from
 *  `second part.mp4` (the second), both LINKED where they are (so moving one away is a missing source), and 80 s of music. */
async function project(t) {
  if (shared.project) return shared.project;
  const p = await t.project("first cause");
  const client = await mcp(t);
  const settings = await client.call("set_project_settings", { size: "3840x2160", fps: FPS });
  if (settings?.ok === false)
    throw new Error(`set_project_settings: ${JSON.stringify(settings).slice(0, 300)}`);
  const media = path.join(t.dir, "..", "first-cause-media");
  mkdirSync(media, { recursive: true });
  const clip = busyClip(fixtureDir(t), { seconds: 30, width: 3840, height: 2160 });
  const first = path.join(media, "first part.mp4");
  const second = path.join(media, "second part.mp4");
  copyFileSync(clip, first);
  // The second file is the same pictures in other bytes (a stream copy with its own title): the library keeps byte-identical files
  // as ONE source (import_media de-duplicates them), and the second part must read a file of its own.
  if (!existsSync(second)) {
    const r = spawnSync(
      ffmpeg(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        clip,
        "-map",
        "0",
        "-c",
        "copy",
        "-metadata",
        "title=second part",
        second,
      ],
      { windowsHide: true },
    );
    if (r.status !== 0)
      throw new Error(`the second part's file was not made: ${String(r.stderr).slice(-300)}`);
  }
  const a = await importLinked(client, first);
  const b = await importLinked(client, second);
  t.check("the two parts' files are two sources in the library", a !== b, `${a} and ${b}`);
  const music = await importLinked(client, tone(fixtureDir(t), SECONDS));
  await addClips(client, [
    { media_ref: a, timeline_in: 0, source_span: [0, 20], with_audio: false },
    { media_ref: a, timeline_in: 20 * FPS, source_span: [5, 25], with_audio: false },
    { media_ref: b, timeline_in: 40 * FPS, source_span: [0, 20], with_audio: false },
    { media_ref: b, timeline_in: 60 * FPS, source_span: [5, 25], with_audio: false },
  ]);
  await addClips(client, [{ media_ref: music, timeline_in: 0, source_span: [0, SECONDS] }]);
  const saved = await savedClips(p, 5);
  const shown = await canvas(t.d);
  t.check(
    "the project is a 4K canvas of 80 s in four cuts from two files, with music",
    shown.width === 3840 &&
      shown.height === 2160 &&
      shown.frames === SECONDS * FPS &&
      saved.length === 5,
    JSON.stringify({ ...shown, clips: saved.length }),
  );
  const library =
    JSON.parse(readFileSync(path.join(p.dir, "internals", "library.json"), "utf8")).clips ?? [];
  const linked = library.find((c) => c.id === b || c.media_ref === b);
  t.check(
    "the second part's file is linked where it is, not copied",
    !!linked && path.resolve(String(linked.path)) === path.resolve(second),
    JSON.stringify(linked ?? null).slice(0, 300),
  );
  shared.project = { p, client };
  shared.media = { first, second };
  return shared.project;
}

/** Name the outbox's last-seen account (see the header), so the app keeps the reports of this run's exports. */
function nameOutboxAccount(d) {
  return d.eval(`(() => { const k = ${JSON.stringify(OUTBOX_KEY)}; let s = null; try { s = JSON.parse(localStorage.getItem(k) ?? 'null'); } catch {}
    if (!s || s.v !== 1 || !Array.isArray(s.reports)) s = { v: 1, lastUser: '', lastUserAt: 0, reports: [] };
    s.lastUser = ${JSON.stringify(LANE_ACCOUNT)}; s.lastUserAt = Date.now(); localStorage.setItem(k, JSON.stringify(s)); return s.reports.length; })()`);
}

/** Every report the app keeps for exports of `projectId` that ended at or after `sinceS` (epoch seconds), oldest first, waiting up
 *  to `ms` for the first: an export the app started again by itself files one report for each attempt. */
async function reportsOf(t, projectId, sinceS, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await t.d
      .eval(
        `(() => { try { const s = JSON.parse(localStorage.getItem(${JSON.stringify(OUTBOX_KEY)}) ?? 'null');
        return (s?.reports ?? []).filter((r) => r.at >= ${sinceS} && r.body?.project_id === ${JSON.stringify(projectId)}); }
        catch (e) { return [{ unreadable: String(e) }]; } })()`,
      )
      .catch(() => null);
    if (found?.length || Date.now() > end) return found ?? [];
    await t.sleep(500);
  }
}

/** The report the app keeps for the last export of `projectId` that ended at or after `sinceS`, waiting up to `ms`. */
async function reportOf(t, projectId, sinceS, ms = 15_000) {
  return (await reportsOf(t, projectId, sinceS, ms)).at(-1) ?? null;
}

/** The chip the app sets aside after a failure only a chip can explain (src/timeline/chipTest.ts `markChipSuspect`), as it keeps it. */
function chipSetAside(d) {
  return d.eval(`(() => { try { const m = JSON.parse(localStorage.getItem('artdaddy.chipTest.v1') ?? 'null');
    return Object.entries(m?.suspect ?? {}).filter(([, until]) => until > Date.now()).map(([key]) => key); } catch (e) { return [String(e)]; } })()`);
}

/** What the Export dialog's Graphics chip row says (behind Advanced settings); `lift` presses its "Try it again now", a person's way to
 *  take back a chip set aside, so the next scenario runs on the chip again. */
async function chipRow(t, { lift = false } = {}) {
  await openExportDialog(t.d);
  await t.sleep(1200);
  const open = await t.d.eval(
    `document.querySelector('[aria-controls="export-advanced"]')?.getAttribute('aria-expanded') === 'true'`,
  );
  if (!open) await pressInDialog(t.d, "Advanced settings");
  await t.sleep(800);
  const said = await t.d.eval(
    `document.getElementById('export-advanced')?.innerText?.replace(/\\s+/g, ' ').trim() ?? null`,
  );
  let lifted = false;
  if (lift && (said ?? "").includes(CHIP_SET_ASIDE)) {
    await t.d.clickText("Try it again now", { sel: "#export-advanced button, #export-advanced a" });
    lifted = true;
    await t.sleep(1500);
  }
  await t.d.key("Escape");
  await t.sleep(600);
  return { said, lifted };
}

/** The last account the app process gave of the failure, from a text (Show details, or a report's error). */
function accountIn(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .filter((l) => ACCOUNT.test(l));
  const line = lines.at(-1) ?? "";
  const at = line.search(ACCOUNT);
  return at < 0 ? null : line.slice(at);
}

/** One export of the shared project to `file`, through the Export dialog, watched to its end. `act(state)` is called once, when
 *  `when(state)` first holds (state: the dialog's percent and the app's export processes by role); it does what the scenario makes
 *  happen and returns what it did. A final encoder that starts after that is the app starting the export again by itself: it is
 *  recorded and, when `stopRestart` says so (true, or a function of the restart and what was done), cancelled at once (what it would
 *  deliver is not what the scenario looks at). The PC's free memory is read every second, so an export that ends by itself can be
 *  told from one the PC ran short for. */
async function watchedExport(
  t,
  file,
  { when, act, endMs = 900_000, quit = false, stopRestart = true } = {},
) {
  const { p } = shared.project;
  await nameOutboxAccount(t.d);
  const sinceS = Math.floor(Date.now() / 1000) - 1;
  await openExportDialog(t.d);
  await t.sleep(1500);
  // What the PC has free as the export starts: the app keeps its floor from it (budget.rs `pc_floor`).
  const freeAtStart = os.freemem();
  const { savedAt } = await startExport(t.d, t.pid, file, { overwrite: existsSync(file) });
  const seen = { finals: new Map(), producers: new Set(), sound: null, final: null };
  const pcFree = {
    atStartMiB: Math.round(freeAtStart / MiB),
    minMiB: Math.round(freeAtStart / MiB),
    minAtMs: 0,
    atEndMiB: null,
  };
  let acted = null;
  let asked = null;
  let restart = null;
  let last = null;
  let lookedAt = 0;
  let lastPercent = -1;
  let lastStatus = null;
  const deadline = Date.now() + endMs;
  for (;;) {
    if (quit && acted && !t.app.running()) break;
    const s = await dialogState(t.d).catch(() => null);
    if (s) last = s;
    const percent = Number(/(\d+)%/.exec(s?.status ?? "")?.[1] ?? -1);
    if (percent >= 0) {
      lastPercent = percent;
      lastStatus = s.status;
    }
    if (performance.now() - lookedAt > 1000) {
      lookedAt = performance.now();
      const freeMiB = Math.round(os.freemem() / MiB);
      if (freeMiB < pcFree.minMiB) {
        pcFree.minMiB = freeMiB;
        pcFree.minAtMs = Math.round(performance.now() - savedAt);
      }
      const procs = appEncoders(t.pid);
      // The question the app asked before #217 when the PC's free memory looked short (src/timeline/exportQuestions.ts): answered
      // Cancel and the export given up, so a build that still asks reads as asked, not as an export that never ended.
      const memoryQuestion = await t.d
        .eval(`document.querySelector('[aria-label="${MEMORY_QUESTION}"]')?.innerText?.replace(/\\s+/g, ' ').trim() ?? null`)
        .catch(() => null);
      if (memoryQuestion) {
        asked = memoryQuestion;
        t.note(`the app asked: ${memoryQuestion.slice(0, 300)}`);
        await t.shot("asked-memory").catch(() => {});
        await t.d.clickText("Cancel", { sel: `[aria-label="${MEMORY_QUESTION}"] button` }).catch(() => {});
        break;
      }
      for (const pr of procs) {
        if (pr.role === "final" && !seen.finals.has(pr.pid)) {
          seen.finals.set(pr.pid, {
            pid: pr.pid,
            encoder: encoderOf(pr.cmd),
            at: Math.round(performance.now() - savedAt),
          });
          if (acted && !restart) {
            restart = {
              encoder: encoderOf(pr.cmd),
              msAfterAct: Math.round(performance.now() - acted.at),
              status: s?.status ?? null,
            };
            t.note(`the app started the export again by itself, on ${restart.encoder}`);
            const stop =
              typeof stopRestart === "function" ? stopRestart(restart, acted) : stopRestart;
            if (stop && !quit) {
              await pressInDialog(t.d, "Cancel render").catch(() => {});
              restart.cancelled = true;
            }
          }
        }
        if (pr.role === "final") seen.final ??= String(pr.cmd);
        if (pr.role === "producer") seen.producers.add(pr.pid);
        if (pr.role === "sound") seen.sound ??= String(pr.cmd);
      }
      if (
        !acted &&
        act &&
        when?.({ percent, procs, status: s?.status ?? "", elapsedMs: performance.now() - savedAt })
      ) {
        acted = {
          at: performance.now(),
          percent,
          musicRunning: procs.some((x) => x.role === "sound"),
          ...(await act({ percent, procs, status: s?.status ?? "", freeAtStart })),
        };
        t.note(`at ${percent}%: ${JSON.stringify({ ...acted, at: undefined }).slice(0, 400)}`);
      }
    }
    if (s?.open && ["Done", "Failed", "Cancelled"].includes(s.status)) break;
    if (Date.now() > deadline)
      throw new Error(
        `the export did not end within ${endMs} ms (last: ${JSON.stringify(last).slice(0, 300)})`,
      );
    await t.sleep(250);
  }
  const endedAt = performance.now();
  pcFree.atEndMiB = Math.round(os.freemem() / MiB);
  const restarted = quit
    ? null
    : await t.d
        .eval(
          `document.querySelector('[aria-label="export video"] [data-testid=export-dialog-restarted]')?.innerText?.trim() ?? null`,
        )
        .catch(() => null);
  if (!quit)
    await t.shot(`end-${path.basename(file, ".mp4").replace(/\W+/g, "-")}`).catch(() => {});
  return {
    file,
    status: last?.status ?? null,
    saved: last?.saved ?? null,
    error: last?.error ?? null,
    asked,
    details: last?.details ?? null,
    queue: last?.queue ?? [],
    restarted:
      restarted ||
      (restart
        ? `started again on ${restart.encoder}${restart.cancelled ? " (cancelled by the lane)" : ""}`
        : null),
    restart,
    account: accountIn(last?.details),
    finals: [...seen.finals.values()],
    producers: seen.producers.size,
    sound: !!seen.sound,
    finalEncoder: encoderOf(seen.final),
    acted: acted ? { ...acted, at: undefined, msBeforeEnd: Math.round(endedAt - acted.at) } : null,
    saveToEndMs: Math.round(endedAt - savedAt),
    lastPercent,
    lastStatus,
    pcFree,
    project: p.id,
    sinceS,
    build: build(),
  };
}

/** What the person and an assistant are told after an export ends, and what the app keeps of it: the card above the chat (the
 *  dialog put away first, as a person does), the export list over MCP, the report in the outbox (the last attempt's, and every
 *  attempt's in `reports`), the chip. */
async function afterwards(t, run) {
  const { client } = shared.project;
  await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
  await t.sleep(800);
  const card = await cardState(t.d).catch(() => null);
  const listed = await client
    .call("manage_exports", { action: "list" })
    .catch((e) => ({ threw: String(e?.message ?? e) }));
  const name = path.basename(run.file);
  const row =
    (listed?.exports ?? [])
      .filter((x) => x.filename === name || String(x.filename ?? "").endsWith(name))
      .at(-1) ?? null;
  const reports = (await reportsOf(t, run.project, run.sinceS)).map((r) => r?.body ?? r);
  const chip = await chipSetAside(t.d);
  return { card, assistant: row, report: reports.at(-1) ?? null, reports, chipSetAside: chip };
}

function judgeNoKnockOn(t, label, text) {
  t.check(
    `${label} is not a knock-on of the app's own stop`,
    !!text && !KNOCK_ON.test(text),
    String(text ?? "none").slice(0, 300),
  );
}

/** After a scenario: nothing of the export is left running or half-made, the dialog is put away and a chip set aside is taken back. */
async function tidy(t, run, after) {
  const gone = await encodersGone(t.pid, 30_000);
  t.check(
    "no export process of the app is left within 30 s of the end",
    gone !== null,
    gone === null
      ? JSON.stringify(appEncoders(t.pid).map((x) => ({ pid: x.pid, role: x.role })))
      : `${Math.round(gone)} ms after`,
  );
  t.check(
    "no partial file is left beside the destination",
    partialsIn(path.dirname(run.file)).length === 0,
    partialsIn(path.dirname(run.file)).join(", "),
  );
  await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
  await t.sleep(500);
  if (after?.chipSetAside?.length) {
    const row = await chipRow(t, { lift: true });
    t.note(`the chip row said: ${row.said}; taken back: ${row.lifted}`);
    shared.chip = await chipKnown(t, "uhd");
  }
}

function failedLikeThis(t, how, run, after, { withinMs = 60_000 } = {}) {
  if (withinMs === null)
    t.note(
      `${how}: the export ended ${run.acted ? `${Math.round(run.acted.msBeforeEnd / 1000)} s after it` : "with nothing done by the lane"}`,
    );
  else
    t.check(
      `${how}: the export ended within ${Math.round(withinMs / 1000)} s of it`,
      !!run.acted && run.acted.msBeforeEnd < withinMs,
      run.acted ? `${run.acted.msBeforeEnd} ms` : "nothing happened",
    );
  t.check(
    `${how}: the dialog says Failed, and names no saved file`,
    run.status === "Failed" && !run.saved,
    `${run.status}; restarted: ${run.restarted ?? "no"}`,
  );
  t.check(
    `${how}: the reason is a sentence, with the app's own account one click away (Show details)`,
    (run.error ?? "").length > 0 && !!run.account,
    `${run.error ?? ""} | ${run.account ?? "no account in the details"}`,
  );
  t.check(
    `${how}: the card above the chat offers Try again`,
    !!after.card?.tryAgain?.includes(`try again ${path.basename(run.file)}`),
    after.card?.text ?? "no card",
  );
  t.check(
    `${how}: an assistant asking manage_exports is told it failed, in the same plain words`,
    after.assistant?.state === "failed" &&
      !!run.error &&
      String(after.assistant?.failure ?? "").includes(run.error),
    JSON.stringify(after.assistant ?? null).slice(0, 300),
  );
  t.check(
    `${how}: the app keeps a report of the failed export`,
    after.report?.status === "failed",
    JSON.stringify(after.report ?? null).slice(0, 300),
  );
}

/** The PC's free memory under the line the app's old floor kept (budget.rs `pc_floor` before art-daddy/artdaddy#217), less 128 MiB,
 *  on a PC of 16 GiB or less with no other ArtDaddy export running; null (and the scenario not run) otherwise. */
async function smallPc(t) {
  const total = os.totalmem();
  if (total > 16 * GiB) {
    t.notRun(
      `this PC has ${(total / GiB).toFixed(1)} GiB: the old floor is reached only by taking most of that from everything else running; run it on a PC of 16 GiB or less (the QA machine)`,
    );
    return null;
  }
  const others = foreignEncoders(t.pid);
  if (others.length) {
    t.notRun(`another export runs on this PC (${others.map((x) => x.pid).join(", ")}): the squeeze would take its memory too`);
    return null;
  }
  await project(t);
  const free = os.freemem();
  const floor = pcFloor(total, Math.floor(free * 0.9));
  const below = Math.max(floor - 128 * MiB, 256 * MiB);
  return { below, mib: { freeMiB: Math.round(free / MiB), oldFloorMiB: Math.round(floor / MiB), belowMiB: Math.round(below / MiB) } };
}

/** `body(squeezed)` with the PC's free memory taken under the old line before it starts and held there until it ends (or the app ends). */
async function underTheOldLine(t, body) {
  const line = await smallPc(t);
  if (!line) return;
  const squeezed = holdUnder({ targetPid: t.pid, below: line.below, maxMs: 5_400_000 });
  try {
    const at = await Promise.race([squeezed.under, t.sleep(180_000).then(() => null)]);
    t.check(
      "before Export is pressed, the PC's free memory is under the line the app's old floor kept",
      at !== null,
      JSON.stringify({ ...line.mib, afterMs: at }),
    );
    if (at !== null) await body(squeezed);
  } finally {
    squeezed.stop();
    const held = await squeezed.done;
    t.note(`the squeeze (${JSON.stringify(line.mib)}): ${JSON.stringify(held.end ?? held)}`);
  }
}

const byName = (name) => scenarios.find((s) => s.name === name);

/** What an export that must run to the end despite the PC's memory delivers: no question, Done, a whole file, a report of a finished
 *  export. */
async function wholeExport(t, run, label) {
  t.check(`no "${MEMORY_QUESTION}" question was asked`, !run.asked, run.asked ?? "");
  t.check(
    "the export finished and names the file",
    run.status === "Done" && run.saved === `Saved to ${run.file}`,
    `${run.status}; ${run.saved ?? run.error ?? ""}; ${run.account ?? ""}`,
  );
  const after = await afterwards(t, run);
  const got =
    run.status === "Done" && existsSync(run.file)
      ? await judged(t, run.file, { width: 3840, height: 2160, seconds: SECONDS })
      : null;
  t.check(
    "the report files a finished export: status done, reason none",
    after.report?.status === "done" && after.report?.reason_code === "none",
    JSON.stringify(after.report ?? null).slice(0, 300),
  );
  keep(t, label, { ...run, file: got, after });
  await tidy(t, run, after);
}

/** Windows' STATUS_NO_MEMORY: what a process whose memory allocation fails ends with. */
const OUT_OF_MEMORY = 0xc0000017;

/** End process `pid` with exit code `code` (TerminateProcess), as a failed allocation ends it. */
function endWithCode(pid, code) {
  const script =
    `$k = Add-Type -PassThru -Name K -Namespace QaFirstCause -MemberDefinition '[DllImport("kernel32.dll")] public static extern System.IntPtr OpenProcess(uint access, bool inherit, int pid); [DllImport("kernel32.dll")] public static extern bool TerminateProcess(System.IntPtr h, uint code);'; ` +
    `$h = $k::OpenProcess(1, $false, ${Number(pid)}); if ($h -eq [System.IntPtr]::Zero) { 'NOT OPENED' } elseif ($k::TerminateProcess($h, [uint32]${Number(code)})) { 'ENDED' } else { 'NOT ENDED' }`;
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8", windowsHide: true },
  );
  return (r.stdout ?? "").trim().split(/\r?\n/).pop() === "ENDED";
}

export const scenarios = [
  {
    name: "fc-normal",
    group: "first-cause",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      shared.chip = await chipKnown(t, "uhd");
      t.note(`chip test for uhd: ${JSON.stringify(shared.chip)}`);
      const file = path.join(outDir(t), "first cause.mp4");
      // A whole 4K export: about 2 minutes on the lab PC, over half an hour on the QA machine's two processors.
      const run = await watchedExport(t, file, { endMs: 3_600_000 });
      t.time("export.first-cause.normal.save-to-done", run.saveToEndMs, {
        timelineSeconds: SECONDS,
        encoder: run.finalEncoder,
      });
      t.check(
        "the export finished and names the file",
        run.status === "Done" && run.saved === `Saved to ${file}`,
        run.saved ?? run.status,
      );
      if (run.status === "Failed") {
        // A long export on a PC of two processors can end by itself part-way (art-daddy/backlog#591, the field's failure). Then
        // the app must name what came first, never a knock-on of its own stop.
        t.note(
          `the export ended by itself after ${Math.round(run.saveToEndMs / 1000)} s: ${run.account ?? run.error ?? "no account"}; the PC's free memory: ${JSON.stringify(run.pcFree)}`,
        );
        judgeNoKnockOn(t, "the account of the export that ended by itself", run.account);
      }
      t.check(
        "it ran on the streamed engine: producers, the music on its own, and a final",
        !!run.finalEncoder && run.producers >= 2 && run.sound,
        JSON.stringify({ producers: run.producers, sound: run.sound, encoder: run.finalEncoder }),
      );
      const after = await afterwards(t, run);
      const got = existsSync(file)
        ? await judged(t, file, { width: 3840, height: 2160, seconds: SECONDS })
        : null;
      t.check("the file has the music", !!got?.audio, JSON.stringify(got?.audio ?? null));
      t.check(
        "the report files a finished export: status done, reason none, the streamed engine",
        after.report?.status === "done" &&
          after.report?.reason_code === "none" &&
          after.report?.engine === "streamed",
        JSON.stringify(after.report ?? null).slice(0, 300),
      );
      t.check(
        "no chip is set aside",
        after.chipSetAside.length === 0,
        after.chipSetAside.join(", "),
      );
      const reference = process.env.ARTDADDY_QA_FC_REFERENCE;
      if (reference && existsSync(reference) && got) {
        const ref = JSON.parse(readFileSync(reference, "utf8")).normal;
        if (ref?.file?.sha256 && ref.finalEncoder === run.finalEncoder)
          t.check(
            "the file is byte for byte the file the reference build made of the same project on the same encoder",
            got.sha256 === ref.file.sha256,
            `${got.sha256} vs ${ref.file.sha256} (${ref.build ?? "reference"})`,
          );
        else
          t.note(
            `the reference ran on ${ref?.finalEncoder ?? "nothing"}, this run on ${run.finalEncoder}: not compared`,
          );
      }
      shared.normal = { ...run, file: got };
      keep(t, "normal", { ...run, file: got, after });
      await tidy(t, run, after);
    },
  },
  {
    name: "fc-kill-producer",
    group: "first-cause",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      const file = path.join(outDir(t), "producer ends.mp4");
      const run = await watchedExport(t, file, {
        when: partWay(["producer", "sound"]),
        act: async ({ procs }) => {
          const target = procs.find((x) => x.role === "producer");
          return {
            did: "ended a producer, as Task Manager's End task does",
            pid: target.pid,
            ok: killPid(target.pid),
          };
        },
      });
      t.time("export.first-cause.producer-ends.to-failed", run.acted?.msBeforeEnd ?? 0);
      const after = await afterwards(t, run);
      failedLikeThis(t, "a producer ended", run, after);
      t.check(
        "the app's account names the producer that ended, how it ended",
        /native streaming render failed: producer \d+ failed: worker exited with/.test(
          run.account ?? "",
        ),
        run.account ?? "none",
      );
      judgeNoKnockOn(t, "the app's account", run.account);
      t.check(
        "the report files the producer's end as the error",
        /^native streaming render failed: producer \d+ failed: worker exited with/.test(
          after.report?.error ?? "",
        ),
        after.report?.error ?? "none",
      );
      t.check(
        "the report's reason is render_failed",
        after.report?.reason_code === "render_failed",
        after.report?.reason_code ?? "none",
      );
      t.check(
        "the graphics chip is not blamed for a producer's end (not set aside)",
        after.chipSetAside.length === 0,
        after.chipSetAside.join(", "),
      );
      t.check(
        "the app did not start it again by itself",
        !run.restarted && run.finals.length <= 1,
        `${run.restarted ?? ""} ${JSON.stringify(run.finals)}`,
      );
      keep(t, "kill-producer", { ...run, after });
      await tidy(t, run, after);
    },
  },
  {
    name: "fc-kill-final",
    group: "first-cause",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      const file = path.join(outDir(t), "final ends.mp4");
      const run = await watchedExport(t, file, {
        when: partWay(["final", "sound"]),
        act: async ({ procs }) => {
          const target = procs.find((x) => x.role === "final");
          return {
            did: "ended the final encoder, as Task Manager's End task does",
            pid: target.pid,
            encoder: encoderOf(target.cmd),
            ok: killPid(target.pid),
          };
        },
        // On a graphics chip, an encoder that ends is something the chip can cause, and the app may start the same export again on
        // the processor: that restart is what the person gets, so it runs to its end. Any other restart is not looked at.
        stopRestart: (_, acted) => !CHIP_ENCODER.test(acted?.encoder ?? ""),
        endMs: 1_800_000,
      });
      const after = await afterwards(t, run);
      const onChip = CHIP_ENCODER.test(run.acted?.encoder ?? "");
      const first = after.reports.find((r) => r?.status === "failed") ?? null;
      if (run.restart && !run.restart.cancelled) {
        t.time("export.first-cause.final-ends.to-restart", run.restart.msAfterAct, {
          from: run.acted?.encoder ?? null,
          to: run.restart.encoder,
        });
        t.check(
          "the final encoder ran on the graphics chip, and the app started the same export again on the processor",
          onChip && /^libx264\b/.test(run.restart.encoder ?? ""),
          `${run.acted?.encoder ?? "?"} then ${run.restart.encoder}; the dialog: ${run.restarted ?? "no restart line"}`,
        );
        t.check(
          "the restart delivered the file: the dialog says Done and names it",
          run.status === "Done" && run.saved === `Saved to ${file}`,
          `${run.status}; ${run.saved ?? ""}`,
        );
        t.check(
          "the first attempt's report files the final encoder's end as the error",
          /^native streaming render failed: final encoder failed: worker exited with/.test(
            first?.error ?? "",
          ),
          String(first?.error ?? "none").slice(0, 300),
        );
        judgeNoKnockOn(t, "the first attempt's report", first?.error);
        t.check(
          "the first attempt's report says the chip failed",
          /(?:^|;)chip_failed:/.test(first?.trace ?? ""),
          first?.trace ?? "none",
        );
        t.check(
          "the restart's report files a finished export",
          after.report?.status === "done" && after.report?.reason_code === "none",
          JSON.stringify(after.report ?? null).slice(0, 300),
        );
        t.check(
          "an assistant asking manage_exports is told it is done, started again once on the processor",
          after.assistant?.state === "done" && after.assistant?.restarted === "processor",
          JSON.stringify(after.assistant ?? null).slice(0, 300),
        );
        t.check(
          "the chip is set aside after its encoder ended",
          after.chipSetAside.length > 0,
          after.chipSetAside.join(", ") || "no",
        );
        const got = existsSync(file)
          ? await judged(t, file, { width: 3840, height: 2160, seconds: SECONDS })
          : null;
        t.check(
          "the delivered file has the music",
          !!got?.audio,
          JSON.stringify(got?.audio ?? null),
        );
        keep(t, "kill-final", { ...run, after, file: got });
      } else {
        t.time("export.first-cause.final-ends.to-failed", run.acted?.msBeforeEnd ?? 0);
        failedLikeThis(t, "the final encoder ended", run, after);
        t.check(
          "the app's account names the final encoder, how it ended",
          /native streaming render failed: final encoder failed: worker exited with/.test(
            run.account ?? "",
          ),
          run.account ?? "none",
        );
        judgeNoKnockOn(t, "the app's account", run.account);
        t.check(
          "the report files the final encoder's end as the error",
          /^native streaming render failed: final encoder failed: worker exited with/.test(
            after.report?.error ?? "",
          ),
          after.report?.error ?? "none",
        );
        t.check(
          "the report's reason is render_failed",
          after.report?.reason_code === "render_failed",
          after.report?.reason_code ?? "none",
        );
        if (onChip)
          t.note(
            `the final encoder ran on the chip and the app did not start the export again; chip set aside: ${after.chipSetAside.join(", ") || "no"}`,
          );
        else
          t.check(
            "no chip is set aside when the processor's encoder ends",
            after.chipSetAside.length === 0,
            after.chipSetAside.join(", "),
          );
        t.check(
          "the app did not start it again by itself",
          !run.restarted && run.finals.length <= 1,
          `${run.restarted ?? ""} ${JSON.stringify(run.finals)}`,
        );
        keep(t, "kill-final", { ...run, after });
      }
      await tidy(t, run, after);
    },
  },
  {
    name: "fc-source-gone",
    group: "first-cause",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      const { second } = shared.media;
      const away = `${second}.away`;
      const file = path.join(outDir(t), "source gone.mp4");
      let run;
      try {
        run = await watchedExport(t, file, {
          // While the first part is drawn, before the second part's producer opens its file.
          when: ({ percent, procs }) =>
            percent >= 3 && percent < 40 && procs.some((x) => x.role === "producer"),
          act: async () => {
            for (let i = 0; i < 20; i++) {
              try {
                renameSync(second, away);
                return { did: "moved the second part's file away", ok: true, tries: i + 1 };
              } catch (e) {
                await t.sleep(250);
                if (i === 19)
                  return {
                    did: "could not move the second part's file away",
                    ok: false,
                    why: String(e?.message ?? e),
                  };
              }
            }
            return { ok: false };
          },
        });
      } finally {
        if (existsSync(away) && !existsSync(second)) renameSync(away, second);
      }
      t.time("export.first-cause.source-gone.to-failed", run.acted?.msBeforeEnd ?? 0);
      if (!run.acted?.ok)
        return t.check(
          "the second part's file could be moved away during the export",
          false,
          JSON.stringify(run.acted),
        );
      const after = await afterwards(t, run);
      // The export goes on until the part that reads the missing file starts (a quarter of the way on the QA machine, where the
      // first part takes longest): no 60 s limit here.
      failedLikeThis(t, "a clip's file went missing", run, after, { withinMs: null });
      t.knownBug(
        SOURCE_GONE_BUG,
        "the reason is the plain sentence about clips that couldn't be read",
        run.error === SAYS.source,
        run.error ?? "",
      );
      t.check(
        "the app's account names the part whose file was missing, with that producer's own words",
        /native streaming render failed: producer 2 (?:failed|could not start): .*(?:No such file or directory|cannot find the file specified)/i.test(
          run.account ?? "",
        ),
        run.account ?? "none",
      );
      t.check(
        "Show details names the missing file",
        (run.details ?? "").includes("second part.mp4"),
        (run.details ?? "").slice(-400),
      );
      judgeNoKnockOn(t, "the app's account", run.account);
      t.knownBug(
        SOURCE_GONE_BUG,
        "the report's reason is source_unavailable",
        after.report?.reason_code === "source_unavailable",
        after.report?.reason_code ?? "none",
      );
      t.check(
        "the report files the missing file's producer as the error",
        /^native streaming render failed: producer 2 (?:failed|could not start): /.test(
          after.report?.error ?? "",
        ),
        after.report?.error ?? "none",
      );
      t.knownBug(
        SOURCE_GONE_BUG,
        "the assistant is told the failure code source_unavailable",
        after.assistant?.failure_code === "source_unavailable",
        JSON.stringify(after.assistant ?? null).slice(0, 300),
      );
      t.check(
        "the graphics chip is not blamed for a missing file (not set aside)",
        after.chipSetAside.length === 0,
        after.chipSetAside.join(", "),
      );
      keep(t, "source-gone", { ...run, after });

      // The file is back (above); the person presses Try again on the card. It runs on the encoder the first export ran on, and delivers.
      // A PC that took more than 100 s to get to the second part would take minutes more to export it all again: there, Try again is
      // followed until a producer has read the file that was missing for 20 s, and then stopped.
      await pressInDialog(t.d, "Close").catch(() => t.d.key("Escape"));
      const name = path.basename(file);
      const slow = run.saveToEndMs > 100_000;
      const card = await cardState(t.d);
      let again = { state: "no Try again" };
      if (card?.tryAgain?.includes(`try again ${name}`)) {
        const r0 = performance.now();
        const finals = new Map();
        let readingSince = null;
        await t.d.click(`button[aria-label="try again ${name}"]`);
        const capMs = slow ? Math.round(run.saveToEndMs * 1.5) + 120_000 : 240_000;
        for (;;) {
          for (const x of appEncoders(t.pid)) {
            if (x.role === "final" && !finals.has(x.pid))
              finals.set(x.pid, { pid: x.pid, encoder: encoderOf(x.cmd) });
            if (x.role === "producer" && String(x.cmd ?? "").includes(path.basename(second)))
              readingSince ??= performance.now();
          }
          const c = await cardState(t.d);
          const text = c?.text ?? "";
          if (text.includes(`Exported \u201c${name}\u201d`)) {
            again = { state: "done", text };
            break;
          }
          if (c?.tryAgain?.includes(`try again ${name}`) && !/Starting\u2026/.test(text)) {
            again = { state: "failed", text };
            break;
          }
          if (slow && readingSince !== null && performance.now() - readingSince >= 20_000) {
            again = { state: "read the file again", text };
            if (c?.cancel?.includes(`cancel ${name}`))
              await t.d.click(`button[aria-label="cancel ${name}"]`).catch(() => {});
            break;
          }
          if (performance.now() - r0 > capMs) {
            again = { state: `not done within ${capMs / 1000} s`, text };
            if (c?.cancel?.includes(`cancel ${name}`))
              await t.d.click(`button[aria-label="cancel ${name}"]`).catch(() => {});
            break;
          }
          await t.sleep(500);
        }
        again.ms = Math.round(performance.now() - r0);
        again.finals = [...finals.values()];
        again.slow = slow;
        again.secondPartAtMs = readingSince === null ? null : Math.round(readingSince - r0);
        if (again.state === "done")
          t.time("export.first-cause.source-back.try-again-to-done", again.ms, {
            encoder: again.finals.at(-1)?.encoder ?? null,
          });
        else
          t.note(
            `Try again on a slow PC: ${again.state} after ${Math.round(again.ms / 1000)} s (a producer read '${path.basename(second)}' from ${again.secondPartAtMs === null ? "never" : `${Math.round(again.secondPartAtMs / 1000)} s`})`,
          );
        // When the part that reads the file begins, against when the first export ended: about the same moment when its end was the
        // missing file's, and not when something else ended it first.
        t.note(
          `the first export ended ${Math.round(run.saveToEndMs / 1000)} s in ("${run.lastStatus ?? ""}"); Try again began the part that reads '${path.basename(second)}' ${again.secondPartAtMs === null ? "never (no producer of it seen)" : `${Math.round(again.secondPartAtMs / 1000)} s in`}`,
        );
      }
      if (slow)
        t.check(
          "with the file back, Try again on the card reads the file that was missing (followed for 20 s on this slow PC)",
          again.state === "read the file again" || (again.state === "done" && existsSync(file)),
          JSON.stringify(again).slice(0, 300),
        );
      else
        t.check(
          "with the file back, Try again on the card delivers the file",
          again.state === "done" && existsSync(file),
          JSON.stringify(again).slice(0, 300),
        );
      t.check(
        "Try again runs on the encoder the first export ran on",
        (again.finals ?? []).length > 0 &&
          again.finals.every((x) => x.encoder === run.finalEncoder),
        `${run.finalEncoder} then ${JSON.stringify(again.finals ?? [])}`,
      );
      keep(t, "source-gone.again", again);
      await encodersGone(t.pid, 30_000);
      await tidy(t, { ...run, acted: run.acted }, { chipSetAside: await chipSetAside(t.d) });
    },
  },
  {
    name: "fc-cancel",
    group: "first-cause",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      const file = path.join(outDir(t), "cancelled.mp4");
      const run = await watchedExport(t, file, {
        when: partWay(["sound"]),
        act: async () => {
          await pressInDialog(t.d, "Cancel render");
          return { did: "pressed Cancel render" };
        },
      });
      t.time("export.first-cause.cancel.to-cancelled", run.acted?.msBeforeEnd ?? 0);
      const after = await afterwards(t, run);
      t.check(
        "the dialog says Cancelled within 10 s, and names no saved file",
        run.status === "Cancelled" && !run.saved && (run.acted?.msBeforeEnd ?? 1e9) < 10_000,
        `${run.status} after ${run.acted?.msBeforeEnd} ms`,
      );
      t.check(
        "the report files a cancel: status cancelled, reason cancelled",
        after.report?.status === "cancelled" && after.report?.reason_code === "cancelled",
        JSON.stringify(after.report ?? null).slice(0, 300),
      );
      if (after.report?.error) judgeNoKnockOn(t, "the report's error", after.report.error);
      else t.note("the report of the cancelled export carries no error text");
      t.check(
        "a cancel does not set the chip aside",
        after.chipSetAside.length === 0,
        after.chipSetAside.join(", "),
      );
      keep(t, "cancel", { ...run, after });
      await tidy(t, run, after);
    },
  },
  {
    name: "fc-quit",
    group: "first-cause",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      const file = path.join(outDir(t), "quit.mp4");
      const appPid = t.pid;
      const run = await watchedExport(t, file, {
        quit: true,
        when: partWay(["sound"]),
        act: async () => {
          await t.d.key("Escape");
          await openMenu(t.d, "File", "Exit");
          const ok = nativeDialog(t.pid, [
            "-Kind",
            "message",
            "-Title",
            "ArtDaddy",
            "-Button",
            "OK",
            "-TimeoutMs",
            "60000",
          ]);
          return { did: "File > Exit, OK", asked: ok.text ?? null, ok: ok.ok };
        },
      });
      const exited = await t.app.waitExit(30_000);
      t.check(
        "the app asked first, then closed within 30 s",
        !!run.acted?.ok && exited,
        JSON.stringify(run.acted),
      );
      const stopped = await encodersGone(appPid, 15_000);
      t.check(
        "the export's processes ended with the app",
        stopped !== null,
        stopped === null
          ? JSON.stringify(appEncoders(appPid).map((x) => ({ pid: x.pid, role: x.role })))
          : `${Math.round(stopped)} ms after`,
      );
      const start = await t.app.launch("after quit");
      t.time("app.relaunch-after-quit-mid-export.to-menu", start.ms, { warm: true });
      await t.sleep(3000);
      t.check(
        "after the next start, no partial is left beside the destination",
        partialsIn(path.dirname(file)).length === 0,
        partialsIn(path.dirname(file)).join(", "),
      );
      t.check("no file was delivered", !existsSync(file));
      const report = await reportOf(t, run.project, run.sinceS, 5_000);
      t.note(
        `the report kept for the quit export: ${JSON.stringify(report?.body ?? report ?? null).slice(0, 500)}`,
      );
      if (report?.body) {
        t.check(
          "the report of the quit export does not say it finished",
          report.body.status !== "done",
          report.body.status,
        );
        if (report.body.error) judgeNoKnockOn(t, "the report's error", report.body.error);
      }
      keep(t, "quit", { ...run, report: report?.body ?? report ?? null });
      // The app starts on its start screen: a scenario after this one builds the project again.
      shared.project = null;
    },
  },
  {
    name: "fc-memory-oom",
    group: "first-cause-small-pc",
    named: true,
    needsMcp: true,
    async run(t) {
      await project(t);
      const file = path.join(outDir(t), "memory oom.mp4");
      const run = await watchedExport(t, file, {
        endMs: 2_400_000,
        // After the first quarter: an out-of-memory failure before it makes the app start the export again on a gentler setting
        // (src/timeline/exportRestart.ts), which is not what this looks at.
        when: ({ percent, procs }) => percent >= 27 && ["final", "producer"].every((role) => procs.some((x) => x.role === role)),
        act: async ({ procs }) => {
          const final = procs.find((x) => x.role === "final");
          const ended = endWithCode(final.pid, OUT_OF_MEMORY);
          return { did: "ended the final encoder with 0xC0000017 (STATUS_NO_MEMORY)", pid: final.pid, ended };
        },
      });
      const after = await afterwards(t, run);
      t.time("export.first-cause.memory-oom.to-failed", run.acted?.msBeforeEnd ?? 0);
      t.check("the final encoder was ended with the out-of-memory code", run.acted?.ended === true, JSON.stringify(run.acted));
      t.check("no memory question was asked", !run.asked, run.asked ?? "");
      failedLikeThis(t, "the final encoder ran out of memory", run, after);
      t.check("the reason is the plain sentence about the PC's memory", run.error === SAYS.memory, run.error ?? "");
      t.check("the app's account names the out-of-memory exit", /0xc0000017/i.test(run.account ?? ""), run.account ?? "none");
      judgeNoKnockOn(t, "the app's account", run.account);
      t.check(
        "after the first quarter, the app does not start it again by itself",
        !run.restart,
        JSON.stringify(run.restart ?? null),
      );
      t.check(
        "the report files memory_limit",
        after.report?.reason_code === "memory_limit",
        JSON.stringify({ reason: after.report?.reason_code, limit: after.report?.limit, error: after.report?.error }).slice(0, 300),
      );
      t.check(
        "the assistant is told the failure code memory_limit",
        after.assistant?.failure_code === "memory_limit",
        JSON.stringify(after.assistant ?? null).slice(0, 300),
      );
      keep(t, "memory-oom", { ...run, after });
      await tidy(t, run, after);
    },
  },
  {
    name: "fc-memory-cancel",
    group: "first-cause-small-pc",
    named: true,
    needsMcp: true,
    run: (t) => underTheOldLine(t, () => byName("fc-cancel").run(t)),
  },
  {
    name: "fc-memory-quit",
    group: "first-cause-small-pc",
    named: true,
    needsMcp: true,
    run: (t) => underTheOldLine(t, () => byName("fc-quit").run(t)),
  },
  {
    name: "fc-memory-held",
    group: "first-cause-small-pc",
    named: true,
    needsMcp: true,
    run: (t) =>
      underTheOldLine(t, async () => {
        const file = path.join(outDir(t), "memory held.mp4");
        const run = await watchedExport(t, file, { endMs: 5_400_000 });
        t.time("export.first-cause.memory-held.save-to-done", run.saveToEndMs, { encoder: run.finalEncoder });
        if (shared.normal)
          t.note(`the same export with the PC's memory free took ${Math.round(shared.normal.saveToEndMs / 1000)} s in this run`);
        await wholeExport(t, run, "memory-held");
      }),
  },
  {
    name: "fc-memory-dip",
    group: "first-cause-small-pc",
    named: true,
    needsMcp: true,
    async run(t) {
      const line = await smallPc(t);
      if (!line) return;
      const file = path.join(outDir(t), "memory dip.mp4");
      let squeezed = null;
      const run = await watchedExport(t, file, {
        endMs: 3_600_000,
        when: partWay(["final"]),
        act: async () => {
          squeezed = holdUnder({ targetPid: t.pid, below: line.below, maxMs: 60_000 });
          return { did: "took the PC's free memory under the old line for a minute, then gave it back", ...line.mib };
        },
      });
      squeezed?.stop();
      const held = squeezed ? await squeezed.done : null;
      t.note(`the squeeze: ${JSON.stringify(held ?? null)}`);
      t.check(
        "the squeeze took the PC under the old line part-way",
        held?.underAtMs !== null && held?.underAtMs !== undefined,
        JSON.stringify({ below: held?.below, end: held?.end }),
      );
      t.check("the export was still running when the squeeze ended", !!held?.end && held.end.why === "time", held?.end?.why ?? "no end");
      t.check("the app did not start it again by itself", !run.restart, JSON.stringify(run.restart ?? null));
      await wholeExport(t, run, "memory-dip");
    },
  },
  {
    name: "fc-disk-full",
    group: "first-cause-disk",
    named: true,
    needsMcp: true,
    async run(t) {
      // A drive that fills up while the export writes to it. Only on a spare drive named for it (a USB stick, a small partition):
      // the lane fills that drive with a file of its own, then removes it. Never the system drive, never the drive of this lane.
      const dir = process.env.ARTDADDY_QA_FC_SMALL_DRIVE;
      if (!dir || !existsSync(dir))
        return t.notRun(
          "no spare drive is named (ARTDADDY_QA_FC_SMALL_DRIVE: a folder on a drive the lane may fill)",
        );
      const root = path.parse(path.resolve(dir)).root.toLowerCase();
      const system = `${process.env.SystemDrive ?? "C:"}\\`.toLowerCase();
      if (root === system || path.parse(path.resolve(t.dir)).root.toLowerCase() === root)
        return t.notRun(
          `${dir} is on the system drive or on the lane's own drive: the lane fills only a spare drive`,
        );
      const freeOf = () => {
        const s = statfsSync(dir);
        return Number(s.bavail) * Number(s.bsize);
      };
      if (freeOf() > 64 * GiB)
        return t.notRun(`${dir} has more than 64 GiB free: too long to fill`);
      await project(t);
      const filler = path.join(dir, "qa-first-cause-filler.bin");
      const file = path.join(dir, "disk full.mp4");
      rmSync(file, { force: true });
      const fill = async (leave) => {
        const handle = await fsp.open(filler, "a");
        const chunk = Buffer.alloc(8 * MiB, 0x5a);
        try {
          for (;;) {
            const room = freeOf() - leave;
            if (room <= 0) return "left";
            await handle.write(room >= chunk.length ? chunk : chunk.subarray(0, room));
          }
        } catch (e) {
          return String(e?.code ?? e?.message ?? e);
        } finally {
          await handle.close();
        }
      };
      let run;
      let filled = null;
      try {
        // The export starts with room for it (the app asks before an export it sees no room for), then the drive fills up part-way.
        const before = await fill(900 * MiB);
        t.note(
          `before the export, the drive was filled to ${Math.round(freeOf() / MiB)} MiB free (${before})`,
        );
        run = await watchedExport(t, file, {
          when: partWay(["final", "sound"]),
          act: async () => {
            filled = fill(0);
            return {
              did: "filled the drive the export writes to",
              freeMiB: Math.round(freeOf() / MiB),
            };
          },
        });
        filled = filled ? await filled : null;
      } finally {
        rmSync(filler, { force: true });
      }
      t.note(`the drive filled: ${filled}; the filler is removed (${!existsSync(filler)})`);
      t.time("export.first-cause.disk-full.to-failed", run.acted?.msBeforeEnd ?? 0);
      const after = await afterwards(t, run);
      failedLikeThis(t, "the drive filled up", run, after);
      t.check(
        "the reason is the plain sentence about a drive that ran out of space",
        run.error === SAYS.storageFull,
        run.error ?? "",
      );
      t.check(
        "the card offers Save somewhere else",
        !!after.card?.elsewhere?.includes(`save ${path.basename(file)} somewhere else`),
        after.card?.text ?? "no card",
      );
      judgeNoKnockOn(t, "the app's account", run.account);
      t.check(
        "the report's reason is storage_full",
        after.report?.reason_code === "storage_full",
        after.report?.reason_code ?? "none",
      );
      t.check(
        "nothing half-made is left on the full drive",
        !existsSync(file) && partialsIn(dir).length === 0,
        partialsIn(dir).join(", "),
      );
      keep(t, "disk-full", { ...run, after, filled });
      await tidy(t, run, after);
    },
  },
];

/** Take the PC's free memory under `below` bytes while process `targetPid` runs (at most `maxMs`), from a child process that
 *  allocates and touches memory and gives all of it back when it exits. Unlike memorySqueeze.mjs (which never goes under 1.25 GiB
 *  free, for the lab PC that the owner and other runs share), it goes down to `below`, never under 192 MiB: for a small test machine
 *  that holds nobody's work. `under` resolves with the ms it took to get there (null when it never did); `stop()` gives it all back
 *  at once; `done` resolves with what the child saw. */
function holdUnder({ targetPid, below, maxMs }) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      "--fc-hold",
      String(targetPid),
      String(Math.round(below)),
      String(maxMs),
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const lines = [];
  let buffer = "";
  let saidUnder;
  const under = new Promise((resolve) => (saidUnder = resolve));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      try {
        const line = JSON.parse(part);
        lines.push(line);
        if (line.phase === "under") saidUnder(line.ms);
      } catch {
        lines.push({ text: part });
      }
    }
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise((resolve) => {
    child.on("exit", (code) => {
      saidUnder(null);
      const end = [...lines].reverse().find((l) => l.phase === "end") ?? null;
      const first = lines.find((l) => l.phase === "under") ?? null;
      resolve({
        code,
        below,
        targetPid,
        end,
        underAtMs: first?.ms ?? null,
        stderr: stderr.slice(-1000),
      });
    });
  });
  const stop = () => {
    if (child.exitCode !== null) return;
    child.stdin.end();
    setTimeout(() => {
      if (child.exitCode === null)
        spawnSync("taskkill.exe", ["/PID", String(child.pid), "/F"], { windowsHide: true });
    }, 10_000).unref();
  };
  return { pid: child.pid, under, done, stop };
}

async function hold(targetPid, below, maxMs) {
  const HARD = 192 * MiB;
  const t0 = Date.now();
  const cap = Math.max(0, os.totalmem() - GiB);
  const buffers = [];
  let held = 0;
  let minFree = os.freemem();
  let underSince = null;
  let underMs = 0;
  let saidUnder = false;
  let why = "time";
  let touchedAt = 0;
  let stopped = false;
  // The parent closes this process's input to give everything back (holdUnder's stop).
  process.stdin.on("end", () => (stopped = true));
  process.stdin.resume();
  const say = (fields) =>
    process.stdout.write(
      `${JSON.stringify({ ms: Date.now() - t0, free: os.freemem(), held, ...fields })}\n`,
    );
  const alive = () => {
    try {
      process.kill(targetPid, 0);
      return true;
    } catch (e) {
      return e?.code === "EPERM";
    }
  };
  say({ phase: "start", below, cap });
  while (Date.now() - t0 < maxMs) {
    if (stopped) {
      why = "stopped";
      break;
    }
    if (!alive()) {
      why = "target ended";
      break;
    }
    const free = os.freemem();
    minFree = Math.min(minFree, free);
    if (free < below) {
      if (underSince === null) underSince = Date.now();
      if (!saidUnder) {
        saidUnder = true;
        say({ phase: "under" });
      }
    } else if (underSince !== null) {
      underMs += Date.now() - underSince;
      underSince = null;
    }
    const step = free > below + 768 * MiB ? 256 * MiB : 48 * MiB;
    if (free >= below && held + step <= cap && free - step > HARD) {
      const b = Buffer.allocUnsafeSlow(step);
      b.fill(0x5a);
      buffers.push(b);
      held += step;
      continue;
    }
    if (Date.now() - touchedAt > 1000) {
      for (const b of buffers) for (let i = 0; i < b.length; i += 4096) b[i] ^= 1;
      touchedAt = Date.now();
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (underSince !== null) underMs += Date.now() - underSince;
  say({ phase: "end", why, minFree, underMs });
  process.exit(0);
}

if (process.argv[2] === "--fc-hold") {
  const [targetPid, below, maxMs] = process.argv.slice(3).map(Number);
  hold(targetPid, below, maxMs).catch((e) => {
    process.stdout.write(
      `${JSON.stringify({ phase: "end", why: `threw: ${String(e?.message ?? e)}` })}\n`,
    );
    process.exit(1);
  });
}
