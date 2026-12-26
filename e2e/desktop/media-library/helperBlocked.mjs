// Windows blocks ArtDaddy's own video helpers, in the REAL app, with a real App Control for Business (WDAC) policy
// (art-daddy/backlog#757). The user who hit it had CodeIntegrity Event 3077 for artdaddy-ffprobe.exe. Here a policy
// that allows everything and denies only the app's artdaddy-ffprobe.exe (then artdaddy-ffmpeg.exe) by hash makes
// Windows refuse the start the same way. Over MCP from another program (this lane), like an assistant would:
//   A  nothing blocked: a file is imported and a 1 s timeline exported (timed), as before
//   B  ffprobe denied: a new file is imported; the window must say Windows blocked ArtDaddy's video helper, not the
//      file, and the tool read (inspect_media) must hand back a few words that say not to retry
//   C  ffmpeg denied: an export; the card must say itself that Windows blocked ArtDaddy's video helper, and offer no Try
//      again (art-daddy/backlog#792); an assistant following it is told the same with a code of its own (manage_exports),
//      never "could not start ffmpeg: <Windows' words>", and no file is written
//   D  allowed again: a new file comes in, inspect_media reads, an export lands, a damaged file is still the file's
//      failure, and no notice comes back
// Judged on the window (the notice, the export card, a screenshot), the MCP replies and the exported files.
//
//   node --experimental-websocket e2e/desktop/media-library/helperBlocked.mjs
//
// It cannot change Windows' policy itself (it runs as the signed-in test user), so it asks: it writes want.json into
// the handshake folder (ARTDADDY_QA_HANDSHAKE, default ../qa-handshake/helper-blocked beside the checkout) and waits
// for done-<seq>.json from appControlPolicy.ps1 -Action serve, run beside it as an administrator of the TEST machine
// (the QA machine qa-win1; never a person's PC). With nobody answering it stops after 5 minutes. Not a
// `*.desktop.mjs` on purpose: CI and the timing run must not pick it up. Its throwaway project (sweep_qa214hb<n>) and
// media copies are removed at the end; it refuses to start while another app holds the MCP port.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import {
  MCP_PORT,
  appBinary,
  mcpPortTaken,
  newSession,
  projectsRoot,
  root,
  sleep,
  startDriver,
  waitFor,
  waitInApp,
} from "../webdriver.mjs";

const STAMP = Date.now().toString().slice(-6);
const NAME = `sweep_qa214hb${STAMP}`;
const WORK = path.join(process.env.USERPROFILE, `_artdaddy-helper-blocked-${STAMP}`);
const HANDSHAKE =
  process.env.ARTDADDY_QA_HANDSHAKE || path.join(root, "..", "qa-handshake", "helper-blocked");
const EVIDENCE = process.env.ARTDADDY_TIMING_FILE
  ? path.dirname(path.resolve(process.env.ARTDADDY_TIMING_FILE))
  : path.join(root, "reports", "qa", "helper-blocked");
const HELPERS = path.dirname(appBinary());
const FFPROBE = path.join(HELPERS, "artdaddy-ffprobe.exe");
const FFMPEG = path.join(HELPERS, "artdaddy-ffmpeg.exe");
const NOTICE =
  /Windows blocked ArtDaddy's video helper on this PC \(Smart App Control or another app control policy\), not your file\./;
const AGENT_WORDS =
  "Windows blocked ArtDaddy's own video helper on this PC (os error 4551), not the file: do not retry, and do not ask for another copy of it.";
/** The card's own sentence for an export Windows would not let start (src/timeline/exportWords.ts), which `manage_exports`
 *  gives the assistant as the row's `failure`. */
const CARD_WORDS =
  "Windows blocked ArtDaddy's video helper on this PC, not your file. Nothing can be exported while Windows blocks it, so trying again will not help.";
// Windows' words for os error 4551 differ by edition and language ("An Application Control policy has blocked this
// file" on Windows 11, "Your organization used Device Guard to block this app" on Server 2022).
const WINDOWS_WORDS = /Application Control policy has blocked|Device Guard|support person/i;
const URL_MCP = `http://127.0.0.1:${MCP_PORT}/mcp`;

const report = {
  lane: "e2e/desktop/media-library/helperBlocked.mjs",
  started: new Date().toISOString(),
  checks: [],
  replies: {},
  policy: [],
  screen: {},
  times: {},
};
const failures = [];
const check = (label, cond, detail = "") => {
  report.checks.push({ label, ok: !!cond, detail: String(detail).slice(0, 600) });
  console.log(
    `  ${cond ? "ok  " : "FAIL"} ${label}${detail ? ` - ${String(detail).slice(0, 300)}` : ""}`,
  );
  if (!cond) failures.push(label);
  return !!cond;
};
const time = (scenario, ms) => {
  report.times[scenario] = ms;
  record(scenario, ms);
};

let rpcId = 0;
let sessionId = null;
async function rpc(method, params) {
  const headers = { "content-type": "application/json" };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await fetch(URL_MCP, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const a = res.headers.get("mcp-session-id");
  if (a) sessionId = a;
  const t = await res.text();
  return t ? JSON.parse(t) : null;
}
async function call(name, args = {}) {
  const out = await rpc("tools/call", { name, arguments: args });
  const b = out?.result?.content?.[0]?.text ?? JSON.stringify(out?.error ?? out);
  try {
    return JSON.parse(b);
  } catch {
    return b;
  }
}

/** Asks the administrator beside this lane to change Windows' policy, and waits for the answer. */
let seq = 0;
async function policy(action, files = []) {
  seq += 1;
  const want = path.join(HANDSHAKE, "want.json");
  writeFileSync(`${want}.tmp`, JSON.stringify({ seq, action, files }));
  renameSync(`${want}.tmp`, want);
  const done = path.join(HANDSHAKE, `done-${seq}.json`);
  const t0 = Date.now();
  while (Date.now() - t0 < 300_000) {
    if (existsSync(done)) {
      try {
        const answer = JSON.parse(readFileSync(done, "utf8").replace(/^\uFEFF/, ""));
        report.policy.push(answer);
        return answer;
      } catch {
        /* still being written */
      }
    }
    await sleep(500);
  }
  throw new Error(
    `nobody answered the policy request "${action}" in 5 minutes: run appControlPolicy.ps1 -Action serve as an administrator beside this lane`,
  );
}

const noticeText = () =>
  s.exec(
    "return [...document.querySelectorAll('[role=status]')].filter((e) => /Windows blocked/.test(e.innerText)).map((e) => e.innerText).join('\\n---\\n');",
  );
const dismissNotice = () =>
  s.exec(
    "const n = [...document.querySelectorAll('[role=status]')].find((e) => /Windows blocked/.test(e.innerText)); const b = n && [...n.querySelectorAll('button')].find((e) => (e.getAttribute('aria-label') || e.textContent).trim() === 'Dismiss'); if (b) b.click(); return !!b;",
  );
const exportCardText = () =>
  s.exec(
    "return [...document.querySelectorAll('[aria-label=exports] > *')].map((e) => e.innerText).join('\\n---\\n');",
  );
async function shot(label) {
  try {
    const file = path.join(EVIDENCE, `helper-blocked-${label}.png`);
    writeFileSync(file, Buffer.from(await s.screenshot(), "base64"));
    report.screen[`${label}.png`] = file;
  } catch (e) {
    report.screen[`${label}.png`] = `not taken: ${e.message}`;
  }
}
/** Waits for `fn` to return something truthy, polled every 100 ms; null when it never does. */
async function until(fn, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(100);
  }
  return null;
}
const landed = (p) => existsSync(p) && statSync(p).size > 10_000;

// The export reply may come before the question the app asks first ("This export will take a while", status
// awaiting_confirmation): answer Continue until the reply is in and, when it waits for that answer, until it is given.
let exportAsked = null;
async function exportAnswering(args) {
  const reply = call("export", args);
  let answer = null;
  reply.then(
    (r) => (answer = { r }),
    () => (answer = { r: null }),
  );
  const clickContinue = () =>
    s
      .exec(
        "const d = document.querySelector('[role=dialog]'); const b = d && [...d.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Continue'); if (b) b.click(); return !!b;",
      )
      .catch(() => false);
  let clicked = false;
  while (!answer) {
    clicked = (await clickContinue()) || clicked;
    await sleep(100);
  }
  if (answer.r?.status === "awaiting_confirmation" && !clicked) {
    for (let i = 0; i < 150 && !clicked; i++) {
      clicked = await clickContinue();
      if (!clicked) await sleep(100);
    }
  }
  exportAsked = { status: answer.r?.status ?? null, continueClicked: clicked };
  return reply;
}

if (await mcpPortTaken()) {
  console.error(
    `MCP port ${MCP_PORT} is already taken: another ArtDaddy is running. Close it and run this again.`,
  );
  process.exit(1);
}
for (const f of [FFPROBE, FFMPEG])
  if (!existsSync(f)) throw new Error(`no ${f}: build the app first (the helpers sit beside it)`);
rmSync(HANDSHAKE, { recursive: true, force: true });
mkdirSync(HANDSHAKE, { recursive: true });
mkdirSync(EVIDENCE, { recursive: true });
mkdirSync(WORK, { recursive: true });
const media = {
  camera: path.join(WORK, "camera take.mp4"),
  later: path.join(WORK, "later take.mp4"),
  allowed: path.join(WORK, "allowed take.mp4"),
};
copyFileSync(path.join(root, "public", "test-clip.mp4"), media.camera);
copyFileSync(
  path.join(root, "e2e", "ui", "media-library", "fixtures", "media", "rgb_3s.mp4"),
  media.later,
);
copyFileSync(
  path.join(root, "e2e", "ui", "media-library", "fixtures", "media", "rgb_3s.hevc.mp4"),
  media.allowed,
);
media.damaged = path.join(WORK, "damaged take.mp4");
writeFileSync(media.damaged, readFileSync(media.camera).subarray(0, 4096));
report.build = { binary: appBinary(), helpers: HELPERS, commit: process.env.ARTDADDY_BUILD ?? "" };

const driver = await startDriver();
let s;
try {
  s = await newSession(appBinary());
  await waitInApp(
    s,
    "return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'File');",
    {
      label: "the app to boot",
    },
  );
  await waitFor(async () => !!(await rpc("ping", {})), { label: "the MCP port" });
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "helper-blocked", version: "1" },
  });
  report.replies.create = await call("manage_project", { action: "create", name: NAME });

  // A: nothing blocked.
  let t0 = Date.now();
  const camera = await call("import_media", { source: { path: media.camera } });
  if (
    check(
      "A: a file comes in with nothing blocked",
      camera?.ok === true && camera?.media_ref,
      JSON.stringify(camera),
    )
  )
    time("helper blocked (desktop): import with nothing blocked", Date.now() - t0);
  report.replies.importCamera = camera;
  report.replies.place = await call("add_clips", {
    entries: [{ media_ref: camera?.media_ref, timeline_in: 0, timeline_out: 30 }],
  });
  const normal = path.join(WORK, "normal.mp4");
  t0 = Date.now();
  report.replies.exportNormal = await exportAnswering({ output_path: normal });
  if (
    check(
      "A: a 1 s export lands with nothing blocked",
      await until(async () => landed(normal), 120_000),
      normal,
    )
  )
    time("helper blocked (desktop): 1 s export with nothing blocked", Date.now() - t0);
  check("A: no Windows-blocked notice", !(await noticeText()));

  // B: ffprobe denied.
  const denyProbe = await policy("deny", [FFPROBE]);
  check(
    "B: Windows' policy denies artdaddy-ffprobe.exe",
    denyProbe.ok && /did not start/.test(denyProbe.probe?.join(" ") ?? ""),
    JSON.stringify(denyProbe.probe ?? denyProbe.error),
  );
  t0 = Date.now();
  const later = await call("import_media", { source: { path: media.later } });
  report.replies.importLater = later;
  const shown = await until(noticeText, 30_000);
  if (shown) time("helper blocked (desktop): import until the notice says why", Date.now() - t0);
  report.screen.noticeAfterImport = shown;
  await shot("import-ffprobe-denied");
  check(
    "B: the window says Windows blocked ArtDaddy's video helper, not the file",
    NOTICE.test(shown ?? ""),
    shown ?? "(no notice in 30 s)",
  );
  check(
    "B: the notice carries no Windows words and no 'try again'",
    shown && !WINDOWS_WORDS.test(shown) && !/try again/i.test(shown),
    shown ?? "",
  );
  // The take imported while blocked was never read, so reading it needs ffprobe (the camera take's facts are known).
  const read = await call("inspect_media", {
    media_ref: later?.media_ref ?? camera?.media_ref,
    max_frames: 2,
  });
  report.replies.inspectProbeDenied = read;
  check(
    "B: inspect_media hands the assistant the few words that say not to retry",
    read?.ok === false && read?.error === AGENT_WORDS,
    JSON.stringify(read),
  );
  check(
    "B: no reply carries Windows' own words",
    !WINDOWS_WORDS.test(JSON.stringify([later, read])),
    JSON.stringify(later),
  );

  // C: ffmpeg denied (ffprobe allowed again).
  await dismissNotice();
  const denyFfmpeg = await policy("deny", [FFMPEG]);
  check(
    "C: Windows' policy denies artdaddy-ffmpeg.exe",
    denyFfmpeg.ok && /did not start/.test(denyFfmpeg.probe?.join(" ") ?? ""),
    JSON.stringify(denyFfmpeg.probe ?? denyFfmpeg.error),
  );
  const blocked = path.join(WORK, "blocked.mp4");
  t0 = Date.now();
  const exp = await exportAnswering({ output_path: blocked });
  report.replies.exportFfmpegDenied = exp;
  report.screen.exportAsked = exportAsked;
  // Only this export's card counts (the 1 s export's "Exported normal.mp4" card may sit in the same list).
  const card = await until(async () => {
    const c = (await exportCardText()) ?? "";
    const mine = c
      .split("\n---\n")
      .filter((e) => e.includes("blocked.mp4"))
      .join("\n---\n")
      .trim();
    return /Export stopped|Exported|Windows blocked|could not start|failed|went wrong/i.test(mine)
      ? mine
      : null;
  }, 60_000);
  report.screen.dialogsAfterExport = await s
    .exec(
      "return [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].map((e) => e.innerText).join('\\n---\\n');",
    )
    .catch((e) => `not read: ${e.message}`);
  if (card) time("helper blocked (desktop): export until the card says why", Date.now() - t0);
  report.screen.exportCard = card;
  report.screen.noticeAfterExport = await noticeText();
  // The buttons on this export's card, by what they are called there; null when the window could not be read.
  report.screen.cardButtons = await s
    .exec(
      "return [...document.querySelectorAll('[aria-label=exports] button')].map((b) => b.getAttribute('aria-label') || b.textContent.trim()).filter((l) => l.includes('blocked.mp4'));",
    )
    .catch(() => null);
  report.screen.tryAgainOffered =
    report.screen.cardButtons?.includes("try again blocked.mp4") ?? null;
  await shot("export-ffmpeg-denied");
  // What an assistant following the export is told (manage_exports list, as the export reply asks it to).
  const followed = exp?.job_id
    ? await call("manage_exports", {
        action: "list",
        job_id: exp.job_id,
        wait_seconds: card ? 5 : 30,
      })
    : null;
  report.replies.manageExportsFfmpegDenied = followed;
  const row = followed?.exports?.find((e) => e.job_id === exp?.job_id);
  const exportSaid = `${card}\n${report.screen.noticeAfterExport}\n${JSON.stringify(exp)}\n${JSON.stringify(followed)}`;
  check(
    "C: the export stops",
    /Export stopped/.test(card ?? ""),
    card ?? "(no ending on the card in 60 s)",
  );
  check(
    "C: the window says Windows blocked ArtDaddy's video helper (notice or card)",
    NOTICE.test(report.screen.noticeAfterExport ?? "") ||
      /Windows blocked ArtDaddy's (own )?video helper/.test(card ?? ""),
    `${card} | ${report.screen.noticeAfterExport}`,
  );
  check(
    "C: the card itself says Windows blocked the helper, not the file, and that trying again will not help",
    card?.replace(/\s+/g, " ").includes(CARD_WORDS) && !/Something went wrong/.test(card),
    card ?? "",
  );
  check(
    "C: the card offers no Try again and no Save somewhere else, only to put it away",
    JSON.stringify(report.screen.cardButtons) === JSON.stringify(["dismiss blocked.mp4"]),
    JSON.stringify(report.screen.cardButtons),
  );
  check(
    "C: the assistant following the export is told Windows blocked ArtDaddy's helper",
    /Windows blocked ArtDaddy's own video helper/.test(JSON.stringify(followed)),
    JSON.stringify(followed),
  );
  check(
    "C: the assistant's row has the failure's own code and the card's sentence, so it does not offer another try",
    row?.failure_code === "helper_blocked" && row?.failure?.startsWith(CARD_WORDS),
    JSON.stringify(row ?? followed),
  );
  check(
    "C: nothing says 'could not start ffmpeg', 'spawn failed' or Windows' words",
    !/could not start|spawn failed/i.test(exportSaid) && !WINDOWS_WORDS.test(exportSaid),
    exportSaid,
  );
  check("C: no file is written", !existsSync(blocked), blocked);
  const frames = await call("inspect_media", { media_ref: camera?.media_ref, max_frames: 2 });
  report.replies.inspectFfmpegDenied = frames;
  // The read still answers (ok, the file's facts are known); each frame it could not take carries the few words.
  const framesText = JSON.stringify(frames);
  check(
    "C: inspect_media's frames say the same few words, not Windows'",
    framesText.includes(AGENT_WORDS) && !WINDOWS_WORDS.test(framesText),
    framesText,
  );

  // D: allowed again.
  await dismissNotice();
  const allow = await policy("allow");
  check(
    "D: the policy allows everything again and ffmpeg starts",
    allow.ok && /started/.test(allow.probe?.join(" ") ?? ""),
    JSON.stringify(allow.probe ?? allow.error),
  );
  t0 = Date.now();
  const allowed = await call("import_media", { source: { path: media.allowed } });
  report.replies.importAllowed = allowed;
  if (
    check(
      "D: a new file comes in",
      allowed?.ok === true && allowed?.media_ref,
      JSON.stringify(allowed),
    )
  )
    time("helper blocked (desktop): import once allowed again", Date.now() - t0);
  const again = await call("inspect_media", { media_ref: camera?.media_ref, max_frames: 2 });
  report.replies.inspectAllowed =
    typeof again === "object" ? { ok: again?.ok, error: again?.error } : again;
  check(
    "D: inspect_media reads the file again",
    again?.ok === true,
    JSON.stringify(report.replies.inspectAllowed),
  );
  const after = path.join(WORK, "after.mp4");
  report.replies.exportAllowed = await exportAnswering({ output_path: after });
  check("D: an export lands again", await until(async () => landed(after), 120_000), after);
  // A damaged file with nothing blocked is still the file's failure: no notice, no helper words.
  const damaged = await call("import_media", { source: { path: media.damaged } });
  const damagedRead = damaged?.media_ref
    ? await call("inspect_media", { media_ref: damaged.media_ref, max_frames: 1 })
    : damaged;
  report.replies.importDamaged = damaged;
  report.replies.inspectDamaged = damagedRead;
  // Its facts may still read (the header is whole); its frames cannot, in ffmpeg's own words about the file.
  check(
    "D: a damaged file fails as the file's failure, not as Windows' block",
    (damagedRead?.ok === false || /"error"/.test(JSON.stringify(damagedRead?.frames ?? ""))) &&
      !/Windows blocked/.test(JSON.stringify([damaged, damagedRead])),
    JSON.stringify([damaged, damagedRead]),
  );
  await sleep(2000);
  check(
    "D: no Windows-blocked notice comes back",
    !(await noticeText()),
    (await noticeText()) || "",
  );

  console.log(
    failures.length
      ? `\n${failures.length} failure(s): ${failures.join(", ")}`
      : "\nall checks passed",
  );
} catch (e) {
  check("the lane ran to its end", false, e.stack ?? e.message);
} finally {
  writeFileSync(path.join(HANDSHAKE, "finished"), new Date().toISOString());
  try {
    await s?.quit();
  } catch {
    /* gone */
  }
  driver.kill();
  await sleep(1500);
  const projects = projectsRoot();
  report.removed = [];
  for (const id of existsSync(projects) ? readdirSync(projects) : []) {
    if (!id.startsWith(NAME)) continue;
    rmSync(path.join(projects, id), {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 300,
    });
    report.removed.push(id);
  }
  rmSync(WORK, { recursive: true, force: true });
  report.ended = new Date().toISOString();
  report.failures = failures;
  writeFileSync(path.join(EVIDENCE, "helper-blocked-report.json"), JSON.stringify(report, null, 2));
}
process.exit(failures.length ? 1 : 0);
