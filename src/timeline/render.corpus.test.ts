// Commit-1 byte-identical GATE for the renderPlan extraction (render parity).
//
// These snapshot the EXPORTER's `buildRenderCommand(...).filterComplex` for the thin, intricate
// paths the extraction is most likely to perturb: centred crossfade + tpad hold, speed + crossfade,
// Ken-Burns size animation recentre, blend modes, multi-track z-ordering, and text interleaved
// between video layers (which the CURRENT exporter composites LAST — a fact this snapshot pins so
// Commit 2's z-band fix is a visible, reviewed change, not a silent drift).
//
// DISCIPLINE (owner Q6): this file is frozen GREEN against the CURRENT code BEFORE the extraction.
// After the refactor it is re-run WITHOUT `-u`; any diff is proof the extraction changed export
// output, not a snapshot to bless. Existing render.test.ts snapshots must likewise stay untouched.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { blendLines, gradeFilters } from "./lookFormula";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** A SECONDS-view timeline built from explicit tracks (so a single track can hold ABUTTING clips —
 *  the shape a crossfade + its outgoing hold require, which the per-clip `tl()` helper can't make). */
function timeline(tracks: Any[], canvas = { width: 1920, height: 1080, fps: 30 }): Timeline {
  return { canvas, tracks } as Timeline;
}
const vtrack = (id: string, z: number, clips: Any[]) => ({ id, kind: "video", z, clips });

const fc = (t: Timeline): string => buildRenderCommand(t, "/out.mp4").filterComplex;

describe("render corpus (Commit-1 byte-identical gate)", () => {
  it("centred crossfade + outgoing tpad hold (abutting same-track pair)", () => {
    // Clip A holds its last frame while B's incoming dissolve straddles the cut; B gets the front
    // lead-in. Exercises holdDur (derived from B's transition) + leadIn + the centred setpts offset.
    const t = timeline([
      vtrack("v", 0, [
        { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
        {
          media_ref: "/b.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 2,
          timeline_out: 4,
          transition_in: { kind: "crossfade", duration: 0.5 },
        },
      ]),
    ]);
    expect(fc(t)).toMatchSnapshot();
  });

  // Snapshot deliberately re-frozen once, and only here: a RETIMED clip now carries a one-frame
  // `stop_mode=clone` tail. Its retimed stream ended a fraction of a frame short of its slot, and
  // the black base showed through for the final frame — reproduced on real pixels in
  // speedTail.smoke.e2e.ts (last frame luma 16 against 235). The speed-1 entries above are
  // untouched, which is what confines the change to the clips that can have the gap.
  it("speed change combined with a centred crossfade", () => {
    // start_duration + stop_duration scale by speed; setpts divides by speed. The interaction of a
    // 2x clip with the lead-in pad is a classic off-by-a-factor site.
    const t = timeline([
      vtrack("v", 0, [
        { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
        {
          media_ref: "/b.mp4",
          source_in: 0,
          source_out: 4,
          timeline_in: 2,
          timeline_out: 4,
          speed: 2,
          transition_in: { kind: "crossfade", duration: 0.5 },
        },
      ]),
    ]);
    expect(fc(t)).toMatchSnapshot();
  });

  // Re-frozen once, for UJ-007: the size is fixed at the box's peak (2304x1296 here) for the whole
  // chain and the per-frame zoom moved to the end, on the timeline clock. Nothing else moved.
  it("Ken-Burns size animation recentres the aspect-preserved clip in its box (cover)", () => {
    const t = timeline([
      vtrack("v", 0, [
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          fit: "cover",
          transform: {
            position: {
              x: [
                { t: 0, v: 0.5 },
                { t: 2, v: 0.55 },
              ],
              y: 0.5,
            },
            scale: [
              { t: 0, v: 1 },
              { t: 2, v: 1.2 },
            ],
          },
        },
      ]),
    ]);
    const filename = "src/timeline/__snapshots__/render.corpus.test.ts.snap";
    expect(createHash("sha256").update(readFileSync(filename)).digest("hex")).toBe(
      "b3b06281570d7721efd325d4800fab104777760b06be1ad34404d42cfe22c274",
    );
    const baselines = createRequire(`${process.cwd()}/package.json`)(`./${filename}`) as Record<
      string,
      string
    >;
    const legacy = JSON.parse(
      baselines[
        "render corpus (Commit-1 byte-identical gate) > Ken-Burns size animation recentres the aspect-preserved clip in its box (cover) 1"
      ],
    ) as string;
    expect(legacy).toMatchSnapshot();
    const width =
      "max(2,round((if(lt(T,0.000000),1920.000000,if(lt(T,2.000000),(1920.000000+(384.000000)*clip((T-0.000000)/2.000000,0,1)),2304.000000)))/2)*2)";
    const height =
      "max(2,round((if(lt(T,0.000000),1080.000000,if(lt(T,2.000000),(1080.000000+(216.000000)*clip((T-0.000000)/2.000000,0,1)),1296.000000)))/2)*2)";
    const scale = `max((${width})/W,(${height})/H)`;
    const apertureWidth = `((${width})/(${scale}))`;
    const apertureHeight = `((${height})/(${scale}))`;
    const aperture =
      `format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='alpha(X,Y)*` +
      `gte(X,(W-(${apertureWidth}))/2)*lt(X,(W+(${apertureWidth}))/2)*` +
      `gte(Y,(H-(${apertureHeight}))/2)*lt(Y,(H+(${apertureHeight}))/2)',`;
    const seam = "setpts=PTS-STARTPTS+0,scale=w=";
    expect(legacy.split(seam)).toHaveLength(2);
    expect(fc(t), "v2 adds only the approved stable-size cover aperture").toBe(
      legacy.replace(seam, `setpts=PTS-STARTPTS+0,${aperture}scale=w=`),
    );
  });

  it("blend mode composites via the split/alphamerge chain", () => {
    const t = timeline([
      vtrack("bg", 0, [
        { media_ref: "/bg.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
      ]),
      vtrack("fg", 1, [
        {
          media_ref: "/fg.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          blend: "screen",
        },
      ]),
    ]);
    const filename = "src/timeline/__snapshots__/render.corpus.test.ts.snap";
    const baselines = createRequire(`${process.cwd()}/package.json`)(`./${filename}`) as Record<
      string,
      string
    >;
    const legacy = JSON.parse(
      baselines[
        "render corpus (Commit-1 byte-identical gate) > blend mode composites via the split/alphamerge chain 1"
      ],
    ) as string;
    expect(legacy).toMatchSnapshot();
    // art-daddy/backlog#118, reviewed: the mode works on the colours, as the preview's does (it worked on ffmpeg's YUV planes), so the
    // lines that blend the layer are lookFormula.ts's. The rest of the graph is the frozen one.
    const from = legacy.indexOf("[ov0]split=2");
    const to = legacy.indexOf(";[ov1]scale=");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const blended = blendLines({
      mode: "screen",
      below: "ov0",
      layer: "v1",
      out: "ov1",
      prefix: "bl1",
      src: (spec) => `color=${spec}:s=1920x1080:r=30:d=2.000000`,
      x: "0",
      y: "0",
      gate: "between(t,-0.016667,1.983333)",
      end: 60,
      fps: 30,
    });
    expect(fc(t), "only the lines of the blend differ from the frozen corpus").toBe(
      legacy.slice(0, from) + blended.join(";") + legacy.slice(to),
    );
  });

  it("multi-track z-ordering stacks overlays low-z first", () => {
    const t = timeline([
      vtrack("hi", 2, [
        {
          media_ref: "/c.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          transform: { position: { x: 0.7, y: 0.7 }, scale: 0.3 },
        },
      ]),
      vtrack("lo", 0, [
        { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
      ]),
      vtrack("mid", 1, [
        {
          media_ref: "/b.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          transform: { position: { x: 0.5, y: 0.5 }, scale: 0.6 },
        },
      ]),
    ]);
    expect(fc(t)).toMatchSnapshot();
  });

  // z0 video, z1 caption, z2 video: the caption composites at its OWN z-band (a libass `ass` overlay),
  // so the higher-z video correctly paints OVER it — unlike the old drawtext path, which forced every
  // caption last (on top of everything, ignoring z). This is the one intended C2 exporter change.
  it("text composites at its z-band so a higher-z video overlays the caption (not drawtext-last)", () => {
    const t = timeline([
      vtrack("v0", 0, [
        { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
      ]),
      {
        id: "cap",
        kind: "text",
        z: 1,
        clips: [
          {
            kind: "text",
            text: "Lower third",
            timeline_in: 0,
            timeline_out: 2,
            style: { size: 64, color: "#ffffff", font: "Anton" },
            transform: { position: { x: 0.5, y: 0.85 } },
          },
        ],
      },
      vtrack("v2", 2, [
        {
          media_ref: "/b.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          transform: { position: { x: 0.5, y: 0.5 }, scale: 0.4 },
        },
      ]),
    ]);
    expect(fc(t)).toMatchSnapshot();
  });

  it("rotate + opacity animation + visual fade stack on one clip", () => {
    const t = timeline([
      vtrack("v", 0, [
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          rotate: [
            { t: 0, v: 0 },
            { t: 2, v: 90 },
          ],
          opacity: [
            { t: 0, v: 0.2 },
            { t: 2, v: 1 },
          ],
          fade: { in: 0.3, out: 0.3 },
        },
      ]),
    ]);
    const filename = "src/timeline/__snapshots__/render.corpus.test.ts.snap";
    const baselines = createRequire(`${process.cwd()}/package.json`)(`./${filename}`) as Record<
      string,
      string
    >;
    const legacy = JSON.parse(
      baselines[
        "render corpus (Commit-1 byte-identical gate) > rotate + opacity animation + visual fade stack on one clip 1"
      ],
    ) as string;
    expect(legacy).toMatchSnapshot();
    const oldRotation = legacy.match(/rotate=a='[^']+':c=black@0:ow=iw:oh=ih/)?.[0];
    expect(oldRotation).toBeDefined();
    const rotation = oldRotation!.replace(":ow=iw:oh=ih", ":ow='ceil(hypot(iw,ih)/2)*2':oh=ow");
    const expected = legacy
      .replace(`${oldRotation},`, "")
      .replace("[v0]", `,${rotation}[v0]`)
      .replace(
        "overlay=x=0:y=0:",
        "overlay=x='round((0.000000)+((1920)-overlay_w)/2)':y='round((0.000000)+((1080)-overlay_h)/2)':",
      );
    expect(
      fc(t),
      "reviewed rotation preserves corners and applies fit-space alpha before rotation",
    ).toBe(expected);
  });
});

describe("render corpus (Commit-2 transition exports)", () => {
  // NEW behavior, NOT frozen-on-old: wipe/whip/dip now render as spatially-varying geq masks (and,
  // for dip, a full-canvas colour flash overlaid between the outgoing and incoming clips), all centred
  // on the cut like the crossfade. These snapshots are drift canaries for the emitted graph; the
  // distinctive per-kind mask expression is asserted directly in render.test.ts.
  const pair = (kind: string) =>
    timeline([
      vtrack("v", 0, [
        { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
        {
          media_ref: "/b.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 2,
          timeline_out: 4,
          transition_in: { kind, duration: 0.5 },
        },
      ]),
    ]);
  for (const kind of ["wipe-l", "wipe-r", "whip", "dip-to-black", "dip-to-white"]) {
    it(`${kind} renders a centred spatial/colour transition`, () => {
      expect(fc(pair(kind))).toMatchSnapshot();
    });
  }
});

// UJ-007 gate, frozen against the code BEFORE the fix: moving effects off the animated zoom must
// not touch a clip whose size never animates.
describe("render corpus (UJ-007: clips whose size does not animate)", () => {
  const one = (clip: Any) =>
    timeline([
      vtrack("v", 0, [
        {
          media_ref: "/a.jpg",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          ...clip,
        },
      ]),
    ]);
  const EFFECTS = [
    { type: "blur", params: { radius: 6 } },
    { type: "denoise", params: { strength: 5 } },
    { type: "sharpen", params: { sharpness: 1.2 } },
    { type: "grain", params: { grain: 20 } },
    { type: "vignette", params: { vignette: 0.4 } },
    { type: "motion", params: { frames: 4 } },
    { type: "clarity", params: { clarity: 0.4, dehaze: 0.2 } },
    { type: "chroma", params: { color: "#00FF00", similarity: 0.3, blend: 0.1 } },
  ];
  const CASES: Record<string, Any> = {
    "every effect, cover, scaled": {
      fit: "cover",
      transform: { position: { x: 0.4, y: 0.6 }, scale: 1.6 },
      effects: EFFECTS,
    },
    "every effect, contain": { fit: "contain", effects: EFFECTS },
    "grade + glow + static rotate + crop + flip": {
      color: { contrast: 1.3, saturation: 1.4, temperature: 5000 },
      glow: { amount: 30 },
      rotate: 12,
      crop: { left: 0.1, top: 0.05, right: 0, bottom: 0.1 },
      flip: { h: true, v: false },
      transform: { scale: 1.2 },
    },
    "position-only animation keeps a fixed size": {
      transform: {
        position: {
          x: [
            { t: 0, v: 0.3 },
            { t: 2, v: 0.7 },
          ],
          y: 0.5,
        },
        scale: 1.5,
      },
      effects: EFFECTS.slice(0, 5),
    },
    "speed + effects + opacity animation + fades": {
      source_out: 4,
      speed: 2,
      effects: [EFFECTS[2], EFFECTS[4]],
      opacity: [
        { t: 0, v: 0.3 },
        { t: 2, v: 1 },
      ],
      fade: { in: 0.3, out: 0.3 },
    },
  };
  // art-daddy/backlog#771, reviewed: a contained clip with a grade or effects gets its transparent bars (the same pad)
  // after them, in a format with alpha (a list of them: ffmpeg keeps the one the filters around it agree on; padded first,
  // they went through the grade, and most of its filters made them opaque), copied into the pad's frame; one with a glow
  // gets them after its bloom
  // (padded first, the bloom took their black in at the picture's edges). Each case names what its bars follow: the last
  // filter of its grade and effects, or the start of the chain after its bloom.
  const BARS_AFTER: Record<string, string> = {
    "every effect, contain": "chromakey=0x00FF00:0.3000:0.1000:threads=1",
    "grade + glow + static rotate + crop + flip": ";[g0o]",
    "position-only animation keeps a fixed size": "vignette=angle=0.6283",
    "speed + effects + opacity animation + fades": "vignette=angle=0.6283",
  };
  const barsAfterGrade = (graph: string, last: string): string => {
    const bars = /,pad=\d+:\d+:\(ow-iw\)\/2:\(oh-ih\)\/2:color=black@0/.exec(graph);
    expect(bars, "the frozen graph pads the clip").not.toBeNull();
    expect(graph.split(last), `the frozen graph holds ${last} once`).toHaveLength(2);
    const [pad] = bars!;
    const alpha =
      "format=pix_fmts=yuva420p|yuva422p|yuva444p|gbrap|rgba|bgra|argb|abgr|ya8|yuva420p9le|yuva422p9le|yuva444p9le|" +
      "yuva420p10le|yuva422p10le|yuva444p10le|yuva422p12le|yuva444p12le|yuva420p16le|yuva422p16le|yuva444p16le|" +
      "gbrap16le|ya16le,copy";
    const moved = last.startsWith(";") ? `${last}${alpha}${pad},` : `${last},${alpha}${pad}`;
    return graph.replace(pad, "").replace(last, moved);
  };
  for (const [name, clip] of Object.entries(CASES)) {
    it(name, () => {
      if (
        name === "grade + glow + static rotate + crop + flip" ||
        name === "every effect, cover, scaled" ||
        name === "every effect, contain" ||
        name in BARS_AFTER
      ) {
        const filename = "src/timeline/__snapshots__/render.corpus.test.ts.snap";
        const baselines = createRequire(`${process.cwd()}/package.json`)(`./${filename}`) as Record<
          string,
          string
        >;
        const legacy = JSON.parse(
          baselines[`render corpus (UJ-007: clips whose size does not animate) > ${name} 1`],
        ) as string;
        expect(legacy).toMatchSnapshot();
        const expected =
          name === "grade + glow + static rotate + crop + flip"
            ? legacy
                .replace(":ow=iw:oh=ih", ":ow='ceil(hypot(iw,ih)/2)*2':oh=ow")
                .replace(
                  "overlay=x=-192:y=-108:",
                  "overlay=x='round((-192.000000)+((2304)-overlay_w)/2)':y='round((-108.000000)+((1296)-overlay_h)/2)':",
                )
                // art-daddy/backlog#116: the grade is the preview's, so its filters are lookFormula.ts's.
                .replace(
                  "eq=brightness=0.0000:contrast=1.3000:saturation=1.4000:gamma=1.0000,colortemperature=temperature=8450.0",
                  gradeFilters(clip.color, "0").join(","),
                )
                // art-daddy/backlog#869: the glow after a grade blooms in 4:2:0 YUV, whatever the grade hands on (in
                // planar RGB it brightened green alone).
                // art-daddy/backlog#116: and the bloom's branch is written before the split (render.splitOrder.test.ts).
                .replace(
                  /\[g0\];(\[g0\]split=2\[g0a\]\[g0b\];)(\[g0b\][^;]*;)/,
                  ",format=pix_fmts=yuv420p|yuva420p[g0];$2$1",
                )
            : legacy.replace(
                "chromakey=0x00FF00:0.3000:0.1000",
                "chromakey=0x00FF00:0.3000:0.1000:threads=1",
              );
        expect(fc(one(clip)), "only reviewed graph changes differ from the frozen corpus").toBe(
          name in BARS_AFTER ? barsAfterGrade(expected, BARS_AFTER[name]) : expected,
        );
      } else expect(fc(one(clip))).toMatchSnapshot();
    });
  }
});
