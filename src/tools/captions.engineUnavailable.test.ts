// add_captions when the speech engine cannot start on this PC (art-daddy/backlog#274): the answer says so with its
// reason and the advice not to retry, nothing is placed, and the windows after the first are not started, because the
// engine's state is the PC's, not a file's. The transcriber is the real one except that a test says what the
// stretch's run ends with.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addCaptionsTool } from "./captions";
import type { ClientToolContext } from "./context";
import { TranscriptionFailure } from "./speechFailure";
import { joinPath } from "./store";
import { SpeechEngineUnavailableError, transcribeSpan } from "./transcribe";
import { resetLiveWait } from "../store/liveWait";
import { applyOp, loadTimeline } from "../timeline/engine";
import type { Clip } from "../timeline/model";
import { CachingMemFs, DIR, resetTestDocuments, seededCtx as kitCtx } from "../test/timelineKit";

vi.mock("./transcribe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transcribe")>();
  return { ...actual, transcribeSpan: vi.fn(actual.transcribeSpan) };
});

type Any = Record<string, unknown>;

async function withAudio(ctx: ClientToolContext, ref: string, trackId: string): Promise<void> {
  await ctx.store.writeText(joinPath(DIR, ref), "fake-media");
  await applyOp(ctx.store, "seed", (tl) => {
    tl.tracks.push({
      id: trackId,
      kind: "audio",
      z: tl.tracks.length,
      clips: [
        {
          id: `au-${trackId}`,
          kind: "audio",
          media_ref: ref,
          timeline_in: 0,
          timeline_out: 300,
          source_in: 0,
          source_out: 300,
        } as Clip,
      ],
    });
  });
}

async function threeClips(): Promise<ClientToolContext> {
  const ctx = (await kitCtx(undefined, DIR, new CachingMemFs())).ctx;
  await withAudio(ctx, "library/one.m4a", "a1");
  await withAudio(ctx, "library/two.m4a", "a2");
  await withAudio(ctx, "library/three.m4a", "a3");
  return ctx;
}

const textClips = async (ctx: ClientToolContext) =>
  (await loadTimeline(ctx.store)).tracks
    .flatMap((t) => t.clips ?? [])
    .filter((c) => c.kind === "text");

describe("add_captions when the speech engine cannot start", () => {
  beforeEach(async () => {
    await resetTestDocuments();
    resetLiveWait();
  });
  afterEach(() => vi.mocked(transcribeSpan).mockReset());

  it("says the engine cannot start and not to retry, starts it once for three clips, and adds nothing", async () => {
    const ctx = await threeClips();
    vi.mocked(transcribeSpan).mockImplementation(async () => {
      throw new SpeechEngineUnavailableError({ code: -1058471934, stderr: "" });
    });
    const r = (await addCaptionsTool({}, ctx)) as Any;
    expect(vi.mocked(transcribeSpan), "no window is started after the first").toHaveBeenCalledTimes(
      1,
    );
    expect(r).toMatchObject({ ok: false, reason: "engine_unavailable" });
    expect(String(r.error)).toMatch(/Captions were NOT added/);
    expect(String(r.error)).toMatch(/Windows blocked the speech engine/);
    expect(String(r.note)).toMatch(/Do not retry/);
    expect((r.failed as Array<{ clip_id: string }>).map((f) => f.clip_id).sort()).toEqual([
      "au-a1",
      "au-a2",
      "au-a3",
    ]);
    expect(await textClips(ctx)).toEqual([]);
  });

  it("still tries every clip when the engine ran and failed on one: that is the file's failure", async () => {
    const ctx = await threeClips();
    vi.mocked(transcribeSpan).mockImplementation(async () => {
      throw new TranscriptionFailure("engine_failed", "whisper-cli failed (code=3): bad audio");
    });
    const r = (await addCaptionsTool({}, ctx)) as Any;
    expect(vi.mocked(transcribeSpan)).toHaveBeenCalledTimes(3);
    expect(r.reason).toBeUndefined();
    expect(r.note).toBeUndefined();
    expect(String(r.error)).toMatch(/transcription failed for all 3 audio clip/);
  });
});
