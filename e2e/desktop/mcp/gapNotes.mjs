// Edit, undo and redo replies name new gaps on the main video track (art-daddy/backlog#1109, art-daddy/artdaddy#339),
// in the REAL app. An outside agent edits over MCP (Rust's JSON-RPC on 127.0.0.1:19787, the web view's bridge, the tool
// host, the registry), and the person's own delete is done on the timeline by hand (a click on the clip, then the Delete
// key). Every scenario judges the reply's gap lines AND the saved internals/timeline.json: the gaps the lines name must be
// the gaps the app saved, and a reply that must name none names none.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/gapNotes.mjs [filter] [--label L]
//
// `filter` picks scenarios by name, comma-separated. A run needs what run.mjs (the MCP lane) needs: the real-app slot of
// the lab PC; port 19787 free when it starts, and every request sent only after Windows said this run's app holds it;
// the shell built under the lane's own identity (app.mjs); the shared stand-in server (503 for everything but the build
// check); ffmpeg on PATH for the test media. Only free, local tools are called (client.mjs refuses the rest). It creates
// projects named `sweep_qa339 …` only, checks before every edit that one of them is the open project, and removes what it
// made through the app at the end (and what an interrupted earlier run left). The projects folder is the owner's.
//
// Output: reports/qa/mcp/gapnotes-<label>-<stamp>/report.json. Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
const label = (option("label") ?? "run").replace(/[^a-z0-9-]/gi, "-");
const filter = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--")) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "mcp", `gapnotes-${label}-${stamp}`);
const mediaDir = path.join(runDir, "media");
mkdirSync(mediaDir, { recursive: true });
const API_PORT = Number(process.env.ARTDADDY_QA_GAPS_API_PORT || 8393);
const OURS = /^sweep_qa339_/;

const report = {
  lane: "e2e/desktop/mcp/gapNotes.mjs",
  label,
  started: new Date().toISOString(),
  filter,
  machine: { host: os.hostname(), cpus: os.cpus().length },
  build: {},
  scenarios: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};

function makeMedia() {
  const run = (args) => {
    const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  };
  const files = {};
  const video = (name, color, seconds, hz) => {
    files[name] = path.join(mediaDir, `${name}.mp4`);
    run([
      ...["-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=30:d=${seconds}`],
      ...["-f", "lavfi", "-i", `sine=frequency=${hz}:duration=${seconds}`],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"],
      ...["-shortest", files[name]],
    ]);
  };
  video("opening", "red", 20, 300);
  video("kitchen", "green", 20, 400);
  video("garden", "blue", 20, 500);
  video("ending", "yellow", 20, 600);
  video("short", "purple", 2, 700);
  files.music = path.join(mediaDir, "music.m4a");
  run(["-f", "lavfi", "-i", "sine=frequency=220:duration=20", "-c:a", "aac", files.music]);
  return files;
}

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
    close: () => child.kill(),
  };
}

function registryActive() {
  try {
    const reg = JSON.parse(
      readFileSync(path.join(path.dirname(projectsRoot()), "projects.json"), "utf8"),
    );
    return reg.activeProjectId ?? null;
  } catch {
    return null;
  }
}

/** The open document's autosave, flushed, then the timeline file as the app wrote it. */
async function savedTimeline(app, id) {
  await app.d.eval(
    `import('/src/project/openDocuments.ts').then(async (m) => { const d = m.openDocumentById(${JSON.stringify(id)});
      if (!d) return false; await d.autosave.flush(); return true; }, () => false)`,
  );
  return JSON.parse(readFileSync(path.join(projectDir(id), "internals", "timeline.json"), "utf8"));
}

const clipsOn = (timeline, trackId) =>
  [...((timeline.tracks ?? []).find((t) => t.id === trackId)?.clips ?? [])].sort(
    (a, b) => a.timeline_in - b.timeline_in,
  );
/** The empty spans between the clips of a track, from frame 0, as [start, end]. */
function emptySpans(timeline, trackId) {
  let cursor = 0;
  const out = [];
  for (const c of clipsOn(timeline, trackId)) {
    if (c.timeline_in > cursor) out.push([cursor, c.timeline_in]);
    cursor = Math.max(cursor, c.timeline_out);
  }
  return out;
}

const GAP_LINE = /gap on main track|more gaps? on main track|black on screen/;
/** The gap and black-on-screen lines of a reply's notes. */
const gapLines = (out) =>
  [out.payload?.notes ?? []].flat().map(String).filter((n) => GAP_LINE.test(n));

const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------------------------------------------
// Scenario helpers. Frames are project frames; a clip is [media, timeline_in, duration].

function context(s, app, client, state, files) {
  const result = { name: s.name, what: s.what, checks: [], calls: [], notes: [] };
  const t = {
    result,
    refs: {},
    check(what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? "") });
      console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail !== "" ? ` — ${detail}` : ""}`);
      return !!ok;
    },
    note(text) {
      result.notes.push(text);
      console.log(`  note ${text}`);
    },
    async call(tool, args) {
      if (tool !== "manage_project") {
        const cur = await client.call("manage_project", { action: "current" });
        const open = cur.payload?.active_id;
        if (open !== state.openId || !OURS.test(String(open)))
          throw new Error(`the open project is not this scenario's (${open ?? "none"}): nothing sent`);
      }
      const t0 = performance.now();
      const out = await client.call(tool, args);
      const ms = Math.round(performance.now() - t0);
      result.calls.push({ tool, args, ms, isError: out.isError, reply: out.payload ?? out.text });
      if (out.timedOut || out.status !== 200) throw new Error(`${tool}: ${out.error ?? `HTTP ${out.status}`}`);
      return out;
    },
    /** library_op delete, which client.mjs refuses for this lane: here it only takes media this run imported out of a
     *  project this run made. */
    async deleteMedia(id) {
      const cur = await client.call("manage_project", { action: "current" });
      if (cur.payload?.active_id !== state.openId || !OURS.test(String(state.openId)))
        throw new Error("the open project is not this scenario's: nothing sent");
      const args = { action: "delete", id };
      const out = await client.rpc("tools/call", { name: "library_op", arguments: args });
      const text = out.json?.result?.content?.find?.((c) => c.type === "text")?.text ?? "";
      let payload = text;
      try {
        payload = JSON.parse(text);
      } catch {
        /* a plain-text reply */
      }
      result.calls.push({ tool: "library_op", args, isError: out.json?.result?.isError === true, reply: payload });
      if (out.status !== 200 || out.json?.result?.isError || payload?.ok !== true)
        throw new Error(`library_op delete failed: ${brief(text)}`);
      return { text, payload };
    },
    /** A call that must succeed. */
    async ok(tool, args) {
      const out = await t.call(tool, args);
      if (out.isError || out.payload?.ok === false) throw new Error(`${tool} failed: ${brief(out.text)}`);
      return out;
    },
    async project(name, fps = 30) {
      let out = await t.call("manage_project", { action: "create", name: `sweep_qa339 ${name}`, aspect: "16:9", fps });
      const id = out.payload?.created;
      if (id) state.created.push(id);
      // A loaded machine can answer ready:false; the app's own remedy is to open the project again.
      for (let i = 0; id && OURS.test(id) && out.payload?.ready !== true && i < 3; i++)
        out = await t.call("manage_project", { action: "open", id });
      if (!id || !OURS.test(id) || out.payload?.ready !== true)
        throw new Error(`manage_project create answered: ${brief(out.text, 300)}`);
      state.openId = id;
      t.refs = {};
      await app.d.waitFor(`location.pathname.startsWith('/p/')`, 20_000);
    },
    async media(name) {
      if (!t.refs[name]) {
        const out = await t.ok("import_media", { source: { path: files[name] } });
        const ref = out.payload?.media_ref;
        if (!/^media_[0-9a-f]+$/.test(String(ref))) throw new Error(`import_media: no media_ref in ${brief(out.text)}`);
        t.refs[name] = ref;
      }
      return t.refs[name];
    },
    saved() {
      return savedTimeline(app, state.openId);
    },
    /** Place clips ([media, in, duration]) and give back their ids, in order, and the track they are on. */
    async place(specs, trackId) {
      const entries = [];
      for (const [name, timelineIn, duration] of specs)
        entries.push({
          media_ref: await t.media(name),
          timeline_in: timelineIn,
          duration,
          ...(trackId ? { track_id: trackId, with_audio: false } : {}),
        });
      await t.ok("add_clips", { entries });
      const tl = await t.saved();
      const found = specs.map(([name, timelineIn, duration]) => {
        for (const track of tl.tracks ?? [])
          if (!trackId || track.id === trackId)
            for (const c of track.clips ?? [])
              if (c.media_ref === t.refs[name] && c.timeline_in === timelineIn && c.timeline_out === timelineIn + duration && track.kind !== "audio")
                return { id: c.id, track: track.id };
        for (const track of tl.tracks ?? [])
          if (track.id === trackId)
            for (const c of track.clips ?? [])
              if (c.media_ref === t.refs[name] && c.timeline_in === timelineIn) return { id: c.id, track: track.id };
        throw new Error(`add_clips: ${name} at ${timelineIn} is not on the saved timeline: ${brief(tl.tracks, 600)}`);
      });
      const tracks = new Set(found.map((f) => f.track));
      if (tracks.size !== 1) throw new Error(`clips landed on ${[...tracks]}`);
      t.track = trackId ? t.track : found[0].track;
      return found.map((f) => f.id);
    },
    /** The person: click the clip on the timeline, press Delete (no Shift, so the gap stays). */
    async handDelete(id) {
      const clip = `[data-clip-id="${id}"][title]`;
      await app.d.waitFor(`!!document.querySelector(${JSON.stringify(clip)})`, 15_000);
      await app.d.click(clip);
      await app.d.key("Delete");
      await app.d.waitFor(`!document.querySelector(${JSON.stringify(clip)})`, 10_000);
      const tl = await t.saved();
      const left = (tl.tracks ?? []).flatMap((tr) => tr.clips ?? []).some((c) => c.id === id);
      t.check(`hand delete of ${id} (click + Delete key) is saved`, !left);
    },
    /** A line as the reply must say it. `between` is [left clip id or null for the start, right clip id]. */
    line(start, end, seconds, [left, right], { was, cover, track = t.track } = {}) {
      const n = end - start;
      const size = cover ?? `${n} frame${n === 1 ? "" : "s"} of black, ${seconds} s`;
      return (
        `${was ? "longer" : "new"} gap on main track ${track}: frames ${start}-${end} ` +
        `(${size}${was ? `; it was ${was} frames` : ""}), ` +
        `between ${left === null ? "the start of the timeline" : `clip '${left}'`} and clip '${right}'`
      );
    },
    /** A line for black no track has a picture for, outside the main-track lines. */
    black(start, end, seconds, [left, right], { was } = {}) {
      const n = end - start;
      return (
        `${was ? "longer" : "new"} black on screen: frames ${start}-${end} ` +
        `(${n} frame${n === 1 ? "" : "s"} of black, ${seconds} s${was ? `; it was ${was} frames` : ""}), ` +
        `between ${left === null ? "the start of the timeline" : `clip '${left}'`} and clip '${right}'`
      );
    },
    /** Run one edit and check the reply's gap lines and the gaps the app saved on the main track. */
    async edit(what, tool, args, lines, saved) {
      const out = await t.ok(tool, args);
      const got = gapLines(out);
      t.check(
        lines.length ? `${what}: the reply names ${lines.length} gap line(s), exactly` : `${what}: the reply names no gap`,
        sameList(got, lines) && (lines.length > 0 || !GAP_LINE.test(out.text)),
        got.length ? got.join(" | ") : "(no gap line)",
      );
      if (lines.length && !sameList(got, lines)) t.note(`${what}: expected ${lines.join(" | ")}`);
      if (saved) {
        const spans = emptySpans(await t.saved(), t.track);
        t.check(`${what}: saved main-track gaps are ${JSON.stringify(saved)}`, sameList(spans, saved), JSON.stringify(spans));
      }
      return out;
    },
  };
  return t;
}

const move = (...moves) => ({ moves: moves.map(([clip_id, to_timeline_in]) => ({ clip_id, to_timeline_in })) });

/** Three 150-frame (5 s) clips on the main track. */
const three = async (t) =>
  t.place([
    ["opening", 0, 150],
    ["kitchen", 150, 150],
    ["garden", 300, 150],
  ]);
const four = async (t) =>
  t.place([
    ["opening", 0, 150],
    ["kitchen", 150, 150],
    ["garden", 300, 150],
    ["ending", 450, 150],
  ]);

const scenarios = [
  {
    name: "probe-second-gap",
    what: "Black the first QA round found unnamed: a reorder after a hand delete, a second gap behind a grown one (review F1), every picture moved to an empty main track (review F2)",
    async run(t) {
      await t.project("probe reorder");
      const [o, k, g, e] = await four(t);
      await t.handDelete(k);
      await t.edit("move the garden to the start and the opening after it", "move_clips", move([g, 0], [o, 150]), [t.line(300, 450, "5", [o, e])], [[300, 450]]);
      await t.project("probe F1");
      const [o2, k2, g2, e2] = await four(t);
      await t.handDelete(k2);
      await t.edit("move the garden past the end with a 1 s pause", "move_clips", move([g2, 630]), [t.line(150, 450, "10", [o2, e2], { was: 150 }), t.line(600, 630, "1", [e2, g2])], [[150, 450], [600, 630]]);
      await t.project("probe F2"); // a new project has v1 (main, empty) and a1
      await t.ok("add_track", { id: "v2", kind: "video", z: 1 });
      const [p, q] = await t.place(
        [
          ["opening", 0, 30],
          ["kitchen", 30, 30],
        ],
        "v2",
      );
      const out = await t.ok("move_clips", { moves: [{ clip_id: p, to_timeline_in: 0, to_track: "v1" }, { clip_id: q, to_timeline_in: 60, to_track: "v1" }] });
      const spans = emptySpans(await t.saved(), "v1");
      t.check("F2: the saved v1 has the gap 30-60", sameList(spans, [[30, 60]]), JSON.stringify(spans));
      t.check("F2: the reply names it, exactly", sameList(gapLines(out), [t.line(30, 60, "1", [p, q], { track: "v1" })]), gapLines(out).join(" | ") || "(no gap line)");
    },
  },
  {
    name: "probe-left-main",
    what: "Black left by a clip that moves off the main track while a neighbour is pulled up, in one move_clips call",
    async run(t) {
      await t.project("probe pull up");
      const [o, k, g, e] = await four(t);
      await t.handDelete(g);
      await t.ok("add_track", { id: "v2", kind: "video", z: 1 });
      await t.edit(
        "kitchen to the overlay track, ending pulled up to 300",
        "move_clips",
        { moves: [{ clip_id: k, to_timeline_in: 900, to_track: "v2" }, { clip_id: e, to_timeline_in: 300 }] },
        [t.line(150, 300, "5", [o, e]), t.black(450, 900, "15", [e, k])],
        [[150, 300]],
      );
      await t.project("probe first clip");
      const [a, b, c] = await three(t);
      await t.handDelete(b);
      await t.ok("add_track", { id: "v2", kind: "video", z: 1 });
      await t.edit(
        "opening to the overlay track, garden pulled up to 150",
        "move_clips",
        { moves: [{ clip_id: a, to_timeline_in: 900, to_track: "v2" }, { clip_id: c, to_timeline_in: 150 }] },
        [t.line(0, 150, "5", [null, c]), t.black(300, 900, "20", [c, a])],
        [[0, 150]],
      );
      await t.edit("undo that move (5 s of black where the garden was)", "undo", {}, [t.line(150, 300, "5", [a, c])], [[150, 300]]);
    },
  },
  {
    name: "probe-lower-track",
    what: "Review r2 F1: a gap-closing move onto the empty lower track leaves black before the ending on the upper track, and the undo of it",
    async run(t) {
      await t.project("probe lower"); // v1 (main, empty) and a1
      await t.ok("add_track", { id: "v2", kind: "video", z: 1 });
      const [o, k, g, e] = await t.place(
        [
          ["opening", 0, 150],
          ["kitchen", 150, 150],
          ["garden", 300, 150],
          ["ending", 450, 150],
        ],
        "v2",
      );
      await t.handDelete(k);
      await t.edit(
        "close the gap by moving the garden to the lower track at 150",
        "move_clips",
        { moves: [{ clip_id: g, to_timeline_in: 150, to_track: "v1" }] },
        [t.black(300, 450, "5", [g, e])],
      );
      let tl = await t.saved();
      t.check("the saved v1 holds the garden at 150-300", sameList(clipsOn(tl, "v1").map((c) => [c.id, c.timeline_in, c.timeline_out]), [[g, 150, 300]]));
      t.check("the saved v2 is empty from 150 to 450", sameList(emptySpans(tl, "v2"), [[150, 450]]), JSON.stringify(emptySpans(tl, "v2")));
      await t.edit("undo it (black at 150-300 again, on v2)", "undo", {}, [t.line(150, 300, "5", [o, g], { track: "v2" })]);
      tl = await t.saved();
      t.check("after the undo the saved v2 is empty from 150 to 300", sameList(emptySpans(tl, "v2"), [[150, 300]]), JSON.stringify(emptySpans(tl, "v2")));
    },
  },
  {
    name: "probe-slid",
    what: "No note when two gaps only slide (a ripple delete or an insert before both)",
    async run(t) {
      await t.project("probe ripple two gaps");
      await t.place([
        ["opening", 0, 100],
        ["kitchen", 200, 50],
        ["garden", 300, 100],
      ]);
      await t.edit("ripple delete the first clip", "ripple_delete", { track_id: t.track, start: 0, end: 100 }, [], [[0, 100], [150, 200]]);
      await t.project("probe insert two gaps");
      await t.place([
        ["opening", 0, 100],
        ["kitchen", 150, 100],
        ["garden", 350, 100],
      ]);
      await t.edit("insert 5 s at the start", "insert_clips", { at: 0, entries: [{ media_ref: await t.media("ending"), duration: 150 }] }, [], [[250, 300], [400, 500]]);
    },
  },
  {
    name: "card",
    what: "The card's case (eval seed): opening, kitchen, garden, ending; the person deletes the kitchen clip by hand; the agent shortens the ending, then moves only the garden clip up",
    async run(t, app) {
      await t.project("card");
      const [o, k, g, e] = await four(t);
      await t.handDelete(k);
      t.check("after the hand delete the saved main track has the gap 150-300", sameList(emptySpans(await t.saved(), t.track), [[150, 300]]));
      await t.edit("turn 1: shorten the last clip by 2 s", "set_clip_properties", { clip_ids: [e], duration: 90 }, [], [[150, 300]]);
      await t.edit("turn 2: move only the garden clip up", "move_clips", move([g, 150]), [t.line(300, 450, "5", [g, e])], [[300, 450]]);
      await app.d.screenshot(path.join(runDir, "card-after-move.png"));
      await t.edit("undo the move (the gap goes back)", "undo", {}, [t.line(150, 300, "5", [o, g])], [[150, 300]]);
      await t.edit("redo the move", "redo", {}, [t.line(300, 450, "5", [g, e])], [[300, 450]]);
      await t.edit("then both clips up: nothing left", "move_clips", move([e, 300]), [], []);
    },
  },
  {
    name: "three-clips",
    what: "Literal three clips: the middle one deleted by hand, the next (last) moved up: no gap is left, none is named",
    async run(t) {
      await t.project("three");
      const [, k, g] = await three(t);
      await t.handDelete(k);
      await t.edit("move the next clip up", "move_clips", move([g, 150]), [], []);
    },
  },
  {
    name: "remove-clips",
    what: "remove_clips: a middle clip (new gap), then the first (longer gap from the start)",
    async run(t) {
      await t.project("remove");
      const [o, k, g] = await three(t);
      await t.edit("remove the middle clip", "remove_clips", { clip_ids: [k] }, [t.line(150, 300, "5", [o, g])], [[150, 300]]);
      await t.edit("remove the first clip too", "remove_clips", { clip_ids: [o] }, [t.line(0, 300, "10", [null, g], { was: 150 })], [[0, 300]]);
      await t.project("remove first");
      const [a, b, c] = await three(t);
      await t.edit("remove the first clip", "remove_clips", { clip_ids: [a] }, [t.line(0, 150, "5", [null, b])], [[0, 150]]);
      t.note(`third clip ${c} stayed`);
    },
  },
  {
    name: "trim",
    what: "A trim that shortens a middle clip (from its tail, and with source_in from its head), and a clip replaced by shorter media",
    async run(t) {
      await t.project("trim");
      const [, k, g] = await three(t);
      await t.edit("trim the middle clip to 90 frames", "set_clip_properties", { clip_ids: [k], duration: 90 }, [t.line(240, 300, "2", [k, g])], [[240, 300]]);
      await t.project("trim head");
      const [, b, c] = await three(t);
      await t.edit("trim the middle clip's head (source_in 30, 120 frames)", "set_clip_properties", { clip_ids: [b], source_in: 30, duration: 120 }, [t.line(270, 300, "1", [b, c])], [[270, 300]]);
      await t.project("replace");
      const [, m, n] = await three(t);
      await t.edit("replace the middle clip with 2 s of media", "set_clip_properties", { clip_ids: [m], media_ref: await t.media("short") }, [t.line(210, 300, "3", [m, n])], [[210, 300]]);
    },
  },
  {
    name: "speed",
    what: "A speed change that shortens a middle clip",
    async run(t) {
      await t.project("speed");
      const [, k, g] = await three(t);
      await t.edit("2x speed on the middle clip", "set_clip_properties", { clip_ids: [k], speed: 2 }, [t.line(225, 300, "2.5", [k, g])], [[225, 300]]);
    },
  },
  {
    name: "add-and-move-right",
    what: "A clip placed, or the last clip moved, past the end of the one before it",
    async run(t) {
      await t.project("add after end");
      const [a, b] = await t.place([
        ["opening", 0, 150],
        ["kitchen", 150, 150],
      ]);
      const ref = await t.media("garden");
      const out = await t.ok("add_clips", { entries: [{ media_ref: ref, timeline_in: 360, duration: 90 }] });
      const c = clipsOn(await t.saved(), t.track).find((x) => x.timeline_in === 360)?.id;
      t.check("add_clips past the end: the reply names the gap", sameList(gapLines(out), [t.line(300, 360, "2", [b, c])]), gapLines(out).join(" | ") || "(no gap line)");
      await t.edit("move that last clip further right", "move_clips", move([c, 420]), [t.line(300, 420, "4", [b, c], { was: 60 })], [[300, 420]]);
      t.note(`first clip ${a}`);
    },
  },
  {
    name: "undo-redo",
    what: "Undo and redo of a gap-opening edit and of a gap-closing edit",
    async run(t) {
      await t.project("undo remove");
      const [o, k, g] = await three(t);
      const gap = [t.line(150, 300, "5", [o, g])];
      await t.edit("remove the middle clip", "remove_clips", { clip_ids: [k] }, gap, [[150, 300]]);
      await t.edit("undo the remove (closes)", "undo", {}, [], []);
      await t.edit("redo the remove (opens again)", "redo", {}, gap, [[150, 300]]);
      await t.edit("close it by moving the next clip up", "move_clips", move([g, 150]), [], []);
      await t.edit("undo the closing move (opens again)", "undo", {}, gap, [[150, 300]]);
      await t.edit("redo the closing move (closes)", "redo", {}, [], []);
      await t.project("undo ripple");
      const [, r] = await three(t);
      await t.edit("ripple delete the middle clip", "ripple_delete", { clip_id: r, ranges: [{ start: 150, end: 300 }] }, [], []);
      await t.edit("undo the ripple delete", "undo", {}, [], []);
      await t.edit("redo the ripple delete", "redo", {}, [], []);
    },
  },
  {
    name: "library-delete",
    what: "Deleting the middle clip's media from the library (it takes the clip with it), then undo and redo",
    async run(t) {
      await t.project("library delete");
      const [o, , g] = await three(t);
      const gap = [t.line(150, 300, "5", [o, g])];
      const out = await t.deleteMedia(t.refs.kitchen);
      t.check("library delete: the reply names the gap, exactly", sameList(gapLines(out), gap), gapLines(out).join(" | ") || "(no gap line)");
      t.check("library delete: saved main-track gaps are [[150,300]]", sameList(emptySpans(await t.saved(), t.track), [[150, 300]]));
      await t.edit("undo the delete (closes)", "undo", {}, [], []);
      await t.edit("redo the delete (opens again)", "redo", {}, gap, [[150, 300]]);
    },
  },
  {
    name: "no-false-main",
    what: "No note: a ripple delete; a gap that stayed, slid or got shorter; the empty space after the last clip",
    async run(t) {
      await t.project("ripple");
      const [, k] = await four(t);
      await t.edit("ripple delete a middle clip", "ripple_delete", { clip_id: k, ranges: [{ start: 150, end: 300 }] }, [], []);
      await t.project("stayed");
      const [o, k2, g, e] = await four(t);
      await t.edit("make the gap", "remove_clips", { clip_ids: [k2] }, [t.line(150, 300, "5", [o, g])], [[150, 300]]);
      await t.edit("a colour change elsewhere (the gap stayed)", "apply_color", { clip_ids: [e], saturation: 0 }, [], [[150, 300]]);
      await t.edit("an opacity change on a neighbour (the gap stayed)", "set_clip_properties", { clip_ids: [o], opacity: 0.8 }, [], [[150, 300]]);
      await t.edit("move the clip after the gap partly into it (shorter)", "move_clips", move([g, 200]), [t.line(350, 450, "3.33", [g, e])], [[150, 200], [350, 450]]);
      await t.edit("undo that (the 50-frame gap grows back to 150)", "undo", {}, [t.line(150, 300, "5", [o, g], { was: 50 })], [[150, 300]]);
      await t.edit("shorten the gap by moving both later clips left", "move_clips", move([g, 200], [e, 350]), [], [[150, 200]]);
      await t.project("slid");
      const [a, b, c, d] = await four(t);
      await t.edit("make a later gap", "remove_clips", { clip_ids: [c] }, [t.line(300, 450, "5", [b, d])], [[300, 450]]);
      await t.edit("ripple delete before it (the gap slides)", "ripple_delete", { clip_id: a, ranges: [{ start: 0, end: 150 }] }, [], [[150, 300]]);
      await t.project("after last");
      const [, b2, c2] = await three(t);
      await t.edit("remove the last clip", "remove_clips", { clip_ids: [c2] }, [], []);
      await t.edit("shorten what is now the last clip", "set_clip_properties", { clip_ids: [b2], duration: 60 }, [], []);
      await t.edit("speed up the last clip", "set_clip_properties", { clip_ids: [b2], speed: 2 }, [], []);
    },
  },
  {
    name: "no-false-other-tracks",
    what: "No note: gaps and moves on an overlay video track, a second audio track and a title track",
    async run(t) {
      await t.project("other tracks");
      await three(t);
      await t.ok("add_track", { id: "v2", kind: "video", z: 1 });
      const [v1a, v1b, v1c] = await t.place(
        [
          ["ending", 0, 60],
          ["ending", 90, 60],
          ["ending", 180, 60],
        ],
        "v2",
      );
      await t.edit("remove the middle overlay clip (gap on v2)", "remove_clips", { clip_ids: [v1b] }, [], []);
      await t.edit("move an overlay clip", "move_clips", move([v1c, 300]), [], []);
      await t.edit("undo the overlay move", "undo", {}, [], []);
      await t.edit("trim the first overlay clip", "set_clip_properties", { clip_ids: [v1a], duration: 30 }, [], []);
      await t.ok("add_track", { id: "a9", kind: "audio" });
      const music = await t.media("music");
      await t.edit("add music with holes on a second audio track", "add_clips", { entries: [0, 120, 240].map((at) => ({ media_ref: music, timeline_in: at, duration: 90, track_id: "a9" })) }, []);
      const m2 = clipsOn(await t.saved(), "a9")[1]?.id;
      await t.edit("remove the middle music clip (gap on an audio track)", "remove_clips", { clip_ids: [m2] }, [], []);
      const titles = await t.edit("add titles with holes between them", "add_text_clips", { entries: [0, 100, 200].map((at) => ({ timeline_in: at, timeline_out: at + 50, content: `title ${at}` })) }, []);
      const middle = titles.payload?.created?.[1]?.clip_id;
      await t.edit("remove the middle title (gap on the title track)", "remove_clips", { clip_ids: [middle] }, [], []);
      t.note(JSON.stringify((await t.saved()).tracks.map((tr) => [tr.id, tr.kind, tr.z, tr.clips?.length])));
    },
  },
  {
    name: "covered",
    what: "A gap another track's picture plays over is not called black; hidden or title-only cover leaves it black",
    async run(t) {
      const setup = async (name, overlay) => {
        await t.project(name);
        const ids = await three(t);
        await t.ok("add_track", { id: "v2", kind: "video", z: 1 });
        await t.place([["ending", overlay[0], overlay[1] - overlay[0]]], "v2");
        return ids;
      };
      let [o, k, g] = await setup("cover full", [150, 300]);
      await t.edit("remove under a full overlay", "remove_clips", { clip_ids: [k] }, [t.line(150, 300, "5", [o, g], { cover: "150 frames, 5 s; showing only the picture on v2" })], [[150, 300]]);
      await t.edit("undo", "undo", {}, [], []);
      await t.edit("redo", "redo", {}, [t.line(150, 300, "5", [o, g], { cover: "150 frames, 5 s; showing only the picture on v2" })], [[150, 300]]);
      [o, k, g] = await setup("cover part", [120, 200]);
      await t.edit("remove under a partial overlay", "remove_clips", { clip_ids: [k] }, [t.line(150, 300, "5", [o, g], { cover: "150 frames, 5 s; 100 frames of black, the rest showing only the picture on v2" })], [[150, 300]]);
      [o, k, g] = await setup("cover hidden", [150, 300]);
      await t.edit("hide the overlay track", "set_track", { track_id: "v2", hidden: true }, [], []);
      await t.edit("remove under a hidden overlay", "remove_clips", { clip_ids: [k] }, [t.line(150, 300, "5", [o, g])], [[150, 300]]);
      await t.project("cover title");
      [o, k, g] = await three(t);
      await t.ok("add_text_clips", { entries: [{ timeline_in: 150, timeline_out: 300, content: "title over the gap" }] });
      await t.edit("remove under a title only", "remove_clips", { clip_ids: [k] }, [t.line(150, 300, "5", [o, g])], [[150, 300]]);
    },
  },
  {
    name: "fps24",
    what: "At 24 fps the frames and seconds are right; a frame-rate change does not make an old gap look new",
    async run(t) {
      await t.project("fps24", 24);
      const [a, b, c] = await t.place([
        ["opening", 0, 100],
        ["kitchen", 100, 100],
        ["garden", 200, 100],
      ]);
      t.check("the project is at 24 fps", (await t.saved()).canvas?.fps === 24);
      await t.edit("remove the middle clip", "remove_clips", { clip_ids: [b] }, [t.line(100, 200, "4.17", [a, c])], [[100, 200]]);
      await t.edit("trim the first clip to 63", "set_clip_properties", { clip_ids: [a], duration: 63 }, [t.line(63, 200, "5.71", [a, c], { was: 100 })], [[63, 200]]);
      await t.edit("1.5x speed on it", "set_clip_properties", { clip_ids: [a], speed: 1.5 }, [t.line(42, 200, "6.58", [a, c], { was: 137 })], [[42, 200]]);
      await t.project("fps30 odd");
      const [d, e, f] = await t.place([
        ["opening", 0, 100],
        ["kitchen", 100, 100],
        ["garden", 200, 100],
      ]);
      await t.edit("30 fps: remove the middle 100 frames", "remove_clips", { clip_ids: [e] }, [t.line(100, 200, "3.33", [d, f])], [[100, 200]]);
      await t.edit("switch to 24 fps (the gap was there)", "set_project_settings", { fps: 24 }, [], [[80, 160]]);
      await t.edit("trim the first clip at 24 fps", "set_clip_properties", { clip_ids: [d], duration: 57 }, [t.line(57, 160, "4.29", [d, f], { was: 80 })], [[57, 160]]);
    },
  },
  {
    name: "many-gaps",
    what: "More than five new gaps: five lines, then a count; five exactly has no count",
    async run(t) {
      const eight = async (name) => {
        await t.project(name);
        return t.place([0, 1, 2, 3, 4, 5, 6, 7].map((i) => [["opening", "kitchen", "garden", "ending"][i % 4], i * 60, 60]));
      };
      const first = (ids, n) => Array.from({ length: n }, (_, i) => t.line(i * 60 + 30, i * 60 + 60, "1", [ids[i], ids[i + 1]]));
      const spans = (n) => Array.from({ length: n }, (_, i) => [i * 60 + 30, i * 60 + 60]);
      let ids = await eight("many 7");
      const seven = () => [...first(ids, 5), `and 2 more gaps on main track ${t.track}`];
      await t.edit("shorten seven clips at once", "set_clip_properties", { clip_ids: ids.slice(0, 7), duration: 30 }, seven(), spans(7));
      await t.edit("undo (closes all)", "undo", {}, [], []);
      await t.edit("redo (opens all seven)", "redo", {}, seven(), spans(7));
      ids = await eight("many 6");
      await t.edit("shorten six", "set_clip_properties", { clip_ids: ids.slice(0, 6), duration: 30 }, [...first(ids, 5), `and 1 more gap on main track ${t.track}`], spans(6));
      ids = await eight("many 5");
      await t.edit("shorten five", "set_clip_properties", { clip_ids: ids.slice(0, 5), duration: 30 }, first(ids, 5), spans(5));
    },
  },
];

let portVerifiedFor = null;
function verifyPort(app) {
  const holder = portHolder();
  portVerifiedFor = holder !== null && holder === app.pid ? app.pid : null;
  return { ours: portVerifiedFor !== null, holder };
}

async function runScenario(s, app, client, state, files) {
  const t = context(s, app, client, state, files);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    const port = verifyPort(app);
    if (!port.ours)
      throw new NotOurPort(`port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app (pid ${app.pid})`);
    await s.run(t, app);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort) t.result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await app.d?.screenshot(path.join(runDir, `${s.name}-error.png`)).catch(() => {});
  }
  t.result.ms = Math.round(performance.now() - began);
  record(`mcp gapnotes: ${s.name}`, t.result.ms);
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
  if (modelVars.length) throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  if (holderAtStart !== null)
    throw new Error(`port ${MCP_PORT} is held by pid ${holderAtStart}: this lane runs nothing while another program holds it`);
  const files = makeMedia();
  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();
  const shell = buildShell(path.join(runDir, "cargo.log"));
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    status,
    identifier: IDENTIFIER,
    windowTitle: WINDOW_TITLE,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };
  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const state = { created: [], openId: null };
  try {
    if (portHolder() !== null) throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);
    const boot = await app.launch("first launch");
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000 && (await doorAnswers()) === null) await sleep(100);
    report.build.version = await app.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')");
    report.build.identifierReported = await app.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')");
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    // The cargo target folder is shared by the lab: a running exe cannot be replaced, so this is the one launched.
    report.build.exeSha256 = createHash("sha256").update(readFileSync(shell.exe)).digest("hex");
    report.build.exeSameAsBuilt = statSync(shell.exe).mtime.toISOString() === shell.builtAt;
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(`the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`);
    const port = verifyPort(app);
    if (!port.ours) throw new NotOurPort(`port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app`);
    console.log(
      `build ${report.build.head.slice(0, 10)} · v${report.build.version} · ${shell.exe} · app up in ${boot.ms} ms (pid ${app.pid})`,
    );
    const client = mcpClient({
      name: "artdaddy-qa-gapnotes",
      version: "1.0.0",
      guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
    });
    const init = await client.initialize();
    if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
    await client.listTools();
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
    const wanted = filter.split(",").map((f) => f.trim()).filter(Boolean);
    for (const s of scenarios)
      if (!wanted.length || wanted.some((f) => s.name.includes(f))) await runScenario(s, app, client, state, files);
  } finally {
    try {
      if (state.created.length) {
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
console.log(`\n${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "no scenarios ran"}`);
console.log(`report: ${path.join(runDir, "report.json")}`);
if (report.paidRoutesCalled?.length) {
  console.error(`a paid route was asked for: ${report.paidRoutesCalled.join("; ")}`);
  failed = true;
}
if (report.signInLink && report.signInLink.before !== report.signInLink.after) {
  console.error(`the artdaddy:// sign-in link changed`);
  failed = true;
}
if (report.projectsLeft?.length) {
  console.error(`projects left behind: ${report.projectsLeft.join(", ")}`);
  failed = true;
}
if (report.scenarios.some((s) => s.status === "fail")) failed = true;
process.exit(failed ? 1 : 0);
