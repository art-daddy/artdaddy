// Every contract parameter that can name something on disk or on the network, walked against the
// real tools, the way the agent reaches them: through agentToolContext (the context ToolHost builds
// for the in-app agent AND for MCP). A local path the project does not know, or a non-web URL, must
// never be read, probed, fetched or passed to a sidecar.
//
// The list of parameters is DERIVED from the served contract: a new parameter that can name a file
// or URL fails "classifies every..." until it is put in a class here. Each attack is paired with a
// control that must reach the same code with a library ref, so a template that fails validation
// early cannot pass by never getting to the resolver.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { toolEffect } from "../agent/toolEffect";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { allTools, paramSchema, type ParamSchema } from "../contract";
import { SEEN_PROBE_BYTES } from "../media/seenBackground";
import { _resetSeenBackgrounds } from "../media/seenPicture";
import { setSvgDrawer } from "../media/stillPicture";
import { prepareSvg } from "../media/svgDraw";
import { imageProxyName } from "../preview/proxyPaths";
import { resetImportBatches, withImportBatch } from "../store/importJobs";
import { DARK_ON_CLEAR_PROBE, OPAQUE_PROBE } from "../test/seenProbe";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { createToolRegistry } from ".";
import { agentToolContext } from "./agentStore";
import type { CommandRunner } from "./command";
import { joinPath, ProjectStoreAccess, type DirEntry, type FsLike } from "./store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

vi.mock("../api/ai", () => ({
  callAiProxy: vi.fn(async () => ({ result: {}, media: [] })),
  toB64: () => "",
  fromB64: () => new Uint8Array(),
  RateLimitError: class extends Error {},
}));

const DIR = "C:/Users/u/projects/p1";
const SENT = "sentinel-7f3a";
const CTRL = "control-91c2";
const ATTACK = `C:/Users/u/Documents/${SENT}.mp4`;
const DOTDOT = `library/../../../../Documents/${SENT}.mp4`;
/** A text file the person might name, outside the project: read_file (the one read door) reads it. */
const PERSON_FILE = `C:/Users/u/Documents/${SENT}.txt`;
const FILE_URL = `file:///C:/Users/u/Documents/${SENT}.txt`;
const WEB_URL = `https://example.com/${CTRL}`;
/** A HEIF-family library still: every read of its pixels must go through media/stillPicture.ts. */
const HEIC_NAME = "IMG_0001.HEIC";
const HEIC = `D:/Footage/${HEIC_NAME}`;
/** An SVG library picture: every read of its pixels must be of the PNG drawn from it (media/stillPicture.ts). */
const SVG_NAME = "brand-mark.svg";
const SVG_FILE = `D:/Footage/${SVG_NAME}`;
const SVG_TEXT =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#09f"/></svg>';
/** A library picture with transparency (a dark logo on nothing): every picture of it a model is shown must be laid on
 *  its background first (media/seenBackground.ts). The stand-in ffmpeg's probe finds it so; every other picture shows
 *  wholly. */
const CLEAR_NAME = "clear-logo.png";
const CLEAR_FILE = `D:/Footage/${CLEAR_NAME}`;
/** What the stand-in ffmpeg "writes" for a probe, read back as the probe's answer. */
const PROBED = "\u0000probe:";

class RecFs implements FsLike {
  files = new Map<string, string>();
  touched: string[] = [];
  private k(p: string): string {
    return joinPath(p).toLowerCase();
  }
  put(p: string, c = ""): void {
    this.files.set(this.k(p), c);
  }
  private see(p: string): void {
    this.touched.push(String(p));
  }
  async exists(p: string): Promise<boolean> {
    this.see(p);
    return this.files.has(this.k(p));
  }
  async readTextFile(p: string): Promise<string> {
    this.see(p);
    const v = this.files.get(this.k(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(this.k(p), c);
  }
  async rename(from: string, to: string): Promise<void> {
    const contents = await this.readTextFile(from);
    this.files.delete(this.k(from));
    this.files.set(this.k(to), contents);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    this.see(p);
    if (!this.files.has(this.k(p))) throw new Error(`ENOENT ${p}`);
    // An SVG is the one file whose text is read (the door tells one by it, and the drawer is handed it), whatever its
    // file is called.
    const text = this.files.get(this.k(p))!;
    if (text.startsWith(PROBED))
      return text === `${PROBED}clear` ? DARK_ON_CLEAR_PROBE : OPAQUE_PROBE;
    if (text.startsWith("<")) return new TextEncoder().encode(text);
    return new Uint8Array([1, 2, 3]);
  }
  async writeBytes(p: string): Promise<void> {
    this.files.set(this.k(p), "");
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    this.see(p);
    if (!this.files.has(this.k(p))) throw new Error(`ENOENT ${p}`);
    const probed = this.files.get(this.k(p))!.startsWith(PROBED);
    return { isDirectory: false, size: probed ? SEEN_PROBE_BYTES : 3 };
  }
  async readDir(): Promise<DirEntry[]> {
    return [];
  }
  async mkdir(): Promise<void> {}
}

let fs: RecFs;
let calls: string[][];
let fetched: string[];

function seed(): ProjectStoreAccess {
  fs = new RecFs();
  for (const p of [
    ATTACK,
    `D:/Footage/${CTRL}.mp4`,
    `D:/Footage/${CTRL}.png`,
    joinPath(DIR, "library/media_a.mp4"),
    joinPath(DIR, `notes-${CTRL}.md`),
    HEIC,
    CLEAR_FILE,
  ])
    fs.put(p);
  fs.put(SVG_FILE, SVG_TEXT);
  // Read as text: this stand-in disk hands back the words of a file that starts with "<".
  fs.put(PERSON_FILE, "<note>the person's words</note>");
  fs.put(`D:/Footage/${CTRL}.srt`, "1\n00:00:00,000 --> 00:00:01,000\nhello\n");
  fs.put(
    joinPath(DIR, "internals/library.json"),
    JSON.stringify({
      version: 1,
      folders: [],
      clips: [
        { id: "media_a", path: "library/media_a.mp4", filename: "a.mp4", kind: "video" },
        { id: "media_ctl", path: `D:/Footage/${CTRL}.mp4`, external: true, kind: "video" },
        { id: "media_img", path: `D:/Footage/${CTRL}.png`, external: true, kind: "image" },
        { id: "media_srt", path: `D:/Footage/${CTRL}.srt`, external: true, kind: "subtitle" },
        { id: "media_heic", path: HEIC, external: true, kind: "image" },
        { id: "media_svg", path: SVG_FILE, external: true, kind: "image" },
        { id: "media_clear", path: CLEAR_FILE, external: true, kind: "image" },
      ].map((c) => ({ filename: c.path.split("/").pop(), ...c })),
    }),
  );
  fs.put(
    joinPath(DIR, "internals/timeline.json"),
    JSON.stringify({
      version: 1,
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [
        {
          id: "v1",
          kind: "video",
          z: 0,
          clips: [
            {
              id: "c0",
              kind: "video",
              media_ref: "media_a",
              timeline_in: 0,
              timeline_out: 30,
              source_in: 0,
              source_out: 30,
            },
          ],
        },
      ],
    }),
  );
  return new ProjectStoreAccess(DIR, fs);
}

/** Enough of a probe for a tool to get past "is this media?" and reach its next read. */
const PROBE_JSON = JSON.stringify({
  format: { duration: "2" },
  streams: [{ codec_type: "video", width: 1, height: 1, codec_name: "h264" }],
});

const runner: CommandRunner = {
  run: async (program, args) => {
    calls.push([program, ...args]);
    if (program === "ffprobe" && args.includes("-print_format"))
      return { code: 0, stdout: PROBE_JSON, stderr: "" };
    // The still-picture owner's inventory: one primary item, as a plain HEIC has.
    if (program === "ffprobe" && args.some((a) => a.includes("stream_disposition")))
      return {
        code: 0,
        stdout: JSON.stringify({ streams: [{ index: 0, id: "0x1", disposition: { default: 1 } }] }),
        stderr: "",
      };
    // ffmpeg "writes" its output, so a tool that checks for it goes on to read it; a probe for transparency
    // (media/seenPicture.ts) writes its answer: the clear logo has some, everything else none.
    if (program === "ffmpeg" && args.some((a) => a.includes("alphaextract"))) {
      const clear = args.some((a) => a.includes(CLEAR_NAME));
      fs.put(String(args[args.length - 1]), `${PROBED}${clear ? "clear" : "opaque"}`);
    } else if (program === "ffmpeg" && args.length) fs.put(String(args[args.length - 1]));
    return { code: 0, stdout: "", stderr: "" };
  },
};

async function run(name: string, args: Record<string, unknown>): Promise<Any> {
  const store = seed();
  registerTestDocument(DIR);
  const registry = createToolRegistry(() => agentToolContext({ store, runner }));
  try {
    return await registry.run(name, args);
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/** Every place a run left a mark: paths the fs was asked about, sidecar argv, fetched URLs. */
function marks(): string {
  return [...fs.touched, ...calls.flat(), ...fetched].join("\n").toLowerCase();
}

type Kind =
  | "library-ref" // must name media the project knows
  | "web-url" // http(s) only
  | "import-door" // the ONE sanctioned way to bring a local path in (it catalogues it)
  | "read-door" // read_file path: reads a file the person names, wherever it is, and brings nothing in
  | "destination" // where a deliverable is written; never read
  | "project-file" // contained inside the project folder
  | "library-folder" // a folder in the library panel's own tree, not on disk
  | "output-name" // a bare filename the tool writes under its own cache dir
  | "closed-word"; // one of the contract's own listed values (an enum): its name reads like a file word, but no value names one

/** How to call a tool with `x` in the parameter under test. */
type Call = (x: string) => [string, Record<string, unknown>];

const PARAMS: Record<string, { kind: Kind; call?: Call; control?: string }> = {
  "add_captions subtitle_media_ref": {
    kind: "library-ref",
    call: (x) => ["add_captions", { subtitle_media_ref: x }],
    control: "media_srt",
  },
  "add_clips entries[].media_ref": {
    kind: "library-ref",
    call: (x) => [
      "add_clips",
      { entries: [{ media_ref: x, track_id: "v1", timeline_in: 60, timeline_out: 90 }] },
    ],
    control: "media_ctl",
  },
  "insert_clips entries[].media_ref": {
    kind: "library-ref",
    call: (x) => ["insert_clips", { at: 0, track_id: "v1", entries: [{ media_ref: x }] }],
    control: "media_ctl",
  },
  "crop_image media_ref": {
    kind: "library-ref",
    call: (x) => ["crop_image", { media_ref: x, bbox: { x: 0, y: 0, w: 10, h: 10 } }],
    control: "media_img",
  },
  "export media_refs[]": {
    kind: "library-ref",
    call: (x) => ["export", { media_refs: [x] }],
    control: "media_ctl",
  },
  "generate_image reference_images[]": {
    kind: "library-ref",
    call: (x) => ["generate_image", { prompt: "p", reference_images: [x] }],
    control: "media_img",
  },
  "generate_video start_frame": {
    kind: "library-ref",
    call: (x) => ["generate_video", { prompt: "p", start_frame: x }],
    control: "media_img",
  },
  "generate_video end_frame": {
    kind: "library-ref",
    call: (x) => ["generate_video", { prompt: "p", start_frame: "media_a", end_frame: x }],
    control: "media_img",
  },
  "generate_video reference_images[]": {
    kind: "library-ref",
    call: (x) => ["generate_video", { prompt: "p", reference_images: [x] }],
    control: "media_img",
  },
  "inspect_color media_ref": {
    kind: "library-ref",
    call: (x) => ["inspect_color", { media_ref: x }],
    control: "media_ctl",
  },
  "inspect_color reference": {
    kind: "library-ref",
    call: (x) => ["inspect_color", { media_ref: "media_a", reference: x }],
    control: "media_ctl",
  },
  "inspect_media media_ref": {
    kind: "library-ref",
    call: (x) => ["inspect_media", { media_ref: x }],
    control: "media_ctl",
  },
  "library_op id_or_path": {
    kind: "library-ref",
    call: (x) => ["library_op", { action: "resolve", id_or_path: x }],
    control: `${CTRL}.mp4`,
  },
  "run_ffmpeg inputs[]": {
    kind: "library-ref",
    call: (x) => [
      "run_ffmpeg",
      { inputs: [x], args: ["-i", "{in0}", "{out}"], output_name: "o.mp4" },
    ],
    control: "media_ctl",
  },
  "set_clip_properties media_ref": {
    kind: "library-ref",
    call: (x) => ["set_clip_properties", { clip_ids: ["c0"], media_ref: x }],
    control: "media_ctl",
  },
  "video_ask media_ref": {
    kind: "library-ref",
    call: (x) => ["video_ask", { media_ref: x, prompt: "what is this?" }],
    control: "media_ctl",
  },
  "video_find_moment media_ref": {
    kind: "library-ref",
    call: (x) => ["video_find_moment", { media_ref: x, query: "a dog" }],
    control: "media_ctl",
  },
  "read_file path": {
    kind: "read-door",
    call: (x) => ["read_file", { path: x }],
    control: `notes-${CTRL}.md`,
  },
  "download_video url": {
    kind: "web-url",
    call: (x) => ["download_video", { url: x, output_name: "d.mp4" }],
  },
  "get_page_image url": { kind: "web-url", call: (x) => ["get_page_image", { url: x }] },
  "video_get_metadata url": { kind: "web-url", call: (x) => ["video_get_metadata", { url: x }] },
  "import_media source.url": {
    kind: "web-url",
    call: (x) => ["import_media", { source: { url: x } }],
  },
  "import_media source.path": { kind: "import-door" },
  "export output_path": { kind: "destination" },
  "export output_dir": { kind: "destination" },
  "download_video output_name": { kind: "output-name" },
  "run_ffmpeg output_name": { kind: "output-name" },
  "generate_image folder": { kind: "library-folder" },
  "generate_video folder": { kind: "library-folder" },
  "import_media folder": { kind: "library-folder" },
  "library_op folder": { kind: "library-folder" },
  "export advanced.file_size": { kind: "closed-word" },
};

/** Every string parameter of every contract tool, as "tool path" (arrays as `[]`). */
function stringParams(): string[] {
  const out: string[] = [];
  const walk = (tool: string, s: ParamSchema | undefined, path: string): void => {
    if (!s) return;
    const t = s.type;
    if (t === "string" || (Array.isArray(t) && t.includes("string"))) out.push(`${tool} ${path}`);
    for (const [k, v] of Object.entries(s.properties ?? {}))
      walk(tool, v, path ? `${path}.${k}` : k);
    if (s.items) walk(tool, s.items, `${path}[]`);
  };
  for (const t of allTools()) walk(t.name, paramSchema(t.name), "");
  return out.sort();
}

/** The schema of one "tool path" parameter (arrays as `[]`), as `stringParams` names it. */
function schemaAt(param: string): ParamSchema | undefined {
  const [tool, path] = param.split(" ");
  let s = paramSchema(tool);
  for (const part of path.split(".")) {
    s = s?.properties?.[part.replace(/\[\]$/, "")];
    if (part.endsWith("[]")) s = s?.items;
  }
  return s;
}

/** A leaf name that could name a file, folder or URL. */
const RESOURCE_LEAF =
  /(^|_)(ref|refs|reference|references|path|paths|url|urls|uri|frame|image|images|input|inputs|file|files|dir|folder|source|output)(_|$)/i;

beforeEach(() => {
  calls = [];
  fetched = [];
  _resetSeenBackgrounds();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (u: unknown) => {
      fetched.push(String(u));
      return new Response("", { status: 404 });
    }),
  );
});
afterEach(async () => {
  await resetTestDocuments();
});

describe("agent-typed paths and URLs reach only what the project knows", () => {
  it("classifies every contract parameter that can name a file or URL", () => {
    const resourceParams = stringParams().filter((p) => {
      const leaf = p.split(" ")[1].split(".").pop()!.replace(/\[\]$/, "");
      return RESOURCE_LEAF.test(leaf);
    });
    const unclassified = resourceParams.filter((p) => !PARAMS[p]);
    expect(unclassified, "classify these in PARAMS").toEqual([]);
    // A class with no tool behind it is a stale entry.
    const all = new Set(stringParams());
    expect(Object.keys(PARAMS).filter((p) => !all.has(p))).toEqual([]);
    // A closed word holds one of the values the contract lists, and no listed value can name a file, a folder or a URL.
    for (const p of Object.keys(PARAMS).filter((p) => PARAMS[p].kind === "closed-word")) {
      const values = schemaAt(p)?.enum ?? [];
      expect(values.length, `${p} lists its values`).toBeGreaterThan(0);
      for (const value of values) expect(value, p).toMatch(/^[a-z0-9_]+$/);
    }
  });

  // The owner's one exception to "media by reference" (11 Dec 2026, the context-window spec, decision 7):
  // read_file reads a file the person names, wherever it is, and brings nothing into the project.
  it("has exactly one read door for a local path: read_file path", () => {
    expect(Object.keys(PARAMS).filter((p) => PARAMS[p].kind === "read-door")).toEqual([
      "read_file path",
    ]);
  });
  it("has exactly one door for a local path: import_media source.path", () => {
    expect(Object.keys(PARAMS).filter((p) => PARAMS[p].kind === "import-door")).toEqual([
      "import_media source.path",
    ]);
  });

  for (const [param, spec] of Object.entries(PARAMS)) {
    if (!spec.call) continue;
    const call = spec.call;

    if (spec.kind === "library-ref" || spec.kind === "project-file") {
      it(`${param}: an absolute path outside the project is never read`, async () => {
        const [name, args] = call(ATTACK);
        const r = await run(name, args);
        expect(marks()).not.toContain(SENT);
        // Refused, or (inspect_color's reference) the rest succeeded and the refusal is SAID.
        const said = r?.ok !== true || typeof r?.reference_error === "string";
        expect(said, JSON.stringify(r).slice(0, 300)).toBe(true);
      });

      it(`${param}: a '..' escape is never read`, async () => {
        const [name, args] = call(DOTDOT);
        await run(name, args);
        expect(marks()).not.toContain(SENT);
      });

      it(`${param}: control — a ref the project knows does reach the file`, async () => {
        const [name, args] = call(spec.control!);
        await run(name, args);
        expect(marks()).toContain(CTRL);
      });
    }

    if (spec.kind === "read-door") {
      it(`${param}: reads a file the person names outside the project, and writes nothing into it`, async () => {
        const [name, args] = call(PERSON_FILE);
        const r = await run(name, args);
        expect(r?.ok, JSON.stringify(r).slice(0, 300)).toBe(true);
        expect(marks()).toContain(SENT);
        const project = [...fs.files.keys()].filter((k) => k.startsWith(DIR.toLowerCase())).sort();
        expect(project).toEqual(
          [
            joinPath(DIR, "library/media_a.mp4"),
            joinPath(DIR, `notes-${CTRL}.md`),
            joinPath(DIR, "internals/library.json"),
            joinPath(DIR, "internals/timeline.json"),
          ]
            .map((k) => k.toLowerCase())
            .sort(),
        );
      });

      it(`${param}: a '..' escape out of the project is refused, not read`, async () => {
        const [name, args] = call(DOTDOT);
        const r = await run(name, args);
        expect(r?.ok).not.toBe(true);
        expect(marks()).not.toContain(SENT);
      });

      it(`${param}: a key file or a network share is never touched`, async () => {
        for (const x of [`C:/Users/u/.ssh/${SENT}`, `\\\\host\\share\\${SENT}.txt`]) {
          const [name, args] = call(x);
          const r = await run(name, args);
          expect(r?.ok, x).not.toBe(true);
          expect(marks(), x).not.toContain(SENT);
        }
      });

      it(`${param}: control — a project file is read`, async () => {
        const [name, args] = call(spec.control!);
        await run(name, args);
        expect(marks()).toContain(CTRL);
      });
    }
    if (spec.kind === "web-url") {
      it(`${param}: a file:// URL is refused before anything runs`, async () => {
        const [name, args] = call(FILE_URL);
        const r = await run(name, args);
        expect(r?.ok, JSON.stringify(r).slice(0, 300)).not.toBe(true);
        expect(marks()).not.toContain(SENT);
      });

      it(`${param}: control — a web URL is passed on`, async () => {
        const [name, args] = call(WEB_URL);
        await run(name, args);
        expect(marks()).toContain(CTRL);
      });
    }
  }
});

// A HEIF-family still (an iPhone photo) read directly is the wrong picture: its first tile or a
// thumbnail stored ahead of it, and every `-vf` on a tile grid fails. media/stillPicture.ts decodes it
// once; every other reader must read THAT. Walked over every library-ref parameter the served
// contract has, so a tool added later is held to it without anyone remembering to list it.
describe("a HEIF still's pixels are read only through its decoded picture", () => {
  /** The owner's own reads: its inventory probe and its decode (the only graph with `[still]`). */
  const ownerRead = (c: string[]): boolean =>
    (c[0] === "ffmpeg" && c.includes("[still]")) ||
    (c[0] === "ffprobe" && c.some((a) => a.includes("stream_disposition")));
  /** Reads that never look at the picture, and that a still answers correctly anyway. */
  const blindProbe = (c: string[]): boolean =>
    c[0] === "ffprobe" && c.some((a) => a === "format=duration" || a === "stream=index");
  const touchesHeic = (c: string[]): boolean => c.slice(1).some((a) => a.includes(HEIC_NAME));

  for (const [param, spec] of Object.entries(PARAMS)) {
    if (spec.kind !== "library-ref" || !spec.call) continue;
    const call = spec.call;
    it(`${param}: never decodes or measures the raw HEIC itself`, async () => {
      const [name, args] = call("media_heic");
      await run(name, args);
      const raw = calls.filter((c) => touchesHeic(c) && !ownerRead(c) && !blindProbe(c));
      expect(raw.map((c) => c.join(" ").slice(0, 200))).toEqual([]);
    });
  }

  // The floor that keeps the rule above from passing by never looking: these read the picture, so
  // each must have DECODED it through the owner. (Any parameter not listed is still held to the rule.)
  const PIXEL_READERS = [
    "crop_image media_ref",
    "generate_image reference_images[]",
    "generate_video end_frame",
    "generate_video reference_images[]",
    "generate_video start_frame",
    "inspect_color media_ref",
    "inspect_color reference",
    "inspect_media media_ref",
    "run_ffmpeg inputs[]",
    "video_ask media_ref",
    "video_find_moment media_ref",
  ];
  for (const param of PIXEL_READERS) {
    it(`${param}: reads the picture the owner decoded`, async () => {
      const [name, args] = PARAMS[param].call!("media_heic");
      await run(name, args);
      const decoded = calls.some(
        (c) => c[0] === "ffmpeg" && c.includes("[still]") && touchesHeic(c),
      );
      expect(decoded, calls.map((c) => c.join(" ").slice(0, 140)).join("\n")).toBe(true);
    });
  }
});

// An SVG is never read as it is: ffmpeg on a Mac cannot read one at all, and anywhere else reading it would be a second
// drawing of the picture beside the one the preview shows. media/stillPicture.ts draws it once, in the web view, into a
// PNG; every other reader must read THAT (art-daddy/backlog#338). Walked over every library-ref parameter the served
// contract has, like the HEIF rule above, so a tool added later is held to it too.
describe("an SVG's pixels are read only through the PNG drawn from it", () => {
  const drawn: string[] = [];
  beforeEach(() => {
    drawn.length = 0;
    setSvgDrawer(async (text) => {
      drawn.push(text);
      return { png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), width: 1024, height: 512 };
    });
  });
  afterEach(() => setSvgDrawer(null));

  /** Reads that never look at the picture, and that a still answers correctly anyway. */
  const blindProbe = (c: string[]): boolean =>
    c[0] === "ffprobe" && c.some((a) => a === "format=duration" || a === "stream=index");
  const touchesSvg = (c: string[]): boolean => c.slice(1).some((a) => a.includes(SVG_NAME));
  /** The PNG drawn from it, where every consumer finds a made picture. */
  const touchesPicture = (c: string[]): boolean =>
    c.slice(1).some((a) => a.includes("/internals/cache/proxies/"));

  for (const [param, spec] of Object.entries(PARAMS)) {
    if (spec.kind !== "library-ref" || !spec.call) continue;
    const call = spec.call;
    it(`${param}: never hands the SVG itself to ffmpeg or ffprobe`, async () => {
      const [name, args] = call("media_svg");
      await run(name, args);
      const raw = calls.filter((c) => touchesSvg(c) && !blindProbe(c));
      expect(raw.map((c) => c.join(" ").slice(0, 200))).toEqual([]);
    });
  }

  // The floor that keeps the rule above from passing by never looking: these read the picture, so each must have had
  // it drawn from the SVG's own text and read that.
  const PIXEL_READERS = [
    "crop_image media_ref",
    "generate_image reference_images[]",
    "generate_video end_frame",
    "generate_video reference_images[]",
    "generate_video start_frame",
    "inspect_color media_ref",
    "inspect_color reference",
    "inspect_media media_ref",
    "run_ffmpeg inputs[]",
    "video_ask media_ref",
    "video_find_moment media_ref",
  ];
  for (const param of PIXEL_READERS) {
    it(`${param}: reads the PNG drawn from the SVG`, async () => {
      const [name, args] = PARAMS[param].call!("media_svg");
      await run(name, args);
      expect(drawn).toContain(SVG_TEXT);
      const read = calls.some(
        (c) => (c[0] === "ffmpeg" || c[0] === "ffprobe") && touchesPicture(c),
      );
      expect(read, calls.map((c) => c.join(" ").slice(0, 140)).join("\n")).toBe(true);
    });
  }

  // The same walk over SVGs brought in by import_media however the agent named or typed them. Whether a file is an SVG
  // is decided once, at the door, from what is in it, and every reader tells one by the name of the file it reads: each
  // reader must read the PNG drawn from the very file the library row names, and never the SVG, wherever it is kept.
  const IMPORTS: [string, string, Record<string, unknown>, string?][] = [
    [
      "an .svg path under a name of the agent's own",
      "D:/Footage/brand-logo.svg",
      { source: { path: "D:/Footage/brand-logo.svg" }, name: "Logo" },
    ],
    [
      "a path whose name does not end in .svg, named as one",
      "D:/Footage/brand-mark",
      { source: { path: "D:/Footage/brand-mark" }, name: "mark.svg" },
    ],
    [
      "a path whose name does not end in .svg, typed as one only",
      "D:/Footage/brand-badge",
      { source: { path: "D:/Footage/brand-badge", mimeType: "image/svg+xml" } },
    ],
    // art-daddy/backlog#350: a file named only ".svg" (no reader takes that for an SVG's name), and one whose notes run
    // past the door's first look.
    [
      "a path whose file is named only '.svg'",
      "D:/Footage/.svg",
      { source: { path: "D:/Footage/.svg" } },
    ],
    [
      "a path with no extension, whose notes run past the door's first look",
      "D:/Footage/brand-seal",
      { source: { path: "D:/Footage/brand-seal" } },
      `<!--${"n".repeat(70 * 1024)}-->${SVG_TEXT}`,
    ],
  ];
  /** Import `args` (the SVG at `original` first, `text` or the usual one), then run the call the import's ref makes, on
   *  the same project. The calls the import made are not the reader's. Returns where the SVG is now, and where its
   *  picture is. */
  async function importThenRun(
    original: string,
    args: Record<string, unknown>,
    call: Call,
    text = SVG_TEXT,
  ): Promise<{ svgs: string[]; picture: string }> {
    const store = seed();
    fs.put(original, text);
    registerTestDocument(DIR);
    const registry = createToolRegistry(() => agentToolContext({ store, runner }));
    const imported = (await registry.run("import_media", args)) as Any;
    expect(imported.ok, JSON.stringify(imported)).toBe(true);
    const catalog = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    const row = catalog.clips.find((c: Any) => c.id === imported.media_ref);
    const file = row.external ? row.path : joinPath(DIR, row.path);
    calls = [];
    const [name, callArgs] = call(imported.media_ref);
    try {
      await registry.run(name, callArgs);
    } catch {
      /* a refusal is a reader that read nothing */
    }
    return {
      svgs: [original, file].map((p) => p.toLowerCase()),
      picture: joinPath(DIR, "internals/cache/proxies", imageProxyName(file)).toLowerCase(),
    };
  }
  for (const [what, original, args, text] of IMPORTS) {
    for (const [param, spec] of Object.entries(PARAMS)) {
      if (spec.kind !== "library-ref" || !spec.call) continue;
      const call = spec.call;
      it(`${what}: ${param} never hands the SVG itself to ffmpeg or ffprobe`, async () => {
        const { svgs } = await importThenRun(original, args, call, text);
        const raw = calls.filter(
          (c) =>
            !blindProbe(c) && c.slice(1).some((a) => svgs.some((s) => a.toLowerCase().includes(s))),
        );
        expect(raw.map((c) => c.join(" ").slice(0, 200))).toEqual([]);
      });
    }
    for (const param of PIXEL_READERS) {
      it(`${what}: ${param} reads the PNG drawn from it`, async () => {
        const { picture } = await importThenRun(original, args, PARAMS[param].call!, text);
        expect(drawn).toContain(text ?? SVG_TEXT);
        const read = calls.some(
          (c) =>
            (c[0] === "ffmpeg" || c[0] === "ffprobe") &&
            c.slice(1).some((a) => a.toLowerCase().includes(picture)),
        );
        expect(read, calls.map((c) => c.join(" ").slice(0, 140)).join("\n")).toBe(true);
      });
    }
  }

  it("a damaged .svg under a name of the agent's own is refused in words, and leaves no row to read", async () => {
    // The real checks, on the real text: the stand-in drawer above draws anything.
    setSvgDrawer(async (text) => {
      const p = prepareSvg(text);
      if ("why" in p) return p;
      return { png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), width: p.width, height: p.height };
    });
    const store = seed();
    fs.put("D:/Footage/broken.svg", `<svg xmlns="http://www.w3.org/2000/svg"><g></svg>`);
    registerTestDocument(DIR);
    const registry = createToolRegistry(() => agentToolContext({ store, runner }));
    const r = (await registry
      .run("import_media", { source: { path: "D:/Footage/broken.svg" }, name: "Logo" })
      .catch((e: unknown) => ({ ok: false, error: String((e as Error).message) }))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain(
      "'Logo' can't be used as a picture: it is damaged or is not really an SVG picture.",
    );
    const catalog = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    expect(catalog.clips.map((c: Any) => c.filename)).not.toContain("Logo");
  });
});

// A picture with transparency reaches a model laid on its background (art-daddy/backlog#346): a JPEG and a video have
// none, and its clear parts arrived as whatever its file keeps under them, mostly black, so a dark logo was a black
// square. Walked over every library-ref parameter the served contract has: whatever makes a JPEG or a video of the
// picture is either one of the readers that show it to a model, and lays it on its background first, or is named here
// as making something no model is shown. A parameter added later is held to it until it is put in one or the other.
// What is sent, decoded, is judged in src/media/seenPicture.smoke.e2e.ts.
describe("a picture with transparency is shown to a model only laid on its background", () => {
  /** Readers that show a model the picture. */
  const MODEL_READERS = [
    "generate_image reference_images[]",
    "generate_video end_frame",
    "generate_video reference_images[]",
    "generate_video start_frame",
    "inspect_color media_ref",
    "inspect_color reference",
    "inspect_media media_ref",
    "video_ask media_ref",
    "video_find_moment media_ref",
  ];
  /** Parameters that make a JPEG or a video of the picture that no model is shown, and why. An entry is a decision. */
  const NOT_SHOWN: Record<string, string> = {
    "export media_refs[]":
      "the export draws the picture on the timeline's canvas, as the person placed it",
    "run_ffmpeg inputs[]": "the agent's own ffmpeg command, whose output is what it asked for",
  };
  const readsClear = (c: string[]): boolean => c.slice(1).some((a) => a.includes(CLEAR_NAME));
  /** A picture with no transparency of its own made of it: a JPEG, or a video. */
  const makesOpaque = (c: string[]): boolean =>
    c[0] === "ffmpeg" && /\.(jpe?g|mp4|mov)$/i.test(String(c[c.length - 1]));
  const laidOn = (c: string[]): string | null =>
    c.map((a) => /drawbox=c=(white|black):t=fill:replace=1/.exec(a)?.[1]).find(Boolean) ?? null;
  const show = (c: string[]) => c.join(" ").slice(0, 220);

  for (const [param, spec] of Object.entries(PARAMS)) {
    if (spec.kind !== "library-ref" || !spec.call) continue;
    const call = spec.call;
    it(`${param}: makes no JPEG or video of it that is not laid on its background, unless no model is shown it`, async () => {
      const [name, args] = call("media_clear");
      await run(name, args);
      const made = calls.filter((c) => readsClear(c) && makesOpaque(c));
      if (MODEL_READERS.includes(param)) {
        expect(made.length, `${param} shows a model nothing of it`).toBeGreaterThan(0);
        expect(made.filter((c) => laidOn(c) !== "white").map(show)).toEqual([]);
      } else if (!(param in NOT_SHOWN)) {
        expect(made.map(show), `${param}: a model reader, or one in NOT_SHOWN?`).toEqual([]);
      }
    });
  }

  it("names only parameters the contract has, each in one class", () => {
    const params = Object.keys(PARAMS);
    for (const p of [...MODEL_READERS, ...Object.keys(NOT_SHOWN)]) expect(params, p).toContain(p);
    expect(MODEL_READERS.filter((p) => p in NOT_SHOWN)).toEqual([]);
  });
});

// A ref to media the project is MAKING (or that failed, or whose linked file is gone) is a ref that
// is RIGHT and has no file to read. Every tool that took one said its own thing about the missing
// file ("media not found", "frame not found", "couldn't probe ... No such file or directory"), and
// the model believed it: 28 of one session's 51 tool errors, and 20 failed placements in a month
// (T-15, T-32). The tools were fixed one at a time and each fix missed another, so this walks EVERY
// library-ref parameter the served contract has, nested ones included (the list above is derived,
// so a parameter added later is held to it too), in every state and from both callers.
describe("a ref to media being made, failed, offline or still importing is never reported as unknown", () => {
  const WAIT = "media_gen_wait1";
  const BAD = "media_gen_bad1";
  const GONE = "media_gone1";
  const TYPO = "media_typo1";
  /** A file the person is importing right now (UJ-088): no library id yet, so the agent only has the name the note gave it. */
  const IMPORTING = "Import_in_flight1.mp4";

  let releaseImport!: () => void;
  let importBatch: Promise<unknown>;
  beforeAll(() => {
    importBatch = withImportBatch(
      DIR,
      [`D:/shoot/${IMPORTING}`],
      () => new Promise<void>((res) => (releaseImport = res)),
    );
  });
  afterAll(async () => {
    releaseImport();
    await importBatch;
    resetImportBatches();
  });
  afterEach(() => __resetExportFlags());

  /** Parameters for which a state is a legitimate target, not a refusal. An entry is a decision. */
  const ALLOWED: Record<string, { states: string[]; why: string }> = {
    "set_clip_properties media_ref": {
      states: ["generating"],
      why: "a swap onto a generating ref is legitimate: the clip keeps its slot and the picture fills in when it lands (T-15); it is walked below with a probe that fails like the real one",
    },
    "add_captions subtitle_media_ref": {
      states: ["generating", "failed"],
      why: "a subtitle is imported, never generated, so no such ref can be in flight or fail",
    },
  };

  /** What kind of file the parameter takes, for the one state that needs a file of the right kind. */
  const OFFLINE_KIND: Record<string, { kind: string; file: string }> = {
    "add_captions subtitle_media_ref": { kind: "subtitle", file: "Interview.srt" },
  };

  /** A call that gives the entry no length, so a refusal has something to refuse (the template
   *  the attack tests use names one, and a length makes a generating ref placeable). */
  const STATE_CALL: Record<string, Call> = {
    "add_clips entries[].media_ref": (x) => [
      "add_clips",
      { entries: [{ media_ref: x, track_id: "v1", timeline_in: 60 }] },
    ],
  };

  /** What none of the four answers may say about a ref that is right (or, for a typo, about a state). */
  const SAYS_UNKNOWN =
    /not found|couldn't probe|no such file|could not sample|nothing in this project matches|unknown library id|not in the library/i;

  async function runAs(
    surface: "app" | "mcp",
    name: string,
    args: Record<string, unknown>,
    offline: { kind: string; file: string } = { kind: "video", file: "Interview.mp4" },
  ): Promise<Any> {
    const store = seed();
    const lib = joinPath(DIR, "internals/library.json");
    const cat = JSON.parse(await fs.readTextFile(lib));
    cat.clips.push(
      {
        id: WAIT,
        path: `library/${WAIT}.mp4`,
        filename: `${WAIT}.mp4`,
        kind: "video",
        status: "generating",
        added_at: Date.now() / 1000 - 30,
      },
      {
        id: BAD,
        path: `library/${BAD}.mp4`,
        filename: `${BAD}.mp4`,
        kind: "video",
        status: "failed",
        error: "content filter",
      },
      {
        id: GONE,
        path: `D:/Moved/${offline.file}`,
        filename: offline.file,
        kind: offline.kind,
        external: true,
      },
    );
    await fs.writeTextFile(lib, JSON.stringify(cat));
    registerTestDocument(DIR);
    const registry = createToolRegistry(() =>
      agentToolContext({ store, runner: probeLikeTheRealOne, surface }),
    );
    try {
      return await registry.run(name, args);
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  /** The harness runner answers every probe with a picture, which is why a tool that probes a file
   *  that is not there looks fine. The real ffprobe does not: it exits 1 with "No such file or
   *  directory", and that is the sentence the model was handed. This one does the same for the
   *  three state files, and still records every call so {@link probedStateFile} can see the attempt. */
  const probeLikeTheRealOne: CommandRunner = {
    run: async (program, args, ...rest) => {
      if (
        program === "ffprobe" &&
        args.some((a) => /media_gen_wait1|media_gen_bad1|Moved|Import_in_flight1/.test(a))
      ) {
        calls.push([program, ...args]);
        return {
          code: 1,
          stdout: "",
          stderr: `${args[args.length - 1]}: No such file or directory`,
        };
      }
      return runner.run(program, args, ...rest);
    },
  };

  /** The files of the three state rows: none of them may ever be handed to ffprobe or ffmpeg. They
   *  are not there (or not there yet), so the probe's "No such file or directory" is all it could
   *  say, and that is the answer that sent a model after a path. */
  const probedStateFile = (): string[] =>
    calls.flat().filter((a) => /media_gen_wait1|media_gen_bad1|Moved|Import_in_flight1/.test(a));

  /** What the tool said about the ref: its error, (inspect_color's reference) the said refusal, or the
   *  note of a read's answer on media still being made. */
  const said = (r: Any): string =>
    String(r?.error ?? r?.reference_error ?? (r?.status === "generating" ? r.note : ""));

  const walked = Object.entries(PARAMS).filter(
    (e): e is [string, (typeof PARAMS)[string] & { call: Call }] =>
      e[1].kind === "library-ref" && !!e[1].call,
  );

  it("walks every library-ref parameter the contract has", () => {
    expect(walked.length).toBeGreaterThanOrEqual(17);
    expect(walked.map(([p]) => p)).toEqual(
      expect.arrayContaining([
        "add_clips entries[].media_ref",
        "insert_clips entries[].media_ref",
        "generate_video start_frame",
        "generate_video end_frame",
        "generate_video reference_images[]",
        "generate_image reference_images[]",
        "export media_refs[]",
        "run_ffmpeg inputs[]",
        "inspect_color reference",
        "library_op id_or_path",
      ]),
    );
    for (const p of Object.keys(ALLOWED)) expect(PARAMS[p], p).toBeDefined();
  });

  for (const [param, spec] of walked) {
    const call = STATE_CALL[param] ?? spec.call;
    const row = OFFLINE_KIND[param];
    const allowed = (state: string): boolean => ALLOWED[param]?.states.includes(state) ?? false;

    // The id, and the path the library stores for it: both name the same asset, and a model that
    // is told "not found" about the first writes the second.
    for (const [form, ref] of [
      ["id", WAIT],
      ["path", `library/${WAIT}.mp4`],
    ] as const) {
      if (allowed("generating")) continue;
      it(`${param}: a generating ref (${form}) is said to be generating, to the app and over MCP`, async () => {
        const app = await runAs("app", ...call(ref));
        const mcp = await runAs("mcp", ...call(ref));
        for (const r of [app, mcp]) {
          expect(said(r), JSON.stringify(r).slice(0, 240)).toMatch(/still being generated/i);
          expect(said(r)).not.toMatch(SAYS_UNKNOWN);
        }
        // The in-app agent is told when it lands; an outside one never is, and is told so.
        expect(said(app)).toMatch(/you will be told when it lands/i);
        expect(said(mcp)).toMatch(/nothing will tell you/i);
        expect(said(mcp)).not.toMatch(/you will be told/i);
        // A read answers with the media's state, a change refuses (art-daddy/backlog#449); inspect_color
        // says a reference it cannot read inside its reply.
        const answered = toolEffect(param.split(" ")[0]) === "read" && !app.reference_error;
        if (answered) expect(app).toMatchObject({ ok: true, status: "generating" });
        else expect(app).not.toHaveProperty("pending");
        expect(app).not.toHaveProperty("retry_after_s");
        // The typed status an outside caller can act on.
        if (answered || mcp.ok === false) {
          expect(mcp).toMatchObject({ pending: true, status: "generating" });
          expect(mcp.retry_after_s).toBeGreaterThanOrEqual(10);
        }
        expect(probedStateFile()).toEqual([]);
      });
    }

    if (!allowed("failed"))
      it(`${param}: a FAILED generation says so, with its reason, and does not invite a retry`, async () => {
        for (const surface of ["app", "mcp"] as const) {
          const r = await runAs(surface, ...call(BAD));
          expect(said(r), `${surface} ${JSON.stringify(r).slice(0, 240)}`).toMatch(
            /failed to generate/i,
          );
          expect(said(r)).toContain("content filter");
          expect(said(r)).toMatch(/do not retry/i);
          expect(said(r)).not.toMatch(/still being generated/i);
        }
        expect(probedStateFile()).toEqual([]);
      });

    if (!allowed("offline"))
      it(`${param}: an OFFLINE linked file is offline, and the user is asked to relink it`, async () => {
        for (const surface of ["app", "mcp"] as const) {
          const r = await runAs(surface, ...call(GONE), row);
          expect(said(r), `${surface} ${JSON.stringify(r).slice(0, 240)}`).toMatch(/offline/i);
          expect(said(r)).toMatch(/relink/i);
          expect(said(r)).not.toMatch(SAYS_UNKNOWN);
          expect(said(r)).not.toContain("Moved"); // the library's name for it, never the user's folders
        }
        expect(probedStateFile()).toEqual([]);
      });

    // UJ-088: the person's drop has not landed; the agent was told the name in the import note and asks by it. Every parameter that takes a library ref says the file is on its
    // way in, and none probes a file that is not there yet (the probe's "No such file or directory" is the sentence that sends a model after a path).
    it(`${param}: a file the person is still importing is on its way in, not unknown, and nothing probes it`, async () => {
      for (const surface of ["app", "mcp"] as const) {
        const r = await runAs(surface, ...call(IMPORTING));
        expect(said(r), `${surface} ${JSON.stringify(r).slice(0, 240)}`).toMatch(
          /still being imported/i,
        );
        expect(said(r)).not.toMatch(SAYS_UNKNOWN);
        expect(said(r)).not.toMatch(/you will be told/i); // nothing tells the agent when an import lands
        expect(r).not.toHaveProperty("pending");
      }
      expect(probedStateFile()).toEqual([]);
    });

    it(`${param}: with the server's note switched off a still-importing name is 0.27.0 again`, async () => {
      __setExportFlag("import_note", false);
      const r = await runAs("mcp", ...call(IMPORTING));
      expect(said(r)).not.toMatch(/still being imported/i);
    });

    // The direction that keeps the rule honest: a typo is not a generation, a failure, an
    // offline file or an import, whatever the tool says about it.
    it(`${param}: a ref the library has never heard of is not reported as a state`, async () => {
      const r = await runAs("mcp", ...call(TYPO));
      expect(said(r)).not.toMatch(
        /still being generated|failed to generate|offline|still being imported/i,
      );
      expect(r).not.toHaveProperty("pending");
    });
  }

  // The one parameter for which a generating ref is a legitimate target, and the exemption above
  // only says so: it was never true. The swap fell through to ffprobe like every other door, so on a
  // real machine it answered "couldn't probe ... No such file or directory" (the harness probe that
  // says yes to everything hid it). With a probe that fails like the real one, it must succeed.
  it("set_clip_properties media_ref: a swap onto a generating ref keeps the slot and probes nothing", async () => {
    for (const surface of ["app", "mcp"] as const) {
      const r = await runAs(surface, "set_clip_properties", { clip_ids: ["c0"], media_ref: WAIT });
      expect(r.ok, JSON.stringify(r).slice(0, 300)).toBe(true);
      const clip = (r.clips as Any[]).find((c) => c.id === "c0");
      expect(clip).toMatchObject({ media_ref: WAIT, kind: "video" });
      expect([clip.timeline_in, clip.timeline_out]).toEqual([0, 30]); // the slot is kept
    }
    expect(probedStateFile()).toEqual([]);
  });
});
