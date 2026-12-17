// The agent's import_media from a link, judged the way a person would judge it (art-daddy/backlog#238,
// art-daddy/artdaddy#113): a photo, a song, a video and a picture the agent names with a caption and no extension; the
// same files sent as application/octet-stream or with no type at all; a web page the agent calls a song (by mimeType, by
// a .mp3 name, by its link, by kind); subtitles and a song sent as plain text; a redirect, a 404 and a server that is not
// there; a big file, and that file stopped, cut off or empty. Every link is served by a web server on this machine
// (lib/linkServer.ts) with the headers its row needs: nothing reaches the internet, and no model or paid tool is called
// (the model's turns are scripted replies).
//
// Judged on what the agent is told (each call's result, as the app sends it back to the model), on the saved project
// (internals/library.json, the project's library/ folder and its cache), on the screen (the library's tiles, the
// picture shown, the sound's and the video's transport) and on what the link's server saw: whether the app read a body
// to its end or hung up after the headers.
//
// Before #113 (staging at 3e6e37fb, the same spec): the four captioned links, the octet-stream and untyped ones, the
// redirect and the 40 MB video were all refused ("'Harbour at dawn, archive photo' has no file extension..."; the song's
// "(CC BY 4.0)" was even read as a ".0)" file); every web page was read to its end, and three of the four claims filed
// it in the library as a song.
//
//   npm run e2e:ui -- e2e/ui/media-library/linkImport.spec.ts
import { createHash } from "node:crypto";
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

import type { Locator, Page } from "@playwright/test";

import { expect, knownBug, test as base, type AgentRig } from "../agent-and-models/lib/qa";
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callIdsOf, callTools, type Round } from "../agent-and-models/lib/reply";
import { startTimer } from "../../lib/timing";
import { decodePng } from "../../../src/test/png";
import {
  colourName,
  fileMenu,
  fixture,
  libraryPane,
  openProject,
  previewCannotDrawHere,
  savedRows,
  stage,
  type Rgb,
} from "./lib/media";
import { bigMp4, LinkServer } from "./lib/linkServer";

const test = base.extend<{ links: LinkServer }>({
  links: async ({}, use) => {
    const server = await LinkServer.start();
    try {
      await use(server);
    } finally {
      await server.stop();
    }
  },
});

const PROJECT = "sweep_qa_link_import";
const MB = 1 << 20;

type Result = Record<string, unknown>;

const bytesOf = (name: string): Buffer => readFileSync(fixture(name));
const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
/** The id the app gives a file: media_ and the first 12 hex digits of its SHA-256. */
const idOf = (b: Buffer): string => `media_${sha256(b).slice(0, 12)}`;

/** The four files a link points at in the field: a photo, a song, a video and a picture. */
const FILES = [
  { file: "photo.jpg", type: "image/jpeg", ext: ".jpg", kind: "image" },
  { file: "tone_3s.mp3", type: "audio/mpeg", ext: ".mp3", kind: "audio" },
  { file: "rgb_3s.mp4", type: "video/mp4", ext: ".mp4", kind: "video" },
  { file: "orange.png", type: "image/png", ext: ".png", kind: "image" },
] as const;

/** Where each lives on its server, and the caption the agent gives it: no extension, as agents named them in the
 *  field (a photo's caption, a song's title and credit). */
const LINKED = [
  { at: "/archive/photos/harbour_dawn_0042.jpg", name: "Harbour at dawn, archive photo" },
  { at: "/free/morning-run.mp3", name: "Morning Run, A. Composer (CC BY 4.0)" },
  { at: "/clips/flyover_0042.mp4", name: "Drone flyover of the bay" },
  { at: "/brand/logo-white.png", name: "Logo on white" },
];

/** The agent imports with one import_media call per argument set, all in one round; returns each call's result, in
 *  the order of the calls. */
async function agentImports(
  qa: AgentRig,
  calls: Array<Record<string, unknown>>,
  prompt = "Bring these in",
): Promise<Result[]> {
  let results: Round["toolResults"] = [];
  const asked = callTools(
    calls.map((args) => ({ name: "import_media", arguments: args })),
    "Bringing them in.",
  );
  qa.server.script(asked, (round: Round) => {
    results = round.toolResults;
    return plainText("Done.");
  });
  await qa.send(prompt);
  await expect(qa.reply("Done.")).toBeVisible({ timeout: 90_000 });
  await qa.idle();
  return callIdsOf(asked).map((id) => {
    const r = results.find((x) => x.call_id === id);
    expect(r?.name, `the result of ${id}`).toBe("import_media");
    return r!.result;
  });
}

/** Every file in the project's own library/ folder and in its cache, relative to the project, with its size. A refused
 *  or abandoned import must leave none of these behind (a staged download, a partial file, a copy in the library). */
async function leftovers(qa: AgentRig, id: string): Promise<string[]> {
  const root = qa.shell.projectDir(id);
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else
        out.push(`${path.relative(root, full).replace(/\\/g, "/")} ${(await fsp.stat(full)).size}`);
    }
  };
  await walk(path.join(root, "library"));
  await walk(path.join(root, "internals", "cache"));
  return out.sort();
}

/** The file a library row names, read from the project. */
const savedBytes = (qa: AgentRig, id: string, rel: string): Buffer =>
  readFileSync(path.join(qa.shell.projectDir(id), rel));

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What the library shows for a file copied in under `filename`: that name, or `media_<id>.<ext>` while
 *  art-daddy/backlog#145 (every copy is shown by its id, not its name) is open. Its own test is in import.spec.ts. */
const shownAs = (filename: string, mediaId: string, ext: string): RegExp =>
  new RegExp(`^(?:${escapeRe(filename)}|${mediaId}${escapeRe(ext)})$`);

/** A library tile, by what it shows. */
const tile = (page: Page, shown: RegExp): Locator => libraryPane(page).getByText(shown);

/** The mean colour of the middle fifth of a picture. */
function middleOf(pic: { w: number; h: number; rgb: Uint8Array }): Rgb {
  const sum: Rgb = [0, 0, 0];
  let n = 0;
  for (let y = Math.floor(pic.h * 0.4); y < Math.ceil(pic.h * 0.6); y++)
    for (let x = Math.floor(pic.w * 0.4); x < Math.ceil(pic.w * 0.6); x++) {
      const i = (y * pic.w + x) * 3;
      sum[0] += pic.rgb[i];
      sum[1] += pic.rgb[i + 1];
      sum[2] += pic.rgb[i + 2];
      n += 1;
    }
  return sum.map((v) => Math.round(v / Math.max(1, n))) as Rgb;
}

/** A sign-in page, as a link that wants a person to log in answers. Long enough that what was sent is told from what
 *  was not. */
const PAGE =
  "<!doctype html><html><head><title>Sign in</title></head><body><form><p>Sign in to continue.</p></form>" +
  "<!-- ".padEnd(256 * 1024, "-") +
  " --></body></html>";

/** The page's first KiB goes with the headers; the rest waits until the app hangs up, or for 3 s. An app that decides
 *  from the headers hangs up at once; one that reads the body gets the rest and reads it to the end. */
const UNREAD = { holdAfter: 1024, holdMs: 3_000 };

test.describe("import_media from a link", () => {
  test.setTimeout(150_000);

  // Row 1. Before #113 every one of the four was refused, and in the field the agent then sent each again with an
  // extension added.
  test("a photo, a song, a video and a picture the agent names without an extension come in as what they are, and each opens", async ({
    qa,
    links,
    browserName,
  }) => {
    const id = await openProject(qa, PROJECT);
    const calls = FILES.map((f, i) => ({
      source: { url: links.set(LINKED[i].at, { type: f.type, body: bytesOf(f.file) }) },
      name: LINKED[i].name,
    }));
    const wait = startTimer(
      `import_media: four links named without an extension to their library tiles [${test.info().project.name}]`,
    );
    const results = await agentImports(
      qa,
      calls,
      "Use the harbour photo, the song, the flyover and our logo",
    );
    const named = FILES.map((f, i) => `${LINKED[i].name}${f.ext}`);
    expect(results.map((r) => [r.ok, r.kind, r.filename, r.error])).toEqual(
      FILES.map((f, i) => [true, f.kind, named[i], undefined]),
    );
    const shown = FILES.map((f, i) => shownAs(named[i], idOf(bytesOf(f.file)), f.ext));
    for (const s of shown) await expect(tile(qa.page, s)).toBeVisible({ timeout: 30_000 });
    wait.stop();

    // Filed by what each is: its own bytes, under its id, with the extension of its kind.
    const rows = await savedRows(qa, id);
    expect(rows.map((r) => [r.filename, r.kind, r.path, r.external ?? false]).sort()).toEqual(
      FILES.map((f, i) => [
        named[i],
        f.kind,
        `library/${idOf(bytesOf(f.file))}${f.ext}`,
        false,
      ]).sort(),
    );
    for (const f of FILES) {
      const row = rows.find((r) => r.id === idOf(bytesOf(f.file)))!;
      expect(sha256(savedBytes(qa, id, row.path)), `${f.file} saved whole`).toBe(
        sha256(bytesOf(f.file)),
      );
    }
    // Every link was read once, to its end.
    for (const l of LINKED)
      expect(links.served(l.at).map((s) => [s.status, s.complete])).toEqual([[200, true]]);

    // A look at each: the pictures as pictures (their own sizes), the sound and the video with their own length.
    for (const [s, width] of [
      [shown[0], 96],
      [shown[3], 64],
    ] as const) {
      await tile(qa.page, s).click();
      await expect(qa.page.getByRole("tab", { name: s })).toHaveAttribute("aria-selected", "true");
      const picture = stage(qa.page).locator("img").first();
      await expect(picture).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(() => picture.evaluate((img) => (img as HTMLImageElement).naturalWidth))
        .toBe(width);
    }
    if (!previewCannotDrawHere(browserName)) {
      // The song and the video play: each shows its own length, and the time moves once Play is pressed.
      for (const s of [shown[1], shown[2]]) {
        await tile(qa.page, s).click();
        await expect(qa.page.getByRole("tab", { name: s })).toHaveAttribute(
          "aria-selected",
          "true",
        );
        const time = stage(qa.page).getByText(/^\d:\d\d \/ 0:03$/);
        await expect(time).toHaveText("0:00 / 0:03", { timeout: 20_000 });
        if (s === shown[2]) {
          // The video's own picture: 160x90, and red for its first second.
          const video = stage(qa.page).locator("video");
          await expect
            .poll(() => video.evaluate((v) => (v as HTMLVideoElement).videoWidth))
            .toBe(160);
          await expect
            .poll(async () => colourName(middleOf(decodePng(await video.screenshot()))))
            .toBe("red");
        }
        await stage(qa.page).getByRole("button", { name: "play" }).click();
        await expect(time).not.toHaveText("0:00 / 0:03", { timeout: 10_000 });
        await stage(qa.page).getByRole("button", { name: "pause" }).click();
      }
    }
  });

  // Row 2: a server that does not say what it sent, or says only "bytes", leaves the link's own extension to decide.
  test("the same files sent as application/octet-stream come in by the link's own extension; a link with none, nameless and untyped, is refused in words", async ({
    qa,
    links,
  }) => {
    const id = await openProject(qa, PROJECT);
    const calls = FILES.map((f, i) => ({
      source: {
        url: links.set(LINKED[i].at, { type: "application/octet-stream", body: bytesOf(f.file) }),
      },
      name: LINKED[i].name,
    }));
    // Nothing says what this one is: no extension in the link or the name, no type from the server or the caller.
    calls.push({
      source: {
        url: links.set("/api/objects/1001/images/main", {
          type: "application/octet-stream",
          body: bytesOf("photo.jpg"),
        }),
      },
      name: "Bronze lamp, front view",
    });
    const results = await agentImports(qa, calls);
    expect(results.slice(0, 4).map((r) => [r.ok, r.kind, r.filename])).toEqual(
      FILES.map((f, i) => [true, f.kind, `${LINKED[i].name}${f.ext}`]),
    );
    expect(results[4].ok).toBe(false);
    expect(String(results[4].error)).toMatch(
      /^'Bronze lamp, front view' has no file extension, so its type can't be told\. Give it one \(for example clip\.mp4\) or set source\.mimeType\./,
    );
    expect((await savedRows(qa, id)).map((r) => [r.filename, r.kind]).sort()).toEqual(
      FILES.map((f, i) => [`${LINKED[i].name}${f.ext}`, f.kind]).sort(),
    );
  });

  test("the same files sent with no Content-Type at all come in by the link's own extension", async ({
    qa,
    links,
  }) => {
    const id = await openProject(qa, PROJECT);
    const calls = FILES.map((f, i) => ({
      source: { url: links.set(LINKED[i].at, { type: null, body: bytesOf(f.file) }) },
      name: LINKED[i].name,
    }));
    const results = await agentImports(qa, calls);
    expect(results.map((r) => [r.ok, r.kind, r.filename])).toEqual(
      FILES.map((f, i) => [true, f.kind, `${LINKED[i].name}${f.ext}`]),
    );
    const rows = await savedRows(qa, id);
    for (const f of FILES) {
      const row = rows.find((r) => r.id === idOf(bytesOf(f.file)));
      expect(row?.path, f.file).toBe(`library/${idOf(bytesOf(f.file))}${f.ext}`);
      expect(sha256(savedBytes(qa, id, row!.path))).toBe(sha256(bytesOf(f.file)));
    }
  });

  // Row 3. Before #113 every page was read to its end; the audio/mpeg claim, the .mp3 name and the .mp3 link filed it in
  // the library as a song, and the audio/mp3 claim left the page it read in the project's cache. A `kind` is not a
  // parameter the agent has: the tool's door refuses it before anything runs, so the link is never asked for.
  test("a web page the agent calls a song, by mimeType, by a .mp3 name or by its link, is refused unread and leaves nothing; a kind is refused before any download", async ({
    qa,
    links,
  }) => {
    const id = await openProject(qa, PROJECT);
    const before = await leftovers(qa, id);
    const page = { type: "text/html; charset=utf-8", body: PAGE, ...UNREAD };
    const claims = [
      { source: { url: links.set("/track", page), mimeType: "audio/mp3" }, name: "Track" },
      { source: { url: links.set("/listen", page), mimeType: "audio/mpeg" }, name: "Sunrise" },
      { source: { url: links.set("/get/sunrise", page) }, name: "Sunrise.mp3" },
      { source: { url: links.set("/song.mp3", page) } },
      { source: { url: links.set("/theme.mp3", page) }, kind: "audio", name: "Theme" },
    ];
    const wait = startTimer(
      `import_media: four web pages refused, to the model's next turn [${test.info().project.name}]`,
    );
    const results = await agentImports(qa, claims, "Add the song from those links");
    wait.stop();
    for (const [i, r] of results.slice(0, 4).entries()) {
      const said = JSON.stringify(claims[i]);
      expect.soft(r.ok, said).toBe(false);
      expect
        .soft(String(r.error), said)
        .toBe(
          "that link sent text/html, not a picture, video, sound or subtitle file, so there is nothing to import. " +
            "Use the file's own link; for a video page (YouTube and similar) use download_video.",
        );
    }
    // Decided from the headers: the app hung up after the first KiB and never asked for the rest.
    for (const at of ["/track", "/listen", "/get/sunrise", "/song.mp3"])
      expect
        .soft(
          links.served(at).map((s) => ({ hungUp: s.hungUp, complete: s.complete, sent: s.sent })),
          `${at} was not read`,
        )
        .toEqual([{ hungUp: true, complete: false, sent: 1024 }]);
    expect
      .soft([results[4].ok, results[4].error])
      .toEqual([false, "import_media: unknown param(s) kind. Allowed: source, name, folder."]);
    expect.soft(links.served("/theme.mp3"), "a kind claim never reached the link").toEqual([]);
    expect.soft(await savedRows(qa, id), "nothing in the library").toEqual([]);
    expect.soft(await leftovers(qa, id), "nothing on disk").toEqual(before);
    await expect(libraryPane(qa.page).getByText("No files yet.")).toBeVisible();
  });

  // Row 4, and row 5 (the review's one "later" note on #113): plain text is what many servers call a subtitle file, so
  // a subtitle may come that way. A song sent as plain text is refused in words, unread; before #113 the one whose link
  // ended in .mp3 came in as a song.
  test("subtitles sent as text/plain come in as subtitles; a song sent as text/plain is refused in words, unread", async ({
    qa,
    links,
  }) => {
    const id = await openProject(qa, PROJECT);
    const before = await leftovers(qa, id);
    const srt = "1\r\n00:00:00,000 --> 00:00:01,500\r\nWelcome to the harbour.\r\n\r\n";
    const vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nWelcome to the harbour.\n\n";
    const plain = "text/plain; charset=utf-8";
    const results = await agentImports(qa, [
      { source: { url: links.set("/subs/talk.srt", { type: plain, body: srt }) } },
      { source: { url: links.set("/subs/talk.vtt", { type: plain, body: vtt }) } },
      {
        source: {
          url: links.set("/music/song.mp3", {
            type: plain,
            body: bytesOf("tone_3s.mp3"),
            ...UNREAD,
          }),
        },
      },
      {
        source: {
          url: links.set("/music/theme.mp3", {
            type: "text/plain",
            body: bytesOf("tone_3s.mp3"),
            ...UNREAD,
          }),
        },
        name: "Theme song",
      },
    ]);
    expect(results.slice(0, 2).map((r) => [r.ok, r.kind, r.filename])).toEqual([
      [true, "subtitle", "talk.srt"],
      [true, "subtitle", "talk.vtt"],
    ]);
    const rows = await savedRows(qa, id);
    expect(rows.map((r) => [r.filename, r.kind]).sort()).toEqual([
      ["talk.srt", "subtitle"],
      ["talk.vtt", "subtitle"],
    ]);
    for (const [name, text] of [
      ["talk.srt", srt],
      ["talk.vtt", vtt],
    ]) {
      const row = rows.find((r) => r.filename === name)!;
      expect(savedBytes(qa, id, row.path).toString("utf8")).toBe(text);
    }
    for (const r of results.slice(2))
      expect([r.ok, r.error]).toEqual([
        false,
        "that link sent text/plain, not a picture, video, sound or subtitle file, so there is nothing to import. " +
          "Use the file's own link; for a video page (YouTube and similar) use download_video.",
      ]);
    for (const at of ["/music/song.mp3", "/music/theme.mp3"])
      expect(
        links.served(at).map((s) => [s.hungUp, s.sent]),
        at,
      ).toEqual([[true, 1024]]);
    // Only the two subtitle files are new in the project.
    const now = await leftovers(qa, id);
    expect(
      now
        .filter((f) => !before.includes(f))
        .map((f) => f.split(" ")[0])
        .sort(),
    ).toEqual(rows.map((r) => r.path).sort());
  });

  // The class #113 fixes, on its subtitle member: a link the agent names with a caption, whose server says text/plain
  // (what subtitles are), is turned away as "not a ... subtitle file". Before #113 it was refused too, as a name with no
  // extension.
  test("a subtitle link sent as text/plain comes in when the agent names it without an extension", async ({
    qa,
    links,
  }) => {
    knownBug(
      "A subtitle link sent as text/plain is refused when the agent names it without an extension",
      /the subtitles come in/,
    );
    const id = await openProject(qa, PROJECT);
    const srt = "1\r\n00:00:00,000 --> 00:00:01,500\r\nWelcome to the harbour.\r\n\r\n";
    const [r] = await agentImports(qa, [
      {
        source: {
          url: links.set("/subs/interview-en.srt", {
            type: "text/plain; charset=utf-8",
            body: srt,
          }),
        },
        name: "Interview, English subtitles",
      },
    ]);
    test.info().annotations.push({ type: "result", description: JSON.stringify(r) });
    expect([r.ok, r.kind, r.filename], "the subtitles come in").toEqual([
      true,
      "subtitle",
      "Interview, English subtitles.srt",
    ]);
    expect((await savedRows(qa, id)).map((x) => x.kind)).toEqual(["subtitle"]);
  });

  // Row 6.
  test("a link that redirects to a photo brings the photo in; a 404 and a server that is not there are refused in words", async ({
    qa,
    links,
  }) => {
    const id = await openProject(qa, PROJECT);
    links.set("/archive/photos/harbour_dawn_0042.jpg", {
      type: "image/jpeg",
      body: bytesOf("photo.jpg"),
    });
    // A port nothing listens on: a server that is down.
    const gone = await LinkServer.start();
    const deadLink = gone.url("/photos/boat.jpg");
    await gone.stop();
    const results = await agentImports(qa, [
      {
        source: {
          url: links.set("/go/harbour", { location: "/archive/photos/harbour_dawn_0042.jpg" }),
        },
        name: "Harbour photo",
      },
      { source: { url: links.url("/archive/photos/missing_0043.jpg") }, name: "Harbour at dusk" },
      { source: { url: deadLink }, name: "Boat" },
    ]);
    expect([results[0].ok, results[0].kind, results[0].filename]).toEqual([
      true,
      "image",
      "Harbour photo.jpg",
    ]);
    expect(links.served("/go/harbour").map((s) => s.status)).toEqual([302]);
    expect([results[1].ok, results[1].error]).toEqual([false, "download failed: HTTP 404"]);
    expect(results[2].ok).toBe(false);
    expect(String(results[2].error)).toMatch(
      /^couldn't download that link \(.+\): the address may be wrong/,
    );
    expect((await savedRows(qa, id)).map((r) => [r.filename, r.kind, r.path])).toEqual([
      ["Harbour photo.jpg", "image", `library/${idOf(bytesOf("photo.jpg"))}.jpg`],
    ]);
  });

  // The class #113 fixes, behind a redirect: a download link with no extension that sends the person on to the file
  // (a storage host's own address, ending in .jpg), whose host says only application/octet-stream. The extension the
  // file has is the redirect's, and the app reads the first link's. Before #113 it was refused too.
  test("a link that redirects to a photo its host sends as application/octet-stream comes in when the agent names it without an extension", async ({
    qa,
    links,
  }) => {
    knownBug(
      "A link that redirects to a file its host sends as application/octet-stream is refused when the agent names it without an extension",
      /the photo comes in/,
    );
    const id = await openProject(qa, PROJECT);
    links.set("/cdn/files/harbour_dawn_0042.jpg", {
      type: "application/octet-stream",
      body: bytesOf("photo.jpg"),
    });
    const [r] = await agentImports(qa, [
      {
        source: { url: links.set("/download/7", { location: "/cdn/files/harbour_dawn_0042.jpg" }) },
        name: "Harbour photo, original",
      },
    ]);
    test.info().annotations.push({ type: "result", description: JSON.stringify(r) });
    expect([r.ok, r.kind, r.filename], "the photo comes in").toEqual([
      true,
      "image",
      "Harbour photo, original.jpg",
    ]);
    expect((await savedRows(qa, id)).map((x) => x.kind)).toEqual(["image"]);
  });

  // Row 7.
  test("a 40 MB video from a link comes in whole", async ({ qa, links }) => {
    const id = await openProject(qa, PROJECT);
    const clip = bytesOf("rgb_3s.mp4");
    const pieces = bigMp4(clip, 40 * MB);
    const whole = createHash("sha256");
    for (const p of pieces()) whole.update(p);
    const sum = whole.digest("hex");
    const mediaId = `media_${sum.slice(0, 12)}`;
    const url = links.set("/big/flyover-full.mp4", { type: "video/mp4", pieces, length: 40 * MB });
    const wait = startTimer(
      `import_media: a 40 MB link to its library tile [${test.info().project.name}]`,
    );
    const [r] = await agentImports(qa, [{ source: { url }, name: "Drone flyover, full length" }]);
    expect([r.ok, r.kind, r.filename]).toEqual([true, "video", "Drone flyover, full length.mp4"]);
    await expect(
      tile(qa.page, shownAs("Drone flyover, full length.mp4", mediaId, ".mp4")),
    ).toBeVisible({ timeout: 30_000 });
    wait.stop();
    const [row] = await savedRows(qa, id);
    expect([row.id, row.size_bytes, row.path]).toEqual([
      mediaId,
      40 * MB,
      `library/${mediaId}.mp4`,
    ]);
    expect(sha256(savedBytes(qa, id, row.path))).toBe(sum);
    // The 40 MB are in the project once: in its library, with nothing of the download left in its cache.
    expect((await leftovers(qa, id)).filter((f) => f.endsWith(` ${40 * MB}`))).toEqual([
      `library/${mediaId}.mp4 ${40 * MB}`,
    ]);
  });

  // Before #113 the same Stop left the whole 40 MB in the project's cache: the name had no extension, so the finished
  // download was refused, and the refusal kept what it had downloaded.
  test("Stop pressed while a 40 MB video downloads leaves nothing of it behind", async ({
    qa,
    links,
  }) => {
    const id = await openProject(qa, PROJECT);
    const at = "/big/flyover-stop.mp4";
    const url = links.set(at, {
      type: "video/mp4",
      pieces: bigMp4(bytesOf("rgb_3s.mp4"), 40 * MB),
      length: 40 * MB,
      holdAfter: 8 * MB,
    });
    qa.server.script(
      callTools(
        [{ name: "import_media", arguments: { source: { url }, name: "Flyover" } }],
        "Bringing it in.",
      ),
    );
    await qa.send("Bring in the flyover");
    // 8 MB are on their way into the project when the person presses Stop.
    await expect.poll(() => links.served(at)[0]?.sent ?? 0, { timeout: 60_000 }).toBe(8 * MB);
    await qa.stopButton.click();
    await qa.idle();
    // Whether the app stops the download itself, and what sits in the project meanwhile, are noted for the record
    // (the test after this one holds the app to the first); then the rest is let go, as a server would.
    const stopped = await expect
      .poll(() => links.served(at)[0].hungUp, { timeout: 5_000 })
      .toBe(true)
      .then(() => true)
      .catch(() => false);
    test.info().annotations.push(
      {
        type: "download after Stop",
        description: stopped ? "the app hung up the download" : "the download went on",
      },
      { type: "in the project 5 s after Stop", description: (await leftovers(qa, id)).join("; ") },
    );
    links.release(at);
    await expect.poll(() => links.served(at)[0].over, { timeout: 60_000 }).toBe(true);
    test.info().annotations.push({
      type: "the link's server",
      description: JSON.stringify(links.served(at)),
    });
    await expect
      .poll(async () => [await savedRows(qa, id), await leftovers(qa, id)], {
        timeout: 30_000,
        message: "nothing of the download is left behind",
      })
      .toEqual([[], []]);
  });

  // Not #113's: the download takes no Stop, before #113 too. What the person stopped keeps coming in until its end.
  test("Stop pressed while a 40 MB video downloads stops the download", async ({ qa, links }) => {
    knownBug(
      "Stop does not stop a link download: it runs to its end before it is thrown away",
      /the app hangs up the download/,
    );
    await openProject(qa, PROJECT);
    const at = "/big/flyover-stop.mp4";
    const url = links.set(at, {
      type: "video/mp4",
      pieces: bigMp4(bytesOf("rgb_3s.mp4"), 40 * MB),
      length: 40 * MB,
      holdAfter: 8 * MB,
    });
    qa.server.script(
      callTools(
        [{ name: "import_media", arguments: { source: { url }, name: "Flyover" } }],
        "Bringing it in.",
      ),
    );
    await qa.send("Bring in the flyover");
    await expect.poll(() => links.served(at)[0]?.sent ?? 0, { timeout: 60_000 }).toBe(8 * MB);
    await qa.stopButton.click();
    await qa.idle();
    try {
      await expect
        .poll(() => links.served(at)[0].hungUp, {
          timeout: 10_000,
          message: "the app hangs up the download",
        })
        .toBe(true);
    } finally {
      links.release(at);
      await expect.poll(() => links.served(at)[0].over, { timeout: 60_000 }).toBe(true);
    }
  });

  // Not #113's, the same before it: what a cut-off download wrote stays in the project's cache until the project closes.
  test("a download the server cuts off midway is refused in words and leaves nothing behind", async ({
    qa,
    links,
  }) => {
    knownBug(
      "A link download cut off midway leaves its partial file in the project until the project is closed",
      /nothing is left behind/,
    );
    const id = await openProject(qa, PROJECT);
    const at = "/big/flyover-cut.mp4";
    const url = links.set(at, {
      type: "video/mp4",
      pieces: bigMp4(bytesOf("rgb_3s.mp4"), 40 * MB),
      length: 40 * MB,
      holdAfter: 8 * MB,
    });
    const importing = agentImports(qa, [{ source: { url }, name: "Flyover" }]);
    // The network dies once part of the file is in the project, as it does a few MB into a real download.
    await expect
      .poll(async () => (await leftovers(qa, id)).length, { timeout: 60_000 })
      .toBeGreaterThan(0);
    links.cut(at);
    const [r] = await importing;
    test.info().annotations.push({ type: "result", description: JSON.stringify(r) });
    expect(links.served(at).map((s) => [s.cut, s.sent])).toEqual([[true, 8 * MB]]);
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/^import failed: /);
    expect(await savedRows(qa, id)).toEqual([]);
    expect.soft(await leftovers(qa, id), "nothing is left behind").toEqual([]);
    // What is left goes when the project closes (the close-time sweep of its cache).
    await fileMenu(qa, /^Close Project$/);
    await qa.page.waitForURL((u) => !u.pathname.startsWith("/p/"), { timeout: 20_000 });
    await expect
      .poll(() => leftovers(qa, id), {
        timeout: 20_000,
        message: "closing the project clears the partial download",
      })
      .toEqual([]);
  });

  // Not #113's, the same before it: an empty answer is told "the file is over the 5 GB limit".
  test("a media link that answers with an empty file is refused in words that say so", async ({
    qa,
    links,
  }) => {
    knownBug(
      "A link that answers with an empty file is refused as over the 5 GB limit",
      /the words say the file is empty/,
    );
    const id = await openProject(qa, PROJECT);
    const [r] = await agentImports(qa, [
      {
        source: { url: links.set("/clips/empty.mp4", { type: "video/mp4", body: "" }) },
        name: "Empty clip",
      },
    ]);
    test.info().annotations.push({ type: "result", description: JSON.stringify(r) });
    expect(r.ok).toBe(false);
    expect(await savedRows(qa, id)).toEqual([]);
    expect(await leftovers(qa, id)).toEqual([]);
    expect(String(r.error), "the words say the file is empty").toMatch(/empty|no bytes|nothing/i);
  });
});
