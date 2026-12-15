// The native exporter QA's transport-conformance step compares the commands it built (exporterConformance.ts). Whatever the product's
// queue does with a plan before it runs it (render.ts `planned`: the memory-ceiling rebuild of art-daddy/artdaddy#151, a gentler rung,
// a frugal build), the plan the step queues must run as the harness built it, with the one x264 thread count every engine's final
// encode is given; otherwise the step compares x264 on all its threads with x264 on one and blames the transports. And the page must
// build the plans it queues there, so this guard covers what a real run queues.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { rebuildAtRung, rebuildFrugal, rebuildWithin, type RenderPlan } from "../../src/timeline/render";
import { CONFORMANCE_ENGINES, conformanceEncoderThreads, conformancePlan, conformanceTimeline } from "./exporterConformance";

const GIB = 1024 ** 3;
// The queue's memory ceiling follows the PC's free memory when an export starts: from a tight PC to a large one.
const CEILINGS = [0.25, 1, 4, 16, 64, 512].map((gib) => gib * GIB);
const timeline = conformanceTimeline("C:/qa/source.nut");
const threads = conformanceEncoderThreads(timeline, "C:/qa/.encoder-control.partial");

/** The final encode's codec, then the two arguments after it: where the step puts its thread count. */
const finalEncode = (plan: RenderPlan) => plan.args.slice(plan.args.lastIndexOf("-c:v"), plan.args.lastIndexOf("-c:v") + 4);

describe("the transport-conformance step runs the commands it compares", () => {
  it("takes one explicit x264 thread count from the product's streamed plan", () => {
    expect(threads).toMatch(/^\d+$/);
  });

  for (const engine of CONFORMANCE_ENGINES) {
    it(`${engine}: the queue's rebuilds leave the plan, and its final encode's thread count, as the step built it`, () => {
      const plan = conformancePlan(timeline, `C:/qa/.compiled-${engine}.partial`, engine, threads);
      const built = structuredClone(plan);
      expect(finalEncode(plan)).toEqual(["-c:v", "libx264", "-threads:v", threads]);
      for (const ceiling of CEILINGS) {
        const queued = rebuildWithin(plan, ceiling) ?? plan;
        expect(
          finalEncode(queued),
          `the queue's memory-ceiling rebuild (render.ts rebuildWithin, art-daddy/artdaddy#151) at ${ceiling / GIB} GiB ran another command than the step built: its final encode lost "-threads:v ${threads}"`,
        ).toEqual(["-c:v", "libx264", "-threads:v", threads]);
        expect(queued, `the queue's memory-ceiling rebuild at ${ceiling / GIB} GiB changed the plan the step compares`).toEqual(built);
      }
      for (const rung of [1, 2] as const) {
        expect(rebuildAtRung(plan, rung) ?? plan, `the queue's rung ${rung} rebuild changed the plan the step compares`).toEqual(built);
      }
      expect(rebuildFrugal(plan) ?? plan, "the queue's frugal rebuild changed the plan the step compares").toEqual(built);
    });
  }

  it("the page builds the plans it queues and compares only there", () => {
    const page = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "exporterNative.ts"), "utf8");
    const start = page.indexOf("const compiled:");
    const queued = page.indexOf("queueRenderJob(context", start);
    expect(start, "the page's transport-conformance loop was not found").toBeGreaterThan(0);
    expect(queued, "the page's transport-conformance loop queues nothing").toBeGreaterThan(start);
    const loop = page.slice(start, queued);
    expect(loop, "the page builds a plan it compares without conformancePlan, so the queue can run another command in its place").toContain(
      "conformancePlan(timeline, stage, engine, encoderThreads)",
    );
    expect(loop, "the page builds a plan it compares from buildRenderCommand directly").not.toContain("buildRenderCommand(");
    expect(page, "the page's timeline for the step is not the guarded one").toContain("conformanceTimeline(armed.source)");
  });
});
