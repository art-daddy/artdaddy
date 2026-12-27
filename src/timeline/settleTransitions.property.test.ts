// Property tests for settleTransitions (art-daddy/backlog#748). Whatever an edit leaves, settling never throws, settles
// in one pass, leaves the validator nothing to refuse about a transition, only ever drops or shortens a transition_in
// (one note each), and leaves a timeline the validator already accepts exactly as it was.
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import type { Timeline } from "./model";
import { settleTransitions } from "./settleTransitions";
import { TRANSITION_KINDS } from "./transition";
import { validateTimeline } from "./validate";

/** The validator's two refusals of a transition_in. */
const TRANSITION_ERROR = /transition_in needs a preceding clip|transition_in\.duration=/;

type Spec = {
  at: number;
  len: number;
  text: boolean;
  source: boolean;
  trans: { kind: string; duration: number } | null;
};

const transArb = fc.option(
  fc.record({
    kind: fc.constantFrom(...TRANSITION_KINDS),
    duration: fc.integer({ min: 1, max: 150 }),
  }),
  { nil: null, freq: 2 },
);

/** Clips anywhere: gaps, overlaps, transitions on first clips and longer than either clip. */
const looseSpec: fc.Arbitrary<Spec> = fc.record({
  at: fc.integer({ min: 0, max: 600 }),
  len: fc.integer({ min: 1, max: 90 }),
  text: fc.integer({ min: 0, max: 6 }).map((n) => n === 0),
  source: fc.boolean(),
  trans: transArb,
});

const fpsArb = fc.constantFrom(12, 24, 25, 29.97, 30, 60);

/** A timeline as an edit leaves it: tracks of clips sorted by start (normalizeTimeline sorts them), in frames or in
 *  seconds. Times are written in frames and divided by the fps for a seconds timeline. */
function build(fps: number, seconds: boolean, tracks: Spec[][]): Timeline {
  const k = seconds ? 1 / fps : 1;
  return {
    ...(seconds ? {} : { units: "frames" }),
    canvas: { width: 1920, height: 1080, fps },
    tracks: tracks.map((specs, ti) => ({
      id: `v${ti + 1}`,
      kind: "video",
      z: ti,
      clips: [...specs]
        .sort((a, b) => a.at - b.at)
        .map((s, ci) => {
          const transition_in = s.trans
            ? { transition_in: { kind: s.trans.kind, duration: s.trans.duration * k } }
            : {};
          const span = { timeline_in: s.at * k, timeline_out: (s.at + s.len) * k };
          return s.text
            ? { id: `t${ti}_${ci}`, kind: "text", text: "x", ...span, ...transition_in }
            : {
                id: `c${ti}_${ci}`,
                kind: "video",
                media_ref: "a.mp4",
                ...span,
                ...(s.source ? { source_in: 100 * k, source_out: (100 + s.len) * k } : {}),
                ...transition_in,
              };
        }),
    })),
  } as unknown as Timeline;
}

const looseTimeline = fc
  .tuple(
    fpsArb,
    fc.boolean(),
    fc.array(fc.array(looseSpec, { maxLength: 6 }), { minLength: 1, maxLength: 3 }),
  )
  .map(([fps, seconds, tracks]) => build(fps, seconds, tracks));

type AnyClip = Record<string, unknown> & { transition_in?: { kind: string; duration: number } };
const clipsOf = (tl: Timeline): AnyClip[][] =>
  tl.tracks.map((t) => (t.clips ?? []) as unknown as AnyClip[]);
const copy = (tl: Timeline): Timeline => JSON.parse(JSON.stringify(tl)) as Timeline;

describe("settleTransitions — properties", () => {
  it("never throws, whatever it is handed", () => {
    const loose = fc.record(
      {
        units: fc.oneof(fc.constantFrom("frames", "FRAMES", "seconds"), fc.anything()),
        canvas: fc.oneof(
          fc.anything(),
          fc.record({ width: fc.anything(), height: fc.anything(), fps: fc.anything() }),
        ),
        tracks: fc.oneof(
          fc.anything(),
          fc.array(
            fc.oneof(
              fc.anything(),
              fc.record(
                {
                  id: fc.anything(),
                  kind: fc.anything(),
                  z: fc.anything(),
                  clips: fc.oneof(
                    fc.anything(),
                    fc.array(
                      fc.oneof(
                        fc.anything(),
                        fc.record(
                          {
                            id: fc.anything(),
                            kind: fc.oneof(
                              fc.constantFrom("video", "audio", "text"),
                              fc.anything(),
                            ),
                            media_ref: fc.anything(),
                            timeline_in: fc.oneof(fc.integer(), fc.double(), fc.anything()),
                            timeline_out: fc.oneof(fc.integer(), fc.double(), fc.anything()),
                            source_in: fc.anything(),
                            source_out: fc.anything(),
                            transition_in: fc.oneof(
                              fc.anything(),
                              fc.record({
                                kind: fc.oneof(fc.constant("crossfade"), fc.anything()),
                                duration: fc.oneof(fc.integer(), fc.double(), fc.anything()),
                              }),
                            ),
                          },
                          { requiredKeys: [] },
                        ),
                      ),
                    ),
                  ),
                },
                { requiredKeys: [] },
              ),
            ),
          ),
        ),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(fc.oneof(fc.anything(), loose), (junk) => {
        expect(() => settleTransitions(junk as Timeline)).not.toThrow();
      }),
      { numRuns: 800 },
    );
  });

  it("leaves the validator nothing to refuse about a transition, and only drops or shortens one", () => {
    fc.assert(
      fc.property(looseTimeline, (tl) => {
        const before = copy(tl);
        const notes = settleTransitions(tl);
        expect(validateTimeline(tl).filter((e) => TRANSITION_ERROR.test(e))).toEqual([]);
        let changed = 0;
        clipsOf(tl).forEach((clips, ti) =>
          clips.forEach((clip, ci) => {
            const was = clipsOf(before)[ti][ci];
            const { transition_in: now, ...rest } = clip;
            const { transition_in: then, ...restThen } = was;
            expect(rest).toEqual(restThen);
            if (JSON.stringify(now) !== JSON.stringify(then)) changed++;
            if (now !== undefined) {
              expect(then).toBeDefined();
              expect(now.kind).toBe(then!.kind);
              expect(now.duration).toBeGreaterThan(0);
              expect(now.duration).toBeLessThanOrEqual(then!.duration);
            }
          }),
        );
        expect(notes).toHaveLength(changed);
      }),
      { numRuns: 400 },
    );
  });

  it("settles in one pass: a second pass finds nothing to change", () => {
    fc.assert(
      fc.property(looseTimeline, (tl) => {
        settleTransitions(tl);
        const once = copy(tl);
        expect(settleTransitions(tl)).toEqual([]);
        expect(tl).toEqual(once);
      }),
      { numRuns: 300 },
    );
  });

  it("leaves a timeline the validator accepts exactly as it was, at the tolerance's edge too", () => {
    // Clips that abut or leave gaps, each transition at most a few frames past the shorter of its two clips: the
    // validator accepts most of them, some only within its tolerance, and those are the ones that must stay as written.
    const acceptedTrack = fc
      .array(
        fc.record({
          gap: fc.integer({ min: 0, max: 20 }),
          len: fc.integer({ min: 1, max: 90 }),
          text: fc.integer({ min: 0, max: 6 }).map((n) => n === 0),
          source: fc.boolean(),
          kind: fc.constantFrom(...TRANSITION_KINDS),
          over: fc.integer({ min: -60, max: 3 }),
          withTrans: fc.boolean(),
        }),
        { maxLength: 6 },
      )
      .map((rows) => {
        let at = 0;
        let prevLen: number | null = null;
        return rows.map((r): Spec => {
          at += r.gap;
          const duration = prevLen === null ? 0 : Math.min(r.len, prevLen) + r.over;
          const spec: Spec = {
            at,
            len: r.len,
            text: r.text,
            source: r.source,
            trans: r.withTrans && duration > 0 ? { kind: r.kind, duration } : null,
          };
          at += r.len;
          prevLen = r.len;
          return spec;
        });
      });
    fc.assert(
      fc.property(
        fpsArb,
        fc.boolean(),
        fc.array(acceptedTrack, { minLength: 1, maxLength: 3 }),
        (fps, seconds, tracks) => {
          const tl = build(fps, seconds, tracks);
          fc.pre(validateTimeline(tl).length === 0);
          const before = copy(tl);
          expect(settleTransitions(tl)).toEqual([]);
          expect(tl).toEqual(before);
        },
      ),
      { numRuns: 400 },
    );
  });
});
