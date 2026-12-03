// A file of a type ArtDaddy does not take, brought in the way a person does (art-daddy/backlog#269, art-daddy/artdaddy#64):
// a camera's raw original, a document or a LUT dropped on the library, a track, the chat or the start screen; a type the
// Open dialog's filter hides, typed into its name box; a file handed to the library's upload; and the agent's
// import_media on a file or a folder. The person must be told the type is not supported yet and which video ArtDaddy
// takes, to use instead, and nothing may enter the project. Files that came in before must still come in.
// Judged on the screen (the notice's words), on the saved project (internals/library.json, the project's library/ folder,
// every file under the project) and on what the app asked the shell to read.
//
//   npm run e2e:ui -- e2e/ui/media-library/unsupported.spec.ts
import { createHash } from "node:crypto";
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

import { expect, knownBug, test, type AgentRig } from "../agent-and-models/lib/qa";
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import { startTimer } from "../../lib/timing";
import { VIDEO_EXTS } from "../../../src/media/formats";
import {
  fileMenu,
  fixture,
  importWithPlus,
  libraryItem,
  libraryPane,
  notice,
  onDisk,
  openProject,
  osDrop,
  savedRows,
  trackLane,
} from "./lib/media";

const PROJECT = "sweep_qa_media_refused";

// The words a person reads, written out in full: what ArtDaddy takes, and, for footage, that list as what to use instead.
const TAKES =
  "ArtDaddy takes video as MP4, M4V, MOV, WebM, MKV or AVI files, plus the usual picture, sound and subtitle files.";
const USE =
  "Use MP4 or another type ArtDaddy takes: video as MP4, M4V, MOV, WebM, MKV or AVI files, plus the usual picture, sound and subtitle files.";
const BRAW = `Couldn't import A001_C002.braw: Blackmagic RAW (.braw) files are not supported yet. ${USE}`;
const R3D = `Couldn't import C001_C003.r3d: REDCODE RAW (.r3d) files are not supported yet. ${USE}`;
const PDF = `Couldn't import shot list.pdf: .pdf files are not supported yet. It is a document, not media; export the pages you need as images. ${TAKES}`;
const CUBE = `Couldn't import look.cube: .cube files are not supported yet. It is a colour lookup table (LUT), not footage, and LUTs cannot be imported yet. ${TAKES}`;
const ACCEPTED =
  "video: mp4, m4v, mov, webm, mkv, avi; images: png, jpg, jpeg, gif, webp, bmp, avif, tif, tiff, heic, heif, svg; " +
  "audio: mp3, wav, m4a, aac, flac, ogg, oga, opus, aiff, aif, aifc, caf; subtitles: srt, vtt";

/** The commands that read a media file's bytes (hash, head, range, whole). A refusal "before a byte is read" sends none. */
const READS = new Set([
  "probe_media_file",
  "read_file_head",
  "read_file_range",
  "plugin:fs|read_file",
]);
const reads = (qa: AgentRig): number => qa.shell.calls.filter((c) => READS.has(c.cmd)).length;

/** The notice's own words, without its Dismiss button. */
const noticeWords = (page: Page): Promise<string> =>
  notice(page).evaluate((el) => (el.firstChild?.textContent ?? "").trim());

/** Wait for the notice, and return its words. */
async function told(page: Page, timeout = 10_000): Promise<string> {
  await expect(notice(page)).toBeVisible({ timeout });
  return noticeWords(page);
}

/** Every file under the project's folder, relative to it, with its size: the before and after of a refusal. */
async function projectFiles(qa: AgentRig, id: string): Promise<string[]> {
  const root = qa.shell.projectDir(id);
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else out.push(`${path.relative(root, full)} ${(await fsp.stat(full)).size}`);
    }
  };
  await walk(root);
  return out.sort();
}

/** The files the project holds in its own library/ folder, dot files (a staged import's `.incoming-*`) included. */
async function libraryFolder(qa: AgentRig, id: string): Promise<string[]> {
  try {
    return (await fsp.readdir(path.join(qa.shell.projectDir(id), "library"))).sort();
  } catch {
    return [];
  }
}

/** Files written on the shell's disk, in media/<folder>/, from bytes a test builds. Returns page paths. */
async function writeOnDisk(
  qa: AgentRig,
  files: Record<string, Buffer | string>,
  folder = "card",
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

const sha = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/** A colour LUT as grading software writes one: a 2x2x2 identity cube. */
const LUT = [
  'TITLE "qa identity"',
  "LUT_3D_SIZE 2",
  ...["0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"],
  "",
].join("\n");

/** The test clip behind a 24-byte `uuid` box (size, type, a 16-byte id), as some cameras and tools write: a valid MP4
 *  that plays everywhere (the second review's repro on art-daddy/artdaddy#64). */
const uuidLed = (): Buffer =>
  Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("uuid", "ascii"),
    Buffer.from("0123456789abcdef", "ascii"),
    readFileSync(fixture("rgb_3s.mp4")),
  ]);

/** The test clip with a `free` box of `n` bytes after it (every MP4 reader skips one): the same picture with other
 *  bytes, so each copy gets its own library id instead of being taken for the one before. */
const mp4With = (n: number, base = readFileSync(fixture("rgb_3s.mp4"))): Buffer =>
  Buffer.concat([
    base,
    Buffer.from([0, 0, 0, 8 + n]),
    Buffer.from("free", "ascii"),
    Buffer.alloc(n, n),
  ]);

test.describe("a file of a type ArtDaddy does not take", () => {
  test.setTimeout(150_000);

  test("a camera's raw file dropped on the library is named with the types to use instead, at once, and nothing of it stays", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [raw] = await onDisk(qa, { "A001_C002.braw": "notes.pdf" });
    const original = sha(qa.shell.real(raw));
    const before = await projectFiles(qa, id);
    const readsBefore = reads(qa);
    const sidecarsBefore = qa.shell.sidecarRuns.length;

    const wait = startTimer(
      `import: a refused file's message after a drop [${test.info().project.name}]`,
    );
    await osDrop(qa.page, [raw], libraryPane(qa.page));
    await expect(notice(qa.page)).toContainText("not supported yet", { timeout: 10_000 });
    wait.stop();

    expect(await noticeWords(qa.page)).toBe(BRAW);
    // Every video type the importer takes is named, in capitals (the list the message is read from, walked whole).
    const listed = /video as (.+?) files/.exec(await noticeWords(qa.page))?.[1] ?? "";
    expect(listed.split(/, | or /).map((n) => n.toLowerCase())).toEqual([...VIDEO_EXTS]);
    // Refused by its name: not one byte of it read, no ffprobe, nothing written into the project.
    expect(reads(qa) - readsBefore, "bytes read of the refused file").toBe(0);
    expect(qa.shell.sidecarRuns.length).toBe(sidecarsBefore);
    expect(await savedRows(qa, id)).toEqual([]);
    expect(await libraryFolder(qa, id)).toEqual([]);
    expect(await projectFiles(qa, id)).toEqual(before);
    await expect(libraryPane(qa.page).getByText("No files yet.")).toBeVisible();
    // The person's file is theirs: untouched.
    expect(sha(qa.shell.real(raw))).toBe(original);
  });

  test("a PDF and a LUT dropped on the library are each named with what they are and the video ArtDaddy takes", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [pdf] = await onDisk(qa, { "shot list.pdf": "notes.pdf" });
    const [lut] = await writeOnDisk(qa, { "look.cube": LUT }, "grades");

    await osDrop(qa.page, [pdf], libraryPane(qa.page));
    expect(await told(qa.page)).toBe(PDF);
    await notice(qa.page).getByRole("button", { name: "Dismiss" }).click();
    await expect(notice(qa.page)).toHaveCount(0);

    await osDrop(qa.page, [lut], libraryPane(qa.page));
    expect(await told(qa.page)).toBe(CUBE);
    expect(await savedRows(qa, id)).toEqual([]);
    expect(await libraryFolder(qa, id)).toEqual([]);
  });

  test("a video, a camera's raw file, a text file and an AVCHD file dropped together: the video comes in, the raw file and the text are named, the AVCHD file is turned away as before", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const dropped = await writeOnDisk(qa, {
      "take 1.mp4": readFileSync(fixture("rgb_3s.mp4")),
      "A001_C002.braw": readFileSync(fixture("notes.pdf")),
      "notes.txt": "wide, then close\n",
      "00001.mts": readFileSync(fixture("rgb_3s.mp4")),
    });
    await osDrop(qa.page, dropped, libraryPane(qa.page));
    await expect(libraryItem(qa.page, "take 1.mp4")).toBeVisible({ timeout: 30_000 });
    expect(await told(qa.page)).toBe(
      `Couldn't import 2 files (A001_C002.braw, notes.txt): Blackmagic RAW (.braw) and .txt files are not supported yet. ${USE}`,
    );
    const rows = await savedRows(qa, id);
    expect(rows.map((r) => [r.filename, r.kind, r.external, r.path])).toEqual([
      ["take 1.mp4", "video", true, dropped[0]],
    ]);
    // The AVCHD clip is a type the app does not know by name: turned away without a word, as before the change
    // (the pull request's stated residual), and not imported.
    expect(await noticeWords(qa.page)).not.toContain("00001.mts");
    expect(rows.map((r) => r.filename)).not.toContain("00001.mts");
  });

  // art-daddy/artdaddy#80: footage is told to use MP4 or another type ArtDaddy takes; a document is not footage.
  test("a text file dropped alone is told what it is and what ArtDaddy takes, and is not told to use an MP4", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [txt] = await writeOnDisk(qa, { "notes.txt": "wide, then close\n" }, "docs");
    await osDrop(qa.page, [txt], libraryPane(qa.page));
    const words = await told(qa.page);
    expect(words).toBe(
      `Couldn't import notes.txt: .txt files are not supported yet. It is a text document, not media. ${TAKES}`,
    );
    expect(words).not.toContain("Use MP4");
    expect(await savedRows(qa, id)).toEqual([]);
    expect(await libraryFolder(qa, id)).toEqual([]);
  });

  test("two types ArtDaddy does not know (.mts and .wmv) dropped with a video: the video comes in, the two are turned away without a word, as before", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const dropped = await writeOnDisk(
      qa,
      { "take 2.mp4": mp4With(5), "00001.mts": mp4With(6), "clip.wmv": mp4With(7) },
      "unknown",
    );
    await osDrop(qa.page, dropped, libraryPane(qa.page));
    await expect(libraryItem(qa.page, "take 2.mp4")).toBeVisible({ timeout: 30_000 });
    await expect(qa.page.getByRole("status", { name: "importing media" })).toHaveCount(0, {
      timeout: 30_000,
    });
    expect((await savedRows(qa, id)).map((r) => [r.filename, r.kind, r.external, r.path])).toEqual([
      ["take 2.mp4", "video", true, dropped[0]],
    ]);
    // A drop names only the types ArtDaddy knows it cannot use (art-daddy/artdaddy#64, unchanged by #80); the agent's
    // import_media names these two (below).
    await expect(notice(qa.page)).toHaveCount(0);
  });

  test("the same raw file dropped on a track, on the chat and on the start screen is named in the same words, and nothing is placed or attached", async ({
    qa,
  }) => {
    // The start screen first: no project is open.
    await openProject(qa, PROJECT);
    const [raw] = await onDisk(qa, { "A001_C002.braw": "notes.pdf" });
    const id = qa.projectId();
    await fileMenu(qa, /^Close Project$/);
    await qa.page.waitForURL((u) => !u.pathname.startsWith("/p/"), { timeout: 20_000 });
    const picker = qa.page.locator('[data-artdaddy-drop="picker"]');
    await expect(picker).toBeVisible({ timeout: 20_000 });
    await osDrop(qa.page, [raw], picker);
    expect(await told(qa.page)).toBe(BRAW);
    await expect(qa.page.getByRole("list", { name: "Footage" })).toHaveCount(0);
    await notice(qa.page).getByRole("button", { name: "Dismiss" }).click();

    // Then a track and the chat of the project.
    await qa.reopen(PROJECT);
    const lane = trackLane(qa.page, "v1");
    await expect(lane).toBeVisible({ timeout: 30_000 });
    await osDrop(qa.page, [raw], lane, { x: 2, y: 10 });
    expect(await told(qa.page)).toBe(BRAW);
    await notice(qa.page).getByRole("button", { name: "Dismiss" }).click();
    await expect(notice(qa.page)).toHaveCount(0);

    await osDrop(qa.page, [raw], qa.page.locator('[data-artdaddy-drop="chat"]'));
    expect(await told(qa.page)).toBe(BRAW);
    await expect(qa.pane.getByRole("button", { name: "remove attachment" })).toHaveCount(0);

    const timeline = await qa.savedTimeline(id);
    expect((timeline?.tracks ?? []).flatMap((t) => t.clips ?? [])).toEqual([]);
    expect(await savedRows(qa, id)).toEqual([]);
    expect(await libraryFolder(qa, id)).toEqual([]);
  });

  test("a camera's raw file typed into the + button's Open dialog is refused at once, in the same words, before a byte is read", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [raw] = await onDisk(qa, { "C001_C003.r3d": "notes.pdf" });
    const readsBefore = reads(qa);
    await importWithPlus(qa, [raw]);
    expect(await told(qa.page)).toBe(R3D);
    expect(reads(qa) - readsBefore, "bytes read of the refused file").toBe(0);
    expect(await savedRows(qa, id)).toEqual([]);
    expect(await libraryFolder(qa, id)).toEqual([]);
    // The same answer from the chat's paperclip, the other Open dialog in a project.
    await notice(qa.page).getByRole("button", { name: "Dismiss" }).click();
    qa.shell.pickFiles([raw]);
    await qa.page.getByTitle("Attach images, video, or audio").click();
    expect(await told(qa.page)).toBe(R3D);
    await expect(qa.pane.getByRole("button", { name: "remove attachment" })).toHaveCount(0);
    expect(reads(qa) - readsBefore, "bytes read of the refused file").toBe(0);
  });

  test("a camera's raw file picked with File > Import Media is refused in the same words", async ({
    qa,
  }) => {
    knownBug(
      "art-daddy/backlog#143: File > Import Media drops a file it cannot import without saying why (it reports 'Linked 0 file(s)')",
      /the words are shown/,
    );
    const id = await openProject(qa, PROJECT);
    const [raw] = await onDisk(qa, { "C001_C003.r3d": "notes.pdf" });
    const readsBefore = reads(qa);
    qa.shell.pickFiles([raw]);
    await fileMenu(qa, /^Import Media…$/);
    await expect(qa.page.getByText(/Linked \d file\(s\)|Couldn't import/).first()).toBeVisible({
      timeout: 20_000,
    });
    // Refused, and before a byte was read, whatever the person is told.
    expect(reads(qa) - readsBefore).toBe(0);
    expect(await savedRows(qa, id)).toEqual([]);
    await expect(qa.page.getByText(R3D), "the words are shown").toBeVisible({ timeout: 2_000 });
  });

  test("a camera's raw file handed to the library's upload is refused in the same words, and nothing is staged", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [raw] = await onDisk(qa, { "A001_C002.braw": "notes.pdf" });
    const before = await projectFiles(qa, id);
    await libraryPane(qa.page).locator('input[type="file"]').setInputFiles(qa.shell.real(raw));
    expect(await told(qa.page)).toBe(BRAW);
    expect(await savedRows(qa, id)).toEqual([]);
    expect(await projectFiles(qa, id)).toEqual(before);
  });

  test("a camera's raw file chosen with the start screen's Add footage is refused in the same words once the project opens", async ({
    qa,
  }) => {
    await openProject(qa, PROJECT);
    const [raw] = await onDisk(qa, { "C001_C003.r3d": "notes.pdf" });
    await fileMenu(qa, /^Close Project$/);
    await qa.page.waitForURL((u) => !u.pathname.startsWith("/p/"), { timeout: 20_000 });
    await qa.page.locator("#picker-prompt").fill("sweep cut my red footage");
    qa.shell.pickFiles([raw]);
    await qa.page.getByRole("button", { name: "Add footage…" }).click();
    // The start screen keeps the chosen file until the project exists: no project store to import into yet.
    await expect(
      qa.page.getByRole("list", { name: "Footage" }).getByText("C001_C003.r3d"),
    ).toBeVisible();
    // Whether the first message goes out without the footage is not this test's question: answer it if it does.
    qa.server.script(plainText("I'll wait for footage I can use."));
    await qa.page.getByRole("button", { name: "Start", exact: true }).click();
    await qa.page.waitForURL(/\/p\//, { timeout: 30_000 });
    expect(await told(qa.page, 20_000)).toBe(R3D);
    expect(await savedRows(qa, qa.projectId())).toEqual([]);
  });

  test("six known types in one drop, one written in capitals: the message stays short and still says what to do", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const names = ["a.braw", "b.R3D", "c.crm", "d.ari", "e.cube", "f.pdf"];
    const paths = await writeOnDisk(qa, Object.fromEntries(names.map((n) => [n, "x"])));
    await osDrop(qa.page, paths, libraryPane(qa.page));
    expect(await told(qa.page)).toBe(
      "Couldn't import 6 files (a.braw, b.R3D, c.crm and 3 more): Blackmagic RAW (.braw), REDCODE RAW (.r3d), " +
        `Canon Cinema RAW Light (.crm), ARRIRAW (.ari) and 2 other file types are not supported yet. ${USE}`,
    );
    expect(await savedRows(qa, id)).toEqual([]);
  });

  test("a camera's raw file dropped with a damaged video: the person is told about both", async ({
    qa,
  }) => {
    knownBug(
      "A drop's refusal of a known unsupported type is replaced by a later import failure in the same drop: one notice at a time, the last one wins",
      /the notice the person is left with names both files/,
    );
    const id = await openProject(qa, PROJECT);
    const [raw, broken] = await onDisk(qa, {
      "A001_C002.braw": "notes.pdf",
      "camera take.mp4": "no_index.mp4",
    });
    const seen: string[] = [];
    const watch = setInterval(() => {
      void noticeWords(qa.page)
        .then((w) => {
          if (w && seen[seen.length - 1] !== w) seen.push(w);
        })
        .catch(() => {});
    }, 50);
    try {
      await osDrop(qa.page, [raw, broken], libraryPane(qa.page));
      await expect(notice(qa.page)).toContainText(/camera take\.mp4/, { timeout: 20_000 });
    } finally {
      clearInterval(watch);
    }
    expect(await savedRows(qa, id)).toEqual([]);
    const last = await noticeWords(qa.page);
    expect(
      last.includes("A001_C002.braw") && last.includes("camera take.mp4"),
      `the notice the person is left with names both files (seen, in order: ${JSON.stringify(seen)})`,
    ).toBe(true);
  });
});

test.describe("files that came in before still come in", () => {
  test.setTimeout(150_000);

  test("through the + button's name box: an MP4 called footage (led by a uuid box), clip.mp4.backup and .mp4 come in as video, with no word of refusal", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const picked = await writeOnDisk(qa, {
      footage: uuidLed(),
      "clip.mp4.backup": mp4With(1),
      ".mp4": mp4With(2),
    });
    await importWithPlus(qa, picked);
    await expect.poll(async () => (await savedRows(qa, id)).length, { timeout: 60_000 }).toBe(3);
    expect(
      (await savedRows(qa, id)).map((r) => [r.filename, r.kind, r.external, r.path]).sort(),
    ).toEqual(
      [
        [".mp4", "video", true, picked[2]],
        ["clip.mp4.backup", "video", true, picked[1]],
        ["footage", "video", true, picked[0]],
      ].sort(),
    );
    await expect(qa.page.getByRole("status", { name: "importing media" })).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(notice(qa.page)).toHaveCount(0);
  });

  test("through a drop: a .mp4 led by a uuid box and a file called .mp4 come in; footage and clip.mp4.backup are turned away without a word, as before", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const dropped = await writeOnDisk(qa, {
      "uuid first.mp4": uuidLed(),
      ".mp4": mp4With(2),
      footage: mp4With(3),
      "clip.mp4.backup": mp4With(4),
    });
    await osDrop(qa.page, dropped, libraryPane(qa.page));
    await expect.poll(async () => (await savedRows(qa, id)).length, { timeout: 60_000 }).toBe(2);
    expect((await savedRows(qa, id)).map((r) => [r.filename, r.kind, r.external]).sort()).toEqual(
      [
        [".mp4", "video", true],
        ["uuid first.mp4", "video", true],
      ].sort(),
    );
    await expect(qa.page.getByRole("status", { name: "importing media" })).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(notice(qa.page)).toHaveCount(0);
  });
});

test.describe("the agent's import_media carries the same words", () => {
  test.setTimeout(150_000);

  test("an AVCHD file, a folder with nothing ArtDaddy takes, and a folder with a video and a camera's raw file", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [mts] = await writeOnDisk(
      qa,
      { "00001.mts": readFileSync(fixture("rgb_3s.mp4")) },
      "avchd",
    );
    await writeOnDisk(
      qa,
      {
        "A001_C002.braw": readFileSync(fixture("notes.pdf")),
        "look.cube": LUT,
        "notes.txt": "wide, then close\n",
      },
      "raw_only",
    );
    await writeOnDisk(
      qa,
      {
        "clip.mp4": readFileSync(fixture("rgb_3s.mp4")),
        "A001_C002.braw": readFileSync(fixture("notes.pdf")),
      },
      "card",
    );
    const folder = (name: string) => qa.shell.virtual(`media/${name}`);
    let results: Round["toolResults"] = [];
    qa.server.script(
      callTools(
        [
          { name: "import_media", arguments: { source: { path: mts } } },
          { name: "import_media", arguments: { source: { path: folder("raw_only") } } },
          { name: "import_media", arguments: { source: { path: folder("card") } } },
        ],
        "Bringing them in.",
      ),
      (round: Round) => {
        results = round.toolResults;
        return plainText("Done.");
      },
    );
    await qa.send("Import my camera files");
    await expect(qa.reply("Done.")).toBeVisible({ timeout: 60_000 });
    await qa.idle();

    expect(results.map((r) => [r.name, r.result.ok])).toEqual([
      ["import_media", false],
      ["import_media", false],
      ["import_media", true],
    ]);
    expect(results[0].result.error).toBe(
      `'00001.mts' can't be imported. .mts files are not supported yet. ${USE} Everything ArtDaddy imports: ${ACCEPTED}.`,
    );
    const folderError = String(results[1].result.error);
    expect(folderError).toMatch(/^no supported media files in directory /);
    // The types are named in the order the folder lists its files, which is the file system's (by name on NTFS, by
    // hash on ext4 and APFS): any order of the three is the same message.
    const named =
      /\(only the files directly inside it are looked at, not its subfolders\)\. (.+), (.+) and (.+) files are not supported yet\. /.exec(
        folderError,
      );
    expect(named?.slice(1).sort()).toEqual([".cube", ".txt", "Blackmagic RAW (.braw)"]);
    expect(folderError).toContain(
      ` files are not supported yet. ${USE} ArtDaddy imports ${ACCEPTED}.`,
    );
    expect(results[2].result).toMatchObject({
      ok: true,
      count: 1,
      imported: [expect.objectContaining({ filename: "clip.mp4", kind: "video" })],
      note: `Not imported from this folder: A001_C002.braw. Blackmagic RAW (.braw) files are not supported yet. ${USE}`,
    });
    // What the project holds: the one video, linked where it lies.
    expect((await savedRows(qa, id)).map((r) => [r.filename, r.kind, r.external])).toEqual([
      ["clip.mp4", "video", true],
    ]);
  });

  // art-daddy/artdaddy#80: the agent reads what the person would; footage is told to use MP4 or another type, never how
  // to make a copy, and a text file is told what it is.
  test("a camera's raw file, a RED file and a text file, each alone, and a folder holding two types it does not know", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [braw, r3d, txt] = await writeOnDisk(
      qa,
      {
        "A001_C002.braw": readFileSync(fixture("notes.pdf")),
        "C001_C003.r3d": readFileSync(fixture("notes.pdf")),
        "notes.txt": "wide, then close\n",
      },
      "singles",
    );
    await writeOnDisk(qa, { "00001.mts": mp4With(8), "clip.wmv": mp4With(9) }, "two_unknown");
    let results: Round["toolResults"] = [];
    qa.server.script(
      callTools(
        [
          { name: "import_media", arguments: { source: { path: braw } } },
          { name: "import_media", arguments: { source: { path: r3d } } },
          { name: "import_media", arguments: { source: { path: txt } } },
          {
            name: "import_media",
            arguments: { source: { path: qa.shell.virtual("media/two_unknown") } },
          },
        ],
        "Bringing them in.",
      ),
      (round: Round) => {
        results = round.toolResults;
        return plainText("Done.");
      },
    );
    await qa.send("Import these");
    await expect(qa.reply("Done.")).toBeVisible({ timeout: 60_000 });
    await qa.idle();

    expect(results.map((r) => [r.name, r.result.ok])).toEqual([
      ["import_media", false],
      ["import_media", false],
      ["import_media", false],
      ["import_media", false],
    ]);
    expect(results[0].result.error).toBe(
      `'A001_C002.braw' can't be imported. Blackmagic RAW (.braw) files are not supported yet. ${USE} Everything ArtDaddy imports: ${ACCEPTED}.`,
    );
    expect(results[1].result.error).toBe(
      `'C001_C003.r3d' can't be imported. REDCODE RAW (.r3d) files are not supported yet. ${USE} Everything ArtDaddy imports: ${ACCEPTED}.`,
    );
    expect(results[2].result.error).toBe(
      `'notes.txt' can't be imported. .txt files are not supported yet. It is a text document, not media. ${TAKES} Everything ArtDaddy imports: ${ACCEPTED}.`,
    );
    const folderError = String(results[3].result.error);
    expect(folderError).toMatch(/^no supported media files in directory /);
    // Named in the order the folder lists its files (the file system's): either order is the same message.
    const named =
      /\(only the files directly inside it are looked at, not its subfolders\)\. (.+) and (.+) files are not supported yet\. /.exec(
        folderError,
      );
    expect(named?.slice(1).sort()).toEqual([".mts", ".wmv"]);
    expect(folderError).toContain(
      ` files are not supported yet. ${USE} ArtDaddy imports ${ACCEPTED}.`,
    );
    for (const r of results)
      expect(String(r.result.error)).not.toMatch(
        /Save an? \w+ copy|camera maker|app or device that made it|then import that copy/,
      );
    expect(await savedRows(qa, id)).toEqual([]);
  });
});
