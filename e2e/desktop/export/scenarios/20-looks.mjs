// Blend modes and colour grades from the editor to the delivered file (#347): the Export button and MCP `export`
// give the W3C blend formulas and the grade the preview shows, thirty blended layers finish, and Cancel leaves
// no encode and no half file. Fixtures are solid colours, so every moment has one right colour.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { root } from "../app.mjs";
import {
  canvas, exportProcesses, importFiles, openExportDialog, place, pressInDialog, savedTimeline, sleep, startExport, waitForEnd,
} from "../journey.mjs";
import { decodesCleanly, endCardSeconds, ffmpeg, ffprobe, partialsIn, probe, sha256 } from "../media.mjs";
import { mcpClient } from "../mcp.mjs";
import { near, outDir } from "./01-dialog.mjs";
import { encoderGone, waitForPercent } from "./02-cancel.mjs";
import { waitNotice } from "./12-slow-pc.mjs";

const fixturesDir = path.join(root, "reports", "qa", "export", "fixtures");
const BASE = [200, 110, 60];
const TOP = [60, 140, 200];
const MODES = {
  normal: (a, b) => b,
  multiply: (a, b) => (a * b) / 255,
  screen: (a, b) => a + b - (a * b) / 255,
  overlay: (a, b) => (a <= 127.5 ? (2 * a * b) / 255 : 255 - (2 * (255 - a) * (255 - b)) / 255),
  add: (a, b) => Math.min(255, a + b),
};

function solid(name, rgb, seconds) {
  mkdirSync(fixturesDir, { recursive: true });
  const file = path.join(fixturesDir, `qa347-${name}-${seconds}s.mp4`);
  if (existsSync(file) && statSync(file).size > 0) return file;
  const hex = rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
  const r = spawnSync(ffmpeg(), [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=0x${hex}:s=1280x720:r=30:d=${seconds},format=rgb24`,
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "10",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv", file,
  ], { windowsHide: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`fixture ${name}: ${r.stderr}`);
  return file;
}

const mean3 = (raw) => {
  const sum = [0, 0, 0];
  for (let i = 0; i < raw.length; i += 3) for (let c = 0; c < 3; c++) sum[c] += raw[i + c];
  return sum.map((s) => Math.round((s * 3) / raw.length));
};

/** The centre of the delivered file's picture at timeline frame `n`, decoded as the BT.709 picture it is. */
function rgbAt(file, n, fps) {
  const r = spawnSync(ffmpeg(), [
    "-hide_banner", "-loglevel", "error", "-ss", ((n - 0.25) / fps).toFixed(6), "-i", file, "-frames:v", "1",
    "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24,crop=16:16", "-f", "rawvideo", "-",
  ], { windowsHide: true, maxBuffer: 1 << 26 });
  if (r.status !== 0 || r.stdout.length < 768) throw new Error(`frame ${n} of ${file}: ${String(r.stderr)}`);
  return mean3(r.stdout);
}

function colourTags(file) {
  const r = spawnSync(ffprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_range,color_space,color_primaries,color_transfer", "-of", "csv=p=0", file], { encoding: "utf8", windowsHide: true });
  return r.stdout.trim();
}

/** The centre of the preview's picture with the playhead on frame `n`, nothing selected, once it holds still. */
async function previewAt(t, n, fps, name) {
  await t.d.eval("window.__artdaddyTest.editor.getState().select?.(null)");
  await t.d.eval(`window.__artdaddyTest.editor.getState().setPlayhead(${n} / ${fps})`);
  const rect = await t.d.waitFor(`(() => { const tabs = document.querySelector('[role=tablist][aria-label="preview tabs"]');
    const c = tabs?.parentElement?.querySelector('canvas'); if (!c) return null; const r = c.getBoundingClientRect();
    return r.width > 50 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; })()`, 20_000);
  let last = null;
  for (let i = 0; i < 30; i++) {
    await sleep(700);
    const { data } = await t.d.cdp.send("Page.captureScreenshot", { format: "png", clip: { ...rect, scale: 1 } });
    if (data === last && i >= 2) break;
    last = data;
  }
  const png = path.join(t.dir, `${name}.png`);
  writeFileSync(png, Buffer.from(last, "base64"));
  keep(png, `${t.result.name}-${name}.png`);
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-i", png, "-vf", "format=rgb24,crop=16:16", "-f", "rawvideo", "-"], { windowsHide: true });
  return mean3(r.stdout);
}

/** Copy a file into the run folder the QA machine sends back. */
function keep(file, as) {
  if (process.env.QA_RUN_DIR && existsSync(file)) copyFileSync(file, path.join(process.env.QA_RUN_DIR, as));
}

function report(t, data) {
  const file = path.join(t.dir, "measured.json");
  writeFileSync(file, JSON.stringify(data, null, 1));
  keep(file, `${t.result.name}-measured.json`);
}

const worst = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const show = (rgb) => `[${rgb.map((v) => Math.round(v)).join(",")}]`;

/** Every clip on the saved timeline, with its track, bottom track first. */
function clipsByTrack(project) {
  const tracks = (savedTimeline(project)?.tracks ?? []).map((t, i) => ({ ...t, i })).filter((t) => t.kind === "video");
  tracks.sort((a, b) => (Number(a.z) || 0) - (Number(b.z) || 0) || a.i - b.i);
  return tracks.map((t) => ({ id: t.id, clips: [...(t.clips ?? [])].sort((a, b) => a.timeline_in - b.timeline_in) }));
}

async function savedUntil(project, ok, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = ok(clipsByTrack(project));
    if (v) return v;
    if (Date.now() > end) throw new Error(`${what}: not saved within ${ms} ms`);
    await sleep(250);
  }
}

async function call(t, mcp, name, args) {
  const r = await mcp.call(name, args);
  if (r?.ok === false || r?.error) throw new Error(`MCP ${name}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
}

async function addVideoTracks(t, mcp, project, count) {
  const before = new Set(clipsByTrack(project).map((tr) => tr.id));
  for (let i = 0; i < count; i++) await call(t, mcp, "add_track", { kind: "video" });
  return savedUntil(project, (tracks) => {
    const added = tracks.filter((tr) => !before.has(tr.id));
    return added.length === count ? added.map((tr) => tr.id) : null;
  }, `${count} new tracks`);
}

/** Export through the dialog (the Export button) and wait for the file; returns how long it took after Save. */
async function exportByButton(t, file, ms) {
  await openExportDialog(t.d);
  const { savedAt } = await startExport(t.d, t.pid, file, { overwrite: existsSync(file) });
  // A project bigger than the tested size asks before it starts.
  const notice = await waitNotice(t.d, 8_000);
  if (notice) {
    t.note(`the app asked first: ${notice}`);
    // "Continue" or "Continue anyway", by the question.
    await t.d.clickText("Continue", { sel: "button", exact: false });
  }
  let end;
  try {
    end = await waitForEnd(t.d, { ms });
  } catch (e) {
    const running = exportProcesses();
    t.note(`still running after ${ms} ms; ffmpeg processes: ${running.length}`);
    await pressInDialog(t.d, "Cancel render").catch(() => {});
    await encoderGone(60_000);
    await pressInDialog(t.d, "Close").catch(() => {});
    throw e;
  }
  const took = performance.now() - savedAt;
  t.check("the dialog says Done and names the file", end.status === "Done" && end.saved === `Saved to ${file}`, end.saved ?? end.error ?? end.all);
  await pressInDialog(t.d, "Close");
  return took;
}

export const scenarios = [
  {
    name: "qa347-blends-and-grade",
    group: "qa347",
    needsMcp: true,
    named: true,
    async run(t) {
      const p = await t.project("qa347 looks");
      const base = solid("base", BASE, 8);
      const top = solid("top", TOP, 2);
      const lib = await importFiles(t.d, p, [base, top]);
      const B = lib[path.basename(base)].id;
      const T = lib[path.basename(top)].id;
      const mcp = await mcpClient();
      await call(t, mcp, "add_clips", { entries: [
        { media_ref: B, track_id: "v1", timeline_in: 0, duration: 180 },
        { media_ref: B, track_id: "v1", timeline_in: 180, duration: 30 },
      ] });
      const [v2] = await addVideoTracks(t, mcp, p, 1);
      const segments = ["normal", "multiply", "screen", "overlay", "add"];
      await call(t, mcp, "add_clips", { entries: segments.map((_, i) => ({ media_ref: T, track_id: v2, timeline_in: 30 + 30 * i, duration: 30 })) });
      const placed = await savedUntil(p, (tracks) => {
        const v1 = tracks.find((tr) => tr.id === "v1")?.clips ?? [];
        const upper = tracks.find((tr) => tr.id === v2)?.clips ?? [];
        return v1.length === 2 && upper.length === 5 ? { v1, upper } : null;
      }, "the clips");
      for (let i = 1; i < segments.length; i++)
        await call(t, mcp, "set_clip_properties", { clip_ids: [placed.upper[i].id], blend: segments[i] });
      const grade = { vibrance: 0.8, midsGamma: 1.5, saturation: 1.2, temperature: 8000 };
      await call(t, mcp, "apply_color", { clip_ids: [placed.v1[1].id], ...grade });
      await savedUntil(p, (tracks) => {
        const upper = tracks.find((tr) => tr.id === v2)?.clips ?? [];
        const graded = tracks.find((tr) => tr.id === "v1")?.clips?.[1];
        return upper.filter((c) => c.blend && c.blend !== "normal").length === 4 && graded?.color ? true : null;
      }, "the blends and the grade");

      const cv = await canvas(t.d);
      t.note(`canvas ${cv.width}x${cv.height} at ${cv.fps}; ${cv.frames} frames`);
      const fps = cv.fps || 30;
      const out = outDir(t);
      const button = path.join(out, "button.mp4");
      const took = await exportByButton(t, button, 420_000);
      t.time("export.looks.button.save-to-done", took, { timelineSeconds: 7 });

      const info = probe(button);
      const card = endCardSeconds(info.video.width, info.video.height);
      t.check("the file is the 7 s timeline plus the end card", near(info.duration, 7 + card, 0.15), `${info.duration} s, end card ${card} s`);
      t.note(`colour tags: ${colourTags(button)}; ${info.video.width}x${info.video.height} ${info.video.fps} fps`);
      const decoded = decodesCleanly(button);
      t.check("every frame decodes without an error", decoded.ok, decoded.errors);
      keep(button, `${t.result.name}-button.mp4`);

      const at = [15, 45, 75, 105, 135, 165, 195];
      const labels = ["base alone", "top normal", "multiply", "screen", "overlay", "add", "graded base"];
      const exported = at.map((n) => rgbAt(button, n, fps));
      const A = exported[0];
      const Bx = exported[1];
      t.check("the plain HD clips come out in their own colours (no cast)", worst(A, BASE) <= 4 && worst(Bx, TOP) <= 4, `base ${show(A)} of ${show(BASE)}, top ${show(Bx)} of ${show(TOP)}`);
      for (let i = 2; i <= 5; i++) {
        const want = A.map((a, c) => MODES[labels[i]](a, Bx[c]));
        t.check(`export: ${labels[i]} follows its formula`, worst(exported[i], want) <= 4, `got ${show(exported[i])}, formula ${show(want)}`);
      }
      t.check("export: the grade changes the picture", worst(exported[6], A) > 8, `graded ${show(exported[6])}, plain ${show(A)}`);

      const preview = [];
      for (let i = 0; i < at.length; i++) preview.push(await previewAt(t, at[i], fps, `preview-${labels[i].replace(" ", "-")}`));
      for (let i = 0; i < at.length; i++) {
        const d = worst(exported[i], preview[i]);
        const detail = `export ${show(exported[i])}, preview ${show(preview[i])}`;
        if (labels[i] === "overlay")
          t.knownBug("art-daddy/backlog#1178: the preview draws overlay as normal", "preview and export agree: overlay", d <= 10, detail);
        else t.check(`preview and export agree: ${labels[i]}`, d <= 10, detail);
      }

      const viaMcp = path.join(out, "mcp.mp4");
      const c0 = performance.now();
      const reply = await call(t, mcp, "export", { output_path: viaMcp });
      t.note(`MCP export replied ${JSON.stringify(reply).slice(0, 300)}`);
      // On a slow PC an export asked for over MCP waits for the person's answer in the window first.
      if (reply?.status === "awaiting_confirmation") {
        const sel = `[role=dialog][aria-label=${JSON.stringify(reply.question)}] button`;
        for (let i = 0; ; i++) {
          try {
            await t.d.clickText("Continue", { sel });
            break;
          } catch (error) {
            if (i >= 20) throw error;
            await sleep(500);
          }
        }
        t.note(`answered "${reply.question}" with Continue`);
      }
      const give = Date.now() + 420_000;
      while (!existsSync(viaMcp) || exportProcesses().length) {
        if (Date.now() > give) throw new Error("the MCP export did not finish within 420 s");
        await sleep(1000);
      }
      t.time("export.looks.mcp.call-to-file", performance.now() - c0);
      const again = at.map((n) => rgbAt(viaMcp, n, fps));
      t.check("MCP export delivers the same pictures as the button", again.every((v, i) => worst(v, exported[i]) <= 2), again.map(show).join(" "));
      t.check("MCP export's length matches", near(probe(viaMcp).duration, info.duration, 0.05), `${probe(viaMcp).duration} s`);
      report(t, { at, labels, exported, preview, mcp: again, duration: info.duration });
    },
  },
  {
    name: "qa347-cancel-blended",
    group: "qa347",
    needsMcp: true,
    named: true,
    async run(t) {
      const seconds = 40;
      const p = await t.project("qa347 cancel");
      const busy = t.fixtures.busy(seconds);
      const lib = await importFiles(t.d, p, [busy]);
      const entry = lib[path.basename(busy)];
      await place(t.d, p, entry, "v1", 0);
      const mcp = await mcpClient();
      const [v2] = await addVideoTracks(t, mcp, p, 1);
      await call(t, mcp, "add_clips", { entries: [{ media_ref: entry.id, track_id: v2, timeline_in: 0, duration: seconds * 30 }] });
      const clips = await savedUntil(p, (tracks) => {
        const a = tracks.find((tr) => tr.id === "v1")?.clips?.[0];
        const b = tracks.find((tr) => tr.id === v2)?.clips?.[0];
        return a && b ? { a, b } : null;
      }, "the two layers");
      await call(t, mcp, "set_clip_properties", { clip_ids: [clips.b.id], blend: "screen", opacity: 0.6, transform: { position: { x: 0.6, y: 0.5 }, scale: 0.8 } });
      await call(t, mcp, "apply_color", { clip_ids: [clips.a.id], contrast: 1.2, vibrance: 0.5 });
      await sleep(1000);

      const out = outDir(t);
      const file = path.join(out, "cancel me.mp4");
      copyFileSync(t.fixtures.red(), file);
      const old = await sha256(file);
      await openExportDialog(t.d);
      const { savedAt } = await startExport(t.d, t.pid, file, { overwrite: true });
      const said = await waitForPercent(t.d, 20, 400_000);
      t.time("export.cancel-blended.save-to-20-percent", performance.now() - savedAt);
      const running = exportProcesses();
      t.note(`cancelled at "${said}"; ${running.length} export ffmpeg; command: ${String(running[0]?.cmd ?? "").slice(0, 2000)}`);
      t.check("an encode is running when Cancel is pressed", running.length >= 1, `${running.length}`);
      const c0 = performance.now();
      await pressInDialog(t.d, "Cancel render");
      const end = await waitForEnd(t.d, { ms: 60_000, every: 100 });
      const stopped = await encoderGone();
      t.time("export.cancel-blended.to-encoder-stopped", performance.now() - c0);
      t.check("the dialog says Cancelled and names no saved file", end.status === "Cancelled" && !end.saved, end.all);
      t.check("no export ffmpeg is running within 30 s of Cancel", stopped !== null, stopped === null ? "still running" : `${Math.round(stopped)} ms after the dialog`);
      await sleep(3000);
      const left = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter \"Name='artdaddy-ffmpeg.exe'\").CommandLine"], { encoding: "utf8", windowsHide: true }).stdout.trim();
      t.check("no export encode of this file is left running", !/ftp:\/\/export:/.test(left), left.slice(0, 500));
      t.check("the file already at that name is untouched", (await sha256(file)) === old);
      t.check("no partial is left beside it", partialsIn(out).length === 0, partialsIn(out).join(", "));
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "qa347-thirty-blended-layers",
    group: "qa347",
    needsMcp: true,
    named: true,
    async run(t) {
      const p = await t.project("qa347 thirty");
      const tops = { multiply: [243, 236, 250], screen: [9, 14, 6], overlay: [132, 126, 140], add: [3, 5, 2] };
      const base = solid("base", BASE, 8);
      const files = Object.fromEntries(Object.entries(tops).map(([m, rgb]) => [m, solid(`t-${m}`, rgb, 2)]));
      const lib = await importFiles(t.d, p, [base, ...Object.values(files)]);
      const ref = (f) => lib[path.basename(f)].id;
      const mcp = await mcpClient();
      await call(t, mcp, "add_clips", { entries: [{ media_ref: ref(base), track_id: "v1", timeline_in: 0, duration: 120 }] });
      const t0 = performance.now();
      const added = await addVideoTracks(t, mcp, p, 30);
      const modes = Object.keys(tops);
      const modeOf = Object.fromEntries(added.map((id, i) => [id, modes[i % modes.length]]));
      await call(t, mcp, "add_clips", { entries: added.map((id) => ({ media_ref: ref(files[modeOf[id]]), track_id: id, timeline_in: 30, duration: 60 })) });
      const layers = await savedUntil(p, (tracks) => {
        const upper = tracks.filter((tr) => modeOf[tr.id]);
        return upper.length === 30 && upper.every((tr) => tr.clips.length === 1) ? upper : null;
      }, "thirty layers", 60_000);
      for (const m of modes)
        await call(t, mcp, "set_clip_properties", { clip_ids: layers.filter((tr) => modeOf[tr.id] === m).map((tr) => tr.clips[0].id), blend: m });
      await savedUntil(p, (tracks) => (tracks.filter((tr) => modeOf[tr.id] && tr.clips[0]?.blend === modeOf[tr.id]).length === 30 ? true : null), "thirty blends");
      t.note(`set up in ${Math.round(performance.now() - t0)} ms`);
      const cv = await canvas(t.d);
      const fps = cv.fps || 30;

      const out = outDir(t);
      const file = path.join(out, "thirty.mp4");
      const took = await exportByButton(t, file, 300_000);
      t.time("export.thirty.save-to-done", took, { timelineSeconds: 4 });
      const info = probe(file);
      t.check("thirty blended layers export and finish within 300 s", true, `${(took / 1000).toFixed(1)} s after Save`);
      t.check("the file is the 4 s timeline plus the end card", near(info.duration, 4 + endCardSeconds(info.video.width, info.video.height), 0.15), `${info.duration} s`);
      const A = rgbAt(file, 15, fps);
      const blended = rgbAt(file, 60, fps);
      // The tops as the export decodes them: encoding moves each by a level or two, and thirty layers compound it.
      const tint = Object.fromEntries(Object.entries(files).map(([m, f]) => [m, rgbAt(f, 15, 30)]));
      let want = [...A];
      for (const tr of clipsByTrack(p).filter((tr) => modeOf[tr.id])) {
        const m = modeOf[tr.id];
        want = want.map((a, c) => MODES[m](a, tint[m][c]));
      }
      const detail = `got ${show(blended)}, formulas ${show(want)}, base ${show(A)}`;
      t.check("the thirty layers are composited", worst(blended, want) <= 30, detail);
      t.knownBug("art-daddy/backlog#1225: each blend layer converts RGB to YUV and back, drifting about 1 level a layer", "the thirty layers come out as their formulas stacked in track order", worst(blended, want) <= 6, detail);
      t.check("after the layers end the base shows alone", worst(rgbAt(file, 105, fps), A) <= 3, show(rgbAt(file, 105, fps)));
      keep(file, `${t.result.name}.mp4`);
      report(t, { tookMs: Math.round(took), A, blended, want, duration: info.duration });
    },
  },
];
