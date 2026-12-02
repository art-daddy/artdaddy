// The table of HEVC kinds the unit tests decide over (hevcKinds.ts) says what the SHIPPED ffprobe says of each of its
// files, through the probe the preview's decode approval runs (tools/media.ts, decodeFacts). And the HEVC check clip,
// decoded by the shipped ffmpeg, shows the four colours the check expects at the points it reads them, as the H.264
// clip does: a check whose own clip were wrong would fail on every web view and say nothing about any.
//   npx vitest run --config vitest.smoke.config.ts src/test/hevcKinds.smoke.e2e.ts
import os from "node:os";
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { HEVC_KINDS, hevcKindPath } from "./hevcKinds";
import { ff, nodeRunner } from "../tools/__e2e";
import { probePath } from "../tools/media";

describe("every HEVC kind's file is what the table says it is", () => {
  it.each(
    HEVC_KINDS.filter((kind) => kind.file !== null).map((kind) => [kind.file!, kind] as const),
  )("%s", async (file, kind) => {
    const probe = await probePath(nodeRunner, hevcKindPath(file), { decodeFacts: true });
    const video = probe.video as Record<string, unknown>;
    expect(video.codec).toBe("hevc");
    expect({
      profile: video.profile,
      pix_fmt: video.pix_fmt,
      field_order: video.field_order,
      color_range: video.color_range,
      codec_tag: video.codec_tag,
      color_transfer: video.color_transfer,
      color_primaries: video.color_primaries,
    }).toEqual(kind.facts);
  });
});

it("the HEVC check clip shows the four colours the check reads, where it reads them", async () => {
  const out = path.join(os.tmpdir(), `artdaddy-hevc-check-${Date.now()}.rgb`);
  try {
    await ff(
      ["-y", "-v", "error", "-i", hevcKindPath("src/preview/hevcCheck.mp4")].concat([
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        out,
      ]),
    );
    const rgb = readFileSync(out);
    const [width, height] = [160, 96];
    expect(rgb.length).toBe(width * height * 3);
    // The points and colours of checkClip.ts, and its tolerance.
    for (const [x, y, red, green, blue] of [
      [0.25, 0.25, 224, 16, 16],
      [0.75, 0.25, 16, 224, 16],
      [0.25, 0.75, 16, 16, 224],
      [0.75, 0.75, 240, 240, 240],
    ]) {
      const at = (Math.floor(y * height) * width + Math.floor(x * width)) * 3;
      const distance = Math.hypot(rgb[at] - red, rgb[at + 1] - green, rgb[at + 2] - blue);
      expect(distance, `(${x}, ${y}) is ${[...rgb.subarray(at, at + 3)]}`).toBeLessThan(80);
    }
  } finally {
    await fsp.rm(out, { force: true });
  }
});
