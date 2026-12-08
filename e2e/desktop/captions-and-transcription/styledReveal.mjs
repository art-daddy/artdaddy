// Styled word-by-word captions in the REAL app (art-daddy/backlog#480), driven the way an outside agent drives it: MCP
// from another program, with the assistant's usual call: add_captions over speech (the app's own local speech engine,
// free), a hero word in each caption (`hero: "longest"`) shown in the emphasis colour, and the word-reveal preset. The
// same call with no hero is the reference: the hero changes a word's look, never when a word comes on.
//
// It judges what a person gets: the saved project (internals/timeline.json), the file the app's export makes (frames
// decoded by the shipped ffmpeg, read in colour: each caption's words arrive on the frames the plain captions' do, the
// hero in yellow from its own step on and never before), the app's own preview (the stage's pixels as the playhead is
// stepped through the first caption with the keys: the words arrive one by one, in the caption's look, the preview
// hub's row 11) and what inspect_timeline shows the agent. The export half of the export suite is
// src/tools/captionsStyledReveal.e2e.ts and the browser half e2e/ui/captions-and-transcription/styledReveal.spec.ts;
// this lane checks the same through the real door, the Rust shell, the speech engine and the app's own export.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/captions-and-transcription/styledReveal.mjs [--label L]
//
// What a run needs and does, as the MCP lane does (../mcp/README.md): the real-app slot of the lab PC; port 19787 free
// when it starts, and every request sent only after Windows said this run's app holds it; the shell built under the MCP
// lane's identity (../mcp/app.mjs, window "ArtDaddy QA (test): MCP lane"); the shared stand-in server (503 for
// everything but the build check, never 401 on a sign-in route). Only free, local tools are called (client.mjs refuses
// the rest). It creates projects named `sweep_qa-b480 …` only, checks before every edit that one of them is open, and
// removes them through the app at the end (and what an interrupted earlier run left). The projects folder is the
// owner's: the run fails if the project list's active project is not the one it found. The speech model must already
// be on this PC (the app's data folder); the lane downloads nothing.
//
// Output: reports/qa/captions/styledreveal-<label>-<stamp>/ (report.json, the stage pictures, the exported files and
// inspect_timeline's frames). Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { openMenu, projectDir, removeProjects } from "../export/journey.mjs";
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
} from "../mcp/app.mjs";
import { doorAnswers, mcpClient, NotOurPort } from "../mcp/client.mjs";
import { projectsRoot } from "../webdriver.mjs";

const argv = process.argv.slice(2);
const at = argv.indexOf("--label");
const label = (at >= 0 ? argv[at + 1] : "run").replace(/[^a-z0-9-]/gi, "-");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "captions", `styledreveal-${label}-${stamp}`);
mkdirSync(runDir, { recursive: true });
const API_PORT = Number(process.env.ARTDADDY_QA_WORDS_API_PORT || 8393);
const OURS = /^sweep_qa_b480_/;
const FPS = 30;
const [W, H] = [640, 360];
const FFMPEG = path.join(root, "src-tauri", "binaries", "ffmpeg-x86_64-pc-windows-msvc.exe");
const SPOKEN = path.join(root, "src", "tools", "__fixtures__", "speech", "spoken.ogg");
const YELLOW = "#FFD400";

// The export's watermark sits in the frame's bottom right corner, where the end of a long caption at add_captions'
// default place goes under it (on this recording, "together."): both calls set the captions higher, the one override
// an agent may add, so every word, and its colour, can be read.
const HIGHER = { position: { x: 0.5, y: 0.6 } };

const CASES = [
  {
    name: "hero",
    what: "add_captions with a hero word (longest) in yellow and the word-reveal preset, as the assistant calls it",
    args: {
      hero: "longest",
      transform: HIGHER,
      animation: { preset: "word-reveal", emphasis: { kind: "color", color: YELLOW } },
    },
  },
  {
    name: "plain",
    what: "the same call with no hero: when each word comes on",
    args: { transform: HIGHER, animation: { preset: "word-reveal" } },
  },
];

const report = {
  lane: "e2e/desktop/captions-and-transcription/styledReveal.mjs",
  label,
  started: new Date().toISOString(),
  machine: { host: os.hostname(), cpus: os.cpus().length },
  build: {},
  cases: [],
  checks: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};

// ---------------------------------------------------------------------------------------------------------------
// Pictures: frames of a file read in colour at 640x360 by the shipped ffmpeg.

/** Frames [from, to) of `file`, RGB at W x H, three bytes a pixel. */
function framesOf(file, from, to) {
  const out = path.join(runDir, `frames-${process.pid}-${Math.random().toString(36).slice(2)}.rgb`);
  const r = spawnSync(
    FFMPEG,
    [
      ...["-v", "error", "-y", "-i", file],
      ...["-vf", `select=between(n\\,${from}\\,${to - 1}),scale=${W}:${H}`],
      ...["-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", out],
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffmpeg could not read ${file}: ${brief(r.stderr, 300)}`);
  const px = readFileSync(out);
  rmSync(out, { force: true });
  const F = W * H * 3;
  if (px.length !== (to - from) * F)
    throw new Error(`${file}: ${px.length} bytes for frames ${from}..${to - 1}`);
  return Array.from({ length: to - from }, (_, i) => px.subarray(i * F, (i + 1) * F));
}

/** One picture file (png or jpg) as RGB at W x H. */
function pictureOf(file) {
  return framesOf(file, 0, 1)[0];
}

/** Ink: each pixel's brightest channel above 110 (a yellow word is as much ink as a white one). */
const lit = (rgb, p) => Math.max(rgb[3 * p], rgb[3 * p + 1], rgb[3 * p + 2]);
function inkOf(rgb) {
  let n = 0;
  for (let p = 0; p < W * H; p++) if (lit(rgb, p) > 110) n++;
  return n;
}
function gained(a, b) {
  let n = 0;
  for (let p = 0; p < W * H; p++) if (lit(a, p) < 60 && lit(b, p) > 160) n++;
  return n;
}
function lost(a, b) {
  return gained(b, a);
}
/** Yellow (the hero) and white (the other words) pixels, in `box` if given. */
function looks(rgb, box) {
  const out = { yellow: 0, white: 0 };
  for (let p = 0; p < W * H; p++) {
    const [x, y] = [p % W, Math.floor(p / W)];
    if (box && (x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1)) continue;
    const [r, g, b] = [rgb[3 * p], rgb[3 * p + 1], rgb[3 * p + 2]];
    if (r > 190 && g > 150 && g < 245 && b < 100) out.yellow++;
    else if (r > 190 && g > 190 && b > 190) out.white++;
  }
  return out;
}
function yellowBox(rgb) {
  let [x0, x1, y0, y1] = [W, -1, H, -1];
  for (let p = 0; p < W * H; p++) {
    const [r, g, b] = [rgb[3 * p], rgb[3 * p + 1], rgb[3 * p + 2]];
    if (!(r > 190 && g > 150 && g < 245 && b < 100)) continue;
    const [x, y] = [p % W, Math.floor(p / W)];
    [x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
  }
  return x1 < 0 ? null : { x0: x0 - 2, x1: x1 + 2, y0: y0 - 2, y1: y1 + 2 };
}

/** The frames (from the series' start) at which words arrive: new ink against the settled picture for two frames. */
function arrivals(px) {
  const out = [];
  const i = px.findIndex((f) => inkOf(f) > 12);
  if (i < 0) return out;
  out.push(i);
  const settled = (from) => {
    let j = from;
    while (j + 1 < px.length && (gained(px[j], px[j + 1]) >= 12 || lost(px[j], px[j + 1]) >= 12))
      j++;
    return j;
  };
  let ref = settled(i);
  for (let k = ref + 1; k < px.length; k++) {
    const next = px[Math.min(k + 1, px.length - 1)];
    if (gained(px[ref], px[k]) >= 12 && gained(px[ref], next) >= 12) {
      out.push(k);
      ref = settled(k);
      k = ref;
    }
  }
  return out;
}

/** A black clip of 11 s, the recording's length and more, made by the shipped ffmpeg. */
function makeBed(file) {
  const r = spawnSync(
    FFMPEG,
    [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:r=${FPS}:d=11`],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", file],
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffmpeg could not make the bed: ${brief(r.stderr, 300)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The stand-in server and the project list (as the MCP lane).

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

let portVerifiedFor = null;
function verifyPort(app) {
  const holder = portHolder();
  portVerifiedFor = holder !== null && holder === app.pid ? app.pid : null;
  return { ours: portVerifiedFor !== null, holder };
}

// ---------------------------------------------------------------------------------------------------------------
// The person at the app: the stage, the ruler and the step keys.

const STAGE_CANVAS = `document.querySelector('[role=tablist][aria-label="preview tabs"]')?.parentElement?.querySelector('canvas')`;
const READOUT = `(() => { const s = [...document.querySelectorAll('span')].map((e) => (e.textContent ?? '').trim()).find((t) => /^\\d+\\.\\d\\ds \\/ \\d+\\.\\d\\ds$/.test(t)); return s ? Number(s.split('s')[0]) : null; })()`;

async function stageShot(app, file) {
  const r = await app.d
    .eval(`(() => { const c = ${STAGE_CANVAS}; if (!c) return null; const b = c.getBoundingClientRect();
    return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
  if (!r || r.width < 10) throw new Error("the stage's canvas is not on screen");
  const { data } = await app.d.cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...r, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, "base64"));
  return pictureOf(file);
}

/** Put the playhead on `frame` as a person does and keep the settled stage (one with caption ink, held still). */
async function stageAt(app, frame, file) {
  const ruler = await app.d
    .eval(`(() => { const e = document.querySelector('[role=slider][aria-label="timeline scrubber"]');
    if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + 4, y: b.y + b.height / 2 }; })()`);
  if (!ruler) throw new Error("the timeline's ruler is not on screen");
  await app.d.clickAtPoint(ruler.x, ruler.y);
  await app.d.key("Home");
  await app.d.waitFor(`${READOUT} === 0`, 10_000);
  for (let i = 0; i < Math.floor(frame / 5); i++) await app.d.key("Shift+ArrowRight");
  for (let i = 0; i < frame % 5; i++) await app.d.key("ArrowRight");
  const t0 = performance.now();
  await app.d.waitFor(`Math.abs(${READOUT} - ${frame / FPS}) < 0.02`, 10_000);
  let last = await stageShot(app, file);
  let still = 0;
  for (let i = 0; i < 80 && still < 2; i++) {
    await sleep(150);
    const now = await stageShot(app, file);
    still = inkOf(now) > 30 && gained(last, now) + lost(last, now) <= 2 ? still + 1 : 0;
    last = now;
  }
  return { picture: last, ms: Math.round(performance.now() - t0) };
}

// ---------------------------------------------------------------------------------------------------------------
// One project per case: the speech captioned by add_captions, exported.

async function runCase(c, app, client, state, files) {
  const result = { name: c.name, what: c.what, checks: [], notes: [] };
  const check = (what, ok, detail = "") => {
    result.checks.push({ what, ok: !!ok, detail });
    console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
  };
  const call = async (tool, args) => {
    if (!verifyPort(app).ours)
      throw new NotOurPort("the MCP port is not this run's app's: nothing sent");
    if (tool !== "manage_project") {
      const cur = await client.call("manage_project", { action: "current" });
      if (!OURS.test(String(cur.payload?.active_id ?? "")))
        throw new Error(
          `the open project is not one of this run's (${cur.payload?.active_id ? "another" : "none"}): nothing sent`,
        );
    }
    return client.call(tool, args);
  };
  console.log(`\n▶ ${c.name}: ${c.what}`);
  try {
    const made = await call("manage_project", {
      action: "create",
      name: `sweep_qa-b480 ${c.name}`,
    });
    const id = made.payload?.created;
    if (id) state.created.push(id);
    if (!id || !OURS.test(id) || made.isError)
      throw new Error(`manage_project create answered: ${brief(made.text)}`);
    const cur = await call("manage_project", { action: "current" });
    if (cur.payload?.active_id !== id)
      throw new Error("the project just created is not the one open");
    const sized = await call("set_project_settings", { size: `${W}x${H}`, fps: FPS });
    check("set_project_settings answered ok", !sized.isError, brief(sized.text, 200));

    const refs = [];
    for (const file of files) {
      const imp = await call("import_media", { source: { path: file } });
      const ref = imp.payload?.media_ref ?? imp.payload?.id;
      check(`import_media ${path.basename(file)}`, !imp.isError && ref, brief(imp.text, 200));
      refs.push(ref);
    }
    const placed = await call("add_clips", {
      entries: refs.map((media_ref) => ({ media_ref, timeline_in: 0 })),
    });
    check("add_clips answered ok", !placed.isError, brief(placed.text, 200));

    // The words first, as an agent does, then the captions; each asked again while the app says it is still working.
    const t0 = performance.now();
    let words = null;
    for (let i = 0; i < 60; i++) {
      words = await call("get_transcript", {});
      if (
        !words.payload?.pending &&
        !/pending|still|transcrib/i.test(String(words.payload?.status ?? ""))
      )
        break;
      await sleep(5000);
    }
    let caps = null;
    for (let i = 0; i < 60; i++) {
      caps = await call("add_captions", c.args);
      if (!caps.payload?.pending) break;
      await sleep(5000);
    }
    const captionMs = Math.round(performance.now() - t0);
    record("captions: speech to captions placed over MCP, 9.6 s of speech (dev build)", captionMs);
    check(
      "add_captions answered ok",
      !caps.isError && caps.payload?.ok !== false,
      `${brief(caps.text, 300)} in ${captionMs} ms`,
    );

    await app.d
      .eval(
        `import('/src/project/openDocuments.ts').then(async (m) => { const d = m.openDocumentById(${JSON.stringify(id)});
      if (d) await d.autosave.flush(); return true; }, () => false)`,
      )
      .catch(() => false);
    const saved = JSON.parse(
      readFileSync(path.join(projectDir(id), "internals", "timeline.json"), "utf8"),
    );
    const captions = (saved.tracks ?? [])
      .flatMap((t) => t.clips ?? [])
      .filter((x) => x.kind === "text")
      .sort((a, b) => a.timeline_in - b.timeline_in);
    result.captions = captions.map((x) => ({
      in: x.timeline_in,
      out: x.timeline_out,
      content: x.content,
      animation: x.animation,
    }));
    const heroes = captions.filter((x) =>
      (Array.isArray(x.content) ? x.content : []).some((r) => r.emphasis === true),
    ).length;
    check(
      c.name === "hero" ? "every saved caption has a hero" : "no saved caption has a hero",
      captions.length > 1 && (c.name === "hero" ? heroes === captions.length : heroes === 0),
      `${captions.length} captions, ${heroes} with a hero`,
    );

    if (c.name === "hero" && captions.length) {
      // The preview: every third frame of the first caption.
      await app.d.waitFor(`!!${STAGE_CANVAS}`, 20_000);
      const first = captions[0];
      const frames = [];
      for (let f = first.timeline_in; f < first.timeline_out; f += 3) frames.push(f);
      const stage = [];
      for (const frame of frames) {
        const shot = await stageAt(app, frame, path.join(runDir, `stage@f${frame}.png`));
        record(
          "captions: a step onto a styled word-by-word caption to its picture on the stage (dev build)",
          shot.ms,
        );
        stage.push(shot.picture);
      }
      const steps = stage.slice(1).map((p, k) => ({
        frame: frames[k + 1],
        gained: gained(stage[k], p),
        lost: lost(stage[k], p),
      }));
      result.preview = { frames, ink: stage.map(inkOf), steps };
      check(
        "the preview reveals the first caption's words one by one (none goes)",
        inkOf(stage[0]) > 20 &&
          steps.filter((s) => s.gained > 15).length >= 2 &&
          steps.every((s) => s.lost <= 8),
        JSON.stringify(result.preview),
      );

      // What inspect_timeline shows the agent at three frames of the second caption, whose hero is not its first word:
      // just after it starts (the hero not on yet), in its middle and at its end.
      const second = captions[1] ?? first;
      const pick = [
        second.timeline_in + 3,
        Math.round((second.timeline_in + second.timeline_out) / 2),
        second.timeline_out - 2,
      ];
      const seen = [];
      for (const frame of pick) {
        const r = await call("inspect_timeline", { start_frame: frame });
        const image = (r.json?.result?.content ?? []).find((x) => x.type === "image");
        if (!image) {
          check(`inspect_timeline at ${frame} attached a frame`, false, brief(r.text, 200));
          continue;
        }
        const pic = path.join(
          runDir,
          `inspect@f${frame}.${image.mimeType === "image/png" ? "png" : "jpg"}`,
        );
        writeFileSync(pic, Buffer.from(image.data, "base64"));
        seen.push({ frame, rgb: pictureOf(pic), visible: r.payload?.frames?.[0]?.visible_clips });
      }
      if (seen.length === 3) {
        const band = { x0: 0, x1: W - 1, y0: Math.round(H * 0.45), y1: Math.round(H * 0.75) };
        const rows = seen.map((s) => ({
          frame: s.frame,
          ...looks(s.rgb, band),
          visible: s.visible,
        }));
        result.inspect = rows;
        check(
          "inspect_timeline's frames show the second caption growing, its hero yellow only once it is on",
          gained(seen[0].rgb, seen[2].rgb) > 15 && rows[0].yellow < 6 && rows[2].yellow > 30,
          JSON.stringify(rows),
        );
      }
    }

    // The export, through the app's own export tool.
    const file = path.join(runDir, `${c.name}.mp4`);
    const t1 = performance.now();
    const ex = await call("export", { output_path: file });
    const jobId = ex.payload?.job_id;
    check("export answered with a job", !ex.isError && jobId, brief(ex.text, 300));
    let ended = null;
    const end = performance.now() + 300_000;
    while (jobId && performance.now() < end) {
      const l = await call("manage_exports", { action: "list", job_id: jobId, wait_seconds: 30 });
      const row = (l.payload?.exports ?? []).find((x) => x.job_id === jobId);
      ended = row?.state ?? null;
      if (["done", "failed", "cancelled", "declined"].includes(ended)) break;
    }
    const exportMs = Math.round(performance.now() - t1);
    record(
      "captions: export of an 11 s captioned speech clip over MCP to a finished mp4 (dev build)",
      exportMs,
    );
    check(
      "the export finished",
      ended === "done" && existsSync(file),
      `${ended} in ${exportMs} ms`,
    );
    result.file = file;
  } catch (e) {
    result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort) result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await app.d?.screenshot(path.join(runDir, `${c.name}-error.png`)).catch(() => {});
  }
  report.cases.push(result);
  return result;
}

/** The hero export against the plain one, caption by caption: the same arrivals; the hero yellow from its step on. */
function compareExports(hero, plain) {
  const out = [];
  if (!hero.file || !plain.file || !existsSync(hero.file) || !existsSync(plain.file))
    return [{ what: "both exports exist", ok: false }];
  const same =
    JSON.stringify((hero.captions ?? []).map((c) => [c.in, c.out])) ===
    JSON.stringify((plain.captions ?? []).map((c) => [c.in, c.out]));
  out.push({ what: "the same captions, at the same frames, with and without a hero", ok: same });
  if (!same) return out;
  for (const [i, cap] of hero.captions.entries()) {
    const s = framesOf(hero.file, cap.in, cap.out);
    const p = framesOf(plain.file, cap.in, cap.out);
    const [sa, pa] = [arrivals(s), arrivals(p)];
    const box = yellowBox(s[s.length - 1]);
    const steps = sa.map((a, k) => {
      const last = (sa[k + 1] ?? s.length) - 1;
      // How much of the hero's place the plain caption has lit by now: the hero is on once its word is.
      let ink = 0;
      if (box)
        for (let q = 0; q < W * H; q++) {
          const [x, y] = [q % W, Math.floor(q / W)];
          if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1 && lit(p[last], q) > 160)
            ink++;
        }
      return {
        from: a,
        to: last,
        heroShownInPlain: ink,
        here: box ? looks(s[last], box) : null,
        all: looks(s[last]),
      };
    });
    const ok =
      JSON.stringify(sa) === JSON.stringify(pa) &&
      sa.length > 1 &&
      !!box &&
      steps.every((st) =>
        st.heroShownInPlain > 30
          ? st.here.yellow > 30 && st.here.white < st.here.yellow * 0.2
          : st.all.yellow < 6,
      );
    out.push({
      what: `caption ${i} ${JSON.stringify((cap.content ?? []).map((r) => r.text).join(" "))}: its words arrive on the plain caption's frames, the hero yellow from its step on`,
      ok,
      detail: { arrivals: sa, plainArrivals: pa, heroBox: box, steps },
    });
  }
  return out;
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  if (holderAtStart !== null)
    throw new Error(
      `port ${MCP_PORT} is held by pid ${holderAtStart} (${processCommandLine(holderAtStart).slice(0, 160)}): nothing run`,
    );

  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();
  report.projectListActiveBefore = activeBefore;
  const shell = buildShell(path.join(runDir, "cargo.log"));
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: status.length === 0,
    status,
    identifier: IDENTIFIER,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };

  // The media an outside agent would point the app at: a black clip and the recording, copied into the run folder.
  const bed = path.join(runDir, "bed.mp4");
  makeBed(bed);
  const spoken = path.join(runDir, "spoken.ogg");
  copyFileSync(SPOKEN, spoken);

  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const state = { created: [] };
  try {
    if (portHolder() !== null)
      throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);
    const boot = await app.launch("first launch");
    record("captions styled reveal lane: launch to the menu bar (dev build)", boot.ms);
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000 && (await doorAnswers()) === null) await sleep(100);
    report.build.version = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version')",
    );
    report.build.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    report.build.appStartMs = boot.ms;
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    if (!verifyPort(app).ours) throw new NotOurPort(`port ${MCP_PORT} is not this run's app's`);
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : " (uncommitted changes)"} · v${report.build.version} · ${shell.exe}; app up in ${boot.ms} ms (pid ${app.pid}); run folder ${runDir}`,
    );

    const client = mcpClient({
      name: "artdaddy-qa-styledreveal",
      version: "1.0.0",
      guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
    });
    const init = await client.initialize();
    if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);

    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id));
          }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);

    const results = [];
    for (const c of CASES) results.push(await runCase(c, app, client, state, [bed, spoken]));
    for (const x of compareExports(results[0], results[1])) {
      report.checks.push(x);
      console.log(
        `  ${x.ok ? "ok  " : "FAIL"} ${x.what}${x.detail ? ` — ${brief(x.detail, 600)}` : ""}`,
      );
    }
  } finally {
    try {
      if (state.created.length) {
        if (app.running() && !(await app.pageAlive())) app.kill();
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
    report.signInLink = { unchanged: signInLinkTarget() === linkBefore };
    report.projectListActiveAfter = registryActive();
    report.projectListActiveUnchanged = report.projectListActiveAfter === activeBefore;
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
const bad =
  failed ||
  report.cases.some((c) => c.error || c.checks.some((x) => !x.ok)) ||
  report.checks.some((x) => !x.ok) ||
  report.paidRoutesCalled?.length ||
  report.projectListActiveUnchanged === false ||
  report.projectsLeft?.length;
console.log(
  `\n${bad ? "FAIL" : "PASS"}; the project list's active project ${report.projectListActiveUnchanged ? "unchanged" : "CHANGED"} (${report.projectListActiveBefore} -> ${report.projectListActiveAfter}); projects left ${JSON.stringify(report.projectsLeft ?? [])}; paid routes ${report.paidRoutesCalled?.length ?? 0}`,
);
console.log(`report: ${path.join(runDir, "report.json")}`);
process.exit(bad ? 1 : 0);
