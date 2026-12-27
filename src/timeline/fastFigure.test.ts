// This PC's speed figure for Fast (art-daddy/backlog#609), read through the real estimate: Quality's measured time over Fast's, Fast's read where its runs are learned (the size it draws its
// timeline at, render.ts `calibrationWorkloadOf`), and none while either is a guess. The encoder each export would get is a fake answer (exportChoice.ts reads the chip's test results); the
// estimate, the drawn size and the measurements' keys are the real ones.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./exportChoice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./exportChoice")>()),
  decideExportEncoder: vi.fn(),
}));

import { decideExportEncoder, type ExportEncoderDecision } from "./exportChoice";
import {
  EXPORT_SPEED_REVISION,
  deliveredPicture,
  dialogCalibrationEngine,
  executionEngineOf,
  finalEncoderPolicy,
  type ExportCalibration,
} from "./exportOptions";
import { drawnSize } from "./exportRoute";
import { fastSpeedRatio } from "./fastFigure";
import { emptyTimeline } from "./model";
import { calibrationWorkloadOf } from "./render";
import { summarizeRenderWorkload, type RenderWorkload } from "./renderPlan";

/** The processor's answer, as `decideExportEncoder` gives it: no chip, and the faster setting where asked. */
const processor = (faster: boolean): ExportEncoderDecision => ({
  mode: "quality",
  reason: "none",
  showRow: false,
  defaultMode: "quality",
  fullSeconds: null,
  fastSeconds: null,
  fullGuessed: true,
  tests: [],
  facts: { encoder: "x264", reason: "none", tests: [] },
  ...(faster ? { faster: true as const } : {}),
});

/** A real project of the given canvas with one minute-long clip on it, as the app reads its workload. */
function workloadOf(width: number, height: number, fps: number): RenderWorkload {
  const timeline = emptyTimeline(width, height, fps);
  timeline.tracks = [
    {
      id: "video",
      kind: "video",
      z: 0,
      clips: [
        {
          id: "a",
          kind: "video",
          media_ref: "media_a",
          source_in: 0,
          source_out: 60 * fps,
          timeline_in: 0,
          timeline_out: 60 * fps,
        },
      ],
    },
  ];
  return summarizeRenderWorkload(timeline);
}

/** A finished export as this PC keeps it: the project's facts as the render learns them (at the size it drew at, `drawn`), the picture it delivered,
 *  and the population and encoder it ran under for an ordinary project. */
function learned(
  project: RenderWorkload,
  settings: { resolution: "source" | "720p"; fps: number | null },
  seconds: number,
  options: { drawn: boolean; faster: boolean },
): ExportCalibration {
  const output = deliveredPicture(project, settings);
  const drawn = options.drawn ? (drawnSize(project, settings.resolution) ?? undefined) : undefined;
  const workload = calibrationWorkloadOf({ workload: project, drawn });
  const engine = dialogCalibrationEngine(workload, output, "quality", {}, "medium");
  const { encoder } = finalEncoderPolicy(output, executionEngineOf(engine), "quality", {
    faster: options.faster,
  });
  return {
    workload,
    output,
    quality: "medium",
    engine,
    encoder,
    revision: EXPORT_SPEED_REVISION,
    elapsedSeconds: seconds,
    finalBytes: 80_000_000,
    memoryBytes: null,
    temporaryBytes: null,
    timing: "watched",
  };
}

const project = workloadOf(1920, 1080, 30);
const qualityRun = learned(project, { resolution: "source", fps: null }, 90, {
  drawn: false,
  faster: false,
});
/** Fast on a 1080p project at 30: 720p, drawn at 720p from the start (the processor's faster setting). */
const fastRun = learned(project, { resolution: "720p", fps: null }, 30, {
  drawn: true,
  faster: true,
});

beforeEach(() => {
  vi.mocked(decideExportEncoder).mockReset();
  vi.mocked(decideExportEncoder).mockImplementation(async (input) =>
    processor(input.request === "quick"),
  );
});

describe("fastSpeedRatio: this PC's Quality estimate over its Fast estimate", () => {
  it("is Quality's measured time over Fast's, with Fast read at the size it draws its timeline at", async () => {
    expect(fastRun.workload).toMatchObject({ width: 1280, height: 720 });
    expect(await fastSpeedRatio(project, [qualityRun, fastRun])).toBe(3);
    // each priced as its export asks for its encoder: Quality the app's own rule on its own settings, Fast Fast's on its own; a look, never a run
    const asked = vi.mocked(decideExportEncoder).mock.calls.map(([input]) => ({
      request: input.request,
      settings: input.settings,
      allowRun: input.allowRun,
      preview: input.preview,
    }));
    expect(asked).toEqual(
      expect.arrayContaining([
        {
          request: "auto",
          settings: { resolution: "source", fps: null, quality: "medium" },
          allowRun: false,
          preview: true,
        },
        {
          request: "quick",
          settings: { resolution: "720p", fps: null, quality: "medium" },
          allowRun: false,
          preview: true,
        },
      ]),
    );
    expect(asked).toHaveLength(2);
  });

  it("reads no Fast run kept at the project's size: an export drawn big and scaled down is another kind of export", async () => {
    const drawnBig = learned(project, { resolution: "720p", fps: null }, 30, {
      drawn: false,
      faster: true,
    });
    expect(drawnBig.workload).toMatchObject({ width: 1920, height: 1080 });
    expect(await fastSpeedRatio(project, [qualityRun, drawnBig])).toBeNull();
  });

  it("reads Fast's run only under the encoder Fast gets: a run kept under the processor's normal setting is not Fast's", async () => {
    const normal = learned(project, { resolution: "720p", fps: null }, 30, {
      drawn: true,
      faster: false,
    });
    expect(await fastSpeedRatio(project, [qualityRun, normal])).toBeNull();
    expect(await fastSpeedRatio(project, [qualityRun, normal, fastRun])).toBe(3);
  });

  it("is none while either estimate is a guess: nothing measured, only Quality's, only Fast's", async () => {
    expect(await fastSpeedRatio(project, [])).toBeNull();
    expect(await fastSpeedRatio(project, [qualityRun])).toBeNull();
    expect(await fastSpeedRatio(project, [fastRun])).toBeNull();
  });
});
