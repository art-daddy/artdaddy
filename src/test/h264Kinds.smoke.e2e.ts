// The table of H.264 kinds the unit tests decide over (h264Kinds.ts) says what the SHIPPED ffprobe says of each of its
// files, through the probe the preview's decode approval runs (tools/media.ts, decodeFacts). A table that drifted from
// ffprobe would test an approval rule against facts no real file has.
//   npx vitest run --config vitest.smoke.config.ts src/test/h264Kinds.smoke.e2e.ts
import { describe, expect, it } from "vitest";

import { H264_KINDS, h264KindPath } from "./h264Kinds";
import { nodeRunner } from "../tools/__e2e";
import { probePath } from "../tools/media";

describe("every H.264 kind's file is what the table says it is", () => {
  it.each(
    H264_KINDS.filter((kind) => kind.file !== null).map((kind) => [kind.file!, kind] as const),
  )("%s", async (file, kind) => {
    const probe = await probePath(nodeRunner, h264KindPath(file), { decodeFacts: true });
    const video = probe.video as Record<string, unknown>;
    expect(video.codec).toBe("h264");
    expect({
      profile: video.profile,
      pix_fmt: video.pix_fmt,
      field_order: video.field_order,
      color_range: video.color_range,
    }).toEqual(kind.facts);
  });
});
