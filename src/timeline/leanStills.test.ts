import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LeanOptions, LeanProbed } from "./leanOptions";
import { LeanTally } from "./leanRecord";
import { heldPictureLoop, leanPictureLoop, type PictureLoopRequest } from "./leanStills";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const OUT = "/out.mp4";

function request(over: Partial<PictureLoopRequest> = {}, lean: LeanOptions = { stills: true }) {
  const tally = new LeanTally();
  const req: PictureLoopRequest = { lean, tally, reader: "picture", fps: 30, ...over };
  return { req, tally };
}

describe("leanPictureLoop: one still picture, decoded once or left on today's read", () => {
  it("a picture is decoded once: no input loop, the held frame repeated and restamped after the fit, and the record says stills ran", () => {
    const { req, tally } = request();
    const loop = leanPictureLoop(req);
    expect(loop).toEqual({
      input: [],
      graph: "loop=loop=-1:size=1:start=0,settb=1/30,setpts=N",
      graphAfterFit: true,
      passes: Infinity,
      hold: false,
    });
    expect(loop).toEqual(heldPictureLoop(30));
    expect(tally.record()).toEqual({ ran: ["stills"], kept: [] });
  });

  it("every refusal is today's recipe with one closed word, and what is not a picture is not counted at all", () => {
    const off = request({}, { stills: false });
    expect(leanPictureLoop(off.req)).toBeNull();
    expect(off.tally.record()).toEqual({ ran: [], kept: ["flag_off"] });

    const plain = request({}, { stills: true, plain: true });
    expect(leanPictureLoop(plain.req)).toBeNull();
    expect(plain.tally.record()).toEqual({ ran: [], kept: [] });

    for (const reader of ["gif", "apng", "webp_anim", "mov"] as const) {
      const animated = request({ reader });
      expect(leanPictureLoop(animated.req)).toBeNull();
      expect(animated.tally.record()).toEqual({ ran: [], kept: [] });
    }

    for (const fps of [0, -30, NaN, Infinity]) {
      const bad = request({ fps });
      expect(leanPictureLoop(bad.req)).toBeNull();
      expect(heldPictureLoop(fps)).toBeNull();
      expect(bad.tally.record()).toEqual({ ran: [], kept: ["error"] });
    }
  });

  it("the loop's text is a rule of the frame rate and nothing else (property), and it never throws whatever it is given", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: 1, max: 240 }), fc.double({ noNaN: false })),
        fc.constantFrom("picture", "gif", "apng", "webp_anim", "mov"),
        fc.boolean(),
        (fps, reader, plain) => {
          const { req, tally } = request({ fps, reader }, { stills: true, plain });
          const loop = leanPictureLoop(req);
          const grounded = Number.isFinite(fps) && fps > 0 && reader === "picture" && !plain;
          if (!grounded) return loop === null && !tally.record().ran.length;
          return (
            loop !== null &&
            loop.graph === `loop=loop=-1:size=1:start=0,settb=1/${fps},setpts=N` &&
            loop.input.length === 0 &&
            tally.record().ran.join() === "stills"
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The builder: where the loop sits in the chain and what the command says. Nothing here runs ffmpeg.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const CANVAS = { width: 108, height: 192, fps: 30 };
const project = (clips: Any[], canvas = CANVAS): Timeline =>
  ({ canvas, tracks: [{ id: "v", kind: "video", z: 0, clips }] }) as Timeline;
const picture = (extra: Record<string, unknown> = {}, seconds = 2, path = "/p0.jpg") => ({
  media_ref: path,
  source_in: 0,
  source_out: seconds,
  timeline_in: 0,
  timeline_out: seconds,
  fit: "cover",
  ...extra,
});
const zooming = (fit: string, seconds = 2, extra: Record<string, unknown> = {}) =>
  picture(
    {
      fit,
      transform: {
        position: { x: 0.5, y: 0.5 },
        scale: [
          { t: 0, v: 1 },
          { t: seconds, v: 1.2 },
        ],
      },
      ...extra,
    },
    seconds,
  );
const argsOf = (plan: { args: string[] }): string => plan.args.join(" ");

describe("the builder: a picture is read once and its fitted frame is repeated", () => {
  it("a fixed picture: 0.27.0 loops the input, the lean build reads the file once and repeats the frame right after the fit, before the clip's own frame rate step", () => {
    const t = project([picture()]);
    const base = buildRenderCommand(t, OUT);
    const lean = buildRenderCommand(t, OUT, { lean: { stills: true } } as Any);
    expect(argsOf(base)).toContain("-loop 1 -framerate 30 -t 2.000000 -i /p0.jpg");
    expect(argsOf(lean)).not.toContain("-loop");
    expect(argsOf(lean)).not.toContain("-framerate");
    expect(argsOf(lean)).toContain("-t 2.000000 -i /p0.jpg");
    expect(lean.filterComplex).toContain(
      "crop=108:192,loop=loop=-1:size=1:start=0,settb=1/30,setpts=N,trim=duration=2.000000,fps=fps=30:start_time=0",
    );
    expect(base.filterComplex).not.toContain("loop=loop");
    // the decoder cap's switch is not given here, so a picture read once also counts that as kept
    expect(lean.lean).toEqual({ ran: ["stills"], kept: ["flag_off"] });
    // The guard that refuses an image ffmpeg would loop on forever still sees this file.
    expect(lean.stillImages).toEqual(base.stillImages);
  });

  it("the held frame is the FITTED one for every fit (contain pads first, stretch scales first): the loop never sits before the fit", () => {
    for (const [fit, fitText] of [
      ["cover", "crop=108:192"],
      ["contain", "pad=108:192:(ow-iw)/2:(oh-ih)/2:color=black@0"],
      ["stretch", "scale=108:192"],
    ] as const) {
      const plan = buildRenderCommand(project([picture({ fit })]), OUT, {
        lean: { stills: true },
      } as Any);
      const graph = plan.filterComplex;
      const fitAt = graph.indexOf(fitText);
      const loopAt = graph.indexOf("loop=loop=-1:size=1:start=0");
      expect(fitAt, fit).toBeGreaterThan(-1);
      expect(loopAt, fit).toBeGreaterThan(fitAt);
      expect(graph.indexOf("fps=fps=30:start_time=0"), fit).toBeGreaterThan(loopAt);
    }
  });

  it("with the switch off, with the plain retry, or with no lean option at all, the command is 0.27.0's byte for byte", () => {
    const t = project([picture(), picture({ fit: "contain" }, 3, "/p1.png")]);
    const base = buildRenderCommand(t, OUT);
    for (const lean of [{ stills: false }, { stills: true, plain: true }] as const) {
      const plan = buildRenderCommand(t, OUT, { lean } as Any);
      expect(plan.args).toEqual(base.args);
      expect(plan.filterComplex).toBe(base.filterComplex);
    }
    expect(buildRenderCommand(t, OUT, { lean: { stills: false } } as Any).lean).toEqual({
      ran: [],
      kept: ["flag_off"],
    });
    expect(buildRenderCommand(t, OUT, { lean: { plain: true } } as Any).lean).toEqual({
      ran: [],
      kept: [],
    });
    expect(base.lean).toBeUndefined();
  });

  it("a video clip and an animated reader are not touched, and nothing is counted for them", () => {
    const video = {
      media_ref: "/v.mp4",
      source_in: 0,
      source_out: 2,
      timeline_in: 0,
      timeline_out: 2,
      fit: "cover",
    };
    const apng = picture({ still_reader: "apng" }, 2, "/anim.png");
    for (const clip of [video, apng]) {
      const t = project([clip]);
      const base = buildRenderCommand(t, OUT);
      const lean = buildRenderCommand(t, OUT, { lean: { stills: true } } as Any);
      expect(lean.args).toEqual(base.args);
      expect(lean.filterComplex).toBe(base.filterComplex);
      expect(lean.lean).toEqual({ ran: [], kept: [] });
    }
  });

  it("a zoom of every fit is held at once, right after its pre-scale, and asks ffmpeg nothing to be held (art-daddy/backlog#315); a cropped cover zoom is held too", () => {
    for (const fit of ["contain", "cover", "stretch"] as const) {
      const asked: LeanOptions = { stills: true, requests: [] };
      const plan = buildRenderCommand(project([zooming(fit)]), OUT, { lean: asked } as Any);
      expect(plan.lean?.ran, fit).toEqual(["stills"]);
      expect(plan.lean?.kept, fit).not.toContain("unknown_source");
      expect(asked.requests, fit).toEqual([]);
      expect(argsOf(plan), fit).not.toContain("-loop");
      expect(plan.filterComplex, fit).toMatch(
        /:force_divisible_by=2,loop=loop=-1:size=1:start=0,settb=1\/30,setpts=N,trim=duration=2\.000000,fps=fps=30/,
      );
    }
    const cropped = buildRenderCommand(
      project([zooming("cover", 2, { crop: { left: 0.1, top: 0, right: 0, bottom: 0.2 } })]),
      OUT,
      { lean: { stills: true } } as Any,
    );
    expect(cropped.lean?.ran).toEqual(["stills"]);
    expect(cropped.filterComplex).toMatch(/\[0:v\]setsar=1,crop=[^,]+,scale=w='max\(2,min\(/);
    expect(cropped.filterComplex).toContain("loop=loop=-1:size=1:start=0");
  });

  it("the pre-scale of a held zoom never asks for more than the picture's own size unless the picture turns; a video's, and a picture's with the switch off, is 0.27.0's", () => {
    // 1.2 times a 108 x 192 canvas: the largest box is 130 x 230 (made even).
    const capped =
      "scale=w='max(2,min(trunc(iw/2)*2,130))':h='max(2,min(trunc(ih/2)*2,230))':force_original_aspect_ratio=increase:force_divisible_by=2";
    const old = "scale=w=130:h=230:force_original_aspect_ratio=increase:force_divisible_by=2";
    const held = buildRenderCommand(project([zooming("cover")]), OUT, {
      lean: { stills: true },
    } as Any);
    expect(held.filterComplex).toContain(capped);
    expect(held.filterComplex).not.toContain(old);
    for (const lean of [{ stills: false }, { stills: true, plain: true }] as const) {
      const plan = buildRenderCommand(project([zooming("cover")]), OUT, { lean } as Any);
      expect(plan.filterComplex).toContain(old);
      expect(plan.filterComplex).not.toContain("min(trunc(iw");
    }
    const video = { ...zooming("cover"), media_ref: "/v.mp4" };
    const moving = buildRenderCommand(project([video]), OUT, { lean: { stills: true } } as Any);
    expect(moving.filterComplex).toContain(old);
    expect(moving.filterComplex).not.toContain("min(trunc(iw");
    // A picture that turns keeps its largest box: its turn is made from the copy, at the size it is shown.
    for (const rotate of [
      12,
      0,
      [
        { t: 0, v: 0 },
        { t: 2, v: 30 },
      ],
    ]) {
      const turning = buildRenderCommand(project([zooming("cover", 2, { rotate })]), OUT, {
        lean: { stills: true },
      } as Any);
      expect(turning.lean?.ran, JSON.stringify(rotate)).toEqual(["stills"]);
      expect(turning.filterComplex, JSON.stringify(rotate)).toContain(old);
      expect(turning.filterComplex, JSON.stringify(rotate)).not.toContain("min(trunc(iw");
    }
  });

  it("zoom and stills together: the mask still takes the zoomed picture (a picture's own repeat is not an animated reader's loop), asks ffmpeg about the held pre-scale, and both are on the record", () => {
    const t = project([zooming("cover")]);
    const asked: LeanOptions = { zoom: true, stills: true, requests: [] };
    const first = buildRenderCommand(t, OUT, { lean: asked } as Any);
    // Held before the answer: only the mask waits for it.
    expect(first.lean?.ran).toEqual(["stills"]);
    expect(first.lean?.kept).toContain("unknown_source");
    expect(asked.requests).toHaveLength(1);
    // The mask is asked about the pre-scale the chain really runs: the capped one.
    expect(asked.requests?.[0].filters).toContain("min(trunc(iw/2)*2,130)");
    const probed = new Map<string, LeanProbed>(
      (asked.requests ?? []).map((r) => [
        r.key,
        { fmt: "yuvj420p", source: [4000, 3000], scaled: [288, 384] },
      ]),
    );
    const plan = buildRenderCommand(t, OUT, { lean: { zoom: true, stills: true, probed } } as Any);
    expect(plan.lean).toEqual({ ran: ["zoom", "stills"], kept: ["flag_off"] });
    expect(plan.filterComplex).toContain("alphamerge");
    expect(plan.filterComplex).not.toContain("gte(X,(W-");
    expect(plan.filterComplex).toContain("loop=loop=-1:size=1:start=0");

    const apng = project([zooming("cover", 2, { still_reader: "apng" })]);
    const keep: LeanOptions = { zoom: true, stills: true, requests: [] };
    const held = buildRenderCommand(apng, OUT, { lean: keep } as Any);
    expect(held.lean?.ran).not.toContain("stills");
    expect(held.filterComplex).not.toContain("alphamerge");
  });

  it("a clip exported on its own holds its pictures with `holdPictures` and nothing else of the lean paths; a look's window never holds one", () => {
    const fading = picture({ fade: { in: 9 } });
    const t = project([zooming("cover"), { ...fading, timeline_in: 2, timeline_out: 4 }]);
    const base = buildRenderCommand(t, OUT, { range: { from: 0, to: 120 } });
    const held = buildRenderCommand(t, OUT, { range: { from: 0, to: 120 }, holdPictures: true });
    expect(argsOf(held)).not.toContain("-loop");
    expect(held.filterComplex.match(/loop=loop=-1:size=1:start=0/g)).toHaveLength(2);
    expect(held.filterComplex).toContain("min(trunc(iw/2)*2,130)");
    // no lean record, and the fade keeps its per-frame mask on every frame of the clip (lean_fades would window it)
    expect(held.lean).toBeUndefined();
    expect(
      held.filterComplex.replace(
        /loop=loop=-1:size=1:start=0,settb=1\/30,setpts=N,trim=duration=[\d.]+,/g,
        "",
      ),
    ).toBe(
      base.filterComplex.replace(
        "scale=w=130:h=230:force_original_aspect_ratio=increase:force_divisible_by=2",
        "scale=w='max(2,min(trunc(iw/2)*2,130))':h='max(2,min(trunc(ih/2)*2,230))':force_original_aspect_ratio=increase:force_divisible_by=2",
      ),
    );
    const look = buildRenderCommand(t, "/look.png", { holdPictures: true }, { frame: 10 });
    const lookBase = buildRenderCommand(t, "/look.png", {}, { frame: 10 });
    expect(look.args).toEqual(lookBase.args);
    expect(look.filterComplex).toBe(lookBase.filterComplex);
  });

  it("a picture outside the exported range asks ffmpeg nothing and is not counted (a clip export of a longer project): the review's BUG-1", () => {
    const second = {
      ...zooming("cover", 2),
      timeline_in: 2,
      timeline_out: 4,
      media_ref: "/p1.jpg",
    };
    const t = project([zooming("cover"), second]);
    const asked: LeanOptions = { zoom: true, stills: true, requests: [] };
    buildRenderCommand(t, OUT, { range: { from: 0, to: 60 }, lean: asked } as Any);
    expect((asked.requests ?? []).map((r) => r.path)).toEqual(["/p0.jpg"]);

    const probed = new Map<string, LeanProbed>(
      (asked.requests ?? []).map((r) => [
        r.key,
        { fmt: "yuvj420p", source: [4000, 3000], scaled: [288, 384] },
      ]),
    );
    const inRange = buildRenderCommand(t, OUT, {
      range: { from: 0, to: 60 },
      lean: { zoom: true, stills: true, probed },
    } as Any);
    expect(inRange.args.join(" ")).not.toContain("/p1.jpg");
    expect(inRange.lean?.ran).toEqual(["zoom", "stills"]);
    expect(inRange.lean?.kept).not.toContain("unknown_source");
  });

  it("the loop's length is the input's length, for every frame rate and every length (property): the same frames as 0.27.0's `-t`", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(24, 25, 30, 50, 60),
        fc.integer({ min: 1, max: 400 }),
        fc.constantFrom(0.5, 1, 1.2, 2),
        (fps, frames, speed) => {
          const seconds = frames / fps;
          const clip = picture(
            { speed, timeline_out: seconds, source_out: seconds * speed },
            seconds,
          );
          const t = project([clip], { width: 108, height: 192, fps });
          const plan = buildRenderCommand(t, OUT, { lean: { stills: true } } as Any);
          const given = /-t (\d+\.\d+) -i \/p0\.jpg/.exec(argsOf(plan))?.[1];
          const held =
            /loop=loop=-1:size=1:start=0,settb=1\/\d+,setpts=N,trim=duration=(\d+\.\d+)/.exec(
              plan.filterComplex,
            )?.[1];
          return given !== undefined && given === held && plan.lean?.ran.join() === "stills";
        },
      ),
      { numRuns: 120 },
    );
  });
});
