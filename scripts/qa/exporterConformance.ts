// The transport-conformance step of the native exporter QA (exporterNative.ts): one small timeline compiled three ways (the standard
// file sequence, the streamed partitions and the planner's own choice), each exported through the product's queue, and the three
// delivered files must decode to the same video and sound (exporterNative.mjs). The three are compared at one x264 thread count: the
// harness reads the streamed final's count from the product's own plan and gives it to every engine's final encode.
//
// The queue rebuilds a plan it knows from the plan's own settings before it runs it (render.ts `planned`: `rebuildWithin`, under this
// PC's memory ceiling since art-daddy/artdaddy#151; `rebuildAtRung` and `rebuildFrugal` are its other two doors), and it runs the rebuild
// whenever the rebuild's command differs from the plan it was handed. An edit to a plan's arguments is such a difference, so on the
// 0.31.0 candidate the queue ran each plan without the harness's thread count: the step compared x264 on all its threads with x264 on
// one and failed with "differs from standard transport", although every transport drew the same frames. So the plan the step edits is
// a structured clone, as a request carries a plan: the queue's rebuild doors do not know it, and it runs exactly as the harness built it
// (exporterConformance.test.ts).
import { emptyTimeline, type Timeline } from "../../src/timeline/model";
import { buildRenderCommand, type RenderPlan } from "../../src/timeline/render";

/** The three ways the step compiles its timeline: the standard file sequence, the streamed partitions, and the planner's choice. */
export const CONFORMANCE_ENGINES = ["file-sequence-v1", "partition-pipes-v1", "auto"] as const;
export type ConformanceEngine = (typeof CONFORMANCE_ENGINES)[number];

/** The step's timeline, at 320x180 and 30 fps: 98 one-frame clips of `source`, each moved and scaled (more inputs than one command takes,
 *  so the planner streams it), the source's sound looped under all of them, and a caption over the whole. */
export function conformanceTimeline(source: string): Timeline {
  const timeline = emptyTimeline(320, 180, 30);
  timeline.tracks = [{ id: "video", kind: "video", z: 0, clips: Array.from({ length: 98 }, (_, index) => ({
    id: `compiled_${index}`, kind: "video", media_ref: source, source_in: 0, source_out: 1,
    timeline_in: index, timeline_out: index + 1,
    transform: { position: { x: index % 2 ? 0.35 : 0.65, y: 0.5 }, scale: 0.6 },
  })) }, { id: "audio", kind: "audio", z: 0, clips: [{ id: "compiled_stereo", kind: "audio", media_ref: source,
    source_in: 0, source_out: 30, timeline_in: 0, timeline_out: 98, loop: true }] }];
  timeline.tracks.push({ id: "native-caption", kind: "text", z: 2, clips: [{ id: "native-caption-clip", kind: "text", text: "Export test",
    timeline_in: 0, timeline_out: 98, transform: { position: { x: 0.5, y: 0.88 } },
    style: { font: "Poppins", fontsize: 18, color: "white" } }] });
  return timeline;
}

/** The x264 thread count of the streamed final in the product's own plan of `timeline`: the count every engine's final encode is given.
 *  Read from a plan that is never queued, so no rebuild can touch it. */
export function conformanceEncoderThreads(timeline: Timeline, stage: string): string {
  const control = buildRenderCommand(timeline, stage, { engine: "partition-pipes-v1" });
  return control.args[control.args.lastIndexOf("-threads:v") + 1];
}

/** The plan the step queues for `engine`: the product's own plan of `timeline`, cloned and then given `encoderThreads` for its final
 *  encode. The clone is what keeps the edit: the product's plan stays the product's, and the queue has no rebuild of the clone to put
 *  in its place, so the command that runs is the command the step compares. */
export function conformancePlan(timeline: Timeline, stage: string, engine: ConformanceEngine, encoderThreads: string): RenderPlan {
  const plan = structuredClone(buildRenderCommand(timeline, stage, { engine }));
  plan.args.splice(plan.args.lastIndexOf("-c:v") + 2, 0, "-threads:v", encoderThreads);
  return plan;
}
