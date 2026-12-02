// The plain studio stand-ins keep one library for the run, and what the studio's own generation tools make is in it
// from the moment it is made, as the app catalogs generated media when the generation starts (tools/import.ts
// registerPendingClip; tools/genJobs.e2e.ts checks the row). The library used to know only its fixed items, so a
// look-up of a generated voiceover or image by its id answered "unknown clip id" while the app finds it: in the grid
// of 29 Nov that one refused call failed lang_ru_voiceover_words in 7 of 7 runs, and generate_image_and_place twice.
// An id that nothing made is still unknown, so a look-up never succeeds for media that does not exist.
//
// The same held for every other way media enters the app's library, on every surface that answers library_op: the
// project's own media, an import, a download, a crop, a page's picture, an ffmpeg output, a delivered export, and a
// generation on a case with its own footage. The second half walks each way on each surface (WAYS), ties the walk to
// the app's own code that files media (DOORS) and to the catalog, and replays the grid's look-ups in real cases.
import { promises as fsp, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toolsForSurface } from "../contract";
import type { Timeline } from "../timeline/model";
import { ClientToolRegistry } from "../tools/registry";
import type { Footage } from "./footage";
import { STUDIO_EXPORT_FILE } from "./jobWake";
import { Budget } from "./pricing";
import { driveScripted, type ReferenceCalls, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS, DISABLED_SCENARIOS } from "./scenarios";
import { timeline, vclip, vtrack } from "./scenarios/helpers";
import {
  emptyStudioState,
  registerStudioStubs,
  STUDIO_CROP_REF,
  STUDIO_FFMPEG_REF,
  STUDIO_IMAGE_REF,
  STUDIO_MUSIC_REF,
  STUDIO_REPLAY_REF,
  STUDIO_REPLAY_URL,
  STUDIO_SCREENSHOT_REF,
  STUDIO_URL,
  STUDIO_VIDEO_REF,
  STUDIO_VOICEOVER_REF,
} from "./studio";
import { gradingBaseline } from "./turns";
import type { Scenario, ToolCall } from "./types";

type Reply = Record<string, unknown> & { ok?: boolean; error?: string };

/** The studio stand-ins on their own, as a plain studio case gets them. */
function studio() {
  const registry = new ClientToolRegistry();
  registerStudioStubs(registry, emptyStudioState());
  return async (name: string, args: Record<string, unknown> = {}) =>
    (await registry.run(name, args)) as Reply;
}
const idsOf = (list: Reply) => ((list.clips ?? []) as { id: string }[]).map((c) => c.id);

const WORK = path.resolve("reports", "eval", `studio-library-${process.pid}`);
let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the studio library test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "a stand-in reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

describe("what the studio generates is in its library from the moment it is made", () => {
  it.each([
    ["generate_voiceover", { text: "Welcome" }, STUDIO_VOICEOVER_REF, "audio"],
    ["generate_music", { prompt: "calm bed" }, STUDIO_MUSIC_REF, "audio"],
    ["generate_video", { prompt: "clouds" }, STUDIO_VIDEO_REF, "video"],
    ["generate_image", { prompt: "a sunrise" }, STUDIO_IMAGE_REF, "image"],
  ] as const)(
    "%s: found by its id, listed, and in the project's state",
    async (tool, args, ref, kind) => {
      const run = studio();
      await run(tool, args);
      const got = await run("library_op", { action: "get", id: ref });
      expect(got.ok).toBe(true);
      expect(got.clip).toMatchObject({ id: ref, kind });
      expect(idsOf(await run("library_op", { action: "list" }))).toContain(ref);
      const state = await run("get_project_state");
      expect((state.library as { media_ref: string }[]).map((r) => r.media_ref)).toContain(ref);
    },
  );

  it("finds every image one call made, by the path its reply gave too", async () => {
    const run = studio();
    const made = await run("generate_image", { prompt: "two takes", count: 2 });
    const assets = made.assets as { media_ref: string; path: string }[];
    expect(assets).toHaveLength(2);
    for (const a of assets) {
      expect((await run("library_op", { action: "get", id: a.media_ref })).ok, a.media_ref).toBe(
        true,
      );
      expect(await run("library_op", { action: "resolve", id: a.path })).toMatchObject({
        ok: true,
        path: a.path,
      });
    }
  });

  it("still refuses an id that nothing made: before any generation, and of another kind", async () => {
    const run = studio();
    expect(await run("library_op", { action: "get", id: STUDIO_VOICEOVER_REF })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/unknown clip id/),
    });
    await run("generate_voiceover", { text: "Welcome" });
    for (const id of [STUDIO_VIDEO_REF, `${STUDIO_VOICEOVER_REF}_2`, "media_gen_voiceover_2"])
      expect(await run("library_op", { action: "get", id }), id).toMatchObject({
        ok: false,
        error: expect.stringMatching(/unknown clip id/),
      });
  });

  it("keeps a deleted generation deleted, and lists a generation once however often it is made", async () => {
    const run = studio();
    await run("generate_voiceover", { text: "One" });
    await run("generate_voiceover", { text: "Two" });
    const listed = idsOf(await run("library_op", { action: "list" }));
    expect(listed.filter((id) => id === STUDIO_VOICEOVER_REF)).toHaveLength(1);
    expect((await run("library_op", { action: "delete", id: STUDIO_VOICEOVER_REF })).ok).toBe(true);
    expect(idsOf(await run("library_op", { action: "list" }))).not.toContain(STUDIO_VOICEOVER_REF);
    expect((await run("library_op", { action: "get", id: STUDIO_VOICEOVER_REF })).ok).toBe(false);
  });
});

// As the grid's runs did: look the generated media up by its id in the turn that made it, then go on as the correct run.
describe("a case's correct run, with the generated media looked up by its id, still passes", () => {
  const withLookUp = (steps: readonly ReferenceStep[], tool: string, ref: string) => {
    const at = steps.findIndex(
      (s) => "calls" in s && Array.isArray(s.calls) && s.calls.some(([name]) => name === tool),
    );
    expect(at, `the correct run calls ${tool}`).toBeGreaterThanOrEqual(0);
    // Before the reply that ends that turn, so a step that reads the generation's own reply still gets it.
    const end = steps.findIndex((s, i) => i > at && "text" in s);
    const out = [...steps];
    out.splice(end, 0, { calls: [["library_op", { action: "get", id: ref }]] });
    return out;
  };

  it.each([
    ["lang_ru_voiceover_words", "generate_voiceover", STUDIO_VOICEOVER_REF],
    ["generate_image_and_place", "generate_image", STUDIO_IMAGE_REF],
  ])("%s", async (id, tool, ref) => {
    const s = ALL_SCENARIOS.find((x) => x.id === id)!;
    expect(s.jobs, "a plain studio case").toBeUndefined();
    const { result } = await driveScripted(s, withLookUp(s.reference ?? [], tool, ref), {
      workDir: WORK,
      budget: new Budget(5),
    });
    const lookUp = result.trace.toolCalls.find((c) => c.name === "library_op");
    expect(lookUp?.error).toBeUndefined();
    expect(lookUp?.ok).toBe(true);
    expect([...result.tier0.violations, ...result.tier1.violations]).toEqual([]);
    expect(result.passed).toBe(true);
  });
});

// -- every way media enters the app's library, on every surface that answers library_op ------------------------------

type Surface = "studio" | "footage" | "jobs" | "look";
const STUDIO_FAMILY: readonly Surface[] = ["studio", "footage", "jobs"];

/** A file the case's project plays that no surface's own library holds (as b.mp4, talk.mp4 and narration.wav were). */
const HELD = "held.mp4";
/** An id nothing makes, and a file name nothing has. */
const NEVER = "media_never_made";
const NEVER_FILE = "never_made.mp4";

/** The case's own footage on the footage surface: a clip in its library, and one on disk until it is imported. */
const OWN_FOOTAGE: Footage = {
  clips: [
    { media_ref: "media_shore", filename: "shore.mp4", kind: "video", duration_s: 8 },
    {
      media_ref: "media_pier",
      filename: "pier.mp4",
      kind: "video",
      duration_s: 6,
      path: "D:/Footage/pier.mp4",
      inLibrary: false,
    },
  ],
};

/** A case on `surface` whose project plays HELD, wired by the harness as every case of that surface is. */
function caseOn(surface: Surface, extra: Partial<Scenario> = {}): Scenario {
  return {
    id: `library_on_${surface}`,
    title: "Find media in the library",
    prompt: "Find it in the library.",
    surface: surface === "look" ? "look" : "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("held", HELD, 0, 90)])]),
    ...(surface === "footage" ? { footage: OWN_FOOTAGE } : {}),
    ...(surface === "jobs" ? { jobs: {} } : {}),
    ...extra,
  } as Scenario;
}

/** One way media enters the app's library, as the agent makes it on a surface. */
interface Way {
  member: string;
  /** The tool that makes it, if a tool does. */
  tool?: string;
  on: readonly Surface[];
  make: ReferenceCalls;
  /** The id the stand-in hands out, and the other names the app's resolve finds the item by. */
  id: string;
  names: readonly string[];
  /** In the library from the next user turn (an export, once it is delivered). */
  nextTurn?: boolean;
  extra?: Partial<Scenario>;
}

const WAYS: readonly Way[] = [
  {
    member: "the project's own media",
    on: ["studio", "footage", "jobs", "look"],
    make: [],
    id: HELD,
    names: [`library/${HELD}`],
  },
  {
    member: "an import",
    tool: "import_media",
    on: ["studio", "jobs", "look"],
    make: [["import_media", { source: { path: "C:/Media/intro.mp4" }, name: "intro" }]],
    id: "media_intro",
    names: ["intro"],
  },
  {
    member: "an import of the case's own footage",
    tool: "import_media",
    on: ["footage"],
    make: [["import_media", { source: { path: "D:/Footage/pier.mp4" } }]],
    id: "media_pier",
    names: ["pier.mp4"],
  },
  {
    member: "a file attached to the message",
    on: ["footage"],
    make: [],
    id: "media_shore",
    names: ["shore.mp4"],
    extra: { turnContext: [{ turn: 0, attach: ["media_shore"] }] },
  },
  {
    member: "a download",
    tool: "download_video",
    on: STUDIO_FAMILY,
    make: [["download_video", { url: STUDIO_REPLAY_URL, output_name: "replay.mp4" }]],
    id: STUDIO_REPLAY_REF,
    names: ["replay.mp4", "library/replay.mp4"],
  },
  {
    member: "a crop",
    tool: "crop_image",
    on: STUDIO_FAMILY,
    make: [["crop_image", { media_ref: HELD, bbox: { x: 0, y: 0, w: 100, h: 100 } }]],
    id: STUDIO_CROP_REF,
    names: ["crop_1.png"],
  },
  {
    member: "a page's picture",
    tool: "get_page_image",
    on: STUDIO_FAMILY,
    make: [["get_page_image", { url: STUDIO_URL }]],
    id: STUDIO_SCREENSHOT_REF,
    names: ["page_shot_1.png"],
  },
  {
    member: "an ffmpeg output",
    tool: "run_ffmpeg",
    on: STUDIO_FAMILY,
    make: [
      ["run_ffmpeg", { inputs: [HELD], output_name: "cut.mp4", args: ["-i", "{in0}", "{out}"] }],
    ],
    id: STUDIO_FFMPEG_REF,
    names: ["ffmpeg_out.mp4"],
  },
  {
    member: "a generated image",
    tool: "generate_image",
    on: STUDIO_FAMILY,
    make: [["generate_image", { prompt: "a sunrise over the pad" }]],
    id: STUDIO_IMAGE_REF,
    names: [],
  },
  {
    member: "a generated video",
    tool: "generate_video",
    on: STUDIO_FAMILY,
    make: [["generate_video", { prompt: "clouds over the pad" }]],
    id: STUDIO_VIDEO_REF,
    names: [],
  },
  {
    member: "a generated voiceover",
    tool: "generate_voiceover",
    on: STUDIO_FAMILY,
    make: [["generate_voiceover", { text: "Welcome to launch day." }]],
    id: STUDIO_VOICEOVER_REF,
    names: [],
  },
  {
    member: "a generated music bed",
    tool: "generate_music",
    on: STUDIO_FAMILY,
    make: [["generate_music", { prompt: "a calm bed" }]],
    id: STUDIO_MUSIC_REF,
    names: [],
  },
  {
    member: "a delivered export",
    tool: "export",
    on: ["jobs"],
    make: [["export", {}]],
    id: "media_export_1",
    names: [STUDIO_EXPORT_FILE, `D:/Downloads/${STUDIO_EXPORT_FILE}`],
    nextTurn: true,
  },
];

/** Where the app's code files media in the project's library (its one door: tools/import.ts registerLibraryClip,
 *  registerPendingClip for a generation, and registerOwnedOutput, which files a file a tool wrote in a folder of its
 *  own through registerLibraryClip), and the ways above that stand for each. Two more paths put a row there
 *  without that door, and the stand-ins model neither: library_op rescan, for a file someone put in the project's
 *  library folder outside the app, and the undo of a delete, which puts its row back (tools/library.ts). */
const DOORS: Record<string, readonly string[]> = {
  "src/tools/import.ts": ["an import", "an import of the case's own footage"],
  // run_ffmpeg and crop_image, through registerOwnedOutput; also the withdrawn clip_video, whose stand-in files what
  // it makes too.
  "src/tools/media.ts": ["an ffmpeg output", "a crop"],
  // download_video, through registerOwnedOutput.
  "src/tools/net.ts": ["a download"],
  "src/tools/web.ts": ["a page's picture"],
  "src/tools/genJobs.ts": [
    "a generated image",
    "a generated video",
    "a generated voiceover",
    "a generated music bed",
  ],
  "src/timeline/exportQueue.ts": ["a delivered export"],
  // The composer's attach and drop, and the import the person starts: in a case, its footage.
  "src/lib/upload.ts": ["a file attached to the message", "the project's own media"],
  // A screen recording the person made: in a case, media its project already holds.
  "src/media/recordSave.ts": ["the project's own media"],
};

/** The app's source files that call the library's door. */
function doorCallers(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "eval" && !e.name.startsWith("__")) walk(p);
      } else if (
        /\.tsx?$/.test(e.name) &&
        !/\.(test|e2e|spec)\./.test(e.name) &&
        !e.name.startsWith("__") &&
        readFileSync(p, "utf8")
          .split("\n")
          .some(
            (line) =>
              /\b(registerLibraryClip|registerPendingClip|registerOwnedOutput)\(/.test(line) &&
              !/function (registerLibraryClip|registerPendingClip|registerOwnedOutput)\(/.test(
                line,
              ),
          )
      )
        out.push(path.relative(process.cwd(), p).replace(/\\/g, "/"));
    }
  };
  walk(path.resolve("src"));
  return out.sort();
}

/** The look-ups a way's media must answer: by its id and every other name, then an id and a file nothing made. */
function lookUps(w: Way): ReferenceCalls {
  return [
    ["library_op", { action: "get", id: w.id }],
    ["library_op", { action: "resolve", id_or_path: w.id }],
    ...w.names.map((n): [string, Record<string, unknown>] => [
      "library_op",
      { action: "resolve", id_or_path: n },
    ]),
    ["library_op", { action: "get", id: NEVER }],
    ["library_op", { action: "resolve", id_or_path: NEVER_FILE }],
  ];
}

/** The app knows the item: it answers, or says the media is still being made (its row is there; the file is not). */
const knows = (c: ToolCall): boolean => c.ok || /is still being generated/.test(c.error ?? "");
const libraryCalls = (calls: readonly ToolCall[]) => calls.filter((c) => c.name === "library_op");

describe("every way media enters the app's library is found by library_op, on every surface", () => {
  const rows = WAYS.flatMap((w) => w.on.map((surface) => [w.member, surface, w] as const));

  it.each(rows)("%s, on the %s surface", async (_member, surface, w) => {
    const asks = lookUps(w);
    const steps: ReferenceStep[] = w.nextTurn
      ? [{ calls: w.make }, { text: "Started it." }, { calls: asks }, { text: "Found it." }]
      : [...(w.make.length ? [{ calls: w.make }] : []), { calls: asks }, { text: "Found it." }];
    const s = caseOn(surface, {
      ...(w.extra ?? {}),
      ...(w.nextTurn ? { followUps: ["Is it done?"] } : {}),
    });
    const { result } = await driveScripted(s, steps, { workDir: WORK, budget: new Budget(5) });
    for (const c of result.trace.toolCalls.filter((c) => c.name !== "library_op"))
      expect(c.ok, `${c.name} made nothing: ${c.error}`).toBe(true);
    const looked = libraryCalls(result.trace.toolCalls);
    expect(looked).toHaveLength(asks.length);
    const never = looked.slice(-2);
    for (const c of looked.slice(0, -2))
      expect(knows(c), `${JSON.stringify(c.args)} -> ${c.error}`).toBe(true);
    expect(looked[0].result, "get answers with the item it was asked for").toContain(w.id);
    for (const c of never) {
      expect(c.ok, `${JSON.stringify(c.args)} found media nothing made`).toBe(false);
      expect(c.error).toMatch(/unknown|nothing in this project matches/);
    }
  });
});

describe("the ways above are every way the app files media", () => {
  it("every tool whose job makes a project asset is a way, on every surface whose stand-ins offer it", () => {
    const makers = toolsForSurface("app")
      .filter((t) => t.effect === "project-job")
      .map((t) => t.name);
    expect(makers.length).toBeGreaterThan(0);
    for (const tool of makers)
      for (const surface of STUDIO_FAMILY)
        expect(
          WAYS.some((w) => w.tool === tool && w.on.includes(surface)),
          `${tool} on ${surface}`,
        ).toBe(true);
  });

  it("every place the app's code files media in the library stands for ways the walk makes", () => {
    expect(doorCallers()).toEqual(Object.keys(DOORS).sort());
    for (const [door, members] of Object.entries(DOORS))
      for (const m of members)
        expect(
          WAYS.some((w) => w.member === m),
          `${door}: ${m}`,
        ).toBe(true);
  });

  it("no case on a surface with a library places media by hand that its library does not know", () => {
    // The run library reads the case's timeline as the run starts; media an edit by hand places later is not in it.
    for (const s of [...ALL_SCENARIOS, ...DISABLED_SCENARIOS]) {
      if (s.surface !== "studio" && s.surface !== "look") continue;
      if (!(s.turnContext ?? []).some((c) => c.editedBefore)) continue;
      const media = (tl: Timeline) =>
        new Set(
          (tl.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => String(c.media_ref ?? ""))),
        );
      const before = media(s.seed());
      const placed = [...media(gradingBaseline(s, s.seed()))].filter((r) => r && !before.has(r));
      expect(placed, `${s.id}: an edit by hand places media the run library does not hold`).toEqual(
        [],
      );
    }
  });

  it("no case has both its own footage and jobs: the jobs' library would hide the footage", () => {
    const both = [...ALL_SCENARIOS, ...DISABLED_SCENARIOS].filter((s) => s.footage && s.jobs);
    expect(both.map((s) => s.id)).toEqual([]);
  });
});

describe("a look-up never finds what is not in the person's library", () => {
  it("an item of the plain studio's own, the project also plays, is gone once deleted", async () => {
    const registry = new ClientToolRegistry();
    const tl = timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 90)])]);
    registerStudioStubs(registry, emptyStudioState(), 30, async () => tl);
    const run = async (name: string, args: Record<string, unknown>) =>
      (await registry.run(name, args)) as Reply;
    expect((await run("library_op", { action: "get", id: "a.mp4" })).ok).toBe(true);
    expect((await run("library_op", { action: "delete", id: "a.mp4" })).ok).toBe(true);
    for (const args of [
      { action: "get", id: "a.mp4" },
      { action: "resolve", id_or_path: "a.mp4" },
      { action: "update", id: "a.mp4", notes: "keep" },
    ])
      expect(await run("library_op", args), JSON.stringify(args)).toMatchObject({ ok: false });
  });

  it("what a tool made is gone once deleted, and back when the same file is made again", async () => {
    const run = studio();
    await run("download_video", { url: STUDIO_REPLAY_URL, output_name: "replay.mp4" });
    expect((await run("library_op", { action: "delete", id: STUDIO_REPLAY_REF })).ok).toBe(true);
    expect((await run("library_op", { action: "get", id: STUDIO_REPLAY_REF })).ok).toBe(false);
    expect((await run("library_op", { action: "resolve", id_or_path: "replay.mp4" })).ok).toBe(
      false,
    );
    await run("download_video", { url: STUDIO_REPLAY_URL, output_name: "replay.mp4" });
    expect((await run("library_op", { action: "get", id: STUDIO_REPLAY_REF })).ok).toBe(true);
  });

  it("an absolute path names only a linked file's own path, not any file of the same name", async () => {
    const registry = new ClientToolRegistry();
    const tl = timeline([vtrack("v1", 0, [vclip("held", HELD, 0, 90)])]);
    registerStudioStubs(registry, emptyStudioState(), 30, async () => tl);
    const resolve = async (name: string) =>
      (await registry.run("library_op", { action: "resolve", id_or_path: name })) as Reply;
    expect((await resolve(`library/${HELD}`)).ok).toBe(true);
    for (const elsewhere of [`C:/Elsewhere/${HELD}`, `/media/elsewhere/${HELD}`])
      expect((await resolve(elsewhere)).ok, elsewhere).toBe(false);
  });

  it("footage answers for its own files alone: one deleted stays gone though the project played it", async () => {
    const s = caseOn("footage", {
      seed: () => timeline([vtrack("v1", 0, [vclip("shore", "media_shore", 0, 90)])]),
    });
    const { result } = await driveScripted(
      s,
      [
        { calls: [["library_op", { action: "delete", id: "media_shore" }]] },
        {
          calls: [
            ["library_op", { action: "get", id: "media_shore" }],
            ["library_op", { action: "resolve", id_or_path: "shore.mp4" }],
          ],
        },
        { text: "Deleted it." },
      ],
      { workDir: WORK, budget: new Budget(5) },
    );
    const [deleted, ...after] = libraryCalls(result.trace.toolCalls);
    expect(deleted.ok).toBe(true);
    for (const c of after) expect(c.ok, JSON.stringify(c.args)).toBe(false);
  });

  it.each(["footage", "look"] as const)(
    "a case with its own library (%s) never finds the plain studio's own items",
    async (surface) => {
      const { result } = await driveScripted(
        caseOn(surface),
        [
          {
            calls: [
              ["library_op", { action: "get", id: "media_broll_city" }],
              ["library_op", { action: "resolve", id_or_path: "city.mp4" }],
            ],
          },
          { text: "Not there." },
        ],
        { workDir: WORK, budget: new Budget(5) },
      );
      for (const c of libraryCalls(result.trace.toolCalls))
        expect(c.ok, JSON.stringify(c.args)).toBe(false);
    },
  );

  it.each<[string, Scenario["jobs"], ReferenceCalls, boolean]>([
    ["while it is still running", {}, [], false],
    ["once it has failed", { fail: { export: "storage_full" } }, [], true],
    [
      "once it was cancelled",
      {},
      [["manage_exports", { action: "cancel", job_id: "job_1" }]],
      true,
    ],
  ])("an export is not in the library %s", async (_how, jobs, then, nextTurn) => {
    const ask: ReferenceCalls = [
      ["library_op", { action: "resolve", id_or_path: STUDIO_EXPORT_FILE }],
      ["library_op", { action: "get", id: "media_export_1" }],
    ];
    const steps: ReferenceStep[] = [
      { calls: [["export", {}], ...then, ...ask] },
      { text: "Started it." },
      ...(nextTurn ? [{ calls: ask }, { text: "Checked." }] : []),
    ];
    const s = caseOn("jobs", { jobs, ...(nextTurn ? { followUps: ["Is it done?"] } : {}) });
    const { result } = await driveScripted(s, steps, { workDir: WORK, budget: new Budget(5) });
    const looked = libraryCalls(result.trace.toolCalls);
    expect(looked).toHaveLength(nextTurn ? 4 : 2);
    for (const c of looked) expect(c.ok, JSON.stringify(c.args)).toBe(false);
  });
});

/** `steps` with `calls` added to the round at `at`, after its own, so a later step that reads that round's replies
 *  still finds them; or, with `insert`, as a round of their own before it. */
function withCalls(
  steps: readonly ReferenceStep[],
  at: number,
  calls: ReferenceCalls,
  insert = false,
): ReferenceStep[] {
  const out = [...steps];
  if (insert) {
    out.splice(at, 0, { calls });
    return out;
  }
  const s = out[at];
  if (!s || !("calls" in s)) throw new Error(`step ${at} asks for no tools`);
  const own = s.calls;
  out[at] = {
    ...s,
    calls: typeof own === "function" ? (req) => [...own(req), ...calls] : [...own, ...calls],
  };
  return out;
}

// The look-ups the grid's runs made and the stand-ins refused (29 Nov), in the cases that failed on them: each case's
// correct run with those look-ups added still passes, and every look-up is answered.
describe("the grid's refused look-ups, in the cases they failed, are answered", () => {
  const get = (id: string): [string, Record<string, unknown>] => [
    "library_op",
    { action: "get", id },
  ];
  const resolve = (name: string): [string, Record<string, unknown>] => [
    "library_op",
    { action: "resolve", id_or_path: name },
  ];
  const cases: [string, (steps: readonly ReferenceStep[]) => ReferenceStep[]][] = [
    // A download (search_then_fetch: 20 runs).
    [
      "search_then_fetch",
      (st) => withCalls(st, 1, [get(STUDIO_REPLAY_REF), resolve("launch-replay.mp4")]),
    ],
    // A page's picture (screenshot_page_and_place: 17 runs).
    ["screenshot_page_and_place", (st) => withCalls(st, 0, [get(STUDIO_SCREENSHOT_REF)])],
    // The project's own media (complaint_no_sound_but_there_is: talk.mp4, music.mp3).
    [
      "complaint_no_sound_but_there_is",
      (st) => withCalls(st, 0, [get("talk.mp4"), resolve("library/music.mp3")]),
    ],
    // The project's own media in a jobs case, then the export once delivered (b.mp4, c.mp4, "Current cut.mp4").
    [
      "async_where_is_the_exported_file",
      (st) =>
        withCalls(
          withCalls(st, 0, [get("b.mp4"), get("c.mp4")]),
          2,
          [resolve(STUDIO_EXPORT_FILE)],
          true,
        ),
    ],
    // The project's own narration, while its words are still being made.
    ["async_cut_the_pause_once_words_land", (st) => withCalls(st, 0, [resolve("narration.wav")])],
    // A file of the case's own footage, named as resolve takes it (id_or_path).
    ["imp_new_files_only", (st) => withCalls(st, 0, [resolve("media_harbour_01")])],
  ];

  it.each(cases)("%s", async (id, edit) => {
    const s = ALL_SCENARIOS.find((x) => x.id === id)!;
    expect(s.reference?.length, `${id} has a correct run`).toBeGreaterThan(0);
    const { result } = await driveScripted(s, edit(s.reference!), {
      workDir: WORK,
      budget: new Budget(5),
    });
    const looked = libraryCalls(result.trace.toolCalls).filter(
      (c) => c.args.action === "get" || c.args.action === "resolve",
    );
    expect(looked.length).toBeGreaterThan(0);
    for (const c of looked) expect(c.ok, `${JSON.stringify(c.args)} -> ${c.error}`).toBe(true);
    expect([...result.tier0.violations, ...result.tier1.violations]).toEqual([]);
    expect(result.passed).toBe(true);
  });
});
