// add_captions holds back the indexer's next job for the whole call (backlog#760): its clips are captioned one after
// another, and a job let start in the gap after one clip's words ran beside the next clip's engine. The engine is
// stood in for below add_captions; it takes the looks' turn of the work gate as the real one does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addCaptionsTool } from "./captions";
import type { ClientToolContext } from "./context";
import { joinPath } from "./store";
import { parseWhisperCppJson, transcribeSpan } from "./transcribe";
import { __resetWorkGate, backgroundTurn, lookWhisper } from "./workGate";
import { resetLiveWait } from "../store/liveWait";
import { applyOp } from "../timeline/engine";
import type { Clip } from "../timeline/model";
import { transcriptJson } from "../test/speechRig";
import { CachingMemFs, DIR, resetTestDocuments, seededCtx as kitCtx } from "../test/timelineKit";

vi.mock("./transcribe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transcribe")>();
  return { ...actual, transcribeSpan: vi.fn(actual.transcribeSpan) };
});

type Any = Record<string, unknown>;

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !pred(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(pred()).toBe(true);
}

/** One audio track that plays two files, one after the other. */
async function twoClips(ctx: ClientToolContext): Promise<void> {
  const names = ["one", "two"];
  for (const name of names)
    await ctx.store.writeText(joinPath(DIR, `library/${name}.m4a`), "fake-media");
  await applyOp(ctx.store, "seed", (tl) => {
    tl.tracks.push({
      id: "a1",
      kind: "audio",
      z: tl.tracks.length,
      clips: names.map(
        (name, i) =>
          ({
            id: `au-${name}`,
            kind: "audio",
            media_ref: `library/${name}.m4a`,
            timeline_in: i * 300,
            timeline_out: i * 300 + 300,
            source_in: 0,
            source_out: 300,
          }) as Clip,
      ),
    });
  });
}

describe("add_captions waiting for words", () => {
  beforeEach(async () => {
    await resetTestDocuments();
    resetLiveWait();
    __resetWorkGate();
  });
  afterEach(() => {
    vi.mocked(transcribeSpan).mockReset();
    __resetWorkGate();
  });

  it("starts no background job between one clip's words and the next clip's run, and lets it start once the captions are made", async () => {
    const ctx = (await kitCtx(undefined, DIR, new CachingMemFs())).ctx;
    await twoClips(ctx);
    const runs: Array<() => void> = [];
    vi.mocked(transcribeSpan).mockImplementation(async () => {
      const parsed = await lookWhisper(() =>
        new Promise<void>((r) => runs.push(r)).then(() =>
          parseWhisperCppJson(transcriptJson("hello there")),
        ),
      );
      return { parsed: parsed!, existed: false };
    });
    const call = addCaptionsTool({}, ctx) as Promise<Any>;
    await until(() => runs.length === 1);
    let release: (() => void) | null | undefined;
    void backgroundTurn("whisper").then((r) => (release = r));
    await tick();
    expect(release, "while the first clip's engine runs").toBeUndefined();
    runs[0]();
    await until(() => runs.length === 2);
    await tick();
    expect(
      release,
      "after the first clip's words, as the second clip's run starts",
    ).toBeUndefined();
    runs[1]();
    const r = await call;
    expect(r.ok).toBe(true);
    await tick();
    expect(release).toBeTypeOf("function");
  });
});
