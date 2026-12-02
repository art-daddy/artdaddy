// The agent joins clips with run_ffmpeg into a film over the 64 MiB read ceiling (art-daddy/backlog#271,
// art-daddy/artdaddy#62), in the app's own chat with pre-written model replies. The model must be told the film's
// media_ref (never a path, never "refusing to read"), the library must show it, add_clips must place it by that ref
// and the stage must show it; when the person presses Stop while the finished film is being filed, nothing of it may
// be left in the project; and when the catalog cannot be written (a full drive), the finished film must be kept where
// ffmpeg wrote it, the model and the person told why with no path, and running it again must file that same film.
// Judged on what the model was told (the next round's tool results), the screen and the saved project
// (internals/library.json, internals/timeline.json and the project folder on the shell's real disk). ffmpeg is the
// shipped one, run by the QA shell on real files. The real app over MCP, with the other ways out (ffmpeg failing, a
// cancel, a close, a crash, a catalog another program holds), is e2e/desktop/media-library/bigOutput.mjs.
//
//   npm run e2e:ui -- e2e/ui/media-library/bigOutput.spec.ts
import { createHash } from "node:crypto";
import { existsSync, promises as fsp, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import { record } from "../../lib/timing";
import {
  expectStage,
  libraryPane,
  onDisk,
  openProject,
  ownedFiles,
  previewCannotDrawHere,
  restart,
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

/** The same three parts as raw video at 640x360: a film of about 124 MB that costs ffmpeg almost nothing. */
const RAW_JOIN = [
  ...["-i", "{in0}", "-i", "{in1}", "-i", "{in2}"],
  ...[
    "-filter_complex",
    "[0:v][0:a][1:v][1:a][2:v][2:a]concat=n=3:v=1:a=1[j][a];[j]scale=640:360[v]",
  ],
  ...["-map", "[v]", "-map", "[a]", "-c:v", "rawvideo", "-pix_fmt", "uyvy422"],
  ...["-c:a", "pcm_s16le", "{out}"],
];

/** RAW_JOIN written bit-exact: the same bytes every time it runs, so a second run shows what a first one kept. */
const RAW_JOIN_EXACT = [
  ...RAW_JOIN.slice(0, -1),
  ...["-map_metadata", "-1", "-fflags", "+bitexact", "{out}"],
];

const sha256 = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

/** The run folders a tool's executions write into (internals/cache/<tool>/run-…), relative to the project. */
function runFolders(qa: AgentRig, id: string): string[] {
  const cache = path.join(qa.shell.projectDir(id), "internals", "cache");
  if (!existsSync(cache)) return [];
  return readdirSync(cache).flatMap((tool) =>
    statSync(path.join(cache, tool)).isDirectory()
      ? readdirSync(path.join(cache, tool))
          .filter((name) => name.startsWith("run-"))
          .map((name) => `internals/cache/${tool}/${name}`)
      : [],
  );
}

/** Stand between the page and the QA shell:
 *  - `remove_file` of a folder removes it whole, as the app's Rust command does (src-tauri/src/lib.rs); the shell's
 *    own answer leaves a folder in place, so without this the lane would see a leftover the app does not leave;
 *  - every whole-file read (`plugin:fs|read_file`) is noted;
 *  - the hash of a file whose name matches `holdHashOf` waits until `releaseHash()`, and `hashing` resolves when it
 *    began: a person can press Stop while a film is being filed;
 *  - while `fillDrive(true)` holds, writing the catalog's temporary file (internals/library.tmp-….json, the first
 *    step of the catalog's atomic write) fails the way a full drive fails it on Windows (os error 112). */
function standBetween(qa: AgentRig, holdHashOf?: RegExp) {
  const wholeReads: string[] = [];
  const failedCatalogWrites: string[] = [];
  let driveFull = false;
  let began: () => void = () => {};
  const hashing = new Promise<void>((resolve) => (began = resolve));
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const handle = qa.shell.handle.bind(qa.shell);
  qa.shell.handle = async (cmd: string, json: string) => {
    const args = (JSON.parse(json) ?? {}) as {
      path?: unknown;
      __headers?: Record<string, string>;
    };
    const shown = String(args.path ?? "");
    if (driveFull && cmd === "plugin:fs|write_text_file") {
      const target = decodeURIComponent(args.__headers?.path ?? "");
      if (/\/internals\/library\.tmp-[^/]+\.json$/.test(target)) {
        failedCatalogWrites.push(target);
        return JSON.stringify({
          ok: false,
          error: `failed to open file at path: ${target} with error: There is not enough space on the disk. (os error 112)`,
        });
      }
    }
    if (cmd === "plugin:fs|read_file") wholeReads.push(shown);
    if (cmd === "remove_file" && shown) {
      const real = qa.shell.real(shown);
      if (existsSync(real) && statSync(real).isDirectory()) {
        await fsp.rm(real, { recursive: true, force: true });
        return JSON.stringify({ ok: true, value: null });
      }
    }
    if (cmd === "probe_media_file" && holdHashOf?.test(shown)) {
      began();
      await released;
    }
    return handle(cmd, json);
  };
  return {
    wholeReads,
    hashing,
    releaseHash: () => release(),
    failedCatalogWrites,
    fillDrive: (full: boolean) => {
      driveFull = full;
    },
  };
}

test.describe("the agent's ffmpeg output over 64 MiB", () => {
  test.setTimeout(240_000);

  test("a join into a 90 MB film: the model gets its media_ref, the library shows it, add_clips puts it on the stage", async ({
    qa,
    browserName,
  }) => {
    const id = await openProject(qa, "sweep_qa_media_bigout");
    const [clip] = await onDisk(qa, { "part 1.mp4": "rgb_3s.mp4" }, "shoot");
    const { wholeReads } = standBetween(qa);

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

    // Filed by its content: its row, its file in library/ (sha256 = id), over the ceiling, never read whole, and on the
    // disk once: nothing of it is left where ffmpeg wrote it.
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
    expect(runFolders(qa, id)).toEqual([]);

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

  test("Stop pressed in the chat while the finished join is being filed: no row, and nothing of it is left, before and after the project closes", async ({
    qa,
  }) => {
    const name = "sweep_qa_media_bigout_stop";
    const id = await openProject(qa, name);
    const [clip] = await onDisk(qa, { "part 1.mp4": "rgb_3s.mp4" }, "shoot");
    // Filing copies the film beside itself (`.library`) and hashes that copy (from 1761c5f8; at 7abba551 and 64792c66
    // the film itself was hashed and moved): the hash of either is held until Stop.
    const between = standBetween(qa, /joined stopped\.mov(\.library)?$/);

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
              arguments: {
                inputs: [part, part, part],
                output_name: "joined stopped.mov",
                args: RAW_JOIN,
              },
            },
          ],
          "Joining the parts.",
        );
      },
    );
    await qa.send("Join part 1 three times into one long film");
    // ffmpeg has finished and the app is hashing the film to file it: the person presses Stop now.
    await between.hashing;
    const run = qa.shell.sidecarRuns.find(
      (r) => /ffmpeg/.test(r.program) && r.args.some((a) => /joined stopped\.mov/.test(a)),
    );
    expect(run?.ended?.code, "ffmpeg wrote the whole film first").toBe(0);
    const rowsBefore = (await savedRows(qa, id)).length;
    await qa.stopButton.click();
    await expect(qa.sendButton).toBeVisible({ timeout: 15_000 });
    between.releaseHash();
    // The call Stop ended winds down and is answered; then nothing of the film may be anywhere in the project.
    await expect.poll(() => qa.savedAnswers("run_ffmpeg", id), { timeout: 60_000 }).toBe(1);
    await expect.poll(() => runFolders(qa, id), { timeout: 30_000 }).toEqual([]);
    expect(await savedRows(qa, id)).toHaveLength(rowsBefore);
    expect(
      (await savedRows(qa, id)).some((r) => String(r.filename).includes("joined stopped")),
    ).toBe(false);
    expect(await ownedFiles(qa, id)).toEqual([]);

    // Closed and opened again: still nothing, and the project is as it was.
    await restart(qa, name);
    expect(runFolders(qa, id)).toEqual([]);
    expect(await ownedFiles(qa, id)).toEqual([]);
    expect(await savedRows(qa, id)).toHaveLength(rowsBefore);
  });

  test("the catalog cannot be written while the finished join is filed (a full drive): the film is kept whole where ffmpeg wrote it, the model and the person are told why with no path, and running it again files that same film", async ({
    qa,
  }) => {
    const name = "sweep_qa_media_bigout_full";
    const id = await openProject(qa, name);
    const [clip] = await onDisk(qa, { "part 1.mp4": "rgb_3s.mp4" }, "shoot");
    const between = standBetween(qa);
    const join = (part: string) => ({
      name: "run_ffmpeg",
      arguments: {
        inputs: [part, part, part],
        output_name: "joined kept.mov",
        args: RAW_JOIN_EXACT,
      },
    });

    let part = "";
    let told: Round["toolResults"] = [];
    qa.server.script(
      callTools(
        [{ name: "import_media", arguments: { source: { path: clip } } }],
        "Bringing it in.",
      ),
      (round: Round) => {
        part = String(round.toolResults[0]?.result.media_ref ?? "");
        // The part's row is written: from here the drive is full when the catalog is next written.
        between.fillDrive(true);
        return callTools([join(part)], "Joining the parts.");
      },
      (round: Round) => {
        told = round.toolResults;
        return plainText("The film was made, but it could not be added to the library.");
      },
    );
    await qa.send("Join part 1 three times into one long film");
    await expect(
      qa.reply("The film was made, but it could not be added to the library."),
    ).toBeVisible({ timeout: 180_000 });
    await qa.idle();
    between.fillDrive(false);
    const rowsAfter = await savedRows(qa, id);

    // ffmpeg wrote the whole film, and the catalog's write is what failed.
    const run = qa.shell.sidecarRuns.find(
      (r) => /ffmpeg/.test(r.program) && r.args.some((a) => /joined kept\.mov/.test(a)),
    );
    expect(run?.ended?.code, "ffmpeg wrote the whole film first").toBe(0);
    expect(between.failedCatalogWrites.length, "the catalog's write failed").toBeGreaterThan(0);

    // The model is told filing failed, why, and that there is no media_ref; never a path. (Soft: the film's fate on
    // the disk below is judged whatever the model was told.)
    const result = told.find((t) => t.name === "run_ffmpeg")?.result ?? {};
    const said = JSON.stringify(result);
    expect.soft(result.media_ref, said).toBeUndefined();
    expect
      .soft(said)
      .toMatch(
        /'joined kept\.mov' was made, but adding it to the library failed: the drive is full/,
      );
    expect.soft(said).toMatch(/It has no media_ref/);
    expect.soft(said).not.toMatch(/qa-home|[A-Za-z]:[\\/]|internals|library\.tmp|run-[0-9a-z]{6}/);
    // The person sees the call marked failed in the chat, with the same words under it, and no path either.
    await expect
      .soft(qa.pane.getByText(/adding it to the library failed: the drive is full/).first())
      .toBeVisible();
    await expect.soft(qa.pane.getByText(/qa-home/)).toHaveCount(0);
    const shot = qa.info.outputPath("chat-after-the-failed-filing.png");
    await qa.pane.screenshot({ path: shot });
    await qa.info.attach("chat-after-the-failed-filing.png", {
      path: shot,
      contentType: "image/png",
    });

    // The film is kept where ffmpeg wrote it, alone in its run folder (no copy beside it); no row names it and
    // library/ holds nothing of it.
    const folders = runFolders(qa, id);
    expect(folders).toHaveLength(1);
    const keptDir = path.join(qa.shell.projectDir(id), folders[0]);
    expect(readdirSync(keptDir)).toEqual(["joined kept.mov"]);
    const kept = path.join(keptDir, "joined kept.mov");
    expect(statSync(kept).size).toBeGreaterThan(MIB64);
    const keptHash = sha256(kept);
    expect(rowsAfter.some((r) => String(r.filename).includes("joined kept"))).toBe(false);
    expect(await ownedFiles(qa, id)).toEqual([]);

    // Closed and opened again: the film is still kept, unchanged (nothing sweeps a run folder: #62's residual 2).
    await restart(qa, name);
    expect(runFolders(qa, id)).toEqual(folders);
    expect(sha256(kept)).toBe(keptHash);
    expect(await savedRows(qa, id)).toHaveLength(rowsAfter.length);

    // Run again, as the model was told: filed, and the very bytes that were kept, so what was kept was whole.
    let again: Round["toolResults"] = [];
    qa.server.script(callTools([join(part)], "Joining the parts again."), (round: Round) => {
      again = round.toolResults;
      return plainText("It is in the library now.");
    });
    await qa.send("Try again");
    await expect(qa.reply("It is in the library now.")).toBeVisible({ timeout: 180_000 });
    await qa.idle();
    const film = String(again.find((t) => t.name === "run_ffmpeg")?.result.media_ref ?? "");
    expect(film, JSON.stringify(again)).toMatch(/^media_[0-9a-f]{12}$/);
    expect(film.slice("media_".length)).toBe(keptHash.slice(0, 12));
    expect(await ownedFiles(qa, id)).toEqual([`${film}.mov`]);
    // The second run's folder is gone with its row written; the first one's is still kept.
    expect(runFolders(qa, id)).toEqual(folders);
  });
});
