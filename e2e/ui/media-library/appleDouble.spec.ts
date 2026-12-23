// Two kinds of file the app could never use, brought in the way a person does (art-daddy/backlog#746).
// - The hidden file a Mac makes beside each file it copies to a memory card, a Windows disk or a share: `._clip.MOV`,
//   4 KB of Finder notes named like the video beside it. Dropped on the library with its clip, picked with it in the
//   + button's, File > Import Media's or the paperclip's Open dialog, or given to the agent's import_media alone or in
//   the clip's folder: only the clip comes in, and the person (or the agent) is told once what was left out and why.
// - A recording cut off before it was saved, which ffmpeg cannot open ("moov atom not found"): the indexer tries its
//   sound once for the transcript and once for the loudness, tells the person on the status bar that it stopped, keeps
//   that on this computer, and does not try it again when the project is opened again.
// Judged on the screen (the notice's words, the library's tiles, the chat's attachments, the status bar), on the saved
// project (internals/library.json, every file under the project) and on the ffmpeg runs the app asked the shell for.
//
//   npm run e2e:ui -- e2e/ui/media-library/appleDouble.spec.ts
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import { chromiumCovers } from "../captions-and-transcription/lib/rig";
import { SpeechStandIn } from "../captions-and-transcription/lib/speech";
import { appleDoubleBytes } from "../../../src/test/appleDoubleFixture";
import {
  fileMenu,
  fixture,
  importWithPlus,
  libraryItem,
  libraryPane,
  notice,
  openProject,
  osDrop,
  restart,
  savedRows,
} from "./lib/media";

const PROJECT = "sweep_qa_media_appledouble";

// The words a person and the agent read, written out in full.
const LEFT_OUT = "Left out ._clip.MOV: it is a hidden file a Mac makes beside clip.MOV, not media.";
const REFUSED =
  "'._clip.MOV' is a hidden file a Mac makes beside clip.MOV, not the media itself. If it really is media, rename it " +
  "without the '._' at the start.";

/** Files written on the shell's disk, in media/<folder>/. Returns page paths, in the order given. */
async function writeOnDisk(
  qa: AgentRig,
  files: Record<string, Buffer | Uint8Array>,
  folder: string,
): Promise<string[]> {
  const dir = path.join(qa.shell.root, "media", folder);
  await fsp.mkdir(dir, { recursive: true });
  const out: string[] = [];
  for (const [name, bytes] of Object.entries(files)) {
    await fsp.writeFile(path.join(dir, name), bytes);
    out.push(qa.shell.virtual(`media/${folder}/${name}`));
  }
  return out;
}

/** A folder as a Mac leaves it on a card: the clip, and the hidden file beside it. Returns page paths, clip first. */
const card = (qa: AgentRig, folder = "card"): Promise<string[]> =>
  writeOnDisk(
    qa,
    { "clip.MOV": readFileSync(fixture("rgb_3s.mp4")), "._clip.MOV": appleDoubleBytes() },
    folder,
  );

/** The notice's own words, without its Dismiss button. */
const noticeWords = (page: Page): Promise<string> =>
  notice(page).evaluate((el) => (el.firstChild?.textContent ?? "").trim());

/** Until no import is running. */
async function importsDone(qa: AgentRig): Promise<void> {
  await expect(qa.page.getByRole("status", { name: "importing media" })).toHaveCount(0, {
    timeout: 30_000,
  });
}

/** What the library holds once the card came in: the clip alone, linked where it lies, with no tile for its hidden
 *  file, and the person told why in the notice. */
async function onlyTheClip(qa: AgentRig, id: string, clip: string): Promise<void> {
  expect(await noticeWords(qa.page)).toBe(LEFT_OUT);
  await expect(libraryItem(qa.page, "._clip.MOV")).toHaveCount(0);
  expect((await savedRows(qa, id)).map((r) => [r.filename, r.kind, r.external, r.path])).toEqual([
    ["clip.MOV", "video", true, clip],
  ]);
}

/** A recording that stopped before it was saved: an MP4's opening box, its pictures' box, and no index (`moov`) after
 *  them, so ffmpeg answers "moov atom not found". The import door reads the first 64 KiB, which cannot tell
 *  (media/mp4Index.ts), so it comes in as such files did. */
function cutOffRecording(): Buffer {
  const box = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  return Buffer.concat([
    box("ftyp", Buffer.from("isom\u0000\u0000\u0002\u0000isomiso2avc1mp41", "latin1")),
    box("mdat", Buffer.alloc(1024 * 1024, 0x11)),
    box("free", Buffer.alloc(8)),
  ]);
}

/** The ffmpeg runs over the file named `name` that carry `sign` among their arguments: "ebur128" for its loudness
 *  (tools/loudness.ts), "pcm_s16le" for its sound taken out for the speech engine (tools/transcribe.ts extractWav). */
const ffmpegRuns = (qa: AgentRig, name: string, sign: string) =>
  qa.shell.sidecarRuns.filter(
    (r) =>
      /ffmpeg$/.test(r.program) &&
      r.args.some((a) => a.includes(sign)) &&
      r.args.some((a) => a.endsWith(`/${name}`)),
  );
const LOUDNESS = "ebur128";
const SOUND_FOR_SPEECH = "pcm_s16le";
const ended = (runs: ReadonlyArray<{ ended?: unknown }>): number =>
  runs.filter((r) => r.ended).length;

/** Every file under `root` kept as an "unusable" mark in an app cache (tools/unusableMedia.ts), relative to `root`. */
async function marksUnder(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (path.relative(root, full).split(path.sep).includes("unusable"))
        out.push(path.relative(root, full));
    }
  };
  await walk(root);
  return out.sort();
}

test.describe("a Mac's hidden ._ file beside a clip is never media", () => {
  test.setTimeout(150_000);

  test("dropped on the library with its clip: the clip comes in, and the person is told once what was left out", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const dropped = await card(qa, "dropped");
    await osDrop(qa.page, dropped, libraryPane(qa.page));
    await expect(libraryItem(qa.page, "clip.MOV")).toBeVisible({ timeout: 30_000 });
    await importsDone(qa);
    await qa.page.screenshot({ path: test.info().outputPath("dropped-on-library.png") });
    await expect(notice(qa.page)).toBeVisible({ timeout: 10_000 });
    await onlyTheClip(qa, id, dropped[0]);
  });

  test("picked with its clip in the + button's Open dialog: the clip comes in, and the person is told once", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const picked = await card(qa, "plus");
    await importWithPlus(qa, picked);
    await expect(libraryItem(qa.page, "clip.MOV")).toBeVisible({ timeout: 30_000 });
    await importsDone(qa);
    await qa.page.screenshot({ path: test.info().outputPath("picked-with-plus.png") });
    await expect(notice(qa.page)).toBeVisible({ timeout: 10_000 });
    await onlyTheClip(qa, id, picked[0]);
  });

  test("picked with its clip in File > Import Media: one file is linked, and the person is told once", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const picked = await card(qa, "menu");
    qa.shell.pickFiles(picked);
    await fileMenu(qa, /^Import Media…$/);
    // The menu's own line says how many it linked, for 3 s: read at once.
    const linked = qa.page.getByText(/^Linked \d+ file\(s\)$/);
    await expect(linked).toBeVisible({ timeout: 30_000 });
    const said = await linked.innerText();
    await qa.page.screenshot({ path: test.info().outputPath("picked-with-file-menu.png") });
    expect(said).toBe("Linked 1 file(s)");
    await expect(libraryItem(qa.page, "clip.MOV")).toBeVisible({ timeout: 30_000 });
    await expect(notice(qa.page)).toBeVisible({ timeout: 10_000 });
    await onlyTheClip(qa, id, picked[0]);
  });

  test("picked with its clip in the paperclip's Open dialog: the clip is attached, and the person is told once", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const picked = await card(qa, "paperclip");
    qa.shell.pickFiles(picked);
    await qa.page.getByTitle("Attach", { exact: true }).click();
    await expect(qa.pane.getByText("clip.MOV", { exact: true })).toBeVisible({ timeout: 30_000 });
    await importsDone(qa);
    await qa.page.screenshot({ path: test.info().outputPath("picked-with-paperclip.png") });
    await expect(qa.pane.getByRole("button", { name: "remove attachment" })).toHaveCount(1);
    await expect(qa.pane.getByText("._clip.MOV", { exact: true })).toHaveCount(0);
    await expect(notice(qa.page)).toBeVisible({ timeout: 10_000 });
    await onlyTheClip(qa, id, picked[0]);
  });

  test("given to the agent's import_media alone and in its clip's folder: refused alone, left out of the folder, and the agent is told why", async ({
    qa,
  }) => {
    chromiumCovers();
    const id = await openProject(qa, PROJECT);
    const [, hidden] = await card(qa);
    let results: Round["toolResults"] = [];
    qa.server.script(
      callTools(
        [
          { name: "import_media", arguments: { source: { path: hidden } } },
          { name: "import_media", arguments: { source: { path: qa.shell.virtual("media/card") } } },
        ],
        "Bringing them in.",
      ),
      (round: Round) => {
        results = round.toolResults;
        return plainText("Done.");
      },
    );
    await qa.send("Import my card");
    await expect(qa.reply("Done.")).toBeVisible({ timeout: 60_000 });
    await qa.idle();
    await qa.page.screenshot({ path: test.info().outputPath("agent-import-media.png") });

    expect(results.map((r) => [r.name, r.result.ok])).toEqual([
      ["import_media", false],
      ["import_media", true],
    ]);
    expect(results[0].result.error).toBe(REFUSED);
    expect(results[1].result).toMatchObject({
      ok: true,
      count: 1,
      imported: [expect.objectContaining({ filename: "clip.MOV", kind: "video" })],
      note: LEFT_OUT,
    });
    expect(results[1].result).not.toHaveProperty("failed");
    expect((await savedRows(qa, id)).map((r) => [r.filename, r.kind, r.external])).toEqual([
      ["clip.MOV", "video", true],
    ]);
  });
});

test.describe("a file ffmpeg cannot open is tried once", () => {
  test.setTimeout(240_000);

  test("a recording cut off before it was saved is tried once, the person is told it stopped, and it is not tried again when the project is opened again", async ({
    qa,
  }) => {
    // The speech engine's stand-in: the transcript pass runs as it does for a person, and the shipped ffmpeg taking
    // the sound out for it is what fails here (lib/speech.ts answers only the engine).
    const speech = await SpeechStandIn.install(qa);
    const id = await openProject(qa, PROJECT);
    const [cut, later] = await writeOnDisk(
      qa,
      { "take 7.mp4": cutOffRecording(), "later.mp4": readFileSync(fixture("rgb_3s.mp4")) },
      "recordings",
    );
    await osDrop(qa.page, [cut], libraryPane(qa.page));
    await expect(libraryItem(qa.page, "take 7.mp4")).toBeVisible({ timeout: 30_000 });

    // Its sound is tried once for the transcript and once for the loudness; ffmpeg cannot open it, and the status bar
    // says the transcript failed and was not tried again.
    const failure = qa.page.getByTestId("speech-failure");
    await expect(failure).toContainText("Transcription failed: take 7.mp4", { timeout: 90_000 });
    await expect
      .poll(() => ended(ffmpegRuns(qa, "take 7.mp4", LOUDNESS)), { timeout: 90_000 })
      .toBe(1);
    await qa.page.getByTestId("speech-failure-headline").click();
    const tip = qa.page.getByTestId("speech-failure-tip");
    await expect(tip).toContainText("The sound of this file could not be read.");
    await qa.page.screenshot({ path: test.info().outputPath("cut-off-recording-told-once.png") });
    // Soft, so a run that fails here still shows what the next open does.
    await expect.soft(tip).toContainText("Tried once, and then stopped. Retry tries it again now.");
    await qa.page.keyboard.press("Escape");

    // That is kept on this computer (the app cache), one mark for each pass that failed, never in the project. Waited
    // for before the app is closed, which would stop the keeping.
    await expect
      .configure({ soft: true })
      .poll(async () => (await marksUnder(qa.shell.root)).length, {
        message:
          "the file is kept on this computer as one ffmpeg cannot open, for the transcript and the loudness",
        timeout: 15_000,
      })
      .toBe(2);

    // Opened again, as a person coming back to their work does. A video brought in after it is worked on after it:
    // each pass's queue is first in, first out (store/indexCoordinator.ts), so once the new video's loudness is
    // measured and its words are heard, the cut-off one has had its turn at both.
    await restart(qa, PROJECT);
    await osDrop(qa.page, [later], libraryPane(qa.page));
    await expect(libraryItem(qa.page, "later.mp4")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => ended(ffmpegRuns(qa, "later.mp4", LOUDNESS)), { timeout: 120_000 })
      .toBe(1);
    await expect
      .poll(
        () =>
          speech.launches.filter(
            (l) => l.state === "exited" && l.files.some((f) => f.label === "later.mp4"),
          ).length,
        { timeout: 120_000 },
      )
      .toBeGreaterThan(0);
    await qa.page.screenshot({
      path: test.info().outputPath("cut-off-recording-opened-again.png"),
    });

    await expect(
      failure,
      "the cut-off recording's failure, told again on the next open",
    ).toHaveCount(0);
    expect(
      ffmpegRuns(qa, "take 7.mp4", SOUND_FOR_SPEECH).length,
      "ffmpeg runs taking the cut-off recording's sound out for the speech engine, over both opens",
    ).toBe(1);
    expect(
      ffmpegRuns(qa, "take 7.mp4", LOUDNESS).length,
      "ffmpeg runs measuring the cut-off recording's loudness, over both opens",
    ).toBe(1);
    // The row stays the person's to remove, and nothing of the mark is in the project.
    expect((await savedRows(qa, id)).map((r) => r.filename)).toEqual(["take 7.mp4", "later.mp4"]);
    expect(await marksUnder(qa.shell.projectDir(id))).toEqual([]);
  });
});
