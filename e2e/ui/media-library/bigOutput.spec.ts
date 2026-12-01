// The agent joins clips with run_ffmpeg into a film over the 64 MiB read ceiling (art-daddy/backlog#271,
// art-daddy/artdaddy#62), in the app's own chat with pre-written model replies. The model must be told the film's
// media_ref (never a path, never "refusing to read"), the library must show it, add_clips must place it by that ref
// and the stage must show it. Judged on what the model was told (the next round's tool results), the screen and the
// saved project (internals/library.json, internals/timeline.json and the project's library/ folder on the shell's
// real disk). ffmpeg is the shipped one, run by the QA shell on real files. The real app over MCP, the ways out
// (ffmpeg failing, a cancel, a crash) and what is left on disk are e2e/desktop/media-library/bigOutput.mjs.
//
//   npm run e2e:ui -- e2e/ui/media-library/bigOutput.spec.ts
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { expect, test } from "../agent-and-models/lib/qa";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import { record } from "../../lib/timing";
import {
  expectStage,
  libraryPane,
  onDisk,
  openProject,
  previewCannotDrawHere,
  savedRows,
} from "./lib/media";

const MIB64 = 64 * 1024 * 1024;

/** Three parts end to end, as x264 at a constant 80 Mbit/s: 9 s of film, about 90 MB, that plays everywhere. */
const JOIN = [
  ...["-i", "{in0}", "-i", "{in1}", "-i", "{in2}"],
  ...["-filter_complex", "[0:v][0:a][1:v][1:a][2:v][2:a]concat=n=3:v=1:a=1[v][a]"],
  ...["-map", "[v]", "-map", "[a]"],
  ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p"],
  ...["-b:v", "80M", "-minrate", "80M", "-maxrate", "80M", "-bufsize", "40M"],
  ...["-x264-params", "nal-hrd=cbr", "-c:a", "aac", "-movflags", "+faststart", "{out}"],
];

const sha256 = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

test.describe("the agent's ffmpeg output over 64 MiB", () => {
  test.setTimeout(240_000);

  test("a join into a 90 MB film: the model gets its media_ref, the library shows it, add_clips puts it on the stage", async ({
    qa,
    browserName,
  }) => {
    const id = await openProject(qa, "sweep_qa_media_bigout");
    const [clip] = await onDisk(qa, { "part 1.mp4": "rgb_3s.mp4" }, "shoot");
    // Every whole-file read the page asks the desktop side for: a film over the ceiling must never be one.
    const wholeReads: string[] = [];
    const handle = qa.shell.handle.bind(qa.shell);
    qa.shell.handle = async (cmd: string, json: string) => {
      if (cmd === "plugin:fs|read_file")
        wholeReads.push(String((JSON.parse(json) as { path?: unknown } | null)?.path ?? ""));
      return handle(cmd, json);
    };

    let told: Round["toolResults"] = [];
    let film = "";
    let toldAt = 0;
    qa.server.script(
      callTools(
        [{ name: "import_media", arguments: { source: { path: clip } } }],
        "Bringing it in.",
      ),
      (round: Round) => {
        const part = String(round.toolResults[0]?.result.media_ref ?? "");
        return callTools(
          [
            {
              name: "run_ffmpeg",
              arguments: { inputs: [part, part, part], output_name: "joined long.mp4", args: JOIN },
            },
          ],
          "Joining the parts.",
        );
      },
      (round: Round) => {
        toldAt = performance.now();
        told = round.toolResults;
        film = String(told[0]?.result.media_ref ?? "");
        return callTools(
          [{ name: "add_clips", arguments: { entries: [{ media_ref: film, timeline_in: 0 }] } }],
          "Placing the film.",
        );
      },
      plainText("The joined film is on the timeline."),
    );
    await qa.send("Join part 1 three times into one long film and put it on the timeline");
    await expect(qa.reply("The joined film is on the timeline.")).toBeVisible({ timeout: 180_000 });
    await qa.idle();

    // What the model was told about the join: a success with a media_ref, and nothing about a path or a refusal.
    const joined = told.find((t) => t.name === "run_ffmpeg")?.result ?? {};
    const said = JSON.stringify(joined);
    expect(joined, said).toMatchObject({ ok: true, kind: "video", filename: "joined long.mp4" });
    expect(film).toMatch(/^media_[0-9a-f]{12}$/);
    expect(said).not.toMatch(/refusing to read/i);
    expect(said).not.toMatch(/qa-home|[A-Za-z]:[\\/]/);
    expect(Number(joined.duration_s)).toBeCloseTo(9, 0);

    // ffmpeg's end to the round that carried the media_ref back to the model (one clock: this process).
    const run = qa.shell.sidecarRuns.find(
      (r) => /ffmpeg/.test(r.program) && r.args.some((a) => /joined long\.mp4/.test(a)),
    );
    expect(run?.ended, "the join ran in ffmpeg and ended").toBeTruthy();
    if (run?.ended)
      record(
        `run_ffmpeg: ffmpeg's end to the model's next round, a 90 MB join [${test.info().project.name}]`,
        toldAt - run.ended.at,
      );

    // Filed by its content: its row, its file in library/ (sha256 = id), over the ceiling, never read whole.
    const file = path.join(qa.shell.projectDir(id), "library", `${film}.mp4`);
    const size = statSync(file).size;
    expect(size).toBeGreaterThan(MIB64);
    expect(sha256(file).slice(0, 12)).toBe(film.slice("media_".length));
    expect((await savedRows(qa, id)).find((r) => r.id === film)).toMatchObject({
      path: `library/${film}.mp4`,
      filename: "joined long.mp4",
      kind: "video",
      size_bytes: size,
    });
    expect(wholeReads.filter((p) => /joined long\.mp4|\/library\//.test(p))).toEqual([]);

    // The library shows it (under its stored name today: art-daddy/backlog#145), and the timeline holds it by ref.
    await expect(
      libraryPane(qa.page).locator(`button[title="${film}.mp4"], button[title="joined long.mp4"]`),
    ).toHaveCount(1, { timeout: 30_000 });
    const clips = ((await qa.savedTimeline(id))?.tracks ?? []).flatMap((t) => t.clips ?? []);
    expect(clips.some((c) => c.media_ref === film)).toBe(true);
    // The picture, where this lane's preview draws (the real app's WebView2 is the MCP lane's).
    if (browserName === "chromium" && !previewCannotDrawHere(browserName))
      await expectStage(qa.page, "red", 60_000);
  });
});
