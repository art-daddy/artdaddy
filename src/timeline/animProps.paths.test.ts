// Reading and writing a keyframable property by its path, on clips whose shape is not the tidy one:
// a transform that is null or a number, a property under a value that is not an object, a clip of each
// kind. The keyframe lane, the Inspector's stopwatch and the volume band all go through these two.
import { describe, expect, it } from "vitest";

import { ANIM_PROPS, animPropsFor, readAnim, writeAnim } from "./animProps";
import type { Clip } from "./model";

const asClip = (c: Record<string, unknown>) => c as unknown as Clip;

describe("readAnim", () => {
  it("is undefined, never a crash, when something on the way down is missing, null or not an object", () => {
    for (const transform of [undefined, null, 5, "big", true])
      for (const path of ["transform.scale", "transform.position.x"])
        expect(
          readAnim(asClip({ transform }), path),
          `${String(transform)} ${path}`,
        ).toBeUndefined();
    expect(
      readAnim(asClip({ transform: { position: null } }), "transform.position.x"),
    ).toBeUndefined();
  });

  it("reads a value of zero as set", () => {
    expect(readAnim(asClip({ rotate: 0, transform: { position: { x: 0 } } }), "rotate")).toBe(0);
    expect(readAnim(asClip({ transform: { position: { x: 0 } } }), "transform.position.x")).toBe(0);
  });
});

describe("writeAnim", () => {
  it("builds the objects it needs over a transform that is null, a number, text or missing", () => {
    for (const transform of [null, 5, "big", undefined]) {
      const clip = asClip({ id: "c", transform });
      const patched = { ...clip, ...writeAnim(clip, "transform.position.x", 0.3) } as Clip;
      expect(readAnim(patched, "transform.position.x"), String(transform)).toBe(0.3);
      expect(Object.keys(patched.transform!)).toEqual(["position"]);
    }
  });

  it("keeps every sibling at every level, including ones it does not know", () => {
    const clip = asClip({
      transform: { fit: "cover", scale: 2, position: { x: 0.1, y: 0.9, z: 7 } },
      opacity: 0.5,
    });
    const patch = writeAnim(clip, "transform.position.x", [
      { t: 0, v: 0 },
      { t: 10, v: 1 },
    ]);
    expect(patch).toEqual({
      transform: {
        fit: "cover",
        scale: 2,
        position: {
          x: [
            { t: 0, v: 0 },
            { t: 10, v: 1 },
          ],
          y: 0.9,
          z: 7,
        },
      },
    });
    // The clip it was asked about is left as it was.
    expect(clip.transform).toEqual({ fit: "cover", scale: 2, position: { x: 0.1, y: 0.9, z: 7 } });
  });

  it("writes a top-level property as itself", () => {
    expect(writeAnim(asClip({ opacity: 1, volume: 2 }), "opacity", 0.25)).toEqual({
      opacity: 0.25,
    });
  });
});

describe("which properties a clip offers", () => {
  it("every kind but sound offers the picture properties, and sound offers only its volume", () => {
    const picture = ANIM_PROPS.filter((p) => p.path !== "volume").map((p) => p.path);
    for (const kind of ["video", "image", "text", "anything"])
      expect(
        animPropsFor(kind).map((p) => p.path),
        kind,
      ).toEqual(picture);
    expect(animPropsFor("audio").map((p) => p.path)).toEqual(["volume"]);
  });

  it("groups each property where it lives: the transform, the picture or the sound", () => {
    for (const p of ANIM_PROPS) {
      const where =
        p.path.startsWith("transform.") || p.path === "rotate"
          ? "transform"
          : p.path === "volume"
            ? "audio"
            : "video";
      expect(p.group, p.path).toBe(where);
    }
  });

  it("names every property for the lane", () => {
    for (const p of ANIM_PROPS) expect(p.label.trim().length, p.path).toBeGreaterThan(0);
  });
});
