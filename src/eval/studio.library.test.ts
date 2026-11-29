// The plain studio stand-ins keep one library for the run, and what the studio's own generation tools make is in it
// from the moment it is made, as the app catalogs generated media when the generation starts (tools/import.ts
// registerPendingClip; tools/genJobs.e2e.ts checks the row). The library used to know only its fixed items, so a
// look-up of a generated voiceover or image by its id answered "unknown clip id" while the app finds it: in the grid
// of 29 Nov that one refused call failed lang_ru_voiceover_words in 7 of 7 runs, and generate_image_and_place twice.
// An id that nothing made is still unknown, so a look-up never succeeds for media that does not exist.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClientToolRegistry } from "../tools/registry";
import { Budget } from "./pricing";
import { driveScripted, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import {
  emptyStudioState,
  registerStudioStubs,
  STUDIO_IMAGE_REF,
  STUDIO_MUSIC_REF,
  STUDIO_VIDEO_REF,
  STUDIO_VOICEOVER_REF,
} from "./studio";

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
