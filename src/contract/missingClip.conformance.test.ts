import { describe, expect, it } from "vitest";

import catalog from "./catalog.json";
import { flushTestDocuments, MemFs, seededCtx } from "../test/timelineKit";
import { createToolRegistry } from "../tools";
import { loadTimeline } from "../timeline/engine";
import { joinPath } from "../tools/store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// Every tool that takes a clip id must, when that clip is gone, tell the model so in words it can
// act on: the id, that it isn't on the current timeline, and to re-read get_timeline. One user's session hit a
// clip removed between reading the timeline and acting on it, and the refusal gave no way to tell
// a stale id from a typo. 3ba29aa added `missingClip` at the sites that were seen; this walks
// EVERY such tool in the contract, with otherwise-VALID arguments, so the only thing wrong with
// each call is the id — the realistic case.
//
// Driven through the registry (the agent's door), against a real seeded timeline, and it also
// checks nothing was written: a refusal that half-applies is worse than one that is vague.

const GONE = "clip_gone_7f3a";

class StagingFs extends MemFs {
  async rename(from: string, to: string): Promise<void> {
    const contents = await this.readTextFile(from);
    this.files.delete(joinPath(from));
    this.files.set(joinPath(to), contents);
  }
}

/** Minimal valid args per tool, each naming GONE wherever a clip id goes. */
const CALLS: Record<string, Record<string, unknown>> = {
  apply_color: { clip_ids: [GONE], brightness: 0.1 },
  apply_effects: { clip_ids: [GONE], add: [{ type: "blur" }] },
  export: { clip_ids: [GONE] },
  get_transcript: { clip_id: GONE },
  inspect_color: { clip_id: GONE },
  inspect_media: { clip_id: GONE },
  link_clips: { clip_ids: [GONE, `${GONE}_b`] },
  move_clips: { moves: [{ clip_id: GONE, to_timeline_in: 30 }] },
  remove_clips: { clip_ids: [GONE] },
  ripple_delete: { clip_id: GONE },
  set_clip_properties: { clip_ids: [GONE], opacity: 0.5 },
  set_keyframes: { clip_id: GONE, property: "opacity", keyframes: [{ t: 0, v: 1 }] },
  set_transition: { clip_id: GONE, transition_in: { kind: "fade", duration: 10 } },
  split_clips: { splits: [{ clip_id: GONE, at: 15 }] },
  unlink_clips: { clip_ids: [GONE] },
  update_text: { clip_ids: [GONE], content: "hello" },
  video_ask: { clip_id: GONE, prompt: "what happens?" },
  video_find_moment: { clip_id: GONE, query: "a rocket" },
};

/** Tools whose schema names a clip id at any depth — read from the contract, not remembered. */
function clipIdTools(): string[] {
  const mentions = (o: unknown): boolean => {
    if (!o || typeof o !== "object") return false;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (k === "properties" && v && typeof v === "object") {
        if (Object.keys(v).some((n) => /^clip_ids?$/.test(n))) return true;
      }
      if (mentions(v)) return true;
    }
    return false;
  };
  return (catalog as Any).tools
    .filter((t: Any) => mentions(t.parameters ?? t.input_schema))
    .map((t: Any) => t.name)
    .sort();
}

describe("every clip-id tool explains a missing clip actionably", () => {
  it("covers every tool in the contract that takes a clip id", () => {
    expect(Object.keys(CALLS).sort()).toEqual(clipIdTools());
  });

  const check = async (name: string, args: Record<string, unknown>) => {
    const fs = new StagingFs();
    const { ctx, store } = await seededCtx(undefined, undefined, fs);
    const reg = createToolRegistry(() => ctx as Any) as Any;
    const before = JSON.stringify(await loadTimeline(store));
    const filesBefore = [...fs.files.entries()];

    const r = (await reg.run(name, args)) as Any;

    // Nothing may be written whatever the message says.
    expect(JSON.stringify(await loadTimeline(store))).toBe(before);
    expect([...fs.files.entries()]).toEqual(filesBefore);
    expect(r.ok, `${name} accepted a clip that does not exist`).toBe(false);
    const msg = String(r.error ?? "");
    expect(msg, `${name}: ${msg}`).toContain(GONE);
    expect(msg, `${name}: ${msg}`).toMatch(/isn't on the current timeline/);
    expect(msg, `${name}: ${msg}`).toMatch(/get_timeline/);
  };

  it.each(Object.entries(CALLS))("%s names the id, says it is gone, and says to re-read", check);

  // unlink_clips has a second refusal, for a clip that IS there but is linked to nothing. The two must not read alike:
  // only a gone id means the agent's picture of the timeline is stale. Both write nothing.
  it("unlink_clips tells a gone id apart from a clip that is there but not linked", async () => {
    const fs = new StagingFs();
    const { ctx, store } = await seededCtx(undefined, undefined, fs);
    const reg = createToolRegistry(() => ctx as Any) as Any;
    const added = (await reg.run("add_clips", {
      entries: [{ media_ref: "a.png", timeline_in: 0, timeline_out: 30, track_id: "v1" }],
    })) as Any;
    expect(added.ok).toBe(true);
    const there = String(added.created[0].clip_id);
    await flushTestDocuments();
    const before = JSON.stringify(await loadTimeline(store));
    const filesBefore = [...fs.files.entries()];
    const unchanged = async () => {
      await flushTestDocuments();
      expect(JSON.stringify(await loadTimeline(store))).toBe(before);
      expect([...fs.files.entries()]).toEqual(filesBefore);
    };

    const gone = (await reg.run("unlink_clips", { clip_ids: [GONE] })) as Any;
    expect(gone.ok).toBe(false);
    expect(gone.error).toContain(GONE);
    expect(gone.error).toMatch(/isn't on the current timeline/);
    expect(gone.error).toMatch(/get_timeline/);
    await unchanged();

    const unlinked = (await reg.run("unlink_clips", { clip_ids: [there] })) as Any;
    expect(unlinked.ok).toBe(false);
    expect(unlinked.error).toMatch(/no linked clips to unlink/);
    expect(unlinked.error).not.toMatch(/current timeline|get_timeline/);
    await unchanged();
  });
});
