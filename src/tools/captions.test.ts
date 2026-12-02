// add_captions places clips a viewer will read, so these assert the CLIPS on the timeline —
// their words, their frames, their group — not that the tool was called.
//
// Transcription is stubbed by putting whisper's output where the app cache keeps it for the file,
// which is the same door a real second run comes through. That keeps whisper out of the test
// without faking the module boundary.
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { __setExportFlag } from "../api/exportFlags";
import { addCaptionsTool } from "./captions";
import { loadTimeline, applyOp } from "../timeline/engine";
import { lineWidthIn, textBox } from "../timeline/renderPlan";
import { CachingMemFs, DIR, resetTestDocuments, seededCtx as kitCtx } from "../test/timelineKit";
import { joinPath } from "./store";
import type { ClientToolContext } from "./context";
import type { CommandRunner } from "./command";
import type { Clip } from "../timeline/model";

type Any = Record<string, unknown>;
const FPS = 30;

/** A project on a disk the app cache can use: it needs to know when each file was written. */
const seededCtx = (runner?: CommandRunner) => kitCtx(runner, DIR, new CachingMemFs());

/** Seed the transcript cache for `ref` so ensureTranscript never shells out to whisper: whisper's
 *  own JSON, one token per word, a segment per segment number. The media must exist first. */
async function seedTranscript(
  ctx: ClientToolContext,
  ref: string,
  words: Array<[string, number, number] | [string, number, number, number]>,
  language = "",
): Promise<void> {
  // The slot itself, not a copy of its formula: a copy goes on seeding the old key when the key
  // changes, as it did for UJ-004 and again when transcripts moved to the app cache.
  const { transcriptCacheSlot } = await import("./transcribe");
  const src = await ctx.store.resolveRef(ref);
  const slot = await transcriptCacheSlot(ctx, String(src), "small", language || undefined);
  const cache = await ctx.store.appCache();
  if (!src || !slot.key || !cache) throw new Error(`cannot seed a transcript for ${ref}`);
  const segments = new Map<number, Array<[string, number, number]>>();
  for (const [word, start, end, segment] of words)
    segments.set(segment ?? 0, [...(segments.get(segment ?? 0) ?? []), [word, start, end]]);
  const ms = (s: number): number => Math.round(s * 1000);
  await cache.put(slot.namespace, slot.key, {
    result: { language: language || "en" },
    transcription: [...segments.values()].map((ws) => ({
      offsets: { from: ms(ws[0][1]), to: ms(ws[ws.length - 1][2]) },
      text: ws.map(([w]) => ` ${w}`).join(""),
      tokens: ws.map(([w, start, end]) => ({
        text: ` ${w}`,
        offsets: { from: ms(start), to: ms(end) },
        p: 1,
      })),
    })),
  });
}

/** A timeline with one audio clip covering [0, durFrames) that references `ref`. The media file
 *  is created too: ensureTranscript resolves the source BEFORE consulting its cache, so a ref
 *  that does not resolve never reaches the seeded transcript. */
async function withAudio(
  ctx: ClientToolContext,
  ref = "library/speech.m4a",
  durFrames = 300,
  trackId = "a1",
  createFile = true,
): Promise<void> {
  if (createFile) await ctx.store.writeText(joinPath(DIR, ref), "fake-media");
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
          timeline_out: durFrames,
          source_in: 0,
          source_out: durFrames,
        } as Clip,
      ],
    });
  });
}

const captions = (tl: Any): Clip[] =>
  ((tl.tracks as Any[]) ?? [])
    .flatMap((t) => (t.clips as Clip[]) ?? [])
    .filter((c) => c.kind === "text")
    .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));

const textOf = (c: Clip): string =>
  Array.isArray(c.content) ? c.content.map((r) => r.text).join(" ") : String(c.content ?? "");

describe("add_captions", () => {
  beforeEach(async () => {
    await resetTestDocuments();
  });

  // UJ-030: a caption is as long as fits ONE line of its box, so how long that is
  // depends on the canvas and the type size, and no caption it places wraps.
  describe("how long a caption is", () => {
    const SPEECH =
      "so today we are going to talk about the way captions fit on a screen and why the size of " +
      "the screen and the size of the text decide how many words each caption can hold without " +
      "wrapping onto a second line";
    const speech = (): Array<[string, number, number]> =>
      SPEECH.split(" ").map((t, i) => [t, i * 0.3, i * 0.3 + 0.25]);

    async function captionOn(
      canvas: { width: number; height: number },
      args: Any = {},
    ): Promise<Clip[]> {
      const { ctx, store } = await seededCtx();
      await applyOp(store, "canvas", (tl) => {
        tl.canvas = { ...tl.canvas, ...canvas, fps: FPS };
      });
      await withAudio(ctx, "library/speech.m4a", 600);
      await seedTranscript(ctx, "library/speech.m4a", speech());
      const r = (await addCaptionsTool({ max_gap_seconds: 0, ...args }, ctx)) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      return captions((await loadTimeline(store)) as unknown as Any);
    }
    const fitsItsBox = (c: Clip, canvas: { width: number; height: number }): boolean => {
      const box = textBox(c, canvas.width, canvas.height);
      return lineWidthIn(textOf(c), box) <= box.wPx;
    };

    it("never places a caption that would wrap, on a wide or a tall canvas", async () => {
      for (const canvas of [
        { width: 1920, height: 1080 },
        { width: 1080, height: 1920 },
      ]) {
        const caps = await captionOn(canvas);
        expect(caps.length).toBeGreaterThan(1);
        for (const c of caps)
          expect(fitsItsBox(c, canvas), `${textOf(c)} @${canvas.width}`).toBe(true);
        expect(caps.map(textOf).join(" ")).toBe(SPEECH); // and nothing was dropped
      }
    });

    it("makes shorter captions on a vertical canvas than on a wide one", async () => {
      const wide = await captionOn({ width: 1920, height: 1080 });
      const tall = await captionOn({ width: 1080, height: 1920 });
      expect(tall.length).toBeGreaterThan(wide.length);
    });

    it("makes shorter captions at a bigger type size", async () => {
      const small = await captionOn({ width: 1920, height: 1080 }, { style: { size: "s" } });
      const big = await captionOn({ width: 1920, height: 1080 }, { style: { size: "xl" } });
      expect(big.length).toBeGreaterThan(small.length);
      for (const c of big) expect(fitsItsBox(c, { width: 1920, height: 1080 })).toBe(true);
    });

    it("never runs a caption from one transcript segment into the next", async () => {
      const { ctx, store } = await seededCtx();
      await withAudio(ctx);
      await seedTranscript(ctx, "library/speech.m4a", [
        ["first", 0, 0.3, 1],
        ["part", 0.3, 0.6, 1],
        ["second", 0.6, 0.9, 2],
        ["part", 0.9, 1.2, 2],
      ]);
      await addCaptionsTool({ max_gap_seconds: 0 }, ctx);
      expect(captions((await loadTimeline(store)) as unknown as Any).map(textOf)).toEqual([
        "first part",
        "second part",
      ]);
    });
  });

  it("turns spoken words into caption clips at the frames they are spoken", async () => {
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [
      ["hello", 0, 0.5],
      ["world", 0.5, 1.0],
    ]);

    const r = (await addCaptionsTool({ max_words: 2, max_gap_seconds: 0 }, ctx)) as Any;
    expect(r.ok).toBe(true);

    const caps = captions(await loadTimeline(store));
    expect(caps.length).toBe(1);
    expect(textOf(caps[0])).toBe("hello world");
    // 0s..1s at 30fps, mapped through the clip's trim/position.
    expect([caps[0].timeline_in, caps[0].timeline_out]).toEqual([0, FPS]);
  });

  // A card collapsed to ONE run is why word-by-word / word-highlight / karaoke rendered
  // statically and why animation.emphasis had nothing to mark: those builds animate per chunk,
  // and one chunk cannot animate. The per-word timings were computed and then thrown away.
  it("emits one timed run PER WORD, so a word build has something to animate", async () => {
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [
      ["hello", 0, 0.5],
      ["world", 0.5, 1.0],
    ]);

    await addCaptionsTool({ max_words: 2, max_gap_seconds: 0 }, ctx);
    const runs = (captions(await loadTimeline(store))[0].content ?? []) as Any[];
    expect(runs.length).toBe(2); // not one joined string
    expect(runs.map((r) => r.text)).toEqual(["hello", "world"]);
    // The whole point is that they do not share a time: a build that reveals per word needs the
    // second word to start after the first.
    expect(runs[1].t_in).toBeGreaterThan(Number(runs[0].t_in));
    expect(runs[0].t_in).toBe(0); // relative to the card, not the timeline
    // The card still reads as its full sentence for anything that joins the runs.
    expect(textOf(captions(await loadTimeline(store))[0])).toBe("hello world");
  });

  it("marks exactly ONE hero run, and picks the longest word", async () => {
    // `animation.emphasis` styles a run with `emphasis:true` (assCaption's runOverride). Without a
    // hero flag it had no target, so "one yellow word in a white caption" was unbuildable.
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [
      ["find", 0, 0.5],
      ["tracks", 0.5, 1.0],
    ]);

    await addCaptionsTool({ max_words: 2, max_gap_seconds: 0, hero: "longest" }, ctx);
    const runs = (captions(await loadTimeline(store))[0].content ?? []) as Any[];
    expect(runs.filter((r) => r.emphasis === true).length).toBe(1);
    expect(runs.find((r) => r.emphasis === true)?.text).toBe("tracks");
  });

  it("emphasises nothing by default, so existing captions are unchanged", async () => {
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [
      ["find", 0, 0.5],
      ["tracks", 0.5, 1.0],
    ]);

    await addCaptionsTool({ max_words: 2, max_gap_seconds: 0 }, ctx);
    const runs = (captions(await loadTimeline(store))[0].content ?? []) as Any[];
    expect(runs.some((r) => r.emphasis === true)).toBe(false);
  });

  it("splits at the caps instead of emitting one long clip", async () => {
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(
      ctx,
      "library/speech.m4a",
      ["one", "two", "three", "four"].map((w, i): [string, number, number] => [w, i, i + 0.9]),
    );

    await addCaptionsTool({ max_words: 2, max_gap_seconds: 0 }, ctx);
    const caps = captions(await loadTimeline(store));
    expect(caps.map(textOf)).toEqual(["one two", "three four"]);
  });

  it("groups everything it created so the set can be restyled in one call", async () => {
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [
      ["a", 0, 0.4],
      ["b", 2, 2.4],
    ]);

    const r = (await addCaptionsTool({ max_words: 1, max_gap_seconds: 0 }, ctx)) as Any;
    const caps = captions(await loadTimeline(store));
    expect(caps.length).toBe(2);
    expect(new Set(caps.map((c) => c.caption_group)).size).toBe(1);
    expect(caps[0].caption_group).toBe(r.caption_group);
    expect(String(r.caption_group ?? "")).not.toBe("");
  });

  it("never places overlapping captions, because the timeline would refuse them", async () => {
    // Two words close enough that naive rounding collides.
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [
      ["tight", 0, 0.9],
      ["packed", 0.5, 1.2],
    ]);

    expect(((await addCaptionsTool({ max_words: 1, max_gap_seconds: 0 }, ctx)) as Any).ok).toBe(
      true,
    );
    const caps = captions(await loadTimeline(store));
    for (let i = 1; i < caps.length; i++) {
      expect(Number(caps[i].timeline_in)).toBeGreaterThanOrEqual(Number(caps[i - 1].timeline_out));
    }
  });

  it("captions the track with the most speech, not the first one it finds", async () => {
    // The failure direction: picking track order would caption a stray music bed over dialogue.
    const { ctx, store } = await seededCtx();
    await withAudio(ctx, "library/bed.m4a", 300, "a1");
    await withAudio(ctx, "library/dialogue.m4a", 300, "a2");
    await seedTranscript(ctx, "library/bed.m4a", [["la", 0, 0.4]]);
    await seedTranscript(
      ctx,
      "library/dialogue.m4a",
      ["so", "here", "is", "the", "thing"].map((w, i): [string, number, number] => [
        w,
        i * 0.5,
        i * 0.5 + 0.4,
      ]),
    );

    const r = (await addCaptionsTool({ max_words: 1, max_gap_seconds: 0 }, ctx)) as Any;
    expect(r.source_track).toBe("a2");
    expect(captions(await loadTimeline(store)).map(textOf)).toEqual([
      "so",
      "here",
      "is",
      "the",
      "thing",
    ]);
  });

  it("holds a caption across a short gap rather than blinking off", async () => {
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [
      ["first", 0, 0.4],
      ["second", 0.7, 1.1],
    ]);

    await addCaptionsTool({ max_words: 1, max_gap_seconds: 0.5 }, ctx);
    const caps = captions(await loadTimeline(store));
    expect(Number(caps[0].timeline_out)).toBe(Number(caps[1].timeline_in));
  });

  it("captions every word the voice filter kept, one a caption, of the engine's own run over 64.6 s of speech (S1)", async () => {
    // The patched engine's capture (__fixtures__/whisper/vad/mask, art-daddy/backlog#318): today's decode of the file,
    // which stamps "Good morning and" from 0 s while the voice starts at 1.48 s, and the filter's record of it. Kept as
    // the app keeps it, then read, chunked one word a caption and placed: no word the transcript keeps may be lost on the
    // way (moved words that shared a frame were squeezed out of the track).
    const { ctx, store } = await seededCtx();
    await applyOp(store, "canvas", (tl) => {
      tl.canvas = { ...tl.canvas, fps: FPS };
    });
    const ref = "library/s1.wav";
    await withAudio(ctx, ref, Math.ceil(64.6 * FPS));
    const mask = (name: string): unknown =>
      JSON.parse(
        readFileSync(
          path.join(__dirname, "__fixtures__", "whisper", "vad", "mask", `${name}.json`),
          "utf8",
        ),
      );
    const decoded = mask("plain-speech") as Any;
    const { speech } = mask("spans-speech") as Any;
    const { transcriptCacheSlot, peekTranscript } = await import("./transcribe");
    const src = String(await ctx.store.resolveRef(ref));
    const slot = await transcriptCacheSlot(ctx, src);
    await (await ctx.store.appCache())!.put(slot.namespace, slot.key!, { ...decoded, speech });
    const kept = (await peekTranscript(ctx, src))!.words.map((w) => w.word);
    expect(kept.slice(0, 3)).toEqual(["Good", "morning", "and"]);

    const r = (await addCaptionsTool({ max_words: 1, max_gap_seconds: 0 }, ctx)) as Any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(captions(await loadTimeline(store)).map(textOf)).toEqual(kept);
  });

  describe("captions every word of the transcript, with the voice filter or without, at any speed and frame rate", () => {
    // The invariant is placement's, not the filter's: a caption track never drops a word its transcript holds where
    // the clip plays. Words whisper stamps at one time, words the filter moved, and words a clip's speed puts on one
    // project frame used to squeeze each other out of a one-word-a-caption track (art-daddy/backlog#326; QA's finding
    // 1 on #84; the reviewer's S1 at 4x: 209 of 219 captioned without the filter, 208 with it).
    // The engine's own runs (__fixtures__/whisper/vad): vad-lab's S1, X4, S2 and S3a, and QA's own x4 (music, speech,
    // music) and pauses (speech with long pauses) of 1 Dec, each decoded as today and heard by the filter alone.
    // Captioned with the filter's record and without it (the switch off), one word a caption and by default, at the
    // clip's own speed on a 30 fps project and at four times its speed on 24 and 30 fps projects.
    const CAPTURED: ReadonlyArray<readonly [string, string, string, number]> = [
      ["S1", "mask/plain-speech", "mask/spans-speech", 64.6],
      ["X4", "mask/plain-intro-outro", "mask/spans-intro-outro", 80],
      ["S2", "mask/plain-batch.1-S2", "mask/spans-batch.1-S2", 11.6],
      ["S3a", "mask/plain-batch.2-S3a", "mask/spans-batch.3-S3a", 20],
      ["QA's x4", "qa/plain-x4", "qa/spans-x4", 80.4],
      ["QA's pauses", "qa/plain-pauses", "qa/spans-pauses", 77],
    ];
    const PLAYBACK: ReadonlyArray<readonly [speed: number, fps: number]> = [
      [1, 30],
      [4, 24],
      [4, 30],
    ];
    const vad = (name: string): Any =>
      JSON.parse(
        readFileSync(
          path.join(__dirname, "__fixtures__", "whisper", "vad", `${name}.json`),
          "utf8",
        ),
      ) as Any;
    /** The words of the file's transcript, and the words its captions show, in order. */
    async function captioned(
      [name, plain, spans, seconds]: readonly [string, string, string, number],
      args: Any,
      filter: boolean,
      [speed, fps]: readonly [number, number],
    ): Promise<{ said: string[]; shown: string[] }> {
      await resetTestDocuments();
      __setExportFlag("speech_voice_filter", filter);
      try {
        const { ctx, store } = await seededCtx();
        await applyOp(store, "canvas", (tl) => {
          tl.canvas = { ...tl.canvas, fps };
        });
        const ref = `library/${name.replace(/\W+/g, "-")}-${filter ? "on" : "off"}.wav`;
        await ctx.store.writeText(joinPath(DIR, ref), "fake-media");
        // The whole file, played at `speed`: its source frames at the project's rate, its length on the timeline
        // divided by the speed.
        await applyOp(store, "seed", (tl) => {
          tl.tracks.push({
            id: "a1",
            kind: "audio",
            z: tl.tracks.length,
            clips: [
              {
                id: "au-a1",
                kind: "audio",
                media_ref: ref,
                timeline_in: 0,
                timeline_out: Math.ceil((seconds * fps) / speed),
                source_in: 0,
                source_out: Math.ceil(seconds * fps),
                ...(speed === 1 ? {} : { speed }),
              } as Clip,
            ],
          });
        });
        const { transcriptCacheSlot, peekTranscript } = await import("./transcribe");
        const src = String(await ctx.store.resolveRef(ref));
        const slot = await transcriptCacheSlot(ctx, src);
        const decoded = vad(plain);
        await (await ctx.store.appCache())!.put(
          slot.namespace,
          slot.key!,
          filter ? { ...decoded, speech: vad(spans).speech } : decoded,
        );
        const t = (await peekTranscript(ctx, src))!;
        // The case is only a case if the filter's record is what was read with the filter, and nothing of it without.
        expect(t.voice?.found, "the filter heard voice in the file").toBe(
          filter ? true : undefined,
        );
        const r = (await addCaptionsTool({ max_gap_seconds: 0, ...args }, ctx)) as Any;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const caps = captions(await loadTimeline(store));
        // Placeable as it is: one track, no caption over another, none without a frame.
        caps.forEach((c, i) => {
          expect(Number(c.timeline_out)).toBeGreaterThan(Number(c.timeline_in));
          if (i)
            expect(Number(c.timeline_in)).toBeGreaterThanOrEqual(Number(caps[i - 1].timeline_out));
        });
        return {
          said: t.words.map((w) => w.word.trim()).filter(Boolean),
          shown: caps.flatMap((c) => textOf(c).split(/\s+/).filter(Boolean)),
        };
      } finally {
        __setExportFlag("speech_voice_filter", true);
      }
    }
    for (const clip of CAPTURED)
      for (const playback of PLAYBACK)
        for (const [how, args] of [
          ["one word a caption", { max_words: 1 }],
          ["the default captions", {}],
        ] as const)
          it(`${clip[0]} at ${playback[0]}x on a ${playback[1]} fps project, ${how}`, async () => {
            for (const filter of [false, true]) {
              const { said, shown } = await captioned(clip, args, filter, playback);
              expect(shown, `captioned ${filter ? "with" : "without"} the filter`).toEqual(said);
            }
          });
  });
  it("applies casing to what the viewer reads", async () => {
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [["shout", 0, 0.5]]);

    await addCaptionsTool({ case: "upper", max_gap_seconds: 0 }, ctx);
    expect(textOf(captions(await loadTimeline(store))[0])).toBe("SHOUT");
  });

  it("adds no styling of its own when none was asked for", async () => {
    // The app's default look must come from the renderer's defaults, not from the tool
    // inventing a font the user never chose.
    const { ctx, store } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [["plain", 0, 0.5]]);

    await addCaptionsTool({ max_gap_seconds: 0 }, ctx);
    const cap = captions(await loadTimeline(store))[0];
    expect(cap.style).toBeUndefined();
    expect(cap.animation).toBeUndefined();
  });

  it("refuses an audio track that does not exist rather than captioning a different one", async () => {
    const { ctx } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [["hi", 0, 0.4]]);

    const r = (await addCaptionsTool({ track_id: "nope" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("nope");
  });

  it("says there is no speech rather than silently succeeding with nothing", async () => {
    const { ctx } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", []);

    const r = (await addCaptionsTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/no speech/i);
  });

  it("reports an unreadable source as a failure, not as silence", async () => {
    // A broken transcriber that reads as "no speech" is how footage gets shipped uncaptioned.
    const { ctx } = await seededCtx();
    await withAudio(ctx, "library/missing.m4a", 300, "a1", false);
    const r = (await addCaptionsTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/NOT an absence of speech/i);
  });

  // UJ-014: an offline linked source is the user's to relink, so say that, by its library name.
  it("names an OFFLINE linked source as offline and to relink it", async () => {
    const { ctx } = await seededCtx();
    await ctx.store.writeText(
      joinPath(DIR, "internals", "library.json"),
      JSON.stringify({
        clips: [
          {
            id: "media_gone",
            path: "D:/Downloads/iCloud Fotos/New Jeans.mp3",
            filename: "New Jeans.mp3",
            kind: "audio",
            external: true,
          },
        ],
      }),
    );
    await withAudio(ctx, "media_gone", 300, "a1", false);

    const r = (await addCaptionsTool({}, ctx)) as Any;

    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/NOT an absence of speech/i);
    expect(String(r.error)).toMatch(/'New Jeans\.mp3' is offline/);
    expect(String(r.error)).toMatch(/relink/i);
  });

  it("refuses a timeline with no audio at all", async () => {
    const { ctx } = await seededCtx();
    const r = (await addCaptionsTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/no audio/i);
  });

  it("rejects an out-of-range hold instead of clamping it silently", async () => {
    const { ctx } = await seededCtx();
    await withAudio(ctx);
    await seedTranscript(ctx, "library/speech.m4a", [["hi", 0, 0.4]]);
    const r = (await addCaptionsTool({ max_gap_seconds: 5 }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("max_gap_seconds");
  });
});

describe("add_captions from a subtitle file", () => {
  beforeEach(async () => {
    await resetTestDocuments();
  });

  const SRT =
    "1\n00:00:01,000 --> 00:00:02,000\nHello.\n\n2\n00:00:03,000 --> 00:00:04,000\nWorld.\n";

  const writeSubs = async (ctx: ClientToolContext, body = SRT, name = "library/subs.srt") => {
    await ctx.store.writeText(joinPath(DIR, name), body);
    return name;
  };

  it("places cues at their AUTHORED timecodes, not re-chunked", async () => {
    const { ctx, store } = await seededCtx();
    const ref = await writeSubs(ctx);
    const r = (await addCaptionsTool({ subtitle_media_ref: ref }, ctx)) as Any;
    expect(r.ok).toBe(true);
    const caps = captions(await loadTimeline(store));
    expect(caps.map(textOf)).toEqual(["Hello.", "World."]);
    expect(caps.map((c) => [c.timeline_in, c.timeline_out])).toEqual([
      [30, 60],
      [90, 120],
    ]);
  });

  it("groups them, so the imported set restyles in one call", async () => {
    const { ctx, store } = await seededCtx();
    const r = (await addCaptionsTool({ subtitle_media_ref: await writeSubs(ctx) }, ctx)) as Any;
    const caps = captions(await loadTimeline(store));
    expect(new Set(caps.map((c) => c.caption_group))).toEqual(new Set([r.caption_group]));
  });

  it("needs no audio on the timeline at all", async () => {
    // The whole point: this path never transcribes.
    const { ctx } = await seededCtx();
    const r = (await addCaptionsTool({ subtitle_media_ref: await writeSubs(ctx) }, ctx)) as Any;
    expect(r.ok).toBe(true);
  });

  it("refuses to be combined with options it would silently ignore", async () => {
    const { ctx } = await seededCtx();
    const ref = await writeSubs(ctx);
    const r = (await addCaptionsTool({ subtitle_media_ref: ref, max_words: 3 }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("max_words");
  });

  it("refuses a file that is not a subtitle", async () => {
    const { ctx } = await seededCtx();
    await ctx.store.writeText(joinPath(DIR, "library/clip.mp4"), "not really");
    const r = (await addCaptionsTool({ subtitle_media_ref: "library/clip.mp4" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/not a subtitle file/i);
  });

  it("reports a malformed file instead of adding nothing", async () => {
    const { ctx, store } = await seededCtx();
    const ref = await writeSubs(ctx, "garbage --> nonsense\nBroken.\n");
    const r = (await addCaptionsTool({ subtitle_media_ref: ref }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(captions(await loadTimeline(store))).toHaveLength(0);
  });

  it("never places overlapping captions from overlapping cues", async () => {
    const { ctx, store } = await seededCtx();
    const ref = await writeSubs(
      ctx,
      "1\n00:00:01,000 --> 00:00:04,000\nlong\n\n2\n00:00:02,000 --> 00:00:05,000\noverlapping\n",
    );
    expect(((await addCaptionsTool({ subtitle_media_ref: ref }, ctx)) as Any).ok).toBe(true);
    const caps = captions(await loadTimeline(store));
    for (let i = 1; i < caps.length; i++) {
      expect(Number(caps[i].timeline_in)).toBeGreaterThanOrEqual(Number(caps[i - 1].timeline_out));
    }
  });
});
