// QA of art-daddy/artdaddy#312 ("Export failures say why"), driven as a person: Export and Save As, then what the
// dialog and the card above the chat say, and the card's two buttons. Named: only a run that asks for them runs them.
// Causes are real where this PC allows it (a program holding the file, a read-only file, a folder that refuses
// writes, a moved clip, a video helper that Windows-style refusals come back from); a short drive is the one native
// figure rewritten (pcSays).
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  dialogState,
  exportProcesses,
  importFiles,
  openExportDialog,
  openMenu,
  pcSays,
  place,
  pressInDialog,
  saveAsAsync,
  startExport,
  underWay,
  waitForEnd,
} from "../journey.mjs";
import { decodesCleanly, endCardSeconds, partialsIn, probe, sha256 } from "../media.mjs";
import { near, outDir, projectWith } from "./01-dialog.mjs";
import { answer, learn, stopIt, waitForQuestion } from "./07-prompts.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "nativeDialog.ps1");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SAYS = {
  storage:
    "ArtDaddy couldn't save to that folder. It may be read-only, the file may be open in another program, or the drive may be disconnected.",
  source:
    "Some clips couldn't be read. They may have been moved or renamed, or are on a drive that is disconnected.",
  blocked: "Windows blocked ArtDaddy's video helper on this PC, not your file.",
  kept: "The video is made and kept, but couldn't be checked and saved yet. If another program has the file open, close it. If a drive was disconnected, connect it. Then try again: the video is not made again.",
  refusedAgain: "Couldn't start again: that folder doesn't accept new files. Choose another one.",
};

/** nativeDialog.ps1 without blocking this process (the page is served from it). */
function dialogAsync(pid, args) {
  return new Promise((resolve) => {
    const child = spawn(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "-ProcessId",
        String(pid),
        ...args,
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.on("close", () => {
      try {
        resolve(JSON.parse(out.trim().split(/\r?\n/).pop() ?? ""));
      } catch {
        resolve({ ok: false, reason: `nativeDialog.ps1 printed: ${out.slice(0, 400)}` });
      }
    });
  });
}

/** Every finished row of the card above the chat: what it says and which buttons it has. */
function rows(d) {
  return d.eval(`(() => {
    const card = document.querySelector('[aria-label="exports"]');
    if (!card) return [];
    return [...card.querySelectorAll('button[aria-label^="dismiss "]')].map((x) => {
      const row = x.parentElement;
      const name = x.getAttribute('aria-label').slice('dismiss '.length);
      const buttons = [...row.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? '');
      return {
        name,
        text: row.innerText.replace(/\\s+/g, ' ').trim(),
        tryAgain: buttons.includes('try again ' + name),
        elsewhere: buttons.includes('save ' + name + ' somewhere else'),
      };
    });
  })()`);
}

/** Wait until nothing in the card is running or starting and its rows have held still for two seconds. */
async function settle(d, ms = 300_000) {
  const end = Date.now() + ms;
  let last = null;
  let since = Date.now();
  for (;;) {
    const busy = await d.eval(`(() => { const c = document.querySelector('[aria-label="exports"]');
      return !!c && (!!c.querySelector('button[aria-label^="cancel "]') || /Starting…/.test(c.innerText)); })()`);
    const now = await rows(d);
    const key = JSON.stringify(now);
    if (busy || key !== last) {
      last = key;
      since = Date.now();
    } else if (Date.now() - since > 2500) return now;
    if (Date.now() > end) throw new Error(`the card did not settle: ${key.slice(0, 300)}`);
    await sleep(300);
  }
}

async function clearCard(d) {
  await d.eval(
    `(() => { for (const b of document.querySelectorAll('[aria-label="exports"] button[aria-label^="dismiss "]')) b.click(); return 1; })()`,
  );
  await sleep(300);
}

const short = (list) => JSON.stringify(list);
const mp4s = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => /\.mp4$/i.test(n)) : []);

/** What the face of a failure must never show: an encoder's log, an OS error, a path, an error code, internal words. */
const isRaw = (text) =>
  /os error|windows \d+|access is denied|occupied path|adopting|ffmpeg|stderr|exit code|errno/i.test(
    text,
  ) || /\\\\\?\\|[A-Z]:\\|\bE[A-Z]{3,}\b|\bat [\w.]+ \(|Error:/.test(text);

const libraryText = (project) => {
  try {
    return readFileSync(path.join(project.dir, "internals", "library.json"), "utf8");
  } catch {
    return "";
  }
};

/** A path for comparing: forward slashes, no `\\?\` prefix (a later look files the canonical form), any case. */
const samePath = (p) =>
  String(p)
    .replaceAll("\\", "/")
    .replace(/^\/\/\?\//, "")
    .toLowerCase();

/** The library's entries naming `file` (by its full path). */
function libraryEntries(project, file) {
  const want = samePath(file);
  let clips = [];
  try {
    clips = JSON.parse(libraryText(project)).clips ?? [];
  } catch {
    return [];
  }
  const names = (v) =>
    typeof v === "string"
      ? samePath(v) === want
      : !!v && typeof v === "object" && Object.values(v).some(names);
  return clips.filter(names);
}

/** The app process's export records for the file at `file`. */
async function recordsOf(d, file) {
  const all = await d.eval(
    `window.__TAURI_INTERNALS__.invoke('jobs_export_intents').then((l) => l.map((x) => ({ id: x.id, state: x.state, told: x.told, done: x.followups_done, kind: x.source?.kind, dest: x.dest_path })))`,
  );
  return all.filter((r) => samePath(r.dest) === samePath(file));
}

/** The saved film at `file` is on the card as done, filed in the library under its own id, and on a library tile. */
async function savedAndFiled(t, project, file, label, cardRows) {
  const name = path.basename(file);
  t.check(
    `${label}: the card says it is saved, with nothing left failed`,
    cardRows.some((r) => r.text.includes(`Exported “${name}”`)) &&
      !cardRows.some((r) => r.tryAgain || r.elsewhere),
    short(cardRows),
  );
  let entries = [];
  for (let i = 0; i < 40 && !entries.length; i++) {
    entries = libraryEntries(project, file);
    if (!entries.length) await sleep(250);
  }
  t.check(
    `${label}: the library has the saved video, under an id of its own`,
    entries.length === 1 &&
      !/^kept:/.test(entries[0].id) &&
      !libraryText(project).includes("kept:"),
    short(entries.map((c) => ({ id: c.id, filename: c.filename, source: c.source?.kind }))),
  );
  const tile = await t.d.eval(
    `[...document.querySelectorAll('[title]')].some((e) => (e.getAttribute('title') ?? '').split('\\n')[0] === ${JSON.stringify(name)})`,
  );
  t.check(`${label}: and shows its tile`, tile, `${name}: ${tile ? "tile shown" : "no tile"}`);
}

/** Holds the page's first POST of the app process command `cmd` while `during` runs, then lets it go on. */
async function atIpc(d, cmd, during) {
  let ran = null;
  d.onEvent = async (m) => {
    if (m.method !== "Fetch.requestPaused") return;
    const { requestId, request } = m.params;
    if (request.method === "POST" && !ran) {
      ran = during();
      await ran.catch(() => {});
    }
    await d.cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
  };
  await d.cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: `*ipc.localhost/${cmd}*`, requestStage: "Request" }],
  });
  return {
    ran: () => ran !== null,
    result: () => ran,
    stop: async () => {
      await d.cdp.send("Fetch.disable").catch(() => {});
      d.onEvent = null;
    },
  };
}

/** Is `file` the whole video: the clips' `seconds` plus the end card, decoding without an error. */
function whole(file, seconds) {
  try {
    const p = probe(file);
    const want = seconds + endCardSeconds(p.video.width, p.video.height);
    const decoded = decodesCleanly(file);
    return {
      ok: near(p.duration, want, 0.35) && decoded.ok,
      detail: `${path.basename(file)}: ${p.duration.toFixed(2)} s (want ${want.toFixed(2)}) ${p.video.width}x${p.video.height}${decoded.ok ? "" : ` ${decoded.errors}`}`,
    };
  } catch (e) {
    return { ok: false, detail: `${path.basename(file)}: ${String(e.message).slice(0, 200)}` };
  }
}

/** Where the reports of failed exports are filed: without an account on record the outbox keeps nothing. */
function rememberAccount(d) {
  return d.eval(
    `import('/src/api/exportOutbox.ts').then((m) => { m.rememberUser('qa-user-why'); return 'ok'; })`,
  );
}

/** A program that opens `file` and shares it as `share` says ('None': nothing; 'Read': reading only). */
async function holdFile(file, share) {
  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `$f = [System.IO.File]::Open('${file.replaceAll("'", "''")}', 'Open', 'Read', '${share}'); 'HELD'; [Console]::Out.Flush(); Start-Sleep -Seconds 900`,
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the holder did not start")), 15_000);
    child.stdout.on("data", (b) => {
      if (String(b).includes("HELD")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => reject(new Error(`the holder exited ${code}`)));
  });
  return () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    });
}

function run(command, args) {
  const r = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${r.stdout}${r.stderr}`);
}

/** The folder refuses new files to this user (as a share or a protected folder does). */
function denyWrites(folder) {
  const me = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  run("icacls.exe", [folder, "/deny", `${me}:(WD,AD)`]);
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    run("icacls.exe", [folder, "/remove:d", me]);
  };
}

function readOnly(file) {
  run("attrib.exe", ["+R", file]);
  return async () => {
    if (existsSync(file)) run("attrib.exe", ["-R", file]);
  };
}

/** One export to `file` from the dialog. `during` puts a cause on while it renders and returns how to take it off.
 *  Resolves with what the dialog said and the card's rows once it settled. */
async function attempt(t, file, { overwrite = false, during, shot } = {}) {
  await clearCard(t.d);
  await openExportDialog(t.d);
  await pressInDialog(t.d, "Export");
  const t0 = performance.now();
  const saving = saveAsAsync(t.pid, file, { overwrite, timeoutMs: 30_000 });
  let undo = async () => {};
  let late = false;
  if (during) {
    // Watched while the Save As script is still finishing: on a busy PC it returns after a short render is over.
    const s = await underWay(t.d);
    late = ["Done", "Failed", "Cancelled"].includes(s.status);
    t.note(`cause put on at ${s.status ?? "Rendering"} ${s.bar ?? "?"}%`);
    undo = (await during()) ?? undo;
  }
  const asked = await saving;
  if (!asked.ok) {
    const s = await dialogState(t.d);
    if (s.status !== "Failed") {
      await undo();
      throw new Error(`Save As: ${asked.reason} — the dialog says: ${s.all}`);
    }
    t.note("it failed before Save As was asked");
  }
  try {
    const end = await waitForEnd(t.d, { ms: 300_000 });
    const ms = performance.now() - t0;
    if (shot) await t.shot(shot);
    await pressInDialog(t.d, "Close");
    const card = await settle(t.d);
    t.note(
      `dialog: ${end.status}${end.error ? ` "${end.error}"` : ""}${end.saved ? ` "${end.saved}"` : ""} after ${(ms / 1000).toFixed(1)} s; card: ${short(card)}`,
    );
    return { end, card, ms, undo, late };
  } catch (e) {
    await undo();
    throw e;
  }
}

async function pressTryAgain(t, name) {
  const t0 = performance.now();
  await t.d.click(`button[aria-label="try again ${name}"]`);
  await sleep(700);
  const encoders = exportProcesses().length;
  const card = await settle(t.d);
  const ms = performance.now() - t0;
  t.note(
    `Try again: ${(ms / 1000).toFixed(1)} s, encoders seen just after: ${encoders}; card: ${short(card)}`,
  );
  return { card, encoders, ms };
}

async function pressElsewhere(t, name, folder, shot) {
  await t.d.click(`button[aria-label="save ${name} somewhere else"]`);
  const picked = await dialogAsync(t.pid, [
    "-Kind",
    "folder",
    "-Title",
    "Save the video to",
    "-Path",
    folder,
    "-TimeoutMs",
    "60000",
  ]);
  if (!picked.ok) throw new Error(`the folder dialog: ${picked.reason}`);
  await sleep(700);
  const card = await settle(t.d);
  if (shot) await t.shot(shot);
  t.note(`Save somewhere else (${picked.presses} press): card: ${short(card)}`);
  return { card };
}

/** A save that fails for `cause`, judged as brief scenario 1: the card says it failed and why, with Try again and
 *  Save somewhere else, and both work. `kept`: the cause lands on a film that is made and kept, so the dialog, its
 *  queue row and the card all say the kept sentence. */
function cannotSave({ name, base, existing, cause, elsewhereRefusesToo = false, kept = false }) {
  const says = kept ? SAYS.kept : SAYS.storage;
  return {
    name,
    group: "why",
    named: true,
    async run(t) {
      await rememberAccount(t.d);
      const { p } = await projectWith(t, name, [{ file: t.fixtures.busy(30), at: 0 }]);
      const dir = outDir(t, "Client Acme folder");
      const file = path.join(dir, base);
      let oldHash = null;
      if (existing) {
        copyFileSync(t.fixtures.red(), file);
        oldHash = await sha256(file);
      }
      let undo = async () => {};
      const during = async () => (undo = await cause(file, dir));
      const go = () => attempt(t, file, { overwrite: existing, during, shot: "failed" });
      try {
        let first = await go();
        let row = first.card.find((r) => r.name === base);
        t.check(
          "the dialog says Failed",
          first.end.status === "Failed" && !first.end.saved,
          first.end.status,
        );
        t.check(
          "the card says the save failed and why (the folder / open-in-another-program sentence)",
          !!row?.text.includes(says),
          row?.text ?? "no row",
        );
        if (kept) {
          t.check(
            "the dialog says the kept sentence too",
            first.end.error === says,
            first.end.error ?? "",
          );
          t.check(
            "and so does the dialog's queue row",
            first.end.queue.some((r) => r.name === base && r.text.includes(says)),
            short(first.end.queue),
          );
        }
        t.check(
          "no raw error text on the card face or in the dialog",
          !!row && !isRaw(row.text) && !isRaw(first.end.error ?? ""),
          `${row?.text ?? "no row"} | ${first.end.error ?? ""}`,
        );
        t.check("the card offers Try again", !!row?.tryAgain, row?.text ?? "no row");
        t.check("the card offers Save somewhere else", !!row?.elsewhere, row?.text ?? "no row");
        t.note(`beside the file: ${readdirSync(dir).join(", ")}`);

        if (row?.elsewhere) {
          if (elsewhereRefusesToo) {
            const also = outDir(t, "also refusing");
            const undoAlso = denyWrites(also);
            try {
              const r = await pressElsewhere(t, base, also, "elsewhere-refused");
              row = r.card.find((x) => x.name === base);
              t.check(
                "a second folder that refuses writes says why again, with both buttons",
                !!row?.text.includes(says) && row.tryAgain && row.elsewhere,
                row?.text ?? short(r.card),
              );
              t.check(
                "and that the folder chosen takes no new files either, in plain words",
                !!row?.text.includes(SAYS.refusedAgain),
                row?.text ?? short(r.card),
              );
              t.check(
                "no raw error text on the card face after the second refusal",
                !!row && !isRaw(row.text),
                row?.text ?? short(r.card),
              );
              t.check(
                "nothing was written there",
                readdirSync(also).length === 0,
                readdirSync(also).join(", "),
              );
            } finally {
              await undoAlso();
            }
          }
          if (row?.elsewhere) {
            const other = outDir(t, "elsewhere");
            const r = await pressElsewhere(t, base, other, "elsewhere-done");
            const got = whole(path.join(other, base), 30);
            t.check(
              "Save somewhere else delivers the whole video there",
              got.ok,
              `${got.detail}; ${short(r.card)}`,
            );
            if (got.ok)
              await savedAndFiled(t, p, path.join(other, base), "saved somewhere else", r.card);
          }
          // A second failure of the same kind, for Try again with the cause still on.
          await undo();
          first = await go();
          row = first.card.find((r) => r.name === base);
          t.check(
            "it fails the same way a second time",
            !!row?.text.includes(says) && row.tryAgain,
            row?.text ?? short(first.card),
          );
        }

        if (row?.tryAgain) {
          const before = mp4s(dir);
          await pressTryAgain(t, base);
          let added = mp4s(dir).filter((n) => !before.includes(n));
          const whileOn = added.length;
          t.note(`Try again with the cause still on: new files ${added.join(", ") || "none"}`);
          if (!whileOn) {
            await undo();
            const later = await rows(t.d);
            const again = later.find((r) => r.name === base);
            if (again?.tryAgain) await pressTryAgain(t, base);
            added = mp4s(dir).filter((n) => !before.includes(n));
            t.note(`Try again with the cause gone: new files ${added.join(", ") || "none"}`);
          }
          const got = added.length
            ? whole(path.join(dir, added[0]), 30)
            : { ok: false, detail: "nothing delivered" };
          t.check("Try again delivers the whole video", added.length === 1 && got.ok, got.detail);
          await t.shot("try-again");
        } else t.check("Try again delivers the whole video", false, "no Try again button");

        await undo();
        if (existing)
          t.check(
            "the old file was never replaced",
            existsSync(file) && (await sha256(file)) === oldHash,
          );
        t.check(
          "no partial is left beside it at the end",
          partialsIn(dir).length === 0,
          partialsIn(dir).join(", "),
        );
      } finally {
        await undo();
      }
    },
  };
}

/** A stand-in that ends the way Windows ends a helper it blocks: an integrity-check status, no output. A native program,
 *  because the app starts its helpers by their `\\?\` paths, where a .NET one can hang. */
function blockedStandIn(dir) {
  const source = path.join(dir, "blocked.rs");
  const exe = path.join(dir, "blocked.exe");
  writeFileSync(source, "fn main() { std::process::exit(0xC0E90002u32 as i32); }\n");
  run("rustc.exe", ["-O", "-o", exe, source]);
  return exe;
}

/** The project's status notices (where "Windows blocked ArtDaddy's video helper" goes), and dismiss them. */
function notices(d) {
  return d.eval(`(() => { const list = [...document.querySelectorAll('[role=status]')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim()).filter(Boolean);
    for (const e of document.querySelectorAll('[role=status] button')) if (/dismiss/i.test(e.innerText || e.getAttribute('aria-label') || '')) e.click();
    return list; })()`);
}

export const scenarios = [
  cannotSave({
    name: "why-held-none",
    base: "Zebra quarterly plan.mp4",
    existing: true,
    cause: (file) => holdFile(file, "None"),
    kept: true,
  }),
  cannotSave({
    name: "why-kept-refused-elsewhere",
    base: "Diwali highlights.mp4",
    existing: true,
    cause: (file) => holdFile(file, "None"),
    kept: true,
    elsewhereRefusesToo: true,
  }),
  cannotSave({
    name: "why-held-read",
    base: "Lakshmi budget review.mp4",
    existing: true,
    cause: (file) => holdFile(file, "Read"),
  }),
  {
    name: "why-held-before",
    group: "why",
    named: true,
    async run(t) {
      await rememberAccount(t.d);
      await projectWith(t, "why held before", [{ file: t.fixtures.busy(12), at: 0 }]);
      const out = outDir(t);
      // The video is already open in another program when the person exports over it.
      for (const [share, base] of [
        ["Read", "Harbour promo.mp4"],
        ["None", "Grandma Ruth 80th.mp4"],
      ]) {
        const file = path.join(out, base);
        copyFileSync(t.fixtures.red(), file);
        const old = await sha256(file);
        const release = await holdFile(file, share);
        try {
          const a = await attempt(t, file, { overwrite: true, shot: `held-before-${share}` });
          const row = a.card.find((r) => r.name === base);
          t.check(
            `held (${share}) before Export: it says why`,
            (row?.text ?? a.end.error ?? "").includes(SAYS.storage),
            row?.text ??
              `no card; dialog: ${a.end.error}; details: ${(a.end.details ?? "").slice(0, 200)}`,
          );
          t.check(
            `held (${share}) before Export: Try again and Save somewhere else`,
            !!row?.tryAgain && !!row?.elsewhere,
            row?.text ?? "no card",
          );
        } catch (e) {
          t.note(`held (${share}) before Export: ${e.message.slice(0, 600)}`);
          await t.shot(`held-before-${share}-stuck`);
          await pressInDialog(t.d, "Close").catch(() => {});
        } finally {
          await release();
        }
        t.check(
          `held (${share}) before Export: the old file is untouched`,
          (await sha256(file)) === old,
        );
      }
    },
  },
  {
    name: "why-held-both",
    group: "why",
    named: true,
    // The old video is opened with no sharing before Export, or right after Save As (before the app looks at it): the card
    // says why, and each of its buttons works.
    async run(t) {
      await rememberAccount(t.d);
      const out = outDir(t, "Client Acme folder");
      for (const [when, button, base] of [
        ["before Export", "elsewhere", "Harbour promo.mp4"],
        ["before Export", "try again", "Grandma Ruth 80th.mp4"],
        ["right after Save As", "try again", "Lakshmi wedding film.mp4"],
        ["right after Save As", "elsewhere", "Zebra quarterly plan.mp4"],
      ]) {
        const label = `held ${when}, ${button}`;
        const tag = `${when.split(" ")[0]}-${button.replace(" ", "-")}`;
        // A project per case: the library names identical renders once, by their content.
        const { p } = await projectWith(t, `why held ${tag}`, [
          { file: t.fixtures.busy(12), at: 0 },
        ]);
        const file = path.join(out, base);
        copyFileSync(t.fixtures.red(), file);
        const old = await sha256(file);
        let release = async () => {};
        let hold = null;
        if (when === "before Export") release = await holdFile(file, "None");
        else hold = await atIpc(t.d, "jobs_prepare_export", () => holdFile(file, "None"));
        const letGo = async () => {
          if (hold) {
            await hold.stop();
            if (hold.ran()) release = await hold.result();
            hold = null;
          }
          const r = release;
          release = async () => {};
          await r();
        };
        try {
          const a = await attempt(t, file, { overwrite: true, shot: `${tag}-failed` });
          await t.shot(`${tag}-card`);
          if (hold) {
            t.check(
              `${label}: the program took the file then`,
              hold.ran(),
              hold.ran() ? "taken at jobs_prepare_export" : "no prepare request",
            );
            await hold.stop();
          }
          const row = a.card.find((r) => r.name === base);
          t.check(
            `${label}: the dialog says Failed`,
            a.end.status === "Failed" && !a.end.saved,
            a.end.status,
          );
          t.check(
            `${label}: the card says why`,
            !!row?.text.includes(SAYS.storage),
            row?.text ?? "",
          );
          t.check(
            `${label}: and so do the dialog and its queue row`,
            a.end.error === SAYS.storage &&
              a.end.queue.some((r) => r.name === base && r.text.includes(SAYS.storage)),
            `${a.end.error} | ${short(a.end.queue)}`,
          );
          t.check(
            `${label}: no raw error text on the card face or in the dialog`,
            !!row && !isRaw(row.text) && !isRaw(a.end.error ?? ""),
            row?.text ?? "",
          );
          t.check(
            `${label}: Try again and Save somewhere else`,
            !!row?.tryAgain && !!row?.elsewhere,
            row?.text ?? "no card",
          );
          if (button === "try again" && row?.tryAgain) {
            const before = mp4s(out);
            const r = await pressTryAgain(t, base);
            let added = mp4s(out).filter((n) => !before.includes(n));
            if (!added.length) {
              const still = r.card.find((x) => x.name === base);
              await t.shot(`${tag}-try-again-held`);
              t.check(
                `${label}: Try again with the file still held says why again, in plain words`,
                !!still?.text.includes(SAYS.storage) && !isRaw(still.text) && still.tryAgain,
                still?.text ?? short(r.card),
              );
              await letGo();
              await pressTryAgain(t, base);
              added = mp4s(out).filter((n) => !before.includes(n));
            } else t.note(`${label}: Try again with the file held saved ${added.join(", ")}`);
            const got = added.length
              ? whole(path.join(out, added[0]), 12)
              : { ok: false, detail: "nothing delivered" };
            const card = await rows(t.d);
            await t.shot(`${tag}-try-again-done`);
            t.check(
              `${label}: Try again delivers the whole video`,
              added.length === 1 && got.ok,
              `${got.detail}; ${short(card)}`,
            );
            if (got.ok) await savedAndFiled(t, p, path.join(out, added[0]), `${label} done`, card);
          }
          if (button === "elsewhere" && row?.elsewhere) {
            const other = outDir(t, `elsewhere ${tag}`);
            const r = await pressElsewhere(t, base, other, `${tag}-elsewhere`);
            const got = whole(path.join(other, base), 12);
            t.check(
              `${label}: Save somewhere else delivers the whole video there`,
              got.ok,
              got.detail,
            );
            if (got.ok) await savedAndFiled(t, p, path.join(other, base), `${label} done`, r.card);
          }
        } catch (e) {
          await t.shot(`${tag}-stuck`);
          t.check(`${label}: ran to its end`, false, e.message.slice(0, 600));
          await pressInDialog(t.d, "Close").catch(() => {});
        } finally {
          await letGo();
        }
        t.check(`${label}: the old file is untouched`, (await sha256(file)) === old);
        await clearCard(t.d);
      }
    },
  },
  {
    name: "why-held-later-look",
    group: "why",
    named: true,
    // A kept film is saved somewhere else while the library can't be written, so only a later look (the page loaded again)
    // files it: it must file the saved video, never the kept one's `kept:` id (a822aec3).
    async run(t) {
      await rememberAccount(t.d);
      const { p } = await projectWith(t, "why later look", [{ file: t.fixtures.busy(30), at: 0 }]);
      const dir = outDir(t, "Client Acme folder");
      const base = "Birthday film.mp4";
      const file = path.join(dir, base);
      copyFileSync(t.fixtures.red(), file);
      const library = path.join(p.dir, "internals", "library.json");
      let undoFile = async () => {};
      let hold = null;
      let releaseLibrary = async () => {};
      try {
        const a = await attempt(t, file, {
          overwrite: true,
          during: async () => (undoFile = await holdFile(file, "None")),
        });
        const row = a.card.find((r) => r.name === base);
        t.check(
          "the film is kept",
          !!row?.text.includes(SAYS.kept) && row.elsewhere,
          row?.text ?? "",
        );
        if (!row?.elsewhere) return;
        hold = await atIpc(t.d, "jobs_publish_export", () => holdFile(library, "None"));
        const other = outDir(t, "elsewhere");
        const r = await pressElsewhere(t, base, other, "saved-while-library-held");
        await hold.stop();
        if (hold.ran()) releaseLibrary = await hold.result();
        const saved = path.join(other, base);
        const got = whole(saved, 30);
        t.check(
          "the copy is saved where picked, and the card says so",
          got.ok && r.card.some((x) => x.text.includes(`Exported “${base}”`)),
          `${got.detail}; ${short(r.card)}`,
        );
        await releaseLibrary();
        releaseLibrary = async () => {};
        await sleep(1000);
        const then = await recordsOf(t.d, saved);
        t.check(
          "set up: the library could not file it then, and the app process's record is not finished",
          hold.ran() && libraryEntries(p, saved).length === 0 && then.length === 1 && !then[0].done,
          short(then),
        );
        await pressInDialog(t.d, "Close").catch(() => {});
        const at = await t.d.eval("location.pathname");
        await t.d.eval("setTimeout(() => location.reload(), 100), 'reloading'").catch(() => {});
        await sleep(3000);
        const d = await t.app.alive();
        await d.waitFor(
          `[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')`,
          180_000,
        );
        t.note(`loaded again at ${at} -> ${await d.eval("location.pathname")}`);
        for (let i = 0; i < 80 && !libraryEntries(p, saved).length; i++) await sleep(250);
        await sleep(2000);
        const after = await recordsOf(d, saved);
        const card = await rows(t.d);
        await t.shot("after-later-look");
        const entries = libraryEntries(p, saved);
        t.check(
          "the later look files the saved video in the library, under an id of its own",
          entries.length === 1 &&
            !/^kept:/.test(entries[0].id) &&
            !libraryText(p).includes("kept:"),
          short(entries.map((c) => ({ id: c.id, filename: c.filename, source: c.source?.kind }))),
        );
        const tile = await t.d.eval(
          `[...document.querySelectorAll('[title]')].some((e) => (e.getAttribute('title') ?? '').split('\\n')[0] === ${JSON.stringify(base)})`,
        );
        t.check("and shows its tile", tile, tile ? "tile shown" : "no tile");
        t.check(
          "the app process's record is finished",
          after.every((r) => r.done),
          short(after),
        );
        t.note(`card after the later look: ${short(card)}`);
        if (entries.length !== 1) return;
        // The person uses the film the later look filed: it goes on the timeline and exports.
        t.note(`library path: ${entries[0].path}`);
        await place(d, p, entries[0], "v1", 900);
        await t.shot("used-on-timeline");
        const used = path.join(outDir(t), "Birthday film used.mp4");
        const u = await attempt(t, used, { shot: "used-exported" });
        const made = u.end.status === "Done" ? whole(used, 30 + probe(saved).duration) : null;
        t.check(
          "the filed film exports again from the timeline, whole",
          !!made?.ok,
          made?.detail ?? `${u.end.status}: ${u.end.error}; ${(u.end.details ?? "").slice(0, 600)}`,
        );
      } finally {
        await hold?.stop();
        await releaseLibrary();
        await undoFile();
      }
    },
  },
  {
    name: "why-healthy-1080p",
    group: "why",
    named: true,
    // Everything a healthy 1080p export says, noted to be compared with the released build's.
    async run(t) {
      await rememberAccount(t.d);
      await projectWith(t, "why healthy 1080p", [{ file: t.fixtures.busy(12), at: 0 }]);
      const file = path.join(outDir(t), "Healthy 1080p.mp4");
      await clearCard(t.d);
      await notices(t.d);
      await openExportDialog(t.d);
      t.note(`dialog before: ${(await dialogState(t.d)).all.replace(/\s+/g, " ")}`);
      const t0 = performance.now();
      await startExport(t.d, t.pid, file);
      const q = await waitForQuestion(t.d, null, 3000);
      t.check("nothing is asked", !q, q?.title ?? "");
      const end = await waitForEnd(t.d, { ms: 300_000 });
      t.time("export.healthy.to-done", performance.now() - t0, { timelineSeconds: 12 });
      await t.shot("done-dialog");
      t.note(`dialog after: ${end.all.replace(/\s+/g, " ")}`);
      await pressInDialog(t.d, "Close");
      const card = await settle(t.d);
      await t.shot("done-card");
      t.note(`card: ${short(card)}; notices: ${short(await notices(t.d))}`);
      const got = whole(file, 12);
      t.check("exported whole", end.status === "Done" && !end.error && got.ok, got.detail);
      t.check(
        "the card says it is saved and nothing else went wrong",
        card.length === 1 &&
          card[0].text.includes("Exported “Healthy 1080p.mp4”") &&
          !card[0].tryAgain,
        short(card),
      );
    },
  },
  {
    name: "why-elsewhere-name-taken",
    group: "why",
    named: true,
    // The folder picked by Save somewhere else already has a file of that name: it is kept, after a new render and for a
    // kept film alike.
    async run(t) {
      await rememberAccount(t.d);
      for (const [label, share, base] of [
        ["a new render", "Read", "Harbour promo.mp4"],
        ["the kept film", "None", "Birthday film.mp4"],
      ]) {
        const { p } = await projectWith(t, `why elsewhere ${share}`, [
          { file: t.fixtures.busy(30), at: 0 },
        ]);
        const file = path.join(outDir(t, "Client Acme folder"), base);
        copyFileSync(t.fixtures.red(), file);
        const other = outDir(t, `has one already ${share}`);
        const theirs = path.join(other, base);
        copyFileSync(t.fixtures.blue(), theirs);
        const was = await sha256(theirs);
        let release = async () => {};
        try {
          const a = await attempt(t, file, {
            overwrite: true,
            during: async () => (release = await holdFile(file, share)),
          });
          const row = a.card.find((r) => r.name === base);
          t.check(`${label}: offers Save somewhere else`, !!row?.elsewhere, row?.text ?? "no row");
          if (!row?.elsewhere) continue;
          const r = await pressElsewhere(t, base, other, `${share}-picked-has-one`);
          t.check(
            `${label}: the file already there is untouched`,
            existsSync(theirs) && (await sha256(theirs)) === was,
            readdirSync(other).join(", "),
          );
          const added = mp4s(other).filter((n) => n !== base);
          const got =
            added.length === 1
              ? whole(path.join(other, added[0]), 30)
              : { ok: false, detail: `new files: ${added.join(", ") || "none"}` };
          t.check(`${label}: saved whole beside it`, got.ok, `${got.detail}; ${short(r.card)}`);
          if (got.ok)
            await savedAndFiled(t, p, path.join(other, added[0]), `${label} beside`, r.card);
        } finally {
          await release();
        }
        await clearCard(t.d);
      }
    },
  },
  cannotSave({
    name: "why-read-only",
    base: "Grandma Ruth 80th.mp4",
    existing: true,
    cause: async (file) => readOnly(file),
  }),
  cannotSave({
    name: "why-folder-refuses",
    base: "Lakshmi wedding film.mp4",
    existing: false,
    cause: async (_file, dir) => denyWrites(dir),
    elsewhereRefusesToo: true,
  }),
  {
    name: "why-name-taken",
    group: "why",
    named: true,
    async run(t) {
      await rememberAccount(t.d);
      await projectWith(t, "why name taken", [{ file: t.fixtures.busy(30), at: 0 }]);
      const dir = outDir(t, "Client Acme folder");
      const red = await sha256(t.fixtures.red());
      const green = await sha256(t.fixtures.green());

      // A new name; while it renders, someone puts a file of that name there. art-daddy/artdaddy#318 lets a fresh
      // Save As replace what is at its name, so what happens here is recorded, not judged.
      const file = path.join(dir, "Harbour promo.mp4");
      const a = await attempt(t, file, {
        during: async () => {
          copyFileSync(t.fixtures.red(), file);
        },
        shot: "fresh",
      });
      t.note(
        `fresh Save As, a file put there ${a.late ? "after the render" : "during the render"}: ${
          (await sha256(file)) === red ? "kept" : "replaced"
        }; ${a.end.status}; folder: ${mp4s(dir).join(", ")}`,
      );
      t.note(`the dialog's details: ${(a.end.all ?? "").replace(/\s+/g, " ").slice(0, 400)}`);

      // A failed save, then Try again; while that renders, someone puts a file of the name there.
      const second = path.join(dir, "Harbour promo final.mp4");
      copyFileSync(t.fixtures.red(), second);
      let release = async () => {};
      try {
        const b = await attempt(t, second, {
          overwrite: true,
          during: async () => (release = await holdFile(second, "Read")),
        });
        await release();
        rmSync(second, { force: true });
        const row = b.card.find((r) => r.name === path.basename(second));
        if (!row?.tryAgain)
          return t.check("Try again is offered for the second failure", false, short(b.card));
        await t.d.click(`button[aria-label="try again ${path.basename(second)}"]`);
        await t.d
          .waitFor(
            `!!document.querySelector('[aria-label="exports"] button[aria-label^="cancel "]')`,
            30_000,
          )
          .catch(() => {});
        await sleep(500);
        copyFileSync(t.fixtures.green(), second);
        const rendering = exportProcesses().length;
        const card = await settle(t.d);
        t.note(
          `the file was put there while ${rendering} encoder(s) ran; card: ${short(card)}; folder: ${mp4s(dir).join(", ")}`,
        );
        t.check(
          "a file put under the name while Try again renders is not replaced",
          (await sha256(second)) === green,
          mp4s(dir).join(", "),
        );
      } finally {
        await release();
      }
    },
  },
  {
    name: "why-clip-moved",
    group: "why",
    named: true,
    async run(t) {
      await rememberAccount(t.d);
      const p = await t.project("why clip moved");
      const long = t.fixtures.busy(30);
      const lib = await importFiles(t.d, p, [long]);
      await place(t.d, p, lib[path.basename(long)], "v1", 0);
      const footage = outDir(t, "footage");
      const source = path.join(footage, "Grandma garden take.mp4");
      copyFileSync(t.fixtures.blue(), source);
      await openMenu(t.d, "File", "Import Media…");
      const picked = await dialogAsync(t.pid, [
        "-Kind",
        "save",
        "-Title",
        "Link media*",
        "-Path",
        source,
        "-TimeoutMs",
        "60000",
      ]);
      if (!picked.ok) throw new Error(`Import Media: ${picked.reason}`);
      let entry = null;
      for (let i = 0; i < 400 && !entry; i++) {
        entry = linkedEntry(p, source);
        if (!entry) await sleep(300);
      }
      if (!entry) throw new Error("the linked clip never reached the library");
      await place(t.d, p, entry, "v1", 900);
      const file = path.join(outDir(t), "garden film.mp4");
      const away = `${source}.away`;
      const restore = async () => {
        if (existsSync(away) && !existsSync(source)) renameSync(away, source);
      };
      const judge = (label, target, a) => {
        const row = a.card.find((r) => r.name === path.basename(target));
        t.check(
          `${label}: the export fails (nothing is delivered)`,
          a.end.status === "Failed" && !existsSync(target),
          a.end.status,
        );
        t.check(
          `${label}: it says the clips couldn't be read`,
          (row?.text ?? a.end.error ?? "").includes(SAYS.source),
          row?.text ?? `no row; dialog: ${a.end.error}`,
        );
        t.note(`${label}: card buttons: tryAgain=${row?.tryAgain} elsewhere=${row?.elsewhere}`);
        return row;
      };
      try {
        // The app may still be reading the new clip (thumbnails, waveform): wait until Windows lets it go.
        for (let i = 0; ; i++) {
          try {
            renameSync(source, away);
            break;
          } catch (e) {
            if (!["EBUSY", "EPERM", "EACCES"].includes(e.code) || i >= 120) throw e;
            await sleep(500);
          }
        }
        try {
          const a = await attempt(t, file, { shot: "clip-moved-before" });
          const row = judge("moved before Export", file, a);
          await restore();
          if (row?.tryAgain) {
            await pressTryAgain(t, path.basename(file));
            const got = whole(file, 33);
            t.check("with the clip back, Try again delivers the video", got.ok, got.detail);
          }
        } catch (e) {
          await t.shot("clip-moved-before-stuck");
          t.check("moved before Export: it says the clips couldn't be read", false, e.message);
          await pressInDialog(t.d, "Close").catch(() => {});
          await restore();
        }

        const during = path.join(outDir(t), "garden film during.mp4");
        let moved = false;
        const b = await attempt(t, during, {
          during: async () => {
            try {
              renameSync(source, away);
              moved = true;
              t.note("the clip was moved away while the first part rendered");
            } catch (e) {
              t.note(`the clip could not be moved while rendering: ${e.message}`);
            }
            return restore;
          },
          shot: "clip-moved-during",
        });
        if (moved && !b.late) judge("moved while it renders", during, b);
        else
          t.note(
            `moved while it renders: not judged (${b.late ? "the render was over first" : "Windows would not move a file the render held"}); ${b.end.status}`,
          );
      } finally {
        await restore();
      }
    },
  },
  {
    name: "why-helper-blocked",
    group: "why",
    named: true,
    async run(t) {
      const staged = process.env.ARTDADDY_QA_EXPORT_EXE;
      if (!staged)
        return t.notRun(
          "needs a staged build (ARTDADDY_QA_EXPORT_EXE): the helpers beside it are swapped for a stand-in",
        );
      await rememberAccount(t.d);
      const stage = path.dirname(staged);
      const tools = ["artdaddy-ffmpeg.exe", "artdaddy-ffprobe.exe"].map((n) => path.join(stage, n));
      const unblock = () => {
        for (const f of tools) {
          if (!existsSync(`${f}.real`)) continue;
          // recursive only so that Node retries a file a stand-in still holds for a moment.
          rmSync(f, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 });
          renameSync(`${f}.real`, f);
        }
      };
      unblock();
      const standIn = blockedStandIn(t.dir);
      const block = (files) => {
        for (const f of files) {
          renameSync(f, `${f}.real`);
          copyFileSync(standIn, f);
        }
      };
      await projectWith(t, "why blocked", [{ file: t.fixtures.busy(12), at: 0 }]);
      await sleep(4000);
      const out = outDir(t);
      await notices(t.d);
      try {
        for (const [label, files, name] of [
          ["only the encoder blocked", [tools[0]], "Grandma Ruth 80th.mp4"],
          ["both helpers blocked", tools, "Lakshmi wedding film.mp4"],
        ]) {
          block(files);
          const a = await attempt(t, path.join(out, name), { shot: `blocked-${files.length}` });
          const row = a.card.find((r) => r.name === name);
          const note = await notices(t.d);
          await t.shot(`blocked-${files.length}-card`);
          t.note(
            `${label}: dialog "${a.end.error}"; details: ${(a.end.details ?? "").slice(0, 200)}; notices: ${short(note)}`,
          );
          t.check(
            `${label}: the dialog names the blocked video helper`,
            !!a.end.error?.startsWith(SAYS.blocked),
            a.end.error ?? "",
          );
          if (row)
            t.check(
              `${label}: the card names it and offers no Try again`,
              row.text.includes(SAYS.blocked) && !row.tryAgain && !row.elsewhere,
              row.text,
            );
          else t.note(`${label}: no card row for it (failed before it was queued)`);
          t.check(
            `${label}: nothing delivered, nothing half-made`,
            !existsSync(path.join(out, name)) && partialsIn(out).length === 0,
            readdirSync(out).join(", "),
          );
          unblock();
          await sleep(1000);
        }
        const ok = await attempt(t, path.join(out, "after unblock.mp4"));
        t.check(
          "once the helper runs again, an export works without restarting the app",
          ok.end.status === "Done",
          ok.end.status,
        );
      } finally {
        unblock();
      }
    },
  },
  {
    name: "why-space",
    group: "why",
    named: true,
    async run(t) {
      await projectWith(t, "why space", [{ file: t.fixtures.busy(12), at: 0 }]);
      const out = outDir(t);
      await learn(t, out);
      const saved = await t.d.eval(`localStorage.getItem('artdaddy-export-calibration-v4')`);
      await t.d
        .eval(`import('/src/store/exportJob.ts').then((m) => { const s = m.useExportJob.getState();
        s.rememberCalibration({ ...s.calibrations[s.calibrations.length - 1], finalBytes: 1e9, temporaryBytes: 2e9 }); return s.calibrations.length; })`);
      const native = await t.d.eval(
        `window.__TAURI_INTERNALS__.invoke('jobs_export_resources', { destination: ${JSON.stringify(path.join(out, "x.mp4"))} })`,
      );
      t.note(`this PC's real figures for the output folder: ${JSON.stringify(native)}`);
      const A = "aaaaaaaaaaaaaaaa";
      const B = "bbbbbbbbbbbbbbbb";
      const two = (destination, scratch) => ({
        destination_volume: A,
        scratch_volume: B,
        destination_free_bytes: destination,
        scratch_free_bytes: scratch,
      });
      const one = (free) => ({
        destination_volume: A,
        scratch_volume: A,
        destination_free_bytes: free,
        scratch_free_bytes: free,
      });
      const cases = [
        ["two drives, each with room for its part", two(1.5e9, 2.5e9), null],
        [
          "two drives, the file's drive too small",
          two(5e8, 2.5e9),
          "Not enough space for the exported file",
        ],
        ["two drives, the working drive too small", two(1.5e9, 1.5e9), "Not enough working space"],
        ["one drive without room for both", one(2.5e9), "Not enough space for the exported file"],
        ["one drive with room for both", one(5e9), null],
      ];
      try {
        for (const [i, [label, figures, title]] of cases.entries()) {
          const file = path.join(out, `space ${i}.mp4`);
          const undo = await pcSays(t.d, figures);
          try {
            await openExportDialog(t.d);
            await startExport(t.d, t.pid, file);
            const q = await waitForQuestion(t.d, null, 10_000);
            t.note(`${label}: ${q ? `${q.title} | ${q.text}` : "no question"}`);
            t.check(
              `${label}: ${title ? `asks "${title}" before anything starts` : "no question"}`,
              (q?.title ?? null) === title,
              q?.title ?? "no question",
            );
            if (q) {
              t.check(
                `${label}: nothing is encoding and nothing is written while it asks`,
                exportProcesses().length === 0 && !existsSync(file) && partialsIn(out).length === 0,
                readdirSync(out).join(", "),
              );
              if (i === 1) await t.shot("space-question");
              await answer(t.d, "Cancel");
              await sleep(1000);
              await pressInDialog(t.d, "Close").catch(() => {});
            } else await stopIt(t);
          } finally {
            await undo();
          }
        }
      } finally {
        await t.d.eval(`(() => { const v = ${JSON.stringify(saved)};
          if (v === null) localStorage.removeItem('artdaddy-export-calibration-v4'); else localStorage.setItem('artdaddy-export-calibration-v4', v);
          return import('/src/store/exportJob.ts').then((m) => { m.useExportJob.setState({ calibrations: JSON.parse(v ?? '[]') }); return 'ok'; }); })()`);
      }
    },
  },
  {
    name: "why-healthy",
    group: "why",
    named: true,
    async run(t) {
      await rememberAccount(t.d);
      await projectWith(t, "why healthy", [{ file: t.fixtures.busy(12), at: 0 }]);
      const out = outDir(t);
      const healthy = async (label, file, seconds, size, { overwrite = false } = {}) => {
        await openExportDialog(t.d);
        await startExport(t.d, t.pid, file, { overwrite });
        const q = await waitForQuestion(t.d, null, 3000);
        t.check(`${label}: nothing is asked`, !q, q?.title ?? "");
        if (q) await answer(t.d, "Start anyway");
        const end = await waitForEnd(t.d, { ms: 300_000 });
        await pressInDialog(t.d, "Close");
        const got = existsSync(file) ? whole(file, seconds) : { ok: false, detail: "no file" };
        t.check(
          `${label}: exported`,
          end.status === "Done" && got.ok,
          `${end.status} ${end.error ?? ""} ${got.detail}`,
        );
        if (size && got.ok)
          t.check(
            `${label}: ${size}`,
            `${probe(file).video.width}x${probe(file).video.height}` === size,
            got.detail,
          );
      };
      await healthy("1080p mp4", path.join(out, "Healthy 1080p.mp4"), 12, "1920x1080");
      const old = path.join(out, "Healthy replace.mp4");
      copyFileSync(t.fixtures.red(), old);
      const oldHash = await sha256(old);
      await healthy("replacing a file nobody holds", old, 12, null, { overwrite: true });
      t.check("replacing a file nobody holds: it was replaced", (await sha256(old)) !== oldHash);

      const letter = [..."QRSTUVWYZ"].find((l) => !existsSync(`${l}:\\`));
      const target = outDir(t, "usb stick");
      run("subst.exe", [`${letter}:`, target]);
      try {
        await healthy(
          `a drive letter (${letter}:)`,
          `${letter}:\\To the drive.mp4`,
          12,
          "1920x1080",
        );
      } finally {
        run("subst.exe", [`${letter}:`, "/D"]);
      }

      const bundle = path.join(out, "Healthy bundle.zip");
      await openMenu(t.d, "File", "Export Project Bundle (.zip)…");
      const picked = await dialogAsync(t.pid, [
        "-Kind",
        "save",
        "-Title",
        "Export project bundle",
        "-Path",
        bundle,
        "-TimeoutMs",
        "60000",
      ]);
      if (!picked.ok) throw new Error(`the bundle's Save As: ${picked.reason}`);
      for (let i = 0; i < 100 && !existsSync(bundle); i++) await sleep(200);
      await sleep(1000);
      const listing = spawnSync("tar.exe", ["-tf", bundle], {
        encoding: "utf8",
        windowsHide: true,
      });
      t.check(
        "the project bundle (.zip) is written and lists its files",
        listing.status === 0 && /timeline\.json/.test(listing.stdout),
        (listing.stdout || listing.stderr).replace(/\s+/g, " ").slice(0, 300),
      );

      await projectWith(t, "why healthy 4k", [{ file: t.fixtures.busy4k(10), at: 0 }]);
      await healthy("4K mp4", path.join(out, "Healthy 4K.mp4"), 10, "3840x2160");
    },
  },
  {
    name: "why-reports",
    group: "why",
    named: true,
    async run(t) {
      await rememberAccount(t.d);
      const bodies = await t.d
        .eval(`Promise.all([import('/src/api/exportOutbox.ts'), import('/src/api/exportEvents.ts')]).then(([o, e]) =>
        o.pendingReports().map((r) => e.wireBody(e.composeBody(r.body) ?? r.body)))`);
      writeFileSync(path.join(t.dir, "outbox-wire.json"), JSON.stringify(bodies, null, 2));
      const failed = bodies.filter((b) => b.status === "failed");
      t.note(
        `${bodies.length} reports wait in the outbox, ${failed.length} failed; reasons: ${[...new Set(failed.map((b) => b.reason_code))].join(", ")}`,
      );
      for (const b of failed) t.note(`${b.reason_code}: ${b.error}`);
      t.check("there are failure reports to read", failed.length > 0, `${failed.length}`);
      const forbidden = new RegExp(
        `Zebra|quarterly|Acme|Lakshmi|Grandma|\\bRuth\\b|Harbour|garden|wedding|${process.env.USERNAME}|${/\\Users\\|\b[A-Z]:[\\/](?!\/)/.source}`,
        "i",
      );
      // Judged on each text value, not on its JSON: a JSON newline after "failed:" reads like a drive path.
      const leaks = (value) =>
        typeof value === "string"
          ? forbidden.test(value)
          : !!value && typeof value === "object" && Object.values(value).some(leaks);
      const leaking = bodies.filter(leaks);
      t.check(
        "no report carries a file name, a folder name or a path",
        leaking.length === 0,
        JSON.stringify(leaking.slice(0, 3)).slice(0, 600),
      );

      // The same reports as they leave: capture the POSTs (to the loopback stand-in) with a token set for the flush.
      const sent = [];
      t.d.onEvent = (m) => {
        if (
          m.method === "Network.requestWillBeSent" &&
          /\/telemetry\/export$/.test(m.params.request.url)
        )
          sent.push({ url: m.params.request.url, body: m.params.request.postData ?? "" });
      };
      try {
        await t.d.cdp.send("Network.enable", { maxPostDataSize: 65536 });
        await t.d.eval(
          `import('/src/api/auth.ts').then((m) => { window.__qaUndo = m.setClerkTokenProvider(async () => 'qa-fake-token'); return 'ok'; })`,
        );
        await t.d.eval(
          `import('/src/api/exportEvents.ts').then((m) => m.flushExportReports()).then(() => 'ok')`,
        );
        await sleep(3000);
      } finally {
        await t.d.eval(`(window.__qaUndo?.(), 'ok')`);
        await t.d.cdp.send("Network.disable").catch(() => {});
        t.d.onEvent = null;
      }
      writeFileSync(path.join(t.dir, "sent.json"), JSON.stringify(sent, null, 2));
      t.note(
        `${sent.length} report POSTs captured, to ${[...new Set(sent.map((s) => new URL(s.url).host))].join(", ")}`,
      );
      const parsed = (body) => {
        try {
          return JSON.parse(body);
        } catch {
          return body;
        }
      };
      if (sent.length)
        t.check(
          "what was sent carries no file name, folder name or path",
          !sent.some((s) => leaks(parsed(s.body))),
          sent
            .map((s) => s.body)
            .join(" ")
            .slice(0, 600),
        );
    },
  },
];

/** The library entry linked to `source`, once the app has saved it. */
function linkedEntry(project, source) {
  try {
    const clips =
      JSON.parse(readFileSync(path.join(project.dir, "internals", "library.json"), "utf8")).clips ??
      [];
    return clips.find((c) => path.resolve(String(c.path)) === path.resolve(source)) ?? null;
  } catch {
    return null;
  }
}
