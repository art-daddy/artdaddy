// Numbers written as text, and the canvas size written as JSON text, from an outside agent in the REAL app
// (art-daddy/backlog#209, art-daddy/artdaddy#55).
//
// Over MCP, a model sent set_project_settings' `size` as the JSON TEXT of its object ('{"width": 1920,
// "height": 1080}') and as the text "null" (meaning "leave the canvas alone"), and any model can write a number as
// text ("1920", "24", "0.25"). This lane sends those calls through the real door (Rust's JSON-RPC on
// 127.0.0.1:19787, the web view's bridge, the tool host, the registry) to a throwaway project and judges what the app
// SAVED: internals/timeline.json (the canvas the video is made at, the clip, its keyframes) and internals/project.json
// (the project's own copy of the canvas). The reply is kept beside it, never the verdict on its own.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/numberText.mjs [filter] [--label L] [--hold <stop file>]
//
// `filter` picks scenarios by name, comma-separated. `--hold <file>` keeps the app up once the scenarios are done,
// with two fresh projects for an outside agent (a Copilot chat, say) to work on, until that file exists (at most
// ARTDADDY_QA_HOLD_MIN minutes, default 40); their ids go to <run>/hold.json, and what the agent left in them is
// kept when the file appears (the lane cannot know what the agent was asked, so it records and does not judge).
//
// What a run needs and does, as run.mjs (the MCP lane) does: the real-app slot of the lab PC; port 19787 free when it
// starts, and every request sent only after Windows said this run's app holds it; the shell built under the lane's own
// identity (app.mjs); the shared stand-in server (503 for everything but the build check, never 401 on a sign-in
// route). Only free, local tools are called (client.mjs refuses the rest). It creates projects named `sweep_qa-numtext
// …` only, checks before every edit that one of them is the open project, never opens another, and removes what it
// made through the app at the end (and what an interrupted earlier run left). The projects folder is the owner's.
//
// Output: reports/qa/mcp/numtext-<label>-<stamp>/report.json. Exit code 1 when a check failed that is not a known bug.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { openMenu, projectDir, removeProjects } from "../export/journey.mjs";
import { projectsRoot } from "../webdriver.mjs";
import {
  App,
  artdaddyProcesses,
  buildShell,
  IDENTIFIER,
  linkKeyExists,
  MCP_PORT,
  portHolder,
  processCommandLine,
  removeLinkKey,
  root,
  signInLinkTarget,
  sleep,
  startPage,
  WINDOW_TITLE,
} from "./app.mjs";
import { doorAnswers, mcpClient, NotOurPort } from "./client.mjs";

const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : undefined;
};
const holdFile = option("hold");
const label = (option("label") ?? "run").replace(/[^a-z0-9-]/gi, "-");
const filter = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--")) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "mcp", `numtext-${label}-${stamp}`);
mkdirSync(runDir, { recursive: true });
const API_PORT = Number(process.env.ARTDADDY_QA_NUMTEXT_API_PORT || 8392);
const HOLD_MS = Number(process.env.ARTDADDY_QA_HOLD_MIN || 40) * 60_000;
const OURS = /^sweep_qa_numtext_/;

/** The canvas every scenario starts from: the app's default for a new project. */
const BASE = { width: 1080, height: 1920, fps: 30 };

/** Found by this lane (30 Nov 2026), for the scrum master to file; the mark then names the card. */
const BUG_ONE_SIDE =
  'A canvas size with one side written with units ("1920px") and the other as a plain number takes the current width and the given height, and says ok';
const BUG_CREATE_FPS =
  "manage_project create makes a project at a frame rate below 1 (it has no bounds), as a number and now as text";

const report = {
  lane: "e2e/desktop/mcp/numberText.mjs",
  label,
  started: new Date().toISOString(),
  filter,
  machine: {
    host: os.hostname(),
    cpus: os.cpus().length,
    totalMemoryGb: Math.round(os.totalmem() / 1e9),
  },
  build: {},
  scenarios: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};

// ---------------------------------------------------------------------------------------------------------------
// The stand-in server: the shared one, as its own process, logging method, path and status only.

async function startStandIn() {
  const log = path.join(runDir, "stand-in.log");
  const child = spawn(
    process.execPath,
    [
      path.join(root, "scripts", "qa", "standInServer.mjs"),
      "--port",
      String(API_PORT),
      "--log",
      log,
    ],
    { cwd: root, stdio: "ignore", windowsHide: true },
  );
  const url = `http://127.0.0.1:${API_PORT}`;
  for (let i = 0; i < 100; i += 1) {
    if (
      await fetch(`${url}/health`).then(
        () => true,
        () => false,
      )
    )
      break;
    await sleep(100);
  }
  return {
    url,
    lines: () => {
      try {
        return readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
      } catch {
        return [];
      }
    },
    close: () => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The saved project, as the app wrote it.

/** Wait for the open document's autosave of `id` to settle, then read its two files from disk. */
async function savedProject(app, id) {
  const flushed = await app.d
    .eval(
      `import('/src/project/openDocuments.ts').then(async (m) => { const d = m.openDocumentById(${JSON.stringify(id)});
        if (!d) return false; await d.autosave.flush(); return true; }, () => false)`,
    )
    .catch(() => false);
  const dir = path.join(projectDir(id), "internals");
  const raw = {
    timeline: readFileSync(path.join(dir, "timeline.json"), "utf8"),
    project: readFileSync(path.join(dir, "project.json"), "utf8"),
  };
  return { flushed, raw, timeline: JSON.parse(raw.timeline), project: JSON.parse(raw.project) };
}

const canvasOf = (saved) => saved.timeline.canvas ?? null;
const projectCanvasOf = (saved) => saved.project.settings?.canvas ?? null;
const same = (c, want) =>
  !!c && c.width === want.width && c.height === want.height && c.fps === want.fps;
const textClip = (saved, id) =>
  (saved.timeline.tracks ?? []).flatMap((t) => t.clips ?? []).find((c) => c.id === id) ?? null;

/** The canvas as saved, in both files, with the types: a number written back as text would show as "1920". */
const canvasLine = (saved) =>
  `timeline ${JSON.stringify(canvasOf(saved))}, project.json ${JSON.stringify(projectCanvasOf(saved))}`;

/** The `activeProjectId` of the project list, so a run can say whether it left it as it found it (never which). */
function registryActive() {
  try {
    const reg = JSON.parse(
      readFileSync(path.join(path.dirname(projectsRoot()), "projects.json"), "utf8"),
    );
    return reg.activeProjectId ?? null;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios. Each starts from the main project at BASE (reset() puts it there with a plain object) and judges the
// files the app saved after each call.

const scenarios = [
  {
    name: "size-json-text",
    what: 'The canvas size sent as the JSON text of {width, height}, exactly as a model sent it (fps as the text "null"), and other sizes and forms',
    async run(t) {
      await t.reset();
      const landscape = await t.call("set_project_settings", {
        size: '{"width": 1920, "height": 1080}',
        fps: "null",
      });
      t.replied(landscape, { resolution: "1920x1080", fps: 30 });
      t.canvas("landscape from the JSON text", await t.saved(), {
        width: 1920,
        height: 1080,
        fps: 30,
      });

      const portrait = await t.call("set_project_settings", {
        size: '{"width": 1080, "height": 1920}',
      });
      t.replied(portrait, { resolution: "1080x1920", fps: 30 });
      t.canvas("back to portrait from the JSON text", await t.saved(), BASE);

      const tight = await t.call("set_project_settings", { size: '{"width":1080,"height":1350}' });
      t.replied(tight, { resolution: "1080x1350" });
      t.canvas("4:5 from the JSON text without spaces (as a model sent it)", await t.saved(), {
        width: 1080,
        height: 1350,
        fps: 30,
      });

      const preset = await t.call("set_project_settings", { size: '{"aspect_ratio": "1:1"}' });
      t.replied(preset, { resolution: "1080x1080" });
      t.canvas("square from a preset's JSON text", await t.saved(), {
        width: 1080,
        height: 1080,
        fps: 30,
      });

      const wxh = await t.call("set_project_settings", { size: '"1280x720"' });
      t.replied(wxh, { resolution: "1280x720" });
      t.canvas('1280x720 from the JSON text of "WIDTHxHEIGHT"', await t.saved(), {
        width: 1280,
        height: 720,
        fps: 30,
      });
    },
  },
  {
    name: "size-null-text",
    what: 'size as the text "null" with a frame-rate change: the canvas stays, the frame rate changes, the clip is rescaled',
    async run(t) {
      await t.reset();
      const out = await t.call("set_project_settings", { fps: 24, size: "null" });
      t.replied(out, { resolution: "1080x1920", fps: 24 });
      const saved = await t.saved();
      t.canvas('size "null" with fps 24', saved, { ...BASE, fps: 24 });
      const clip = textClip(saved, t.state.clipId);
      t.check(
        "the clip is rescaled to 24 fps: frames 0 to 60 at 30 fps are 0 to 48",
        clip?.timeline_in === 0 && clip?.timeline_out === 48,
        JSON.stringify({ timeline_in: clip?.timeline_in, timeline_out: clip?.timeline_out }),
      );

      // "null" alone is "no change asked for", answered as null itself is.
      const aloneText = await t.call("set_project_settings", { size: "null" });
      const aloneNull = await t.call("set_project_settings", { size: null });
      t.check(
        'size "null" alone is refused in the words size null alone gets',
        aloneText.isError &&
          aloneNull.isError &&
          aloneText.payload?.error === aloneNull.payload?.error,
        `"null": ${brief(aloneText.text, 160)} | null: ${brief(aloneNull.text, 160)}`,
      );
      t.canvas('after size "null" alone, nothing moved', await t.saved(), { ...BASE, fps: 24 });
    },
  },
  {
    name: "number-text",
    what: 'A number written as text ("1920", "24", "0.25"), nested in the size and in keyframes, acts as the number and is saved as one',
    async run(t) {
      await t.reset();
      const size = await t.call("set_project_settings", {
        size: { width: "1920", height: "1080" },
      });
      t.replied(size, { resolution: "1920x1080" });
      t.canvas('size {width: "1920", height: "1080"}', await t.saved(), {
        width: 1920,
        height: 1080,
        fps: 30,
      });

      await t.reset();
      const fps = await t.call("set_project_settings", { fps: "24" });
      t.replied(fps, { fps: 24 });
      const saved = await t.saved();
      t.canvas('fps "24"', saved, { ...BASE, fps: 24 });
      const clip = textClip(saved, t.state.clipId);
      t.check(
        'fps "24" rescales the clip as 24 does (0 to 48)',
        clip?.timeline_in === 0 && clip?.timeline_out === 48,
        JSON.stringify({ timeline_in: clip?.timeline_in, timeline_out: clip?.timeline_out }),
      );

      await t.reset();
      const keys = await t.call("set_keyframes", {
        clip_id: t.state.clipId,
        property: "opacity",
        keyframes: [
          { t: "0", v: "1" },
          { t: "30", v: "0.25" },
        ],
      });
      t.check(
        "set_keyframes with times and values as text answers ok",
        !keys.isError,
        brief(keys.text, 200),
      );
      const after = await t.saved();
      const opacity = textClip(after, t.state.clipId)?.opacity;
      t.check(
        "the keyframes are saved as numbers: [{t: 0, v: 1}, {t: 30, v: 0.25}]",
        JSON.stringify(opacity) ===
          JSON.stringify([
            { t: 0, v: 1 },
            { t: 30, v: 0.25 },
          ]),
        JSON.stringify(opacity),
      );
      t.check(
        'the saved timeline holds no "0.25" or "1" written as text',
        !/"v":\s*"/.test(after.raw.timeline),
        (after.raw.timeline.match(/"v":\s*"[^"]*"/g) ?? []).join(", ") || "none",
      );

      // A time must be a whole frame: "0.25" is not one, so it is not read, and the tool answers it as before.
      const fraction = await t.call("set_keyframes", {
        clip_id: t.state.clipId,
        property: "opacity",
        keyframes: [{ t: "0.25", v: 1 }],
      });
      t.note(`set_keyframes t "0.25" (today's answer): ${brief(fraction.text, 300)}`);
      const kept = textClip(await t.saved(), t.state.clipId)?.opacity;
      t.check(
        'a keyframe time "0.25" (not a whole frame) is refused with a plain message and changes nothing',
        fraction.isError &&
          /integer frame count/.test(fraction.payload?.error ?? "") &&
          JSON.stringify(kept) === JSON.stringify(opacity),
        `${brief(fraction.payload?.error, 200)}; saved ${JSON.stringify(kept)}`,
      );
    },
  },
  {
    name: "manage-project-fps-text",
    what: 'manage_project create with fps "25" (MCP only, answered by the bridge itself): the project is made at 25 fps',
    async run(t) {
      const id = await t.create("sweep_qa-numtext fps25", { aspect: "16:9", fps: "25" });
      t.canvas('a project created with fps "25"', await t.saved(id), {
        width: 1920,
        height: 1080,
        fps: 25,
      });
      await t.reopenMain();
    },
  },
  {
    name: "not-a-number-text",
    what: 'Text that is not a plain number ("24fps", "abc", "", "1920px", "999" out of range): today\'s answer, recorded, and the canvas is kept',
    async run(t) {
      for (const args of [
        { fps: "24fps" },
        { fps: "abc" },
        { fps: "" },
        { fps: "999" },
        { size: { width: "1920px", height: "1080px" } },
        { size: "abc" },
        { size: "" },
      ]) {
        await t.reset();
        const out = await t.call("set_project_settings", args);
        const saved = await t.saved();
        t.note(
          `${JSON.stringify(args)} -> ${out.isError ? "refused" : "ok"}: ${brief(out.text.replace(/\s+/g, " "), 260)}`,
        );
        t.canvas(`${JSON.stringify(args)} keeps the canvas and the frame rate`, saved, BASE);
      }
    },
  },
  {
    name: "one-side-units",
    what: 'A size with units on one side and a plain number on the other ({width: "1920px", height: "1080"})',
    async run(t) {
      await t.reset();
      const out = await t.call("set_project_settings", {
        size: { width: "1920px", height: "1080" },
      });
      const saved = await t.saved();
      t.note(`reply: ${brief(out.text.replace(/\s+/g, " "), 260)}; saved ${canvasLine(saved)}`);
      t.knownBug(
        BUG_ONE_SIDE,
        "the canvas is not half-applied: it stays 1080x1920, or the call is refused",
        same(canvasOf(saved), BASE) || out.isError,
        canvasLine(saved),
      );
    },
  },
  {
    name: "object-size",
    what: "The forms that always worked still work: an object, the WIDTHxHEIGHT text, a preset object",
    async run(t) {
      await t.reset();
      t.replied(await t.call("set_project_settings", { size: { width: 1920, height: 1080 } }), {
        resolution: "1920x1080",
      });
      t.canvas("size {width: 1920, height: 1080}", await t.saved(), {
        width: 1920,
        height: 1080,
        fps: 30,
      });
      await t.reset();
      t.replied(await t.call("set_project_settings", { size: "1920x1080" }), {
        resolution: "1920x1080",
      });
      t.canvas('size "1920x1080"', await t.saved(), { width: 1920, height: 1080, fps: 30 });
      await t.reset();
      t.replied(await t.call("set_project_settings", { size: { aspect_ratio: "1:1" } }), {
        resolution: "1080x1080",
      });
      t.canvas('size {aspect_ratio: "1:1"}', await t.saved(), {
        width: 1080,
        height: 1080,
        fps: 30,
      });
    },
  },
  {
    name: "still-refused",
    what: "What was refused before is still refused, in plain words, and changes nothing: a negative size, a size past the limit, broken JSON text",
    async run(t) {
      const tooSmall = /^canvas must be 64\.\.8192px on each edge \(got -1920x1080\)/;
      const tooBig = /^canvas must be 64\.\.8192px on each edge \(got 9000x1080\)/;
      for (const [what, args, words] of [
        ["a negative width, as a number", { size: { width: -1920, height: 1080 } }, tooSmall],
        [
          "a negative width, in the JSON text",
          { size: '{"width": -1920, "height": 1080}' },
          tooSmall,
        ],
        ["a negative width, as text", { size: { width: "-1920", height: "1080" } }, tooSmall],
        ["a width past the limit, as a number", { size: { width: 9000, height: 1080 } }, tooBig],
        [
          "a width past the limit, in the JSON text",
          { size: '{"width": 9000, "height": 1080}' },
          tooBig,
        ],
        ["a width past the limit, as text", { size: { width: "9000", height: "1080" } }, tooBig],
        [
          "JSON text cut short",
          { size: '{"width": 1920, "height": 1080' },
          /^size '\{"width": 1920, "height": 1080' is not a canvas\. Pass "WIDTHxHEIGHT" \(e\.g\. "1080x1920"\) or \{width, height\}\.$/,
        ],
        [
          "the JSON text of a list",
          { size: "[1920, 1080]" },
          /^size '\[1920, 1080\]' is not a canvas\./,
        ],
      ]) {
        await t.reset();
        const out = await t.call("set_project_settings", args);
        const error = out.payload?.error ?? out.text;
        t.check(
          `${what}: refused in the words it always got (${/is not a canvas/.test(words.source) ? "not a canvas" : "the 64..8192 px bound"})`,
          out.isError && words.test(error),
          brief(error, 220),
        );
        t.canvas(`${what}: nothing moved`, await t.saved(), BASE);
      }
    },
  },
];

/** Run after the hold (if any), last: these make projects at a frame rate the app should never have. */
const lastScenarios = [
  {
    name: "manage-project-fps-out-of-range",
    what: 'manage_project create with fps "-24" (text) and -24 (a number): the frame rate is never below 1',
    async run(t) {
      for (const [what, fps] of [
        ["as text", "-24"],
        ["as a number", -24],
      ]) {
        const out = await t.call("manage_project", {
          action: "create",
          name: `sweep_qa-numtext fps minus ${what === "as text" ? "text" : "number"}`,
          aspect: "9:16",
          fps,
        });
        const id = out.payload?.created;
        if (id) t.state.created.push(id);
        if (!id || !OURS.test(id)) {
          t.check(`fps -24 ${what}: manage_project create answered`, false, brief(out.text, 300));
          continue;
        }
        const saved = await t.saved(id);
        t.note(`fps -24 ${what}: ready ${out.payload?.ready}; saved ${canvasLine(saved)}`);
        const fpsSaved = [canvasOf(saved)?.fps, projectCanvasOf(saved)?.fps];
        t.knownBug(
          BUG_CREATE_FPS,
          `fps -24 ${what}: the project is not made at a frame rate below 1 (or the call is refused)`,
          out.isError || fpsSaved.every((f) => typeof f === "number" && f >= 1 && f <= 120),
          JSON.stringify(fpsSaved),
        );
      }
      await t.reopenMain();
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------

function context(s, app, client, state) {
  const result = { name: s.name, what: s.what, checks: [], calls: [], times: [], notes: [] };
  const t = {
    result,
    app,
    state,
    check(what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? "") });
      console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail !== "" ? ` — ${detail}` : ""}`);
      return !!ok;
    },
    /** A check that fails today because the app is wrong: the run stays green, and the mark shows the day it is fixed. */
    knownBug(title, what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? ""), knownBug: title });
      console.log(
        `  ${ok ? "PASS (known bug fixed? remove the mark)" : "xfail"} ${what}${detail ? ` — ${detail}` : ""} [${title}]`,
      );
      return !!ok;
    },
    note(text) {
      result.notes.push(text);
      console.log(`  note ${text}`);
    },
    time(name, ms) {
      result.times.push({ name, ms: Math.round(ms) });
      record(name, ms);
    },
    /** One tool call over MCP. Before any tool but manage_project, the open project must be one of this run's. */
    async call(tool, args) {
      if (tool !== "manage_project") {
        const cur = await client.call("manage_project", { action: "current" });
        const open = cur.payload?.active_id;
        if (open !== state.openId || !OURS.test(String(open)))
          throw new Error(
            `the open project is not this run's (${open ? "another" : "none"}): nothing sent`,
          );
      }
      const t0 = performance.now();
      const out = await client.call(tool, args);
      const ms = performance.now() - t0;
      if (tool === "set_project_settings")
        record("mcp: set_project_settings answered over MCP", ms);
      result.calls.push({
        tool,
        args,
        isError: out.isError,
        ms: Math.round(ms),
        reply: out.payload ?? out.text,
      });
      if (out.timedOut || out.status !== 200)
        throw new Error(`${tool}: ${out.error ?? `HTTP ${out.status}`}`);
      return out;
    },
    saved(id = state.openId) {
      return savedProject(app, id);
    },
    /** Check the canvas both files saved, with its types (strict equality: "1920" is not 1920). */
    canvas(what, saved, want) {
      const ok = same(canvasOf(saved), want) && same(projectCanvasOf(saved), want);
      return t.check(
        `${what}: saved ${want.width}x${want.height} at ${want.fps} fps in both files`,
        ok,
        canvasLine(saved),
      );
    },
    /** The reply is a success that names what the saved files must show. */
    replied(out, want) {
      const p = out.payload ?? {};
      const ok =
        !out.isError && p.ok !== false && Object.entries(want).every(([k, v]) => p[k] === v);
      return t.check(
        `the reply is a success with ${JSON.stringify(want)}`,
        ok,
        brief(out.text.replace(/\s+/g, " "), 300),
      );
    },
    /** Put the main project back at BASE with the plain object form (and check the files say so). */
    async reset() {
      if (state.openId !== state.mainId) await t.reopenMain();
      const out = await client.call("set_project_settings", {
        size: { width: BASE.width, height: BASE.height },
        fps: BASE.fps,
      });
      const saved = await savedProject(app, state.mainId);
      if (out.isError || !same(canvasOf(saved), BASE) || !same(projectCanvasOf(saved), BASE))
        throw new Error(
          `could not put the canvas back at the start: ${brief(out.text, 200)}; ${canvasLine(saved)}`,
        );
    },
    async create(name, extra = {}) {
      const id = await createProject(client, state, name, extra);
      return id;
    },
    async reopenMain() {
      const out = await client.call("manage_project", { action: "open", id: state.mainId });
      const cur = await client.call("manage_project", { action: "current" });
      if (out.isError || cur.payload?.active_id !== state.mainId)
        throw new Error(`could not open this run's project again: ${brief(out.text, 200)}`);
      state.openId = state.mainId;
    },
  };
  return t;
}

/** Create one of this run's projects over MCP and check it is the one open. */
async function createProject(client, state, name, extra = {}) {
  const out = await client.call("manage_project", { action: "create", name, ...extra });
  const id = out.payload?.created;
  if (id) state.created.push(id);
  if (!id || !OURS.test(id) || out.isError || out.payload?.ready !== true)
    throw new Error(
      `manage_project create ${JSON.stringify(name)} answered: ${brief(out.text, 300)}`,
    );
  const cur = await client.call("manage_project", { action: "current" });
  if (cur.payload?.active_id !== id)
    throw new Error("the project just created is not the one open: nothing else sent");
  state.openId = id;
  return id;
}

async function addTextClip(client, state) {
  const out = await client.call("add_text_clips", {
    entries: [{ timeline_in: 0, timeline_out: 60, content: "QA: numbers written as text" }],
  });
  const clipId = out.payload?.created?.[0]?.clip_id;
  if (out.isError || !clipId) throw new Error(`add_text_clips answered: ${brief(out.text, 300)}`);
  return clipId;
}

/** Whether this run's app holds the MCP port, as Windows says (a PowerShell call, so once per scenario, not per
 *  request). Every request waits for it: the guard handed to the client reads it. */
let portVerifiedFor = null;
function verifyPort(app) {
  const holder = portHolder();
  portVerifiedFor = holder !== null && holder === app.pid ? app.pid : null;
  return { ours: portVerifiedFor !== null, holder };
}

async function runScenario(s, app, client, state) {
  const t = context(s, app, client, state);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    const port = verifyPort(app);
    if (!port.ours)
      throw new NotOurPort(
        `port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app (pid ${app.pid})`,
      );
    await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort) t.result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await app.d?.screenshot(path.join(runDir, `${s.name}-error.png`)).catch(() => {});
  }
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.notRun
    ? "not run"
    : t.result.error || t.result.checks.some((c) => !c.ok && !c.knownBug)
      ? "fail"
      : t.result.checks.some((c) => !c.ok && c.knownBug)
        ? "expected failure"
        : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
}

/** Keep the app up with two fresh projects for an outside agent, until the stop file exists; then keep what the agent
 *  left in them. The lane does not know what the agent was asked, so it records the saved canvas and clip and judges
 *  nothing: read the agent's own calls (its runtime's record, not its summary) beside them. */
async function hold(app, client, state) {
  const projects = [];
  for (const n of [1, 2]) {
    const id = await createProject(client, state, `sweep_qa-numtext agent ${n}`, {
      aspect: "9:16",
    });
    projects.push({ id, clip: await addTextClip(client, state), start: BASE });
  }
  const info = {
    stopFile: holdFile,
    projects,
    appPid: app.pid,
    until: new Date(Date.now() + HOLD_MS).toISOString(),
  };
  writeFileSync(path.join(runDir, "hold.json"), JSON.stringify(info, null, 2));
  console.log(`\nHOLD ${JSON.stringify(info)}`);
  const end = Date.now() + HOLD_MS;
  while (!existsSync(holdFile) && Date.now() < end && app.running()) await sleep(1000);
  console.log(
    `hold ended: ${existsSync(holdFile) ? "stop file" : app.running() ? "time" : "the app exited"}`,
  );
  const result = {
    name: "agent-hold",
    what: "What the outside agents left in their projects (recorded, not judged)",
    status: "recorded",
    checks: [],
    notes: [],
    calls: [],
  };
  for (const [i, p] of projects.entries()) {
    try {
      const saved = await savedProject(app, p.id);
      writeFileSync(path.join(runDir, `agent-${i + 1}-timeline.json`), saved.raw.timeline);
      writeFileSync(path.join(runDir, `agent-${i + 1}-project.json`), saved.raw.project);
      const clip = textClip(saved, p.clip);
      const line = `${p.id}: ${canvasLine(saved)}; clip ${JSON.stringify({ timeline_in: clip?.timeline_in, timeline_out: clip?.timeline_out })}`;
      result.notes.push(line);
      console.log(`  saved ${line}`);
    } catch (e) {
      result.notes.push(`${p.id}: could not read the saved project: ${String(e?.message ?? e)}`);
    }
  }
  report.scenarios.push(result);
  const cur = await client.call("manage_project", { action: "current" });
  state.openId = cur.payload?.active_id ?? null;
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");

  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  report.portHolderAtStart = holderAtStart;
  if (holderAtStart !== null)
    throw new Error(
      `port ${MCP_PORT} is held by pid ${holderAtStart} (${processCommandLine(holderAtStart).slice(0, 160)}): this lane runs nothing while another program holds it`,
    );

  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();
  const shell = buildShell(path.join(runDir, "cargo.log"));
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

  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const state = { created: [], mainId: null, openId: null, clipId: null };
  let client = null;
  try {
    if (portHolder() !== null)
      throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);
    const boot = await app.launch("first launch");
    let doorMs = null;
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000) {
      if ((await doorAnswers()) !== null) {
        doorMs = boot.ms + (performance.now() - t0);
        break;
      }
      await sleep(100);
    }
    report.build.version = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version')",
    );
    report.build.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    const port = verifyPort(app);
    if (!port.ours)
      throw new NotOurPort(
        `port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app (pid ${app.pid})`,
      );
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : report.build.appSourceChanged ? " (app source changed!)" : " (only test files are new)"} · v${report.build.version} · ${shell.exe}`,
    );
    console.log(
      `app up in ${boot.ms} ms (pid ${app.pid}), MCP door ${doorMs === null ? "never answered" : `at ${Math.round(doorMs)} ms`}; run folder ${runDir}`,
    );
    if (doorMs !== null) record("mcp numtext: launch to the MCP door", doorMs);

    client = mcpClient({
      name: "artdaddy-qa-numtext",
      version: "1.0.0",
      guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
    });
    const init = await client.initialize();
    if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
    const listed = await client.listTools();
    const names = new Set(listed.tools.map((tool) => tool.name));
    for (const name of [
      "manage_project",
      "set_project_settings",
      "set_keyframes",
      "add_text_clips",
    ])
      if (!names.has(name))
        throw new Error(`tools/list does not offer ${name} (${names.size} tools)`);
    report.toolsListed = names.size;

    // What an interrupted earlier run of this lane left: its own projects only, removed through the app.
    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id));
          }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) {
      report.leftoversRemoved = await removeProjects(app.d, leftovers);
      console.log(`removed ${leftovers.length} project(s) an earlier run left`);
    }

    state.mainId = await createProject(client, state, "sweep_qa-numtext main", { aspect: "9:16" });
    state.clipId = await addTextClip(client, state);
    console.log(`project ${state.mainId} open, text clip ${state.clipId}`);

    const wanted = filter
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    const picked = (s) => !wanted.length || wanted.some((f) => s.name.includes(f));
    for (const s of scenarios) if (picked(s)) await runScenario(s, app, client, state);
    if (holdFile) await hold(app, client, state);
    for (const s of lastScenarios) if (picked(s)) await runScenario(s, app, client, state);
  } finally {
    // Put it back: close the open project the way a person does, then remove this run's projects through the app.
    try {
      if (state.created.length) {
        if (app.running() && !(await app.pageAlive())) {
          app.kill();
          for (let i = 0; i < 50 && app.running(); i += 1) await sleep(200);
        }
        if (!app.running()) await app.launch("clean-up");
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        report.projectsRemoved = await removeProjects(app.d, state.created);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.launches = app.launches;
    await page.close();
    standIn.close();
    report.standIn = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    report.paidRoutesCalled = report.standIn.filter((l) => /\s\/ai\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectListActiveUnchanged = registryActive() === activeBefore;
    report.projectsLeft = state.created.filter((id) => existsSync(projectDir(id)));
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
const counts = {};
for (const s of report.scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;
console.log(
  `\n${
    Object.entries(counts)
      .map(([k, v]) => `${v} ${k}`)
      .join(", ") || "no scenarios ran"
  }`,
);
console.log(`report: ${path.join(runDir, "report.json")}`);
if (report.paidRoutesCalled?.length) {
  console.error(`a paid route was asked for: ${report.paidRoutesCalled.join("; ")}`);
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
process.exit(failed ? 1 : 0);
