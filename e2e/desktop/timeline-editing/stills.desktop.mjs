// A still on the timeline lasts 5 seconds, whichever way it is placed, in the REAL app (art-daddy/backlog#1221).
//
// In 0.33.0 a JPG came out one frame long: ffprobe reads a JPEG of more than about 2 KB as one frame of 0.04 s. The
// length is read through the app's own ffprobe, so only the running app shows it. Judged on the saved timeline, on the
// exported file's own pictures, and again after the app was closed and the project reopened.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/timeline-editing/stills.desktop.mjs [names]
//
// `names` picks scenarios, comma-separated. `explorer-drop` runs only when named: it moves the PC's own pointer.
// Output: reports/qa/timeline-editing/stills-<stamp>/report.json. Exit code 1 when a check failed.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

import { openExportDialog, startExport, waitForEnd } from "../export/journey.mjs";
import {
  colourAt,
  colourClip,
  COLOURS,
  decodesCleanly,
  endCardSeconds,
  ffmpeg,
  isColour,
  probe,
} from "../export/media.mjs";
import {
  clipsAddedBy,
  dragFromLibrary,
  dropFromExplorer,
  reopen,
  runLane,
  savedClips,
  savedFps,
  until,
} from "./lane.mjs";

const STILL_S = 5;

/** A picture made with the app's own ffmpeg. */
function picture(dir, name, source, args) {
  const file = path.join(dir, name);
  const r = spawnSync(ffmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", source, ...args, file], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`${name} was not made: ${r.stderr}`);
  return file;
}

/** A picture of one colour in a new project's own shape, under light grain: a JPEG under about 2 KB never shows
 *  the fault. */
function colourPicture(dir, colour, ext) {
  const source = `color=c=${COLOURS[colour].lavfi}:s=1080x1920,noise=alls=6`;
  const file = picture(dir, `${colour}.${ext}`, source, ["-frames:v", "1", "-update", "1"]);
  if (statSync(file).size < 4096) throw new Error(`${file} is too small to show the fault`);
  return file;
}

const lengths = (clips) => clips.map((c) => `${c.frames} frames`).join(", ") || "no clip";

await runLane("stills", [
  {
    name: "library-drag",
    what: "a JPG dragged from the Library lasts 5 s, and undo and redo keep it so",
    async run(t) {
      const [jpg] = await t.import([colourPicture(t.runDir, "red", "jpg")]);
      const { clips } = await clipsAddedBy(t.project, () => dragFromLibrary(t.d, jpg));
      const want = STILL_S * savedFps(t.project);
      t.check("5 s is saved", clips.length === 1 && clips[0].frames === want, lengths(clips));
      await t.d.key("Ctrl+z");
      t.check("undo takes it off", await until(() => savedClips(t.project).length === 0));
      await t.d.key("Ctrl+y");
      await until(() => savedClips(t.project).length === 1);
      const back = savedClips(t.project);
      t.check("redo brings back 5 s", back[0]?.frames === want, lengths(back));
    },
  },
  {
    name: "explorer-drop",
    onlyNamed: true,
    what: "a JPG dropped on a track from outside the app lasts 5 s",
    async run(t) {
      const file = colourPicture(t.runDir, "red", "jpg");
      const { clips, answer } = await clipsAddedBy(t.project, () => dropFromExplorer(t, file));
      const right = clips.length === 1 && clips[0].frames === STILL_S * savedFps(t.project);
      t.check("5 s is saved", right, `${lengths(clips)}; ${answer.slice(-120)}`);
    },
  },
  {
    name: "mcp-ways",
    what: "add_clips: a JPG and a one-frame GIF last 5 s, a span is kept, an animation keeps its own length",
    async run(t) {
      const [jpg, still, moving] = await t.import([
        colourPicture(t.runDir, "red", "jpg"),
        picture(t.runDir, "still.gif", "testsrc=s=320x180", ["-frames:v", "1"]),
        picture(t.runDir, "moving.gif", "testsrc=s=320x180:r=10:d=12", []),
      ]);
      const mcp = await t.mcp();
      let at = 0;
      for (const [what, row, seconds, extra] of [
        ["a JPG", jpg, STILL_S],
        ["a JPG asked for 3 s", jpg, 3, { source_span: [0, 3] }],
        ["a one-frame GIF", still, STILL_S],
        ["a 12 s GIF", moving, 12],
      ]) {
        const entry = { media_ref: row.id, timeline_in: at, ...extra };
        const { clips, answer } = await clipsAddedBy(t.project, () =>
          mcp.call("add_clips", { entries: [entry] }),
        );
        const right = clips.length === 1 && clips[0].frames === seconds * savedFps(t.project);
        t.check(`${what} lasts ${seconds} s`, right, clips.length ? lengths(clips) : answer.text);
        at += 600;
      }
    },
  },
  {
    name: "export",
    what: "a JPG, a PNG and a video placed with insert_clips are each on screen their whole time in the export, and keep it after a restart",
    async run(t) {
      const rows = await t.import([
        colourPicture(t.runDir, "red", "jpg"),
        colourPicture(t.runDir, "blue", "png"),
        colourClip(t.runDir, { colour: "green", seconds: 3, width: 1080, height: 1920 }),
      ]);
      const mcp = await t.mcp();
      const entries = rows.map((r) => ({ media_ref: r.id }));
      await clipsAddedBy(t.project, () => mcp.call("insert_clips", { at: 0, entries }));
      const fps = savedFps(t.project);
      const want = [5 * fps, 5 * fps, 3 * fps].join();
      const saved = () =>
        savedClips(t.project)
          .filter((c) => /^v/.test(c.track))
          .sort((a, b) => a.timeline_in - b.timeline_in)
          .map((c) => c.frames)
          .join();
      t.check("saved as 5 s, 5 s and 3 s", saved() === want, saved());

      const file = path.join(t.runDir, "export-stills.mp4");
      await openExportDialog(t.d);
      await startExport(t.d, t.app.pid, file);
      const end = await waitForEnd(t.d);
      t.check("the export is done", end.status === "Done", end.error ?? end.status);
      const out = probe(file);
      const length = 13 + endCardSeconds(out.video.width, out.video.height);
      t.check(
        "the file is 13 s and the end card long",
        Math.abs(out.duration - length) < 0.3,
        `${out.duration} s, expected ${length}`,
      );
      for (const [name, times] of [
        ["red", [0.2, 2.5, 4.8]],
        ["blue", [5.2, 7.5, 9.8]],
        ["green", [10.3, 11.5, 12.8]],
      ])
        for (const s of times.filter((at) => at < out.duration)) {
          const rgb = colourAt(file, s);
          t.check(`${name} is on screen at ${s} s`, isColour(rgb, name), rgb.join());
        }
      const clean = decodesCleanly(file);
      t.check("every frame decodes", clean.ok, clean.errors);

      await t.d.key("Escape");
      await reopen(t);
      const shown = await t.d.eval(
        `window.__artdaddyTest.editor.getState().timeline.tracks.filter((x) => /^v/.test(x.id))
           .flatMap((x) => x.clips).sort((a, b) => a.timeline_in - b.timeline_in)
           .map((c) => c.timeline_out - c.timeline_in).join()`,
      );
      t.check("the same after a restart", shown === want && saved() === want, shown);
    },
  },
]);
