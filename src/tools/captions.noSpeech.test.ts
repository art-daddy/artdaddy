// add_captions on clips with no speech (art-daddy/backlog#318): a transcript made with the voice filter says where it heard
// no voice, so captions over music, sound or silence are answered with the clips and their stretches in project frames,
// instead of the bare "no speech detected to caption", and nothing is placed. The transcriber is the real one except that
// a test says what each stretch's run ends with.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addCaptionsTool } from "./captions";
import type { ClientToolContext } from "./context";
import { joinPath } from "./store";
import { transcribeSpan, type ParsedTranscript } from "./transcribe";
import { resetLiveWait } from "../store/liveWait";
import { applyOp, loadTimeline } from "../timeline/engine";
import type { Clip } from "../timeline/model";
import { CachingMemFs, DIR, resetTestDocuments, seededCtx as kitCtx } from "../test/timelineKit";

vi.mock("./transcribe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transcribe")>();
  return { ...actual, transcribeSpan: vi.fn(actual.transcribeSpan) };
});

type Any = Record<string, unknown>;

/** One audio clip of `ref` on its own track: frames `[tin, tin + length)` of a 30 fps timeline play its source from
 *  frame `sourceIn`. */
async function place(
  ctx: ClientToolContext,
  ref: string,
  trackId: string,
  tin: number,
  length: number,
  sourceIn: number,
): Promise<void> {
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
          timeline_in: tin,
          timeline_out: tin + length,
          source_in: sourceIn,
          source_out: sourceIn + length,
        } as Clip,
      ],
    });
  });
}

/** A stretch's transcript as the app keeps one made with the voice filter: no words, and the voice it heard (source
 *  seconds on the file's clock). Without `voice`, one made without the filter. */
const heard = (voice?: { found: boolean; spans: Array<[number, number]> }): ParsedTranscript => ({
  language: null,
  duration_seconds: 30,
  segments: [],
  words: [],
  ...(voice ? { voice } : {}),
});

/** Each file's stretch ends with the transcript `byRef` gives it. */
function transcribed(byRef: Record<string, ParsedTranscript>): void {
  vi.mocked(transcribeSpan).mockImplementation(async (_ctx, ref) => ({
    parsed: byRef[ref],
    existed: false,
  }));
}

const textClips = async (ctx: ClientToolContext) =>
  (await loadTimeline(ctx.store)).tracks
    .flatMap((t) => t.clips ?? [])
    .filter((c) => c.kind === "text");

describe("add_captions on clips with no speech", () => {
  beforeEach(async () => {
    await resetTestDocuments();
    resetLiveWait();
  });
  afterEach(() => vi.mocked(transcribeSpan).mockReset());

  it("names the clips and their stretches in project frames and adds nothing", async () => {
    const ctx = (await kitCtx(undefined, DIR, new CachingMemFs())).ctx;
    // A music bed from frame 150, playing its file's seconds 2 to 12: the filter heard no voice in it.
    await place(ctx, "library/bed.m4a", "a1", 150, 300, 60);
    // A sting from frame 0 (its seconds 0 to 10) where the filter heard something voice-like from 4 s to 5.5 s that
    // gave no words.
    await place(ctx, "library/sting.m4a", "a2", 0, 300, 0);
    transcribed({
      "library/bed.m4a": heard({ found: false, spans: [] }),
      "library/sting.m4a": heard({ found: true, spans: [[4, 5.5]] }),
    });

    const r = (await addCaptionsTool({}, ctx)) as Any;

    expect(r).toMatchObject({ ok: false, reason: "no_speech", timing: "project_frames" });
    expect(r.error).toBe(
      "No speech in these clips (music, sound or silence): au-a1 (frames 150-450); au-a2 (frames 0-120, 165-300). " +
        "No captions were added: there are no words to caption.",
    );
    expect(r.no_speech).toEqual([
      { clip_id: "au-a1", track_id: "a1", no_speech: [[150, 450]], speech: "none" },
      {
        clip_id: "au-a2",
        track_id: "a2",
        no_speech: [
          [0, 120],
          [165, 300],
        ],
      },
    ]);
    expect(await textClips(ctx)).toEqual([]);
  });

  it("answers a track asked for by name with its own clips only", async () => {
    const ctx = (await kitCtx(undefined, DIR, new CachingMemFs())).ctx;
    await place(ctx, "library/bed.m4a", "a1", 0, 300, 0);
    await place(ctx, "library/sting.m4a", "a2", 0, 300, 0);
    transcribed({
      "library/bed.m4a": heard({ found: false, spans: [] }),
      "library/sting.m4a": heard({ found: false, spans: [] }),
    });

    const r = (await addCaptionsTool({ track_id: "a2" }, ctx)) as Any;

    expect(r.reason).toBe("no_speech");
    expect((r.no_speech as Array<{ clip_id: string }>).map((c) => c.clip_id)).toEqual(["au-a2"]);
    expect(await textClips(ctx)).toEqual([]);
  });

  it("keeps today's answer for a transcript made without the filter: nothing is known about its voice", async () => {
    const ctx = (await kitCtx(undefined, DIR, new CachingMemFs())).ctx;
    await place(ctx, "library/old.m4a", "a1", 0, 300, 0);
    transcribed({ "library/old.m4a": heard() });

    const r = (await addCaptionsTool({}, ctx)) as Any;

    expect(r).toEqual({ ok: false, error: "no speech detected to caption" });
  });
});
