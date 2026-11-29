// The machine facts the honest estimate reads (how many processors, the app's storage, the clock, the
// open timeline) and the replacements a caller hands in. A fact read from the wrong place, or a
// replacement that is dropped, prices an export on numbers that are not this PC's.
import { afterEach, describe, expect, it, vi } from "vitest";

import { useExportJob } from "../store/exportJob";
import {
  admissionEstimateHere,
  estimateDepsNow,
  routeEstimatesHere,
  setOpenTimelineReader,
} from "./estimateDeps";
import { EXPORT_SPEED_REVISION, type ExportCalibration } from "./exportOptions";
import { emptyTimeline, type Timeline } from "./model";
import { summarizeRenderWorkload } from "./renderPlan";
import { __resetRouteEstimatesMemo } from "./routeEstimates";

const talk: Timeline = (() => {
  const raw = emptyTimeline(1920, 1080, 30);
  raw.tracks = [
    {
      id: "v1",
      kind: "video",
      z: 0,
      clips: [
        {
          id: "a",
          kind: "video",
          media_ref: "a.mp4",
          source_in: 0,
          source_out: 3600,
          timeline_in: 0,
          timeline_out: 3600,
        },
      ],
    },
  ];
  return raw;
})();
const workload = summarizeRenderWorkload(talk);
const request = {
  workload,
  settings: { resolution: "source" as const, quality: "medium" as const, fps: null },
  explicit: { size: false, fps: false },
  chipMaker: null,
};
const earlier: ExportCalibration = {
  workload,
  output: { width: 1920, height: 1080, fps: 30 },
  quality: "medium",
  engine: "file-sequence-v1",
  encoder: "x264-crf",
  revision: EXPORT_SPEED_REVISION,
  elapsedSeconds: 271,
  finalBytes: 40_000_000,
  memoryBytes: 800_000_000,
  temporaryBytes: 50_000_000,
};

afterEach(() => {
  setOpenTimelineReader(null);
  useExportJob.setState({ calibrations: [] });
  __resetRouteEstimatesMemo();
});

describe("the processors this PC has", () => {
  it("is what the system reports", () => {
    vi.stubGlobal("navigator", { hardwareConcurrency: 12 });
    expect(estimateDepsNow().cores()).toBe(12);
  });

  it("is 0, 'not known', when the system reports nothing usable or there is no system to ask", () => {
    for (const nav of [{}, { hardwareConcurrency: "many" }, { hardwareConcurrency: 0 }]) {
      vi.stubGlobal("navigator", nav);
      expect(estimateDepsNow().cores(), JSON.stringify(nav)).toBe(0);
    }
    vi.stubGlobal("navigator", undefined);
    expect(estimateDepsNow().cores()).toBe(0);
  });

  it("is 0 when asking the system throws", () => {
    const nav = {};
    Object.defineProperty(nav, "hardwareConcurrency", {
      get() {
        throw new Error("blocked");
      },
    });
    vi.stubGlobal("navigator", nav);
    expect(estimateDepsNow().cores()).toBe(0);
  });
});

describe("the app's storage", () => {
  it("is the page's local storage when there is one", () => {
    expect(estimateDepsNow().storage()).toBe(localStorage);
  });

  it("is none when the page has no storage, or reaching it throws", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(estimateDepsNow().storage()).toBeNull();
    const win = globalThis as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(win, "localStorage");
    Object.defineProperty(win, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      expect(estimateDepsNow().storage()).toBeNull();
    } finally {
      if (had) Object.defineProperty(win, "localStorage", had);
      else delete win.localStorage;
    }
  });
});

describe("the open timeline and the clock", () => {
  it("is the timeline the registered reader gives, and none without a reader or when it has none", () => {
    expect(estimateDepsNow().openTimeline()).toBeNull();
    setOpenTimelineReader(() => talk);
    expect(estimateDepsNow().openTimeline()).toBe(talk);
    setOpenTimelineReader(() => null);
    expect(estimateDepsNow().openTimeline()).toBeNull();
  });

  it("reads the wall clock", () => {
    const before = Date.now();
    const now = estimateDepsNow().now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it("has no speed check, rather than a failure, while the app has not started the check", () => {
    expect(estimateDepsNow().speedCheck()).toBeNull();
  });
});

describe("what a caller replaces", () => {
  it("wins over the app's own input, and leaves the rest as they were", () => {
    const deps = estimateDepsNow({ cores: () => 3, build: "artdaddy@other" });
    expect(deps.cores()).toBe(3);
    expect(deps.build).toBe("artdaddy@other");
    expect(deps.speedRevision).toBe(EXPORT_SPEED_REVISION);
    expect(deps.openTimeline()).toBeNull();
  });

  it("reaches the dialog's estimate and the admission door's", () => {
    const history = () => [earlier];
    expect(routeEstimatesHere(request).standard!.basis).not.toBe("history");
    expect(routeEstimatesHere(request, { history }).standard).toMatchObject({
      basis: "history",
      seconds: 271,
    });
    const input = {
      workload,
      output: { width: 1920, height: 1080, fps: 30 },
      quality: "medium",
      engine: "file-sequence-v1" as const,
      encoder: "x264-crf" as const,
    };
    expect(admissionEstimateHere(input)!.estimate.basis).not.toBe("history");
    expect(admissionEstimateHere(input, { history })!.estimate).toMatchObject({
      basis: "history",
      seconds: 271,
    });
  });
});
