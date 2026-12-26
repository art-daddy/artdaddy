// A finished video is checked before it is saved, and is not thrown away unchecked (art-daddy/artdaddy#318, backlog#545),
// judged on the files and on what the app says. The app is not modified: a step of an export is held where the page asks the
// app process for it (CDP Fetch on Tauri's `http://ipc.localhost/<cmd>`), the disk is changed, and the request goes on as it
// was. Crashes are the app's own process killed; a drive that goes away is a `subst` drive removed.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs finished
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { CDP_PORT } from "../app.mjs";
import { cardState, DIALOG, dialogState, lockFile, nativeDialog, openExportDialog, startExport, waitForEnd } from "../journey.mjs";
import { decodesCleanly, ffmpeg, partialsIn, probe, sha256 } from "../media.mjs";
import { mcpClient } from "../mcp.mjs";
import { outDir, projectWith } from "./01-dialog.mjs";
import { addClips, clipsOn, importLinked, savedClips } from "./14-streamed-read.mjs";

const OVER = ["done", "failed", "cancelled", "declined"];
const flat = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** nativeDialog without blocking this process: the page server runs in it (journey.mjs saveAsAsync), and the close handler
 *  may import a module before it asks, which a blocked server cannot serve until the wait gives up. */
function dialogAsync(pid, args) {
  const script = path.join(import.meta.dirname, "..", "nativeDialog.ps1");
  return new Promise((resolve) => {
    const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-ProcessId", String(pid), ...args], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("close", () => {
      try {
        resolve(JSON.parse(out.trim().split(/\r?\n/).pop()));
      } catch {
        resolve({ ok: false, reason: `nativeDialog.ps1 printed: ${out.slice(0, 400)}` });
      }
    });
  });
}

async function shot(t, name) {
  try {
    await t.shot(name);
    if (process.env.QA_RUN_DIR) copyFileSync(path.join(t.dir, `${name}.png`), path.join(process.env.QA_RUN_DIR, `${t.result.name}-${name}.png`));
  } catch (e) {
    t.note(`screenshot ${name}: ${e.message}`);
  }
}

async function until(t, fn, ms, every = 500) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await t.sleep(every);
  }
}

function holderOf19787() {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-NetTCPConnection -LocalPort 19787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"], { encoding: "utf8", windowsHide: true });
  return Number(r.stdout.trim()) || null;
}

/** The app's MCP door, once it is this run's app that holds it (after a relaunch it opens a moment later). A client
 *  kept across a relaunch signs in again to the new app. */
async function door(t) {
  let pid = null;
  let inner = null;
  const connected = async () => {
    if (pid === t.pid) return inner;
    const end = Date.now() + 90_000;
    while (holderOf19787() !== t.pid) {
      if (Date.now() > end) throw new Error(`MCP port 19787 is not this run's app (holder ${holderOf19787()}, app ${t.pid})`);
      await t.sleep(1000);
    }
    inner = await mcpClient();
    pid = t.pid;
    return inner;
  };
  await connected();
  return { call: async (name, args) => (await connected()).call(name, args) };
}

async function call(client, name, args) {
  const r = await client.call(name, args);
  if (!r || r.ok === false || r.error) throw new Error(`${name}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
}

async function answerIfAsked(t) {
  const sel = '[data-export-question] button, [aria-label="export question"] button';
  const asked = await t.d
    .eval(`document.querySelector('[data-export-question], [aria-label="export question"]')?.innerText ?? null`)
    .catch(() => null);
  if (!asked) return false;
  t.note(`the app asked: ${flat(asked).slice(0, 200)}`);
  await t.sleep(700);
  for (const label of ["Continue", "Continue anyway"])
    if (await t.d.clickText(label, { sel, ms: 1000 }).then(() => true, () => false)) return true;
  return false;
}

async function rows(client) {
  return (await call(client, "manage_exports", { action: "list" })).exports ?? [];
}

/** The rows of these exports once each has ended (or as they are after `ms`). */
async function ended(t, client, ids, ms = 600_000) {
  const end = Date.now() + ms;
  for (;;) {
    const list = await rows(client);
    const mine = ids.map((id) => list.find((r) => r.job_id === id));
    if (mine.every((r) => r && OVER.includes(r.state)) || Date.now() > end) return mine;
    await answerIfAsked(t);
    await t.sleep(1500);
  }
}

/** Ask the app for an export as an outside assistant does; each file it will make, with its job. */
async function exportOne(client, args) {
  const r = await call(client, "export", args);
  return (r.exports ?? [r]).map((e) => ({ id: e.job_id, name: e.saved_to }));
}

/** What the card above the chat box says of a finished export of this name (its whole row), or null. */
function cardRow(d, name) {
  return d.eval(`(() => {
    const b = [...document.querySelectorAll('[aria-label="exports"] button')].find((x) => x.getAttribute('aria-label') === ${JSON.stringify(`dismiss ${name}`)});
    return b ? b.parentElement.innerText.replace(/\\s+/g, ' ').trim() : null;
  })()`);
}

const partialsOf = (dir, name) => partialsIn(dir).filter((n) => n.startsWith(`.${name}.`));

/** The app process dies at once, as a crash does. The debugging connection is not closed first (closing it would let the
 *  held requests through), and the next start waits until the dead page's debugging port is gone. */
async function crashApp(t) {
  process.kill(t.pid, "SIGKILL");
  if (!(await t.app.waitExit(15_000))) throw new Error("the app did not die");
  const gone = await until(t, () => fetch(`http://127.0.0.1:${CDP_PORT}/json`).then(() => false, () => true), 30_000, 200);
  if (!gone) throw new Error("the dead app's page still answers");
  try {
    t.app.d?.close();
  } catch {
    /* gone with the app */
  }
}

/** After a start: the project open again, so its exports show on the card. */
async function reopen(t, label) {
  if (await t.d.eval("location.pathname.startsWith('/p/')")) return;
  await t.d.clickText(`sweep_qa-export ${label}`, { sel: "button", ms: 30_000 });
  await t.d.waitFor("!!document.querySelector('[data-track-id]')", 30_000);
}

/** Holds the page's own requests to the app process for `cmds` until they are released (every one past `max` of a command
 *  goes on at once). With stage "Response" the app process has done the step and the page has not heard yet. Tauri sends a
 *  page's requests by postMessage, which cannot be held, once one of its fetches to the app process failed (seen on the
 *  start after a crash); such a page is loaded again, or the app started again, first. */
async function holdIpc(t, cmds, opts) {
  if (!(await holdable(t))) await freshPage(t);
  return intercept(t, cmds, opts);
}

async function freshPage(t) {
  const at = await t.d.eval("location.pathname");
  const shown = async () => {
    await t.d.waitFor("[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')", 180_000);
    if (at.startsWith("/p/")) await t.d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
    await t.sleep(3000);
  };
  t.note("this page's requests to the app process are not fetches; loading it again");
  await t.d.eval("void setTimeout(() => location.reload(), 100)");
  await t.sleep(3000);
  await shown();
  if (await holdable(t)) return;
  t.note("still not fetches after loading it again; starting the app again");
  nativeDialog(t.pid, ["-Kind", "close"]);
  if (!(await t.app.waitExit(30_000))) await t.app.stop();
  await t.app.launch("for requests that can be held");
  if (at !== "/") await t.d.eval(`(history.pushState(null, '', ${JSON.stringify(at)}), dispatchEvent(new PopStateEvent('popstate')), true)`);
  await shown();
  if (!(await holdable(t))) throw new Error("the page's requests to the app process cannot be held");
}

async function holdable(t) {
  const probe = await intercept(t, ["jobs_verify_export"]);
  try {
    await t.d.eval("void window.__TAURI_INTERNALS__.invoke('jobs_verify_export', { id: 'qa318-probe' }).catch(() => {})");
    return !!(await until(t, () => probe.held.length, 5000, 100));
  } finally {
    await probe.stop();
  }
}

async function intercept(t, cmds, { stage = "Request", max = 1 } = {}) {
  const d = t.d;
  const held = [];
  let stopped = false;
  const goOn = (requestId, response) => d.cdp.send(response ? "Fetch.continueResponse" : "Fetch.continueRequest", { requestId }).catch(() => {});
  const onEvent = async (m) => {
    if (m.method !== "Fetch.requestPaused") return;
    const { requestId, request, responseStatusCode } = m.params;
    const response = responseStatusCode !== undefined;
    const cmd = /ipc\.localhost\/([^/?#]+)/.exec(request.url)?.[1];
    if (stopped || request.method !== "POST" || !cmds.includes(cmd) || held.filter((h) => h.cmd === cmd).length >= max) {
      await goOn(requestId, response);
      return;
    }
    held.push({ cmd, requestId, response, released: false });
  };
  d.onEvent = onEvent;
  await d.cdp.send("Fetch.enable", { patterns: cmds.map((c) => ({ urlPattern: `*ipc.localhost/${c}*`, requestStage: stage })) });
  const release = async (h) => {
    if (h.released) return;
    h.released = true;
    await goOn(h.requestId, h.response);
  };
  return {
    held,
    release,
    /** Until `count` requests of `cmd` are held; gives up after `ms`, or after `idle` ms with no new one. */
    async wait(cmd, count = 1, ms = 600_000, idle = ms) {
      const end = Date.now() + ms;
      let seen = 0;
      let since = Date.now();
      for (;;) {
        const mine = held.filter((h) => h.cmd === cmd);
        if (mine.length >= count) return mine;
        if (mine.length > seen) {
          seen = mine.length;
          since = Date.now();
        }
        if (Date.now() > end || Date.now() - since > idle) throw new Error(`${mine.length} of ${count} ${cmd} held`);
        await answerIfAsked(t);
        await t.sleep(250);
      }
    },
    async stop() {
      stopped = true;
      for (const h of held) await release(h);
      await d.cdp.send("Fetch.disable").catch(() => {});
      if (d.onEvent === onEvent) d.onEvent = null;
    },
  };
}

/** The top-level boxes of an MP4: type, where each starts, how long it is. */
function boxes(data) {
  const out = [];
  for (let at = 0; at + 8 <= data.length; ) {
    let size = data.readUInt32BE(at);
    if (size === 1) size = Number(data.readBigUInt64BE(at + 8));
    else if (size === 0) size = data.length - at;
    if (size < 8) break;
    out.push({ type: data.toString("latin1", at + 4, at + 8), at, size });
    at += size;
  }
  return out;
}

const BLOCK = 64 * 1024;
/** What a failing drive or a broken sync leaves: a 64 KB block in the middle of the picture and sound data lost, never
 *  written (zeros) or written twice, or the end of the file cut off. Written in place, so it stays the same file. */
function damage(file, how) {
  const data = readFileSync(file);
  const mdat = boxes(data).filter((b) => b.type === "mdat").sort((a, b) => b.size - a.size)[0];
  if (!mdat || mdat.size < 4 * BLOCK) throw new Error(`${file}: no mdat big enough (${JSON.stringify(boxes(data))})`);
  const mid = mdat.at + Math.floor(mdat.size / 2);
  let out;
  if (how === "lost") out = Buffer.concat([data.subarray(0, mid), data.subarray(mid + BLOCK)]);
  else if (how === "zeroed") {
    out = Buffer.from(data);
    out.fill(0, mid, mid + BLOCK);
  } else if (how === "twice") out = Buffer.concat([data.subarray(0, mid + BLOCK), data.subarray(mid)]);
  else out = data.subarray(0, Math.floor((data.length * 2) / 3));
  writeFileSync(file, out);
  return `${how}: ${data.length} -> ${out.length} bytes`;
}

/** An export whose check is held while `act(partial)` changes the disk; what the app then says of it. */
async function failAtCheck(t, client, args, dir, act) {
  const hold = await holdIpc(t, ["jobs_verify_export"]);
  try {
    const [job] = await exportOne(client, args);
    await hold.wait("jobs_verify_export", 1, 300_000);
    const found = partialsOf(dir, job.name);
    if (found.length !== 1) throw new Error(`${job.name}: ${found.length} partials while the check waits (${readdirSync(dir).join(", ")})`);
    const partial = path.join(dir, found[0]);
    const made = { sha: await sha256(partial), mtimeMs: statSync(partial).mtimeMs };
    await act(partial);
    await hold.release(hold.held[0]);
    const [row] = await ended(t, client, [job.id], 180_000);
    await t.sleep(1500);
    return { job, row, partial, made, card: await cardRow(t.d, job.name) };
  } finally {
    await hold.stop();
  }
}

function ff(args) {
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-y", ...args], { windowsHide: true });
  if (r.status !== 0) throw new Error(`ffmpeg: ${String(r.stderr).slice(-300)}`);
}
function still(t) {
  const file = path.join(t.dir, "still.png");
  if (!existsSync(file)) ff(["-f", "lavfi", "-i", "testsrc2=s=1280x720", "-frames:v", "1", file]);
  return file;
}
function tone(t, seconds) {
  const file = path.join(t.dir, `tone${seconds}.m4a`);
  if (!existsSync(file)) ff(["-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000:duration=${seconds}`, "-c:a", "aac", file]);
  return file;
}

/** The decoder that plays an earlier run's film through before it may be saved (stop-quit's). */
const CHECK_DECODER = "$cmd -like '*qa318-stopquit*' -and $cmd -like '*-xerror*' -and $cmd -like '*0:v:0*' -and $cmd -like '*-f null*'";
/** Suspends the first artdaddy-ffmpeg that passes `when` (a PowerShell test, its command line in $cmd), so what it does
 *  is still under way when the app is stopped or quit. */
const watcher = (when) => `$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Namespace QaWatch -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(System.IntPtr process);'
$seen = @{}
'READY'; [Console]::Out.Flush()
while ($true) {
  foreach ($p in Get-Process -Name artdaddy-ffmpeg) {
    if ($seen[$p.Id]) { continue }
    $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)").CommandLine
    if (-not $cmd) { continue }
    if (${when}) {
      $seen[$p.Id] = $true
      [void][QaWatch.Nt]::NtSuspendProcess($p.Handle)
      "SUSPENDED $($p.Id)"; [Console]::Out.Flush()
    }
  }
  Start-Sleep -Milliseconds 100
}
`;
function watchDecoders(t, when = CHECK_DECODER) {
  const script = path.join(t.dir, "watch-decoder.ps1");
  writeFileSync(script, watcher(when));
  const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  return {
    ready: () => until(t, () => out.includes("READY"), 30_000, 100),
    suspended: () => [...out.matchAll(/SUSPENDED (\d+)/g)].map((m) => Number(m[1])),
    stop: () => child.kill(),
  };
}

const KINDS_OF_DAMAGE = ["lost", "zeroed", "twice", "cut"];
const PLAIN_REFUSAL = "didn't pass ArtDaddy's check";
const KEPT_FILM = "The video is made and kept";
const KEPT_COPY = "The file is copied and kept";
const scenario = (name, run) => ({ name, group: "finished", named: true, needsMcp: true, run });

export const scenarios = [
  scenario("finished-damaged", async (t) => {
    await projectWith(t, "damaged", [{ file: t.fixtures.busy(6), at: 0 }]);
    const out = outDir(t);
    const client = await door(t);
    for (const [i, how] of KINDS_OF_DAMAGE.entries()) {
      const file = path.join(out, `d${i}.mp4`);
      let done = "";
      const r = await failAtCheck(t, client, { output_path: file }, out, (partial) => (done = damage(partial, how)));
      await shot(t, how);
      t.note(`${done}; row ${JSON.stringify(r.row)}; card ${r.card}`);
      t.check(`${how}: the damaged film is refused`, r.row?.state === "failed" && r.row?.failure_code === "verification_failed", `${r.row?.state} ${r.row?.failure_code} ${r.row?.error}`);
      t.check(`${how}: nothing is saved and no partial is left`, !existsSync(file) && partialsOf(out, path.basename(file)).length === 0, `file ${existsSync(file)}; ${partialsIn(out).join(", ")}`);
      t.check(`${how}: the card says why, and not that it was exported`, flat(r.card).includes(PLAIN_REFUSAL) && !/Exported/.test(r.card ?? ""), r.card);
    }

    // Damaged after its check, before it is moved.
    {
      const file = path.join(out, "d4.mp4");
      const hold = await holdIpc(t, ["jobs_publish_export"]);
      try {
        const [job] = await exportOne(client, { output_path: file });
        await hold.wait("jobs_publish_export", 1, 300_000);
        const done = damage(path.join(out, partialsOf(out, job.name)[0]), "zeroed");
        await hold.release(hold.held[0]);
        const [row] = await ended(t, client, [job.id], 180_000);
        await t.sleep(1500);
        const card = await cardRow(t.d, job.name);
        t.note(`damaged between check and save (${done}): row ${JSON.stringify(row)}; card ${card}`);
        t.check("damaged between its check and its save: refused, nothing saved", row?.state === "failed" && !existsSync(file), `${row?.state} ${row?.error}; file ${existsSync(file)}`);
      } finally {
        await hold.stop();
      }
    }

    // The Export dialog with Save As, damaged before its check; then Try again from the card.
    {
      const file = path.join(out, "dialog.mp4");
      const hold = await holdIpc(t, ["jobs_verify_export"]);
      try {
        await openExportDialog(t.d);
        await startExport(t.d, t.pid, file);
        await hold.wait("jobs_verify_export", 1, 300_000);
        damage(path.join(out, partialsOf(out, "dialog.mp4")[0]), "lost");
        await hold.release(hold.held[0]);
        const s = await waitForEnd(t.d, { ms: 180_000 });
        await shot(t, "dialog-refused");
        t.note(`dialog: ${s.status}; error ${flat(s.error)}; details ${flat(s.details)}; lower ${flat(s.lower)}; buttons ${s.buttons?.join(" | ")}`);
        t.check("the Export dialog says Failed, with the reason", s.status === "Failed" && flat(s.error).includes(PLAIN_REFUSAL) && !existsSync(file), `${s.status}: ${flat(s.error)}`);
      } finally {
        await hold.stop();
      }
      await t.d.key("Escape");
      await t.sleep(1000);
      t.note(`card: ${await cardRow(t.d, "dialog.mp4")}`);
      await t.d.clickText("try again dialog.mp4", { sel: '[aria-label="exports"] button', ms: 8000 });
      await until(t, async () => {
        await answerIfAsked(t);
        return (await rows(client)).some((r) => r.filename === "dialog.mp4" && r.state === "done");
      }, 300_000, 1500);
      t.check("Try again after a refused check makes it anew and saves it", existsSync(file) && decodesCleanly(file).ok, JSON.stringify(await rows(client)).slice(-400));
    }
  }),

  scenario("finished-after-crash", async (t) => {
    await projectWith(t, "aftercrash", [{ file: t.fixtures.busy(6), at: 0 }]);
    const out = outDir(t);
    const client = await door(t);
    const hold = await holdIpc(t, ["jobs_verify_export"], { max: 8 });
    const jobs = [];
    for (const [i, how] of KINDS_OF_DAMAGE.entries()) {
      const [job] = await exportOne(client, { output_path: path.join(out, `c${i}.mp4`) });
      jobs.push({ how, ...job });
      if (!(await hold.wait("jobs_verify_export", i + 1, 300_000).catch((e) => (t.note(e.message), null)))) break;
    }
    await crashApp(t);
    const damaged = [];
    for (const j of jobs) {
      const partial = partialsOf(out, j.name)[0];
      if (!partial) {
        t.note(`${j.name}: no partial after the crash`);
        continue;
      }
      t.note(damage(path.join(out, partial), j.how));
      damaged.push({ ...j, sha: await sha256(path.join(out, partial)) });
    }
    t.check("each film was made and left unchecked when the app died", damaged.length === KINDS_OF_DAMAGE.length, `${damaged.length} of ${KINDS_OF_DAMAGE.length}`);
    await t.app.launch("after crash");
    const after = await door(t);
    await reopen(t, "aftercrash");
    await until(t, async () => {
      const list = await rows(after);
      return damaged.every((j) => OVER.includes(list.find((r) => r.filename === j.name)?.state)) || partialsIn(out).length === 0;
    }, 240_000, 1500);
    await t.sleep(5000);
    const list = await rows(after);
    await shot(t, "after");
    for (const j of damaged) {
      const file = path.join(out, j.name);
      const row = list.find((r) => r.filename === j.name);
      const card = await cardRow(t.d, j.name);
      t.note(`${j.name} (${j.how}): row ${JSON.stringify(row)}; card ${card}`);
      const saved = existsSync(file) ? { same: (await sha256(file)) === j.sha, ...decodesCleanly(file) } : null;
      t.check(`${j.how}, after a crash: the next start does not save the damaged film`, !saved || (!saved.same && saved.ok), saved ? `saved ${statSync(file).size} bytes, ${saved.same ? "the damaged bytes" : "new bytes"}; ${saved.ok ? "decodes" : saved.errors}` : "not saved");
      t.check(`${j.how}, after a crash: a damaged film is not called exported`, saved ? !saved.same && saved.ok : row?.state !== "done" && !/Exported/.test(card ?? ""), `${row?.state} ${card}`);
    }
    t.note(`left in the folder: ${readdirSync(out).join(", ") || "nothing"}`);
  }),

  scenario("finished-healthy", async (t) => {
    const { p } = await projectWith(t, "healthy", [{ file: t.fixtures.busy(6), at: 0 }]);
    const out = outDir(t);
    const client = await door(t);
    const [clip] = await savedClips(p, 1, (c) => c.trackKind === "video");
    const sources = [t.fixtures.red(), still(t), tone(t, 4)];
    const refs = [];
    for (const s of sources) refs.push(await importLinked(client, s));
    const file = (n) => path.join(out, n);
    const kinds = [
      { what: "the project's own settings", args: { output_path: file("h0.mp4") }, size: [1920, 1080], fps: 30 },
      { what: "4K asked of a 1080p project (never made bigger), high quality", args: { output_path: file("h1.mp4"), resolution: "2160p", quality: "high" }, size: [1920, 1080], fps: 30 },
      { what: "720p, high, 60 fps", args: { output_path: file("h2.mp4"), resolution: "720p", quality: "high", fps: 60 }, size: [1280, 720], fps: 60 },
      { what: "480p, low, 24 fps", args: { output_path: file("h3.mp4"), resolution: "480p", quality: "low", fps: 24 }, size: [null, 480], fps: 24 },
      { what: "1440p asked of a 1080p project (never made bigger)", args: { output_path: file("h4.mp4"), resolution: "1440p" }, size: [1920, 1080], fps: 30 },
      { what: "a folder", args: { output_dir: outDir(t, "folder") }, dir: path.join(t.dir, "folder"), size: [1920, 1080], fps: 30 },
      { what: "a clip on its own", args: { clip_ids: [clip.id], output_dir: outDir(t, "clips") }, dir: path.join(t.dir, "clips"), size: [1920, 1080], fps: 30 },
      { what: "library files", args: { media_refs: refs, output_dir: outDir(t, "copies") }, dir: path.join(t.dir, "copies"), sources },
    ];
    const judge = async (list) => {
      const jobs = [];
      for (const k of list) {
        const made = await exportOne(client, k.args);
        made.forEach((j, n) => jobs.push({ ...k, ...j, file: path.join(k.dir ?? out, j.name), source: k.sources?.[n] }));
        await answerIfAsked(t);
      }
      const done = await ended(t, client, jobs.map((j) => j.id), 1_800_000);
      for (const [i, j] of jobs.entries()) {
        const row = done[i];
        let detail = `${row?.state} ${row?.error ?? ""}`;
        let ok = row?.state === "done" && existsSync(j.file);
        if (ok && j.source) ok = (await sha256(j.file)) === (await sha256(j.source));
        else if (ok) {
          const info = probe(j.file);
          const decoded = decodesCleanly(j.file);
          const [w, h] = j.size;
          ok = decoded.ok && info.video?.height === h && (!w || info.video?.width === w) && Math.abs(info.video.fps - j.fps) < 0.5 && info.duration > 5.9;
          detail += ` ${info.video?.width}x${info.video?.height}@${info.video?.fps} ${info.duration}s ${decoded.ok ? "decodes" : decoded.errors}`;
        }
        t.check(`healthy, ${j.what}: saved and whole (${path.basename(j.file)})`, ok, detail);
      }
    };
    await judge(kinds);
    const dialog = file("dialog.mp4");
    await openExportDialog(t.d);
    await startExport(t.d, t.pid, dialog);
    const s = await waitForEnd(t.d, { ms: 600_000 });
    t.check("healthy, the Export dialog with Save As: Done and whole", s.status === "Done" && existsSync(dialog) && decodesCleanly(dialog).ok, `${s.status} ${s.error ?? ""}`);
    await t.d.key("Escape");
    await call(client, "set_project_settings", { size: "3840x2160" });
    await judge([
      { what: "a 4K project at its own size, high quality", args: { output_path: file("u0.mp4"), quality: "high" }, size: [3840, 2160], fps: 30 },
      { what: "a 4K project at 1440p", args: { output_path: file("u1.mp4"), resolution: "1440p" }, size: [2560, 1440], fps: 30 },
    ]);
    const left = [out, ...["folder", "clips", "copies"].map((n) => path.join(t.dir, n))].flatMap((d) => partialsIn(d));
    t.check("no partial is left anywhere", left.length === 0, left.join(", "));
  }),

  scenario("finished-healthy-fast", async (t) => {
    await projectWith(t, "fast", [{ file: t.fixtures.busy(30), at: 0 }]);
    const out = outDir(t);
    const file = path.join(out, "fast.mp4");
    await openExportDialog(t.d);
    const offered = await t.d.clickText("Fast", { sel: `${DIALOG} [role=radiogroup] label`, ms: 20_000 }).then(() => true, () => false);
    if (!offered) {
      t.note("the dialog offers no Fast choice (parked in this build, FAST_CHOICE_OFFERED false): not judged");
      await t.d.key("Escape");
      return;
    }
    await startExport(t.d, t.pid, file);
    const s = await waitForEnd(t.d, { ms: 600_000 });
    await shot(t, "fast");
    const whole = existsSync(file) && decodesCleanly(file);
    const x264 = existsSync(file) && readFileSync(file).includes("x264 - core");
    t.note(`Fast: ${s.status} ${s.error ?? ""}; lower ${flat(s.lower)}; x264 in the file ${x264}`);
    t.check("healthy, the dialog's Fast choice: Done, saved and whole", s.status === "Done" && !!whole && whole.ok && partialsIn(out).length === 0, `${s.status} ${s.error ?? ""} ${whole ? whole.errors : "not saved"}`);
    t.check("Fast was encoded by the graphics chip, not x264", existsSync(file) && !x264, `x264 ${x264}`);
    await t.d.key("Escape");
  }),

  scenario("finished-recovery", async (t) => {
    // Healthy films of every shape, made and then left by a crash before (or just after) their check: the next start
    // checks each one (it plays it through) and saves every one.
    const videoClips = (p) => clipsOn(p).filter((c) => c.trackKind === "video");
    const rounds = [
      {
        id: "cuts", size: "1920x1080", clips: 2,
        build: async (client) => {
          const ref = await importLinked(client, t.fixtures.busy(6));
          await addClips(client, [
            { media_ref: ref, timeline_in: 0, source_span: [0, 37 / 30], with_audio: true },
            { media_ref: ref, timeline_in: 50, source_span: [2, 2 + 41 / 30], with_audio: true },
          ]);
        },
        exports: (out, p) => [
          ...[1, 7, 24, 25, 30, 50, 60, 120].map((fps) => ({ args: { output_path: path.join(out, `f${fps}.mp4`), fps } })),
          { args: { clip_ids: videoClips(p).map((c) => c.id), output_dir: outDir(t, "cuts-clips") }, dir: path.join(t.dir, "cuts-clips") },
        ],
      },
      {
        id: "vertical", size: "1080x1920", clips: 2,
        build: async (client) => {
          const ref = await importLinked(client, still(t));
          await addClips(client, [{ media_ref: ref, timeline_in: 0, duration: 45 }]);
          await call(client, "add_text_clips", { entries: [{ timeline_in: 0, timeline_out: 45, content: "QA 318 check", style: { preset: "headline" } }] });
        },
        exports: (out) => [{ args: { output_path: path.join(out, "v30.mp4") } }, { args: { output_path: path.join(out, "v60.mp4"), fps: 60 } }],
      },
      {
        id: "audio-only", size: "1920x1080", clips: 1,
        build: async (client) => {
          const ref = await importLinked(client, tone(t, 5));
          await addClips(client, [{ media_ref: ref, timeline_in: 0, source_span: [0, 4.3] }]);
        },
        exports: (out) => [{ args: { output_path: path.join(out, "a.mp4") } }],
      },
      {
        id: "short-sound", size: "1920x1080", clips: 2,
        build: async (client) => {
          const ref = await importLinked(client, t.fixtures.busy(6));
          const beep = await importLinked(client, tone(t, 1));
          await addClips(client, [
            { media_ref: ref, timeline_in: 0, source_span: [0, 4], with_audio: false },
            { media_ref: beep, timeline_in: 30, source_span: [0, 1] },
          ]);
        },
        exports: (out) => [{ args: { output_path: path.join(out, "s.mp4") } }, { args: { output_path: path.join(out, "s50.mp4"), fps: 50 } }],
      },
      {
        id: "4k", size: "3840x2160", clips: 1,
        build: async (client) => {
          const ref = await importLinked(client, t.fixtures.busy4k(3));
          await addClips(client, [{ media_ref: ref, timeline_in: 0, source_span: [0, 3], with_audio: true }]);
        },
        exports: (out) => [{ args: { output_path: path.join(out, "k.mp4") } }],
      },
      {
        id: "forty-cuts", size: "1920x1080", clips: 40,
        build: async (client) => {
          const ref = await importLinked(client, t.fixtures.busy(6));
          await addClips(client, Array.from({ length: 40 }, (_, i) => ({ media_ref: ref, timeline_in: i * 5, source_span: [i * 0.1, i * 0.1 + 5 / 30], with_audio: true })));
        },
        exports: (out) => [{ args: { output_path: path.join(out, "m.mp4") } }],
      },
    ];
    for (const round of rounds) {
      const label = `rec-${round.id}`;
      const p = await t.project(label);
      let client = await door(t);
      let wanted = [];
      let hold = null;
      try {
        await call(client, "set_project_settings", { size: round.size, fps: 30 });
        await round.build(client);
        await savedClips(p, round.clips);
        const out = outDir(t, round.id);
        hold = await holdIpc(t, ["jobs_verify_export", "jobs_publish_export"], { max: 100 });
        for (const e of round.exports(out, p)) {
          const made = await exportOne(client, e.args).catch((err) => (t.note(`${round.id}: ${err.message}`), []));
          wanted.push(...made.map((j) => ({ ...j, file: path.join(e.dir ?? out, j.name) })));
        }
      } catch (err) {
        t.note(`${round.id} could not be set up: ${err.message}`);
      }
      if (!wanted.length) {
        await hold?.stop();
        t.note(`${round.id}: no export, not judged`);
        continue;
      }
      const verifies = await hold.wait("jobs_verify_export", wanted.length, 900_000, 240_000).catch((e) => (t.note(`${round.id}: ${e.message}`), hold.held.filter((h) => h.cmd === "jobs_verify_export")));
      const half = verifies.slice(0, Math.floor(wanted.length / 2));
      for (const h of half) await hold.release(h);
      await hold.wait("jobs_publish_export", half.length, 180_000).catch((e) => t.note(`${round.id}: ${e.message}`));
      const already = wanted.filter((w) => existsSync(w.file)).length;
      t.note(`${round.id}: ${wanted.length} films; ${verifies.length} made, ${half.length} checked; already saved: ${already}`);
      t.check(`${round.id}: the crash leaves films made and not yet saved`, verifies.length === wanted.length && already <= half.length, `${verifies.length} of ${wanted.length} held at their check, ${already} saved`);
      await crashApp(t);
      await t.app.launch(`after crash, ${round.id}`);
      client = await door(t);
      await reopen(t, label);
      await until(t, async () => {
        const list = await rows(client);
        return wanted.every((w) => existsSync(w.file) || ["failed", "cancelled"].includes(list.find((r) => r.job_id === w.id || r.filename === w.name)?.state));
      }, 600_000, 1500);
      await t.sleep(3000);
      const list = await rows(client);
      const bad = [];
      for (const w of wanted) {
        const row = list.find((r) => r.job_id === w.id || r.filename === w.name);
        const decoded = existsSync(w.file) ? decodesCleanly(w.file) : null;
        if (!decoded?.ok) bad.push(`${w.name}: ${decoded ? decoded.errors : "not saved"} (${row?.state} ${row?.error ?? ""})`);
      }
      t.check(`${round.id}: every healthy film the crash left is checked and saved`, bad.length === 0 && wanted.length > 0, bad.join("; ") || `${wanted.length} saved`);
      const left = [...new Set(wanted.map((w) => path.dirname(w.file)))].flatMap((d) => partialsIn(d));
      t.check(`${round.id}: no partial is left`, left.length === 0, left.join(", "));
    }
  }),

  scenario("finished-stop-quit", async (t) => {
    const QUIT_CHECKING = "An export is still being checked. Quit now? ArtDaddy checks and saves it the next time you open it.";
    await projectWith(t, "stopquit", [{ file: t.fixtures.busy(30), at: 0 }]);
    const out = outDir(t);
    /** A film checked in this run and not yet saved when the app dies: the next start checks it again (held here). */
    const checkedAgain = async (name) => {
      const file = path.join(out, name);
      let client = await door(t);
      const hold = await holdIpc(t, ["jobs_publish_export"]);
      await exportOne(client, { output_path: file });
      await hold.wait("jobs_publish_export", 1, 900_000);
      await crashApp(t);
      const watch = watchDecoders(t);
      await watch.ready();
      await t.app.launch(`after crash, ${name}`);
      client = await door(t);
      await reopen(t, "stopquit");
      const pid = await until(t, () => watch.suspended()[0] ?? null, 120_000, 200);
      if (!pid) t.check(`${name}: the next start plays the earlier run's film through before saving it`, false, `no such decoder; saved ${existsSync(file)}; partials ${partialsIn(out).join(", ")}`);
      return { file, name, watch, pid, client };
    };

    const a = await checkedAgain("qa318-stopquit.mp4");
    try {
      if (a.pid) {
        await t.sleep(1500);
        const card = await cardState(t.d);
        t.check("while it is checked the card says Checking the file", !!card?.status?.some((s) => /Checking the file/.test(s)), JSON.stringify(card));
        t.check("nothing is saved before the check ends", !existsSync(a.file));
        await shot(t, "checking");
        const closed = nativeDialog(t.pid, ["-Kind", "close"]);
        const asked = await dialogAsync(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "Cancel", "-TimeoutMs", "60000"]);
        t.check("closing during a check asks with the words for a check", asked.ok && flat(asked.text).includes(QUIT_CHECKING), JSON.stringify(asked));
        if (!asked.ok) {
          t.note(`no box after the first close (${JSON.stringify(closed)}); page: ${await t.d.eval("document.body.innerText").then((x) => flat(x).slice(0, 500), (e) => e.message)}`);
          t.note(`any box, 30 s more: ${JSON.stringify(await dialogAsync(t.pid, ["-Kind", "message", "-Title", "*", "-Button", "Cancel", "-TimeoutMs", "30000"]))}`);
        }
        await t.sleep(2000);
        t.check("Cancel keeps the app and the check going", t.app.running() && alive(a.pid), `running ${t.app.running()}, decoder ${alive(a.pid)}`);
        nativeDialog(t.pid, ["-Kind", "close"]);
        const answered = await dialogAsync(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "60000"]);
        const q0 = performance.now();
        const exited = await t.app.waitExit(30_000);
        const ms = performance.now() - q0;
        t.time("quit.during-check.to-exit", ms);
        t.check("OK closes the app at once", answered.ok && exited && ms < 10_000, `${Math.round(ms)} ms, exited ${exited}`);
        await t.sleep(1000);
        t.check("the check's decoder ends with the app", !alive(a.pid), `pid ${a.pid}`);
        t.check("quitting during a check saves nothing and keeps the film", !existsSync(a.file) && partialsOf(out, a.name).length === 1, partialsIn(out).join(", "));
      }
    } finally {
      a.watch.stop();
    }
    if (!t.app.running()) await t.app.launch("after quit during a check");
    else await t.sleep(1000);
    await door(t);
    await reopen(t, "stopquit");
    await until(t, () => existsSync(a.file) && partialsOf(out, a.name).length === 0, 300_000, 1000);
    t.check("the next start checks it and saves it", existsSync(a.file) && decodesCleanly(a.file).ok, `saved ${existsSync(a.file)}; ${partialsIn(out).join(", ")}`);

    const b = await checkedAgain("qa318-stopquit2.mp4");
    try {
      if (b.pid) {
        await t.sleep(1500);
        const s0 = performance.now();
        await t.d.clickText(`cancel ${b.name}`, { sel: '[aria-label="exports"] button', ms: 8000 });
        const row = await until(t, async () => {
          const r = (await rows(b.client)).find((x) => x.filename === b.name);
          return r && OVER.includes(r.state) ? r : null;
        }, 30_000, 200);
        const ms = performance.now() - s0;
        t.time("stop.during-check.to-cancelled", ms);
        t.check("Stop ends the check at once", row?.state === "cancelled" && ms < 10_000, `${Math.round(ms)} ms; ${JSON.stringify(row)}`);
        await t.sleep(1500);
        t.check("after Stop nothing is saved, the film and the decoder are gone", !existsSync(b.file) && partialsOf(out, b.name).length === 0 && !alive(b.pid), `saved ${existsSync(b.file)}; ${partialsIn(out).join(", ")}; decoder ${alive(b.pid)}`);
        t.note(`card after Stop: ${await cardRow(t.d, b.name)}`);
      }
    } finally {
      b.watch.stop();
      if (b.pid && alive(b.pid)) {
        t.note(`ending the suspended decoder ${b.pid}`);
        process.kill(b.pid);
      }
    }
  }),

  scenario("finished-quit-two", async (t) => {
    await projectWith(t, "quittwo", [{ file: t.fixtures.busy(30), at: 0 }]);
    const out = outDir(t);
    const a = path.join(out, "quit-checked.mp4");
    const b = path.join(out, "quit-running.mp4");
    let client = await door(t);
    // A's check is held after its film is made; B renders meanwhile, its encoder suspended as it starts, so it cannot finish
    // while the question is open. (Not by the partial's size: a directory listing shows an open file's size late.)
    const hold = await holdIpc(t, ["jobs_verify_export"]);
    // The encoder writes to the app's own broker (ftp://export:…), so its command line never names the file (journey.mjs).
    const encoder = watchDecoders(t, "$cmd -like '*ftp://export:*'");
    let made;
    let pid = null;
    try {
      await encoder.ready();
      await exportOne(client, { output_path: a });
      await hold.wait("jobs_verify_export", 1, 900_000);
      made = await sha256(path.join(out, partialsOf(out, path.basename(a))[0]));
      await exportOne(client, { output_path: b, resolution: "2160p" });
      pid = await until(t, async () => {
        await answerIfAsked(t);
        return encoder.suspended()[0] ?? null;
      }, 300_000, 200);
      t.check("the second export renders while the first is checked", !!pid && alive(pid) && !existsSync(b), `encoder ${pid}; ${partialsIn(out).join(", ")}`);
      nativeDialog(t.pid, ["-Kind", "close"]);
      const asked = await dialogAsync(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "60000"]);
      t.check("closing with one export running asks with the running words", asked.ok && flat(asked.text).includes("An export is still running. Quit and stop it?"), JSON.stringify(asked));
      const q0 = performance.now();
      const exited = await t.app.waitExit(60_000);
      t.time("quit.one-rendering.to-exit", performance.now() - q0);
      t.check("OK closes the app", exited);
      await t.sleep(1000);
      t.check("the stopped render's encoder ends with the app", !!pid && !alive(pid), `encoder ${pid}`);
    } finally {
      encoder.stop();
      if (pid && alive(pid)) process.kill(pid);
      await hold.stop();
    }
    if (!t.app.running()) await t.app.launch("after quit with one running and one checked");
    client = await door(t);
    await reopen(t, "quittwo");
    await until(t, () => existsSync(a) && partialsOf(out, path.basename(a)).length === 0, 300_000, 1000);
    t.check("the checked film is kept through Quit and saved by the next start, not made again", existsSync(a) && (await sha256(a)) === made, partialsIn(out).join(", "));
    t.check("the running export was stopped: nothing saved, no partial", !existsSync(b) && partialsOf(out, path.basename(b)).length === 0, `saved ${existsSync(b)}; ${partialsIn(out).join(", ")}`);
  }),

  scenario("finished-stop-late", async (t) => {
    await projectWith(t, "stoplate", [{ file: t.fixtures.busy(6), at: 0 }]);
    const out = outDir(t);
    const client = await door(t);
    for (const via of ["card", "assistant"]) {
      const file = path.join(out, `late-${via}.mp4`);
      const hold = await holdIpc(t, ["jobs_publish_export"], { stage: "Response" });
      try {
        const [job] = await exportOne(client, { output_path: file });
        await hold.wait("jobs_publish_export", 1, 300_000);
        t.check(`${via}: the file is at its destination before the page has heard`, existsSync(file));
        let said = null;
        if (via === "card") await t.d.clickText(`cancel ${job.name}`, { sel: '[aria-label="exports"] button', ms: 8000 });
        else said = await client.call("manage_exports", { action: "cancel", job_id: job.id });
        await t.sleep(1500);
        await hold.release(hold.held[0]);
        const [row] = await ended(t, client, [job.id], 60_000);
        await t.sleep(1500);
        const card = await cardRow(t.d, job.name);
        t.note(`${via}: cancel said ${JSON.stringify(said)}; row ${JSON.stringify(row)}; card ${card}`);
        t.check(`${via}: a Stop after the move does not show the saved file as stopped`, row?.state === "done" && existsSync(file) && /Exported/.test(card ?? "") && !/cancelled|stopped/i.test(card ?? ""), `${row?.state}; card ${card}`);
      } finally {
        await hold.stop();
      }
    }
  }),

  scenario("finished-crash-after-move", async (t) => {
    await projectWith(t, "crashmoved", [{ file: t.fixtures.busy(6), at: 0 }]);
    const out = outDir(t);
    const file = path.join(out, "moved.mp4");
    let client = await door(t);
    const hold = await holdIpc(t, ["jobs_publish_export"], { stage: "Response" });
    let job;
    try {
      [job] = await exportOne(client, { output_path: file });
      await hold.wait("jobs_publish_export", 1, 300_000);
      t.check("the file is at its destination before the page has heard", existsSync(file));
    } catch (e) {
      await hold.stop();
      throw e;
    }
    const made = await sha256(file);
    await crashApp(t);
    await t.app.launch("after a crash after the move");
    client = await door(t);
    await reopen(t, "crashmoved");
    const card = await until(t, () => cardRow(t.d, job.name), 120_000, 1000);
    await t.sleep(5000);
    const films = readdirSync(out).filter((n) => n.endsWith(".mp4") && !n.startsWith("."));
    t.check("a crash after the move: the saved file is neither copied nor changed", films.length === 1 && films[0] === "moved.mp4" && (await sha256(file)) === made && partialsIn(out).length === 0, `${readdirSync(out).join(", ")}`);
    t.check("a crash after the move: the card says exported, not beside another file", /Exported/.test(card ?? "") && !/already at/.test(card ?? ""), card);
  }),

  // A film another program holds when it is checked (a virus scanner, a sync app, a drive that stopped answering).
  // (A `subst` drive cannot be used: the app resolves it to its real folder at admission.)
  scenario("finished-kept", async (t) => {
    await projectWith(t, "kept", [{ file: t.fixtures.busy(6), at: 0 }]);
    let client = await door(t);
    const ref = await importLinked(client, t.fixtures.green());
    const kept = path.join(t.dir, "kept");
    mkdirSync(path.join(kept, "copies"), { recursive: true });
    const onX = (n) => path.join(kept, n);
    let lock = null;
    const unplug = async (partial) => (lock = await lockFile(partial));
    const plug = () => {
      lock?.release();
      lock = null;
    };
    const keptRow = (r, line) => r.row?.state === "failed" && flat(r.card).includes(line) && /Try again/.test(r.card) && !/Save somewhere else|didn't pass/.test(r.card);
    const tryAgain = async (name, id) => {
      await t.d.clickText(`try again ${name}`, { sel: '[aria-label="exports"] button', ms: 8000 });
      await t.sleep(2000);
      const [row] = await ended(t, client, [id], 180_000);
      await t.sleep(1000);
      return row;
    };
    const sameFilm = async (file, made) => existsSync(file) && (await sha256(file)) === made.sha && statSync(file).mtimeMs === made.mtimeMs;
    try {
      const a = await failAtCheck(t, client, { output_path: onX("film.mp4") }, kept, unplug);
      await shot(t, "kept");
      t.check("held at the check: the film is kept and the card says so, with Try again only", keptRow(a, KEPT_FILM), `${a.row?.state} ${a.row?.error}; ${a.card}`);
      const still1 = await tryAgain("film.mp4", a.job.id);
      t.note(`Try again with the film still held: ${JSON.stringify(still1)}; card ${await cardRow(t.d, "film.mp4")}`);
      t.check("Try again while the film is still held keeps it", still1?.state === "failed" && existsSync(a.partial) && !existsSync(onX("film.mp4")), `${still1?.state}`);
      plug();
      const saved1 = await tryAgain("film.mp4", a.job.id);
      t.check("once it can be read, Try again saves the same film, not made again", saved1?.state === "done" && (await sameFilm(onX("film.mp4"), a.made)) && partialsIn(kept).length === 0, `${saved1?.state} ${saved1?.error ?? ""}; ${partialsIn(kept).join(", ")}`);
      t.note(`card after the save: ${await cardRow(t.d, "film.mp4")}`);

      // The same, with the page reloaded while it is held.
      const b = await failAtCheck(t, client, { output_path: onX("reload.mp4") }, kept, unplug);
      t.check("reload case: kept", keptRow(b, KEPT_FILM), b.card);
      await t.d.cdp.send("Page.reload");
      await t.sleep(5000);
      await t.d.waitFor("!!document.querySelector('button')", 60_000);
      await reopen(t, "kept");
      await t.sleep(5000);
      client = await door(t);
      t.note(`after reload, still held: card ${await cardRow(t.d, "reload.mp4")}; rows ${JSON.stringify((await rows(client)).filter((r) => r.filename === "reload.mp4"))}`);
      plug();
      if (await t.d.eval(`!!document.querySelector('button[aria-label="try again reload.mp4"]')`)) await t.d.clickText("try again reload.mp4", { sel: '[aria-label="exports"] button' });
      await until(t, () => existsSync(onX("reload.mp4")), 180_000, 1000);
      t.check("after a reload the kept film is still saved, not made again", await sameFilm(onX("reload.mp4"), b.made), `${readdirSync(kept).join(", ")}`);

      // The app is closed with only a kept film.
      const c = await failAtCheck(t, client, { output_path: onX("quit.mp4") }, kept, unplug);
      t.check("quit case: kept", keptRow(c, KEPT_FILM), c.card);
      plug();
      nativeDialog(t.pid, ["-Kind", "close"]);
      const exited = await t.app.waitExit(15_000);
      if (!exited) {
        const asked = nativeDialog(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "15000"]);
        t.note(`closing with a kept film asked: ${JSON.stringify(asked)}`);
        await t.app.waitExit(30_000);
      }
      t.check("closing with only a kept film asks nothing", exited);
      await t.app.launch("after quit with a kept film");
      client = await door(t);
      await reopen(t, "kept");
      await until(t, () => existsSync(onX("quit.mp4")), 180_000, 1000);
      t.check("the next start checks and saves the kept film, not made again", await sameFilm(onX("quit.mp4"), c.made), `${readdirSync(kept).join(", ")}`);
      t.note(`after relaunch: card ${await cardRow(t.d, "quit.mp4")}`);

      // A library file's copy.
      const copies = path.join(kept, "copies");
      const d = await failAtCheck(t, client, { media_refs: [ref], output_dir: copies }, copies, unplug);
      t.check("a copy: kept and says so", keptRow(d, KEPT_COPY), `${d.row?.state} ${d.row?.error}; ${d.card}`);
      plug();
      const saved4 = await tryAgain(d.job.name, d.job.id);
      t.check("Try again saves the kept copy, the same bytes", saved4?.state === "done" && (await sha256(path.join(copies, d.job.name))) === (await sha256(t.fixtures.green())), `${saved4?.state} ${saved4?.error ?? ""}`);

      // The destination held by another program when the film is saved.
      const out = outDir(t);
      const dest = path.join(out, "locked.mp4");
      copyFileSync(t.fixtures.red(), dest);
      const sentinel = await sha256(dest);
      let e;
      try {
        e = await failAtCheck(t, client, { output_path: dest }, out, async () => (lock = await lockFile(dest)));
      } finally {
        plug();
      }
      t.check("a destination held by another program: the film is kept and the card says so", keptRow(e, KEPT_FILM), `${e.row?.state} ${e.row?.error}; ${e.card}`);
      const saved5 = await tryAgain("locked.mp4", e.job.id);
      const beside = path.join(out, "locked 2.mp4");
      const card5 = await cardRow(t.d, saved5?.filename ?? "locked 2.mp4");
      t.check("Try again saves it beside the held file and does not touch that file", saved5?.state === "done" && (await sha256(dest)) === sentinel && (await sameFilm(beside, e.made)), `${saved5?.state} ${saved5?.error ?? ""} ${saved5?.filename}; ${readdirSync(out).join(", ")}`);
      t.check("the card says why its name is not the one asked", /already at/.test(`${saved5?.note ?? ""} ${card5 ?? ""}`), `${saved5?.note}; ${card5}`);
    } finally {
      plug();
    }
  }),

  scenario("finished-kept-name", async (t) => {
    await projectWith(t, "keptname", [{ file: t.fixtures.busy(6), at: 0 }]);
    const out = outDir(t);
    const client = await door(t);
    let lock = null;
    let a;
    try {
      // Another program holds the film when it is checked (as a virus scanner might): it is kept.
      a = await failAtCheck(t, client, { output_dir: out }, out, async (partial) => (lock = await lockFile(partial)));
    } finally {
      lock?.release();
    }
    t.check("a film another program held at its check is kept, and says so", a.row?.state === "failed" && flat(a.card).includes(KEPT_FILM), `${a.row?.state} ${a.row?.error}; ${a.card}`);
    const name = a.job.name;
    const again = async (what, args) => {
      const r = await client.call("export", args);
      t.note(`${what}: ${JSON.stringify(r).slice(0, 600)}`);
      const ids = r?.ok === false || r?.error ? [] : (r.exports ?? [r]).map((e) => e.job_id);
      const done = ids.length ? await ended(t, client, ids, 600_000) : [];
      t.check(`${what}: exports, not refused as queued or running`, ids.length > 0 && done.every((x) => x?.state === "done"), r?.error ?? done.map((x) => `${x?.state} ${x?.filename}`).join("; "));
    };
    await again("another export into the same folder while the film is kept", { output_dir: out });
    await t.d.clickText(`dismiss ${name}`, { sel: '[aria-label="exports"] button', ms: 8000 });
    await t.sleep(1000);
    const dialogFile = path.join(out, name);
    await openExportDialog(t.d);
    await startExport(t.d, t.pid, dialogFile, existsSync(dialogFile) ? { overwrite: true } : {});
    const s = await waitForEnd(t.d, { ms: 240_000 }).catch(() => dialogState(t.d));
    await shot(t, "dialog-kept-name");
    t.note(`Save As the kept film's name (card dismissed): ${JSON.stringify(s).slice(0, 700)}`);
    t.check("after the card is closed, Save As that name does not say an export is queued or running", !/queued or running/.test(JSON.stringify(s)), `${s.status}: ${flat(s.error)}`);
    await t.d.key("Escape");
  }),

  scenario("finished-never-replaces", async (t) => {
    const { p } = await projectWith(t, "replace", [{ file: t.fixtures.busy(6), at: 0 }]);
    let client = await door(t);
    const clip = (await savedClips(p, 1))[0];
    const ref = await importLinked(client, t.fixtures.blue());
    const out = outDir(t);
    const red = t.fixtures.red();
    const sentinel = await sha256(red);
    const untouched = async (f) => existsSync(f) && (await sha256(f)) === sentinel;

    {
      const dest = path.join(out, "named.mp4");
      copyFileSync(red, dest);
      const [job] = await exportOne(client, { output_path: dest });
      const [row] = await ended(t, client, [job.id], 600_000);
      t.check("a file the assistant named replaces it, in the run that asked", row?.state === "done" && !(await untouched(dest)) && decodesCleanly(dest).ok && !existsSync(path.join(out, "named 2.mp4")), `${row?.state} ${row?.error ?? ""}; ${readdirSync(out).join(", ")}`);
    }
    {
      const dest = path.join(out, "saveas.mp4");
      copyFileSync(red, dest);
      await openExportDialog(t.d);
      await startExport(t.d, t.pid, dest, { overwrite: true });
      const s = await waitForEnd(t.d, { ms: 600_000 });
      t.check("a fresh Save As over an existing file replaces it", s.status === "Done" && !(await untouched(dest)) && decodesCleanly(dest).ok && !existsSync(path.join(out, "saveas 2.mp4")), `${s.status} ${s.error ?? ""}; ${readdirSync(out).join(", ")}`);
      await t.d.key("Escape");
      await t.sleep(1000);
    }

    // Names the app picks: a file that turns up at the name while the film is being saved stays as it is.
    const cases = [
      { what: "a folder", id: "folder", args: (dir) => ({ output_dir: dir }) },
      { what: "a folder with name and name 2 taken", id: "folder2", two: true, args: (dir) => ({ output_dir: dir }) },
      { what: "a clip", id: "clip", args: (dir) => ({ clip_ids: [clip.id], output_dir: dir }) },
      { what: "a library copy", id: "copy", args: (dir) => ({ media_refs: [ref], output_dir: dir }) },
    ];
    if (/artdaddy-qa-win1/i.test(process.env.COMPUTERNAME ?? "")) cases.push({ what: "the default Downloads folder", id: "downloads", default: true, args: () => ({}) });
    for (const c of cases) {
      const dir = c.default ? path.join(os.homedir(), "Downloads") : outDir(t, c.id);
      const hold = await holdIpc(t, ["jobs_publish_export"]);
      try {
        const [job] = await exportOne(client, c.args(dir));
        await hold.wait("jobs_publish_export", 1, 600_000);
        const ext = path.extname(job.name);
        const stem = job.name.slice(0, -ext.length);
        const taken = [path.join(dir, job.name), ...(c.two ? [path.join(dir, `${stem} 2${ext}`)] : [])];
        if (c.default && existsSync(taken[0])) throw new Error(`${taken[0]} already exists; not touching it`);
        for (const f of taken) copyFileSync(red, f);
        await hold.release(hold.held[0]);
        const [row] = await ended(t, client, [job.id], 180_000);
        await t.sleep(1500);
        const saved = path.join(dir, `${stem} ${c.two ? 3 : 2}${ext}`);
        const card = await cardRow(t.d, path.basename(saved));
        const kept = (await Promise.all(taken.map(untouched))).every(Boolean);
        t.check(`${c.what}: the file at the name is not replaced`, kept, `${row?.state} ${row?.error ?? ""}; ${row?.filename}`);
        t.check(`${c.what}: saved beside it, and said`, row?.state === "done" && existsSync(saved) && /already at/.test(`${row?.note ?? ""} ${card ?? ""}`), `${row?.filename}; note ${row?.note}; card ${card}`);
        if (c.default) for (const f of [...taken, saved]) if (existsSync(f)) (await import("node:fs")).rmSync(f);
      } finally {
        await hold.stop();
      }
    }

    // Try again never replaces: the first try is refused by its check, then a file turns up at its name.
    {
      const dest = path.join(out, "again.mp4");
      const r = await failAtCheck(t, client, { output_path: dest }, out, (partial) => damage(partial, "cut"));
      if (r.row?.state !== "failed") t.note(`the cut film was not refused (${r.row?.state}); Try again not judged`);
      else {
        copyFileSync(red, dest);
        await t.d.clickText("try again again.mp4", { sel: '[aria-label="exports"] button', ms: 8000 });
        const row = await until(t, async () => {
          await answerIfAsked(t);
          return (await rows(client)).find((x) => x.job_id !== r.job.id && x.filename?.startsWith("again") && OVER.includes(x.state));
        }, 600_000, 1500);
        await t.sleep(1500);
        const card = await cardRow(t.d, row?.filename ?? "again 2.mp4");
        t.check("Try again does not replace the file at its name", await untouched(dest), readdirSync(out).join(", "));
        t.check("Try again saves beside it and says so", row?.state === "done" && existsSync(path.join(out, "again 2.mp4")) && /already at/.test(`${row?.note ?? ""} ${card ?? ""}`), `${row?.filename} ${row?.state} ${row?.note}; card ${card}`);
      }
    }

    // A film recovered after a crash never replaces, though its own run could have.
    {
      const dest = path.join(out, "recovered.mp4");
      copyFileSync(red, dest);
      const hold = await holdIpc(t, ["jobs_publish_export"]);
      const [job] = await exportOne(client, { output_path: dest });
      await hold.wait("jobs_publish_export", 1, 600_000);
      await crashApp(t);
      await t.app.launch("after crash, replace");
      client = await door(t);
      await reopen(t, "replace");
      const beside = path.join(out, "recovered 2.mp4");
      await until(t, () => existsSync(beside) || partialsOf(out, job.name).length === 0, 180_000, 1000);
      await t.sleep(3000);
      const row = (await rows(client)).find((r) => r.job_id === job.id);
      t.check("a film recovered after a crash does not replace the file at its name", await untouched(dest), `${row?.state} ${row?.error ?? ""} ${row?.filename}; ${readdirSync(out).join(", ")}`);
      t.check("it is saved beside it, and said", existsSync(beside) && decodesCleanly(beside).ok && /already at/.test(`${row?.note ?? ""} ${(await cardRow(t.d, "recovered 2.mp4")) ?? ""}`), `${row?.note}; ${await cardRow(t.d, "recovered 2.mp4")}`);
    }
  }),
];
