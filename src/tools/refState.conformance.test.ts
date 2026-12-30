// A `media_ref` that is still being GENERATED must never be reported as unknown.
//
// Generation returns a ref immediately; the file appears tens of seconds later. In that window the
// ref is correct AND resolves to nothing. Every tool worded its own null branch, and only add_clips
// had been taught the difference, so one real session told the model "media not found: media_gen_…"
// 21 times. It believed the message, decided its ref was wrong, and started guessing filesystem
// paths — 28 of that session's 51 tool errors came from this one sentence.
//
// The list of tools is DERIVED from the served contract rather than hand-written, so a new tool
// that takes a `media_ref` fails here until it is either wired up or explicitly exempted. That is
// the whole point: the previous shape of this rule was "each caller remembers", which is how the
// gap existed in the first place.
import { describe, expect, it, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";

import { PAID_TOOLS } from "../agent/loop";
import { toolEffect } from "../agent/toolEffect";
import { callAiProxy } from "../api/ai";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { paramsByTool } from "../contract/views";
import { resetImportBatches, withImportBatch } from "../store/importJobs";
import { clipVideoTool, cropImageTool, probeMediaTool } from "./media";
import { inspectColorTool, inspectMediaTool } from "./inspect";
import { registerVisionTools } from "./vision";
import { registerVideoTools } from "./video";
import { paidReadStatus } from "./paidReadStatus";
import { ClientToolRegistry } from "./registry";
import type { ClientToolContext } from "./context";
import { joinPath, ProjectStoreAccess, type DirEntry, type FsLike } from "./store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Surface = NonNullable<ClientToolContext["surface"]>;

vi.mock("../api/ai", () => ({
  callAiProxy: vi.fn(async () => ({ result: {}, media: [] })),
  toB64: () => "",
  fromB64: () => new Uint8Array(),
  RateLimitError: class extends Error {},
}));

const DIR = "C:/proj";
const PENDING = "media_gen_pending01";
const FAILED = "media_gen_failed01";
const OFFLINE = "media_offline01";
/** A file the person is importing right now (UJ-088): it has no library id yet, so the agent can only say the name it was given. */
const IMPORTING = "big_1.mp4";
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
beforeEach(() => vi.mocked(callAiProxy).mockClear());
/** What the in-app agent was told before MCP had its own wording. Frozen: that agent IS told when
 *  the media lands, so this is true for it, and changing it changes what the model does. */
const APP_PENDING = `'${PENDING}' is still being generated, so there is nothing to read yet. The ref is correct; you will be told when it lands. Don't re-generate it and don't guess a file path.`;

class Fs implements FsLike {
  files = new Map<string, string>();
  async exists(p: string): Promise<boolean> {
    return this.files.has(joinPath(p));
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(joinPath(p), c);
  }
  async readBytes(): Promise<Uint8Array> {
    throw new Error("ENOENT");
  }
  async writeBytes(): Promise<void> {}
  async readDir(): Promise<DirEntry[]> {
    return [];
  }
  async mkdir(): Promise<void> {}
}

/** A catalog holding one generating row and one failed row, and NO files on disk — exactly the
 *  state a generation tool leaves behind between submit and settle. `surface` is who is calling:
 *  left out it is the in-app agent, which is what every context was before MCP had its own wording.
 *  `timeline` is written when given. */
function ctx(surface?: Surface, timeline?: unknown, files: string[] = []): ClientToolContext {
  const fs = new Fs();
  for (const f of files) fs.files.set(joinPath(DIR, f), "x");
  if (timeline) fs.files.set(joinPath(DIR, "internals/timeline.json"), JSON.stringify(timeline));
  fs.files.set(
    joinPath(DIR, "internals/library.json"),
    JSON.stringify({
      clips: [
        {
          id: PENDING,
          path: `library/${PENDING}.mp4`,
          kind: "video",
          status: "generating",
          added_at: Date.now() / 1000 - 30,
        },
        {
          id: FAILED,
          path: `library/${FAILED}.mp4`,
          kind: "video",
          status: "failed",
          error: "content filter",
        },
        // UJ-014: linked from the user's disk, and no longer there.
        {
          id: OFFLINE,
          path: "D:/Downloads/iCloud Fotos/New Jeans.mp4",
          filename: "New Jeans.mp4",
          kind: "video",
          external: true,
        },
      ],
    }),
  );
  return {
    store: new ProjectStoreAccess(DIR, fs),
    runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
    ...(surface ? { surface } : {}),
  };
}

/** Every contract tool that accepts a `media_ref`, and how to call it with one. */
const CALLS: Record<string, (ref: string, surface?: Surface) => Promise<unknown>> = {
  probe_media: (ref, s) => probeMediaTool({ media_ref: ref }, ctx(s)),
  inspect_media: (ref, s) => inspectMediaTool({ media_ref: ref }, ctx(s)),
  inspect_color: (ref, s) => inspectColorTool({ media_ref: ref }, ctx(s)),
  crop_image: (ref, s) =>
    cropImageTool({ media_ref: ref, bbox: { x: 0, y: 0, w: 10, h: 10 } }, ctx(s)),
  clip_video: (ref, s) =>
    clipVideoTool({ media_ref: ref, start_s: 0, end_s: 1, output_name: "out.mp4" }, ctx(s)),
  vision_describe: (ref, s) =>
    viaRegistry(registerVisionTools, "vision_describe", { media_ref: ref }, s),
  find_content: (ref, s) =>
    viaRegistry(registerVisionTools, "find_content", { media_ref: ref, prompt: "x" }, s),
  video_ask: (ref, s) =>
    viaRegistry(registerVideoTools, "video_ask", { media_ref: ref, prompt: "x" }, s),
  video_find_moment: (ref, s) =>
    viaRegistry(registerVideoTools, "video_find_moment", { media_ref: ref, query: "x" }, s),
};

type Register = (r: ClientToolRegistry, getCtx: () => ClientToolContext | null) => void;

async function viaRegistry(
  register: Register,
  name: string,
  args: Record<string, unknown>,
  surface?: Surface,
): Promise<unknown> {
  const reg = new ClientToolRegistry();
  register(reg, () => ctx(surface));
  return reg.run(name, args);
}

/** Tools whose `media_ref` cannot name generated media. An entry here is a decision.
 *
 *  `set_clip_properties` takes a `media_ref` to SWAP a clip's source, and a still-generating ref is
 *  a legitimate target: the clip already has its slot, so the swap needs no length from the file and
 *  the picture fills in when the media lands — the same promise add_clips makes. Reporting it as
 *  "pending" would refuse an edit that works. */
const EXEMPT: string[] = ["set_clip_properties"];

const contractTools = paramsByTool();
/** A clip on the timeline playing media still being generated. */
const CLIP_ON_PENDING = {
  canvas: { fps: 30 },
  tracks: [
    {
      id: "v1",
      kind: "video",
      clips: [{ id: "c1", kind: "video", media_ref: PENDING, timeline_in: 0, timeline_out: 30 }],
    },
  ],
};
const takesMediaRef = Object.entries(contractTools)
  .filter(([, v]) => v.params.includes("media_ref"))
  .map(([name]) => name)
  .sort();

describe("every tool that takes a media_ref knows 'pending' from 'unknown'", () => {
  it("covers the whole contract surface (a new media_ref tool lands here first)", () => {
    const missing = takesMediaRef.filter((t) => !CALLS[t] && !EXEMPT.includes(t));
    expect(missing).toEqual([]);
  });

  for (const name of takesMediaRef) {
    if (EXEMPT.includes(name)) continue;
    // A read answers a generation in flight, or a failed one, with the media's state as a normal reply
    // (art-daddy/backlog#449); a tool that changes something refuses.
    const isRead = toolEffect(name) === "read";
    /** What a reply says about media still being made. */
    const pendingSaid = (r: Any): string => String((isRead ? r?.note : r?.error) ?? "");

    it(`${name}: a generating ref is reported as pending, not as a wrong ref`, async () => {
      const r = (await CALLS[name](PENDING)) as Any;
      if (isRead) {
        expect(r).toMatchObject({ ok: true, status: "generating", pending: true });
        expect(r).not.toHaveProperty("error");
        expect(r.eta_s).toBeGreaterThanOrEqual(10);
        expect(callAiProxy).not.toHaveBeenCalled();
      } else expect(r.ok).toBe(false);
      const msg = pendingSaid(r);
      expect(msg).toMatch(/still being generated/i);
      // The failure this replaces: the model reads "not found", concludes its ref is wrong, and
      // invents a path. So the old wording must be GONE, not merely accompanied.
      expect(msg).not.toMatch(/not found/i);
      expect(msg).toMatch(/don't guess a file path|will be told when it lands/i);
    });

    it(`${name}: a FAILED generation says so instead of inviting a retry of the same ref`, async () => {
      const r = (await CALLS[name](FAILED)) as Any;
      if (isRead) {
        expect(r).toMatchObject({ ok: true, status: "failed" });
        expect(r).not.toHaveProperty("pending");
        expect(callAiProxy).not.toHaveBeenCalled();
      } else expect(r.ok).toBe(false);
      const msg = String(r?.error ?? "");
      expect(msg).toMatch(/failed to generate/i);
      expect(msg).toContain("content filter"); // the provider's reason survives to the model
    });

    // UJ-014: "media not found" told the model its ref was wrong. The ref is right; the user's file
    // moved, and only the user can point the library at it again.
    it(`${name}: an OFFLINE linked file is offline, not unknown`, async () => {
      const r = (await CALLS[name](OFFLINE)) as Any;
      const msg = String(r?.error ?? "");
      expect(msg).toMatch(/offline/i);
      expect(msg).toContain("New Jeans.mp4");
      expect(msg).toMatch(/relink/i);
      expect(msg).not.toMatch(/not found|could not sample/i);
      // Never the user's folder layout: the model gets the library's name for it.
      expect(msg).not.toContain("iCloud Fotos");
    });

    // UJ-088: the person's drop has not landed, and the agent names the file it was told about. "Not found" there sends it off to re-import or guess a path.
    it(`${name}: a file the person is still importing is on its way in, not an unknown name`, async () => {
      for (const surface of ["app", "mcp"] as const) {
        const r = (await CALLS[name](IMPORTING, surface)) as Any;
        const msg = String(r?.error ?? "");
        expect(msg, surface).toMatch(/still being imported/i);
        expect(msg, surface).not.toMatch(/not found|could not sample|unknown/i);
        expect(msg, surface).toMatch(/don't import it again/i);
        expect(msg, surface).toMatch(/don't guess a file path/i);
        expect(msg, surface).not.toMatch(/you will be told/i); // nothing tells the agent when an import lands
        expect(r, surface).not.toHaveProperty("pending");
      }
    });

    it(`${name}: with the server's note switched off it is 0.27.0 again: an unknown name`, async () => {
      __setExportFlag("import_note", false);
      const r = (await CALLS[name](IMPORTING)) as Any;
      expect(String(r?.error ?? "")).not.toMatch(/still being imported/i);
      expect(String(r?.error ?? "")).toMatch(/not found|could not sample/i);
    });

    // The direction that keeps the rule honest: a genuine typo must still read as a typo, or the
    // fix would just have swapped one misleading message for another.
    it(`${name}: an unknown ref still says it is unknown`, async () => {
      const r = (await CALLS[name]("media_typo")) as Any;
      const msg = String(r?.error ?? "");
      expect(msg).not.toMatch(/still being generated|still being imported/i);
      expect(msg).toMatch(/not found|could not sample/i);
    });

    // The in-app agent is told when background media lands, and what it reads here must not change:
    // this is the sentence as it was before MCP had its own wording.
    it(`${name}: for the in-app agent the pending answer is the frozen sentence, with no time to ask again`, async () => {
      const r = (await CALLS[name](PENDING, "app")) as Any;
      expect(pendingSaid(r)).toBe(APP_PENDING);
      if (!isRead) expect(r).not.toHaveProperty("pending");
      expect(r).not.toHaveProperty("retry_after_s");
    });

    // An MCP agent is never told. "You will be told when it lands" there is the sentence that made
    // one session poll 243 times, so it must be GONE and replaced by what a caller can act on.
    it(`${name}: over MCP a generating ref is a typed pending status, and says nothing will tell the caller`, async () => {
      const r = (await CALLS[name](PENDING, "mcp")) as Any;
      expect(r).toMatchObject({ pending: true, status: "generating" });
      expect(Number.isInteger(r.eta_s)).toBe(true);
      expect(r.eta_s).toBeGreaterThanOrEqual(10);
      expect(r.retry_after_s).toBeGreaterThanOrEqual(10);
      expect(r.retry_after_s).toBeLessThanOrEqual(60);
      const msg = pendingSaid(r);
      expect(msg).toMatch(/still being generated/i);
      expect(msg).toMatch(/nothing will tell you/i);
      expect(msg).toContain(`${r.retry_after_s} s`);
      expect(msg).not.toMatch(/you will be told/i);
      expect(msg).not.toMatch(/not found/i);
      expect(msg).toMatch(/don't guess a file path/i);
    });

    // Only the wording of "still generating" differs by surface: a failed generation, an offline
    // file and a typo read the same to both, and carry no pending status.
    it(`${name}: over MCP a failed, offline or unknown ref is reported exactly as in the app`, async () => {
      for (const ref of [FAILED, OFFLINE, "media_typo"]) {
        const app = (await CALLS[name](ref, "app")) as Any;
        const mcp = (await CALLS[name](ref, "mcp")) as Any;
        expect(mcp.error, ref).toBe(app.error);
        expect(mcp, ref).not.toHaveProperty("pending");
      }
    });
  }

  // Reads that name their media another way than `media_ref` (art-daddy/backlog#449).
  // Withdrawn from the served contract but still registered, so the walk above does not reach them.
  it.each(["probe_media", "vision_describe", "find_content"])(
    "%s, no longer offered but still registered, answers a generating ref the same way",
    async (name) => {
      const r = (await CALLS[name](PENDING)) as Any;
      expect(r).toMatchObject({ ok: true, status: "generating", note: APP_PENDING });
      expect(callAiProxy).not.toHaveBeenCalled();
    },
  );

  it("image_ask, which names its media in images[], answers a generating one the same way", async () => {
    const r = await viaRegistry(registerVisionTools, "image_ask", {
      images: [{ media_ref: PENDING }],
      prompt: "x",
    });
    expect(r).toMatchObject({ ok: true, status: "generating", note: APP_PENDING });
    expect(callAiProxy).not.toHaveBeenCalled();
  });

  it("inspect_color of a clip playing generating media answers its state, not a frame error", async () => {
    const r = await inspectColorTool({ clip_id: "c1" }, ctx("app", CLIP_ON_PENDING));
    expect(r).toMatchObject({ ok: true, status: "generating", note: APP_PENDING });
  });

  // A paid look at media not ready yet is not asked about: the approval gate answers what the tool would
  // (paidReadStatus.ts).
  const READY = "library/ready.png";
  const look = (name: string, ...refs: string[]) =>
    name === "image_ask"
      ? { images: refs.map((media_ref) => ({ media_ref })), prompt: "x" }
      : { media_ref: refs[0], prompt: "x", query: "x" };

  it.each([...PAID_TOOLS].filter((n) => toolEffect(n) === "read"))(
    "%s: the gate answers a generating or failed ref without asking, and leaves a ready one to the card",
    async (name) => {
      const c = ctx("app", undefined, [READY]);
      expect(await paidReadStatus(c, name, look(name, PENDING))).toMatchObject({
        status: "generating",
        note: APP_PENDING,
      });
      expect(await paidReadStatus(c, name, look(name, FAILED))).toMatchObject({ status: "failed" });
      expect(await paidReadStatus(c, name, look(name, READY))).toBeNull();
      expect(await paidReadStatus(c, name, look(name, "media_typo"))).toBeNull();
    },
  );

  // Withdrawn and a write (it saves a style), so the walk above does not reach it; its references may be links.
  it("extract_style: the gate answers a generating or failed reference, past a link, and leaves the rest to the card", async () => {
    const c = ctx("app", undefined, [READY]);
    const ask = (...references: string[]) => paidReadStatus(c, "extract_style", { references });
    const link = "https://youtu.be/abc";
    expect(await ask(link, PENDING)).toMatchObject({ status: "generating", note: APP_PENDING });
    expect(await ask(READY, FAILED)).toMatchObject({ status: "failed" });
    expect(await ask(link, READY, "media_typo")).toBeNull();
  });

  it("the gate follows a clip to its media, and reads every image of image_ask", async () => {
    const c = ctx("app", CLIP_ON_PENDING, [READY]);
    const state = { status: "generating" };
    expect(await paidReadStatus(c, "video_ask", { clip_id: "c1", prompt: "x" })).toMatchObject(
      state,
    );
    expect(await paidReadStatus(c, "image_ask", look("image_ask", READY, PENDING))).toMatchObject(
      state,
    );
  });
});
