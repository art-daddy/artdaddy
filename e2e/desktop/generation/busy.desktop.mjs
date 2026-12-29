// A picture or video the vendor refused as busy, in the REAL app (QA of art-daddy/artdaddy#65, art-daddy/backlog#151).
//
// The in-app agent asks for a picture (and a video) on pre-written replies; the stand-in order desk takes the order and
// then answers that the vendor is busy. Judged the way a person meets it: the placeholder in the saved library
// (the test builds' data folder, webdriver.mjs projectsRoot(): %APPDATA%\ArtDaddy-test\projects\<id>\internals\library.json)
// fails within seconds with why, the job's ledger row closes,
// the chat says it failed, a clip already placed on the picture says so and an export is refused naming it, the agent
// is woken with the switch-model advice, an outside agent asking over MCP for the ref hears it failed, and the
// stand-in records one paid order and never a second. Then the app is quit while another picture is being made, the
// vendor answers busy while it is closed, and reopening the project ends the job; and a picture that is made lands as
// a real file (the regression check). The waits are recorded with the shared timing helper.
//
//   python <wiki>/scripts/dispatch.py slot heavy --item <item> -- node --experimental-websocket e2e/desktop/generation/busy.desktop.mjs --build-only
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/generation/busy.desktop.mjs [filter]
//
// The first builds the shell under this lane's own identity (seconds when nothing changed, minutes after another
// worker built into the shared CARGO_TARGET_DIR); the second runs the app inside the real-app slot (it builds again,
// in seconds when the first ran just before). `filter` picks scenarios by name, comma-separated; a scenario that needs
// an earlier one's project state runs that one too.
//
// What a run needs and does (the qa skill's rules):
//   - Its own identity (`com.artdaddy.qa.genbusy`, link scheme `artdaddy-qa-genbusy`, window "ArtDaddy QA (test): busy
//     generation") through TAURI_CONFIG, its own web view storage in the run folder, the page from a Vite server with
//     hot reload off, the e2e sign-in bypass, no Sentry, no model key in the app's environment (e2e/desktop/mcp/app.mjs).
//   - The API is this lane's in-process stand-in (standIn.mjs): every /auth/ route is answered 503, unread, and any
//     request carrying a token is refused unread, so the owner's saved sign-in is never cleared, rotated or overwritten;
//     nothing reaches a model, a vendor or a payment provider; only method, path and status are logged.
//   - With the stand-in refusing sign-in, the app stays "offline" and keeps its chat box off. The lane turns the AI on
//     in the page's own auth store (`useAuth.setState({status: "unlocked"})`, the state a reachable server would give):
//     a test hook in the dev page, the one thing not done the way a person does it. Everything after it is: typing in
//     the chat box, Enter, the approval bar's Allow, File > Exit, File > Open Project.
//   - MCP: only when Windows says this run's app holds port 19787 (checked before each scenario that talks MCP); only
//     free, local tools (e2e/desktop/mcp/client.mjs refuses the paid ones). If another program holds the port at the
//     start, the MCP checks are reported "not run" and nothing is sent.
//   - Throwaway data only: projects named `sweep_qa-busy …`, removed through the app at the end (and any an interrupted
//     earlier run left). The projects folder is the owner's; no other project is opened. An export the lane asks for is
//     pointed into the run folder, so even a wrong answer could not write elsewhere.
//
// Output: reports/qa/generation/busy-<stamp>/report.json (and app logs, the stand-in's request log, screenshots on a
// failure). Exit code 1 when a check failed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { record } from "../../lib/timing.mjs";
import { openMenu, removeProjects } from "../export/journey.mjs";
import { mcpClient } from "../mcp/client.mjs";
import { projectsRoot } from "../webdriver.mjs";
import { callTools, GenStandIn, say } from "./standIn.mjs";

// This lane's own page and debugging ports, set before the MCP lane's app module reads them.
process.env.ARTDADDY_QA_MCP_PAGE_PORT = process.env.ARTDADDY_QA_GEN_PAGE_PORT || "5394";
process.env.ARTDADDY_QA_MCP_CDP_PORT = process.env.ARTDADDY_QA_GEN_CDP_PORT || "9394";
const {
  App,
  artdaddyProcesses,
  cleanEnv,
  exePath,
  PAGE_PORT,
  portHolder,
  processCommandLine,
  root,
  signInLinkTarget,
  sleep,
  startPage,
} = await import("../mcp/app.mjs");

const IDENTIFIER = "com.artdaddy.qa.genbusy";
const LINK_SCHEME = "artdaddy-qa-genbusy";
const WINDOW_TITLE = "ArtDaddy QA (test): busy generation";
const API_PORT = Number(process.env.ARTDADDY_QA_GEN_API_PORT || 8394);
const MCP_PORT = 19787;
const OURS = /^sweep_qa_busy_/;
const BUSY = "The model is busy right now (rate limited).";
const PANE = 'section[aria-label="Assistant"]';
const COMPOSER = 'textarea[placeholder="Message the editor…"]';
/** The browser lane's time for the same wait (refused.spec.ts, the PR's figure), for comparison only. */
const BROWSER_MS = 1900;

const argv = process.argv.slice(2);
const buildOnly = argv.includes("--build-only");
const filter = argv.find((a) => !a.startsWith("--")) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "generation", `busy-${stamp}`);
mkdirSync(runDir, { recursive: true });

const PNG = readFileSync(
  path.join(root, "e2e", "ui", "agent-and-models", "fixtures", "media", "still.png"),
);
const MP4 = readFileSync(
  path.join(root, "e2e", "ui", "agent-and-models", "fixtures", "media", "two_seconds.mp4"),
);
const imageAnswer = () => ({
  result: { ok: true },
  media: [{ b64: PNG.toString("base64"), ext: ".png", kind: "image" }],
});
const videoAnswer = () => ({
  result: { ok: true },
  media: [{ b64: MP4.toString("base64"), ext: ".mp4", kind: "video" }],
});
const askImage = (prompt) =>
  callTools(
    [{ name: "generate_image", arguments: { prompt, aspect_ratio: "16:9" } }],
    "I'll make the picture.",
  );
const askVideo = (prompt) =>
  callTools(
    [{ name: "generate_video", arguments: { prompt, aspect_ratio: "16:9", duration: 4 } }],
    "I'll make the clip.",
  );
const switchAdvice = (kind) =>
  new RegExp(`Do NOT retry the same model .* switch to a DIFFERENT ${kind} model`);

const report = {
  lane: "e2e/desktop/generation/busy.desktop.mjs",
  started: new Date().toISOString(),
  filter,
  machine: {
    host: os.hostname(),
    cpus: os.cpus().length,
    totalMemoryGb: Math.round(os.totalmem() / 1e9),
  },
  build: {},
  scenarios: [],
  timings: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 300) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};

// ---------------------------------------------------------------------------------------------------------------
// The shell, under this lane's own identity.

function tauriConfig() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  return {
    identifier: IDENTIFIER,
    build: {
      devUrl: `http://127.0.0.1:${PAGE_PORT}`,
      beforeDevCommand: "",
      beforeBuildCommand: "",
    },
    // A merge patch replaces a list whole, so the shipped window is copied and only its title changes.
    app: { windows: [{ ...conf.app.windows[0], title: WINDOW_TITLE }] },
    plugins: { "deep-link": { desktop: { schemes: [LINK_SCHEME] } } },
  };
}

function buildShell(log) {
  const t0 = performance.now();
  const r = spawnSync(
    "cargo",
    ["build", "--manifest-path", path.join(root, "src-tauri", "Cargo.toml")],
    {
      cwd: root,
      env: cleanEnv({ TAURI_CONFIG: JSON.stringify(tauriConfig()) }),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  writeFileSync(log, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0) throw new Error(`cargo build failed (${r.status}); see ${log}`);
  return {
    ms: Math.round(performance.now() - t0),
    exe: exePath(),
    builtAt: statSync(exePath()).mtime.toISOString(),
  };
}

const linkKeyExists = () =>
  spawnSync("reg", ["query", `HKCU\\Software\\Classes\\${LINK_SCHEME}`], { encoding: "utf8" })
    .status === 0;
const removeLinkKey = () =>
  spawnSync("reg", ["delete", `HKCU\\Software\\Classes\\${LINK_SCHEME}`, "/f"], {
    encoding: "utf8",
  });

/** The `activeProjectId` of the project list, so a run can say whether it left it as it found it (never which). */
function registryActive() {
  try {
    return (
      JSON.parse(readFileSync(path.join(path.dirname(projectsRoot()), "projects.json"), "utf8"))
        .activeProjectId ?? null
    );
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What the app saved, read from disk.

const projectDir = (id) => path.join(projectsRoot(), id);
function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
const libraryRows = (id) =>
  readJson(path.join(projectDir(id), "internals", "library.json"), {}).clips ?? [];
const row = (id, ref) => libraryRows(id).find((r) => r.id === ref);
const ledgerRows = (id) =>
  readJson(path.join(projectDir(id), "internals", "jobs.json"), {}).jobs ?? [];
const ledgerFor = (id, ref) => ledgerRows(id).find((j) => (j.media_refs ?? []).includes(ref));
const timelineClips = (id) =>
  (readJson(path.join(projectDir(id), "internals", "timeline.json"), {}).tracks ?? []).flatMap(
    (t) => t.clips ?? [],
  );

/** The job's ledger row says `status`, waiting for it: the row is written after the library rows it fails or fills. */
const ledgerIs = async (id, ref, status) =>
  (await until(() => ledgerFor(id, ref)?.status === status, 10_000)) === true;
/** Poll `fn` (a reading of the disk or the stand-in) every `every` ms until it is truthy; its value, or null at `ms`. */
async function until(fn, ms, every = 50) {
  const end = performance.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() > end) return null;
    await sleep(every);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What a person does in the window (CDP: real pointer and keyboard input), and what the screen shows.

const paneText = (d) => d.eval(`document.querySelector(${JSON.stringify(PANE)})?.innerText ?? ''`);
async function waitPane(d, re, ms) {
  return d.waitFor(
    `(() => { const t = document.querySelector(${JSON.stringify(PANE)})?.innerText ?? ''; const m = t.match(${re}); return m ? m[0] : null; })()`,
    ms,
  );
}
const stopShown = `[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === '⏹ Stop')`;
const waitIdle = (d, ms = 30_000) => d.waitFor(`!(${stopShown})`, ms);
const tileText = (d, clipId) =>
  d.eval(`document.querySelector('[data-clip-id=${JSON.stringify(clipId)}]')?.innerText ?? null`);

/** Type a message in the chat box and press Enter. */
async function send(d, text) {
  await d.waitFor(
    `(() => { const b = document.querySelector(${JSON.stringify(COMPOSER)}); return !!b && !b.disabled; })()`,
    30_000,
  );
  await d.click(COMPOSER);
  await d.type(text);
  await d.key("Enter");
}

/** The AI switched on as a reachable server would leave it (see the header: the one test hook). */
async function unlockAi(d) {
  const before = await d.waitFor(
    `import('/src/store/auth.ts').then(({ useAuth }) => { const s = useAuth.getState().status; return s === 'checking' ? null : s; })`,
    90_000,
  );
  const after = await d.eval(
    `import('/src/store/auth.ts').then(({ useAuth }) => { useAuth.setState({ status: 'unlocked' }); return useAuth.getState().status; })`,
  );
  await d.eval(
    `import('/src/api/usage.ts').then((m) => m.refreshUsage()).then(() => true, () => false)`,
  );
  return { before, after };
}

/** File > New Project, named `sweep_qa-busy <label>`. */
async function newProject(d, label) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
    await sleep(400);
  }
  const name = `sweep_qa-busy ${label}`;
  await openMenu(d, "File", "New Project…");
  const nameBox = 'input[placeholder="Project name…"]';
  await d.waitFor(`!!document.querySelector(${JSON.stringify(nameBox)})`);
  await d.click(nameBox);
  await d.type(name);
  await d.clickText("Create", { sel: "button" });
  const id = await d.waitFor(
    "location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))",
    120_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  return { id, name };
}

/** File > Open Project…, then this run's project by its own name (no other project is ever clicked). */
async function openProjectByName(d, project) {
  await openMenu(d, "File", "Open Project…");
  await d.clickText(project.name, { sel: "button", ms: 20_000 });
  await d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(project.id)}`,
    60_000,
  );
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
}

/** Ask for a generation in the chat, read the price, Allow it, and wait for the turn to end; the new placeholder. */
async function askAndAllow(t, prompt, onItsWay) {
  const before = new Set(libraryRows(t.project.id).map((r) => r.id));
  await send(t.d, prompt);
  const price = await waitPane(t.d, /(About|Up to) [\d.]+ credits[^\n]*/, 30_000).catch(() => null);
  t.note(`the approval bar's price: ${price ? `"${price}"` : "none shown"}`);
  await t.d.clickText("Allow", { sel: "button", ms: 20_000 });
  await waitPane(t.d, new RegExp(onItsWay.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), 30_000);
  await waitIdle(t.d);
  const placeholder = await until(
    () => libraryRows(t.project.id).find((r) => !before.has(r.id) && r.added_by === "generation"),
    15_000,
  );
  if (!placeholder) throw new Error("no placeholder was saved for the generation");
  return placeholder;
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios. They share one project and run in order; each judges the saved files, the screen and the stand-in.

const state = { project: null, image: null, mcp: { possible: false, why: "" } };

const scenarios = [
  {
    name: "busy-image",
    what: "The agent asks for a picture and places it; the order desk takes the order, then the vendor is busy: the placeholder and the placed clip fail within seconds with why, the chat and the agent are told, one paid order",
    async run(t) {
      const { standIn } = t;
      standIn.next("generate_image", { answer: imageAnswer() });
      let ref = "";
      standIn.script(
        askImage("a paper boat on a calm lake at sunrise"),
        (round) => {
          ref = String(round.toolResults[0]?.result?.assets?.[0]?.media_ref ?? "");
          return callTools([
            {
              name: "add_clips",
              arguments: { entries: [{ media_ref: ref, timeline_in: 0, duration: 90 }] },
            },
          ]);
        },
        say("The picture is placed at the start; it will appear when it is ready."),
      );
      const placeholder = await askAndAllow(
        t,
        "Make an opening picture of a paper boat and put it at the start",
        "The picture is placed at the start; it will appear when it is ready.",
      );
      t.check(
        "the tool answered the agent with the placeholder's ref",
        ref === placeholder.id,
        `${ref} / ${placeholder.id}`,
      );
      t.check(
        "the placeholder is saved as generating",
        placeholder.status === "generating",
        placeholder.status,
      );
      t.check(
        "its ledger row is running",
        ledgerFor(t.project.id, ref)?.status === "running",
        ledgerFor(t.project.id, ref)?.status,
      );
      const clip = await until(
        () => timelineClips(t.project.id).find((c) => c.media_ref === ref),
        10_000,
      );
      t.check("the clip is placed on the picture being made", !!clip, brief(clip));
      const generating = await t.d
        .waitFor(
          `(document.querySelector('[data-clip-id=${JSON.stringify(clip?.id ?? "")}]')?.innerText ?? '').includes('Generating')`,
          10_000,
        )
        .then(
          () => true,
          () => false,
        );
      t.check(
        'the placed clip says "Generating…"',
        generating,
        brief(await tileText(t.d, clip?.id ?? "")),
      );
      const order = standIn.order("generate_image");
      t.check(
        "one paid order was taken",
        standIn.calls("generate_image").length === 1 && order.state === "running",
        `${standIn.calls("generate_image").length} call(s), ${order.state}`,
      );

      // The vendor is busy: the order fails at zero, in the server's words.
      standIn.scriptWake(say("The picture service is busy; I can try another model."));
      const pollsBefore = order.polls;
      standIn.fail(order.id, { message: BUSY, code: "rate_limited", retryable: true });
      const t0 = performance.now();
      const failedRow = await until(
        () => row(t.project.id, ref)?.status === "failed" && row(t.project.id, ref),
        30_000,
      );
      const diskMs = failedRow ? Math.round(performance.now() - t0) : null;
      t.check(
        "the placeholder is saved as failed within seconds",
        !!failedRow && diskMs < 15_000,
        diskMs === null ? "still generating after 30 s" : `${diskMs} ms`,
      );
      if (diskMs !== null)
        t.time("generation: the vendor busy to a failed image [real app]", diskMs);
      const chatLine = await waitPane(t.d, /an image failed — [^\n]*/, 15_000).catch(() => null);
      const chatMs = Math.round(performance.now() - t0);
      t.check(
        'the chat says "an image failed — …"',
        !!chatLine,
        brief(chatLine ?? (await paneText(t.d)).slice(-300)),
      );
      if (chatLine)
        t.time("generation: the vendor busy to the chat saying an image failed [real app]", chatMs);
      const tileFailed = await t.d
        .waitFor(
          `(document.querySelector('[data-clip-id=${JSON.stringify(clip?.id ?? "")}]')?.innerText ?? '').includes('Generation failed')`,
          15_000,
        )
        .then(
          () => true,
          () => false,
        );
      t.check(
        'the placed clip says "Generation failed"',
        tileFailed,
        brief(await tileText(t.d, clip?.id ?? "")),
      );
      const r = row(t.project.id, ref);
      t.check(
        "the saved row says why, in the tool's switch-model words",
        switchAdvice("image").test(String(r?.error)),
        brief(r?.error),
      );
      t.check(
        "its ledger row is closed as failed",
        await ledgerIs(t.project.id, ref, "failed"),
        ledgerFor(t.project.id, ref)?.status,
      );
      t.check(
        "the placed clip is kept, pointing at the failed picture",
        timelineClips(t.project.id).some((c) => c.id === clip?.id && c.media_ref === ref),
      );

      await waitPane(t.d, /The picture service is busy; I can try another model\./, 30_000).catch(
        () => null,
      );
      await waitIdle(t.d).catch(() => null);
      await t.d.screenshot(path.join(runDir, "busy-image-after-verdict.png")).catch(() => {});
      const wakes = standIn.rounds.filter((x) => x.wake);
      const wake = wakes[0];
      t.check(
        "the agent was woken once, with the failure and the switch-model advice",
        wakes.length === 1 && switchAdvice("image").test(wake?.userText ?? ""),
        `${wakes.length} wake(s): ${brief(wake?.userText, 400)}`,
      );
      t.note(
        `order asked about ${pollsBefore} time(s) before the verdict, ${order.polls - pollsBefore} after`,
      );
      await sleep(5000);
      t.check(
        "still one paid call 5 s later: nothing sent again",
        standIn.calls("generate_image").length === 1 &&
          !standIn.calls("generate_image").some((c) => c.repeat),
        `${standIn.calls("generate_image").length} call(s)`,
      );
      t.check("the failed order was never confirmed", order.acks === 0, `${order.acks} ack(s)`);
      state.image = { ref, clipId: clip?.id, orderId: order.id };
    },
  },
  {
    name: "mcp-asks",
    needs: "busy-image",
    what: "An outside agent asks over MCP for the failed picture's ref, lists the library, and asks for an export",
    async run(t) {
      if (!state.mcp.possible) return t.notRun(state.mcp.why);
      if (!state.image?.ref) return t.notRun("busy-image did not leave a failed picture");
      const client = t.mcp();
      const init = await client.initialize();
      t.check("initialize answered", init.status === 200, `HTTP ${init.status}`);
      const tools = new Set((await client.listTools()).tools.map((x) => x.name));
      for (const name of ["inspect_media", "library_op", "export", "manage_project"])
        t.check(`tools/list offers ${name}`, tools.has(name));
      const cur = await client.call("manage_project", { action: "current" });
      if (cur.payload?.active_id !== t.project.id)
        return t.notRun("the open project is not this run's: nothing else sent");
      const { ref, clipId } = state.image;
      const look = await client.call("inspect_media", { media_ref: ref });
      const lookText = String(look.payload?.error ?? look.text);
      t.check(
        "inspect_media on the ref says it failed to generate, with why",
        lookText.includes(`'${ref}' failed to generate`) && switchAdvice("image").test(lookText),
        brief(lookText, 400),
      );
      t.check(
        "…and promises nothing (no pending, no time to wait)",
        look.payload?.pending === undefined && look.payload?.retry_after_s === undefined,
        brief(look.payload),
      );
      const list = await client.call("library_op", { action: "get", id: ref });
      t.check(
        "library_op get shows the ref as failed, with why",
        list.payload?.clip?.status === "failed" &&
          switchAdvice("image").test(String(list.payload?.clip?.error)),
        brief(list.payload ?? list.text, 400),
      );
      const out = path.join(runDir, "exports");
      const exp = await client.call("export", { output_dir: out });
      const expText = String(exp.payload?.error ?? exp.text);
      t.check(
        "an export is refused, naming the clip as failed",
        exp.payload?.ok === false &&
          expText === `generation failed for ${clipId}; replace or remove it before exporting.`,
        brief(exp.payload ?? exp.text, 400),
      );
      t.check("…never as still generating", !/still generating/.test(expText));
      const files = existsSync(out) ? readdirSync(out) : [];
      t.check("…and no file was written", files.length === 0, files.join(", ") || "none");
    },
  },
  {
    name: "busy-video",
    what: "The agent asks for a video; the order desk takes the order, then the vendor is busy: the placeholder fails within seconds, the chat and the agent are told, one paid order",
    async run(t) {
      const { standIn } = t;
      standIn.next("generate_video", { answer: videoAnswer() });
      standIn.script(
        askVideo("slow push in on a lighthouse at dusk, waves below"),
        say("The clip is on its way."),
      );
      const wakesBefore = standIn.rounds.filter((x) => x.wake).length;
      const placeholder = await askAndAllow(
        t,
        "Make a four-second opening clip of a lighthouse",
        "The clip is on its way.",
      );
      const ref = placeholder.id;
      t.check(
        "the video placeholder is saved as generating",
        placeholder.status === "generating" && placeholder.kind === "video",
        `${placeholder.kind} ${placeholder.status}`,
      );
      const order = standIn.order("generate_video");
      standIn.scriptWake(say("The video service is busy; I can try another model."));
      standIn.fail(order.id, { message: BUSY, code: "rate_limited", retryable: true });
      const t0 = performance.now();
      const failedRow = await until(
        () => row(t.project.id, ref)?.status === "failed" && row(t.project.id, ref),
        30_000,
      );
      const diskMs = failedRow ? Math.round(performance.now() - t0) : null;
      t.check(
        "the placeholder is saved as failed within seconds",
        !!failedRow && diskMs < 15_000,
        diskMs === null ? "still generating after 30 s" : `${diskMs} ms`,
      );
      if (diskMs !== null)
        t.time("generation: the vendor busy to a failed video [real app]", diskMs);
      const chatLine = await waitPane(t.d, /a 4s video failed — [^\n]*/, 15_000).catch(() => null);
      t.check('the chat says "a 4s video failed — …"', !!chatLine, brief(chatLine));
      t.check(
        "the saved row says why, in the tool's switch-model words",
        switchAdvice("video").test(String(row(t.project.id, ref)?.error)),
        brief(row(t.project.id, ref)?.error),
      );
      t.check(
        "its ledger row is closed as failed",
        await ledgerIs(t.project.id, ref, "failed"),
        ledgerFor(t.project.id, ref)?.status,
      );
      await waitPane(t.d, /The video service is busy; I can try another model\./, 30_000).catch(
        () => null,
      );
      await waitIdle(t.d).catch(() => null);
      const wakes = standIn.rounds.filter((x) => x.wake);
      const wake = wakes[wakesBefore];
      t.check(
        "the agent was woken with the switch-model advice for a video",
        wakes.length === wakesBefore + 1 && switchAdvice("video").test(wake?.userText ?? ""),
        brief(wake?.userText, 400),
      );
      await sleep(3000);
      t.check(
        "one paid video call, nothing sent again, nothing confirmed",
        standIn.calls("generate_video").length === 1 && order.acks === 0,
        `${standIn.calls("generate_video").length} call(s), ${order.acks} ack(s)`,
      );
    },
  },
  {
    name: "quit-reopen",
    what: "The app is quit (File > Exit) while a picture is being made; the vendor answers busy while it is closed; reopening the project ends the job",
    async run(t) {
      const { standIn } = t;
      standIn.next("generate_image", { answer: imageAnswer() });
      standIn.script(
        askImage("a paper boat drifting away at dusk"),
        say("The closing picture is on its way."),
      );
      const placeholder = await askAndAllow(
        t,
        "Make a closing picture of a paper boat",
        "The closing picture is on its way.",
      );
      const ref = placeholder.id;
      const running = [...standIn.orders.values()].filter(
        (o) => o.proxy === "generate_image" && o.state === "running",
      );
      t.check("one running picture order", running.length === 1, String(running.length));
      const order = running[0];
      const callsBefore = standIn.calls("generate_image").length;
      const pollsAtQuit = order.polls;
      const wakesAtQuit = standIn.rounds.filter((x) => x.wake).length;
      const quit = await t.app.quit();
      t.check("File > Exit ended the app while the picture was being made", quit === true);
      if (!quit) {
        t.app.kill();
        await sleep(2000);
      }
      standIn.fail(order.id, { message: BUSY, code: "rate_limited", retryable: true });
      t.check(
        "the closed app left the placeholder generating",
        row(t.project.id, ref)?.status === "generating",
        row(t.project.id, ref)?.status,
      );
      // After a restart the app may wake the agent by itself or only after the next message (art-daddy/backlog#157):
      // the stand-in answers such a round "Noted." whenever it comes, never with a reply meant for the person.
      const relaunch = await t.app.launch("after quit");
      t.time("generation lane: launch to the menu bar, again [real app]", relaunch.ms, false);
      t.d = t.app.d;
      t.note(`AI switched on again: ${JSON.stringify(await unlockAi(t.d))}`);
      t.check(
        "the app starts on the start screen, not in a project",
        !(await t.d.eval("location.pathname.startsWith('/p/')")),
      );
      const t0 = performance.now();
      await openProjectByName(t.d, t.project);
      const failedRow = await until(
        () => row(t.project.id, ref)?.status === "failed" && row(t.project.id, ref),
        30_000,
      );
      const ms = failedRow ? Math.round(performance.now() - t0) : null;
      const firstAsk = order.pollTimes.find((at) => at > t0);
      if (firstAsk !== undefined && ms !== null)
        t.note(
          `of the ${ms} ms: ${Math.round(firstAsk - t0)} ms until the reopened app first asked about the order, ` +
            `${Math.round(t0 + ms - firstAsk)} ms from that question to the failed row (the stand-in refuses every ` +
            "sign-in renewal, and each request first tries one)",
        );
      t.check(
        "reopening the project ends the job: the placeholder is failed",
        !!failedRow,
        ms === null ? "still generating 30 s after opening" : `${ms} ms after File > Open Project`,
      );
      if (ms !== null)
        t.time(
          "generation: opening the project again to a picture refused as busy while closed [real app]",
          ms,
        );
      t.check(
        "…with the server's own words (after a restart, not the switch-model advice: a known follow-up)",
        row(t.project.id, ref)?.error === BUSY,
        brief(row(t.project.id, ref)?.error),
      );
      t.check(
        "its ledger row is closed as failed",
        await ledgerIs(t.project.id, ref, "failed"),
        ledgerFor(t.project.id, ref)?.status,
      );
      const byItself = await until(
        () => standIn.rounds.filter((x) => x.wake).length > wakesAtQuit,
        8_000,
        200,
      );
      t.note(
        `after the restart the agent was ${byItself ? "woken by itself" : "not woken within 8 s (art-daddy/backlog#157: it may wait for the person's next message)"}`,
      );
      const repeat = standIn.calls("generate_image").slice(callsBefore);
      t.check(
        "the reopened app asked about the order and never sent it again",
        repeat.length === 0 && order.polls > pollsAtQuit,
        `${repeat.length} new paid call(s), ${order.polls - pollsAtQuit} question(s) after the restart`,
      );
      t.check("the failed order was never confirmed", order.acks === 0);
    },
  },
  {
    name: "success",
    what: "Regression: a picture the order desk makes lands as a real file in the library, once, and is confirmed once",
    async run(t) {
      const { standIn } = t;
      standIn.next("generate_image", { answer: imageAnswer() });
      standIn.script(
        askImage("a title card with a paper boat"),
        say("The title card picture is on its way."),
      );
      const placeholder = await askAndAllow(
        t,
        "Make a title card picture",
        "The title card picture is on its way.",
      );
      const ref = placeholder.id;
      const order = [...standIn.orders.values()].find(
        (o) => o.proxy === "generate_image" && o.state === "running",
      );
      standIn.scriptWake(say("The title card picture is in."));
      standIn.finish(order.id);
      const t0 = performance.now();
      const landed = await until(() => {
        const r = row(t.project.id, ref);
        return r && !r.status && r.path && existsSync(path.join(projectDir(t.project.id), r.path))
          ? r
          : null;
      }, 30_000);
      const ms = landed ? Math.round(performance.now() - t0) : null;
      t.check(
        "the picture lands in the library",
        !!landed,
        ms === null ? brief(row(t.project.id, ref)) : `${ms} ms`,
      );
      if (ms !== null) t.time("generation: a finished picture into the library [real app]", ms);
      const bytes = landed ? readFileSync(path.join(projectDir(t.project.id), landed.path)) : null;
      t.check(
        "the file on disk is the picture that was made, byte for byte",
        !!bytes && Buffer.compare(bytes, PNG) === 0,
        bytes ? `${bytes.length} bytes` : "no file",
      );
      t.check(
        "its ledger row is done",
        await ledgerIs(t.project.id, ref, "done"),
        ledgerFor(t.project.id, ref)?.status,
      );
      const acked = await until(() => order.acks === 1, 10_000);
      t.check("the order is confirmed once", !!acked, `${order.acks} ack(s)`);
      t.check(
        "fetched once, sent once",
        order.downloads === 1 &&
          standIn.calls("generate_image").filter((c) => c.orderId === order.id).length === 1,
        `${order.downloads} download(s)`,
      );
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------

function context(s, app, standIn) {
  const result = { name: s.name, what: s.what, checks: [], notes: [], timings: [] };
  const t = {
    app,
    d: app.d,
    standIn,
    project: state.project,
    result,
    check(what, ok, detail = "") {
      result.checks.push({ what, ok: !!ok, ...(detail ? { detail: String(detail) } : {}) });
      console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? `  (${brief(detail, 200)})` : ""}`);
      return !!ok;
    },
    note(text) {
      result.notes.push(text);
      console.log(`  note ${brief(text, 240)}`);
    },
    time(scenario, ms, againstBrowser = true) {
      record(scenario, ms);
      const entry = { scenario, ms, ...(againstBrowser ? { browserLaneMs: BROWSER_MS } : {}) };
      result.timings.push(entry);
      report.timings.push(entry);
    },
    notRun(why) {
      result.notRun = why;
      console.log(`  not run: ${why}`);
    },
    mcp() {
      return mcpClient({
        name: "artdaddy-qa-genbusy",
        version: "1.0.0",
        guard: () => state.mcp.verifiedFor === app.pid,
      });
    },
  };
  return t;
}

async function runScenario(s, app, standIn) {
  const t = context(s, app, standIn);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    if (s.name === "mcp-asks") {
      const holder = portHolder();
      state.mcp.verifiedFor = holder !== null && holder === app.pid ? app.pid : null;
      if (state.mcp.possible && state.mcp.verifiedFor === null)
        state.mcp = {
          possible: false,
          why: `port ${MCP_PORT} is held by ${holder ?? "nobody"}, not this run's app (pid ${app.pid}): nothing sent`,
        };
    }
    await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
  }
  if (t.result.error || t.result.checks.some((c) => !c.ok))
    await app.d?.screenshot(path.join(runDir, `${s.name}-end.png`)).catch(() => {});
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.notRun
    ? "not run"
    : t.result.error || t.result.checks.some((c) => !c.ok)
      ? "fail"
      : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");

  const shell = buildShell(path.join(runDir, "cargo.log"));
  if (buildOnly) {
    console.log(`built ${shell.exe} in ${shell.ms} ms (${shell.builtAt}) under ${IDENTIFIER}`);
    report.build = {
      exe: shell.exe,
      exeBuiltAt: shell.builtAt,
      shellBuildMs: shell.ms,
      buildOnly: true,
    };
    return;
  }
  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  report.portHolderAtStart = holderAtStart;
  state.mcp =
    holderAtStart === null
      ? { possible: true, why: "" }
      : {
          possible: false,
          why: `port ${MCP_PORT} was held by pid ${holderAtStart} when the run started: no MCP request sent`,
        };
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: status.length === 0,
    status,
    appSourceChanged: status.some((line) => !/(e2e\/|reports\/)/.test(line.replaceAll("\\", "/"))),
    identifier: IDENTIFIER,
    windowTitle: WINDOW_TITLE,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };
  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();

  const standIn = await new GenStandIn({ logFile: path.join(runDir, "stand-in.log") }).start(
    API_PORT,
  );
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const created = [];
  try {
    const boot = await app.launch("first launch");
    record("generation lane: launch to the menu bar [real app]", boot.ms);
    report.build.version = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version')",
    );
    report.build.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    report.build.pageApi = await app.d.eval(
      "import('/src/api/config.ts').then((m) => m.apiBase(), () => null)",
    );
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    if (String(report.build.pageApi ?? "").replace(/\/+$/, "") !== standIn.url)
      throw new Error(
        `the page talks to ${report.build.pageApi}, not this run's stand-in: nothing run`,
      );
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : report.build.appSourceChanged ? " (app source changed!)" : " (only test files are new)"} · v${report.build.version} · ${shell.exe} · pid ${app.pid}`,
    );
    report.auth = await unlockAi(app.d);
    console.log(`AI switched on in the page: ${JSON.stringify(report.auth)}; run folder ${runDir}`);

    // What an interrupted earlier run of this lane left: its own projects only, removed through the app.
    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => { await useProjects.getState().refresh();
             return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id)); }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);

    state.project = await newProject(app.d, stamp.slice(11, 19).replace(/-/g, ""));
    created.push(state.project.id);
    if (!OURS.test(state.project.id))
      throw new Error(`the new project's id ${state.project.id} is not this lane's`);
    console.log(`project ${state.project.id} open`);

    const wanted = filter
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    const picked = new Set(
      scenarios
        .filter((s) => !wanted.length || wanted.some((f) => s.name.includes(f)))
        .map((s) => s.name),
    );
    for (const s of scenarios) if (picked.has(s.name) && s.needs) picked.add(s.needs);
    for (const s of scenarios) if (picked.has(s.name)) await runScenario(s, app, standIn);
  } finally {
    try {
      if (created.length) {
        if (app.running() && !(await app.pageAlive())) {
          app.kill();
          for (let i = 0; i < 50 && app.running(); i += 1) await sleep(200);
        }
        if (!app.running()) {
          await app.launch("clean-up");
          await unlockAi(app.d).catch(() => null);
        }
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        report.projectsRemoved = await removeProjects(app.d, created);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.launches = app.launches;
    await page.close();
    await standIn.close();
    report.standIn = {
      requests: standIn.log,
      paid: standIn.paid.map((c) => ({ proxy: c.proxy, status: c.status, repeat: !!c.repeat })),
      orders: [...standIn.orders.values()].map((o) => ({
        proxy: o.proxy,
        state: o.state,
        polls: o.polls,
        downloads: o.downloads,
        acks: o.acks,
      })),
      rounds: standIn.rounds.map((r) => ({
        index: r.index,
        reply: r.reply ?? null,
        wake: !!r.wake,
        toolResults: r.toolResults.map((x) => x.name),
        unscripted: !!r.unscripted,
      })),
      unscripted: standIn.unscripted,
      requestsWithAToken: standIn.withToken,
      unusedReplies: standIn.unusedReplies,
    };
    report.signInRoutes = standIn.log.filter((l) => / \/auth\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectListActiveUnchanged = registryActive() === activeBefore;
    report.projectsLeft = created.filter((id) => existsSync(projectDir(id)));
    report.portHolderAtEnd = portHolder();
  }
}

let failed = false;
try {
  await main();
} catch (e) {
  report.error = String(e?.stack ?? e);
  console.error(`\nrun failed: ${String(e?.message ?? e)}`);
  failed = true;
}
report.ended = new Date().toISOString();
writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
if (!buildOnly) {
  const counts = {};
  for (const s of report.scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;
  console.log(
    `\n${
      Object.entries(counts)
        .map(([k, v]) => `${v} ${k}`)
        .join(", ") || "no scenarios ran"
    }`,
  );
  if (report.standIn?.unscripted?.paid) {
    console.error(
      `the app sent ${report.standIn.unscripted.paid} paid call(s) nothing was queued for`,
    );
    failed = true;
  }
  if (report.standIn?.unscripted?.rounds) {
    console.error(
      `the app sent ${report.standIn.unscripted.rounds} model round(s) no reply was scripted for`,
    );
    failed = true;
  }
  if (report.standIn?.requestsWithAToken) {
    console.error(
      `${report.standIn.requestsWithAToken} request(s) carried a token (refused unread)`,
    );
    failed = true;
  }
  if (report.signInRoutes?.some((l) => !/ 503$/.test(l))) {
    console.error(`a sign-in route was answered other than 503: ${report.signInRoutes.join("; ")}`);
    failed = true;
  }
  if (report.signInLink && report.signInLink.before !== report.signInLink.after) {
    console.error(
      `the artdaddy:// sign-in link changed: ${report.signInLink.before} -> ${report.signInLink.after}`,
    );
    failed = true;
  }
  if (report.projectsLeft?.length) {
    console.error(`projects left behind: ${report.projectsLeft.join(", ")}`);
    failed = true;
  }
  if (report.scenarios.some((s) => s.status === "fail")) failed = true;
}
console.log(`report: ${path.join(runDir, "report.json")}`);
process.exit(failed ? 1 : 0);
