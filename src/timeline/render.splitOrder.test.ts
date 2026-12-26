// The order rule of `blendLines` (lookFormula.ts). Of the filters that have something to do, ffmpeg runs the first in the graph's text,
// so a `split` written before the filters of its ways passes each way's request for a frame on by itself: one frame asked where the ways
// meet asks the picture above the `split` twice, and every blended layer doubled the work of all those below it, so 30 never ended
// (art-daddy/backlog#116). Where the ways of a `split` meet again, every filter on them therefore stands before the `split`. `concat`
// asks one input at a time, and `trim=end_frame=1` asks for one frame of the whole film: neither is a meeting.
import { describe, expect, it } from "vitest";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";

type Filter = { text: string; name: string; reads: string[]; writes: string[]; to: number[] };

/** The filters of a graph in the order of its text, each linked to the ones that read what it writes. */
function filtersOf(graph: string): Filter[] {
  const filters: Filter[] = [];
  for (const chain of graph.match(/(?:'[^']*'|\\.|[^;'\\])+/g) ?? []) {
    let previous: Filter | null = null;
    for (const text of chain.match(/(?:'[^']*'|\\.|[^,'\\])+/g) ?? []) {
      const [, before, body, after] = /^((?:\[[^\]]*\])*)(.*?)((?:\[[^\]]*\])*)$/s.exec(text)!;
      const pads = (labels: string): string[] => labels.match(/[^[\]]+/g) ?? [];
      const filter = {
        text,
        name: body.split("=")[0],
        reads: pads(before),
        writes: pads(after),
        to: [] as number[],
      };
      if (previous && previous.writes.length === 0) previous.to.push(filters.length);
      filters.push(filter);
      previous = filter;
    }
  }
  filters.forEach((filter, k) => {
    for (const label of filter.reads)
      filters.find((writer) => writer.writes.includes(label))?.to.push(k);
  });
  return filters;
}

/** Every filter the frames of `from` go through, stopping at `concat` and at `trim=end_frame=1`. */
function downstream(filters: Filter[], from: number[]): Set<number> {
  const seen = new Set<number>();
  const todo = [...from];
  while (todo.length) {
    const k = todo.pop()!;
    const { name, text } = filters[k];
    if (seen.has(k) || name === "concat" || /(^|\])trim=end_frame=1(\[|$)/.test(text)) continue;
    seen.add(k);
    todo.push(...filters[k].to);
  }
  return seen;
}

/** The `split`s of a graph whose ways meet again, and each filter on those ways that stands after its `split`. */
function splitOrder(graph: string): { meeting: string[]; late: string[] } {
  const filters = filtersOf(graph);
  const meeting: string[] = [];
  const late: string[] = [];
  filters.forEach((split, s) => {
    if (split.name !== "split") return;
    const ways = split.writes.map((label) =>
      downstream(
        filters,
        filters.flatMap((filter, k) => (filter.reads.includes(label) ? [k] : [])),
      ),
    );
    const all = new Set(ways.flatMap((way) => [...way]));
    const meet = new Set([...all].filter((k) => ways.filter((way) => way.has(k)).length > 1));
    if (meet.size === 0) return;
    meeting.push(split.text);
    for (const k of all) {
      const onTheWay =
        !meet.has(k) && [...downstream(filters, filters[k].to)].some((m) => meet.has(m));
      if (onTheWay && k > s) late.push(`${filters[k].text} stands after ${split.text}`);
    }
  });
  return { meeting, late };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const clip = (extra: Any = {}): Any => ({
  media_ref: "/a.mp4",
  source_in: 0,
  source_out: 2,
  timeline_in: 0,
  timeline_out: 2,
  ...extra,
});
const timeline = (...clips: Any[]): Timeline =>
  ({
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: clips.map((c, z) => ({ id: `v${z}`, kind: "video", z, clips: [c] })),
  }) as Timeline;
const custom = { type: "custom", params: { expr: "negate" } };
const onBars = (extra: Any, ...effects: Any[]): Timeline =>
  timeline(clip({ fit: "contain", effects: [custom, ...effects], ...extra }));

const PLAIN: Record<string, [Timeline, string]> = {
  "layers that blend, one over another": [
    timeline(
      clip(),
      ...["multiply", "screen", "overlay", "add"].map((blend) => clip({ blend, opacity: 0.5 })),
    ),
    "split=2[",
  ],
  "highlights and shadows": [timeline(clip({ color: { highlights: 0.5 } })), "split=2[grade"],
  "highlights and shadows with a saturation": [
    timeline(clip({ color: { shadows: 0.5, saturation: 1.4 } })),
    "split=2[grade",
  ],
  "a glow": [timeline(clip({ glow: 50 })), "[g0]split=2"],
  "a glow over a graded picture": [
    timeline(clip({ glow: 50, color: { vibrance: 0.3 } })),
    "[g0]split=2",
  ],
  "a glow on a contained clip's bars": [onBars({ glow: 50 }), "[g0]split=2"],
  "bars filled for a blur after a custom effect": [
    onBars({}, { type: "blur", params: { radius: 4 } }),
    "split=3[bfl",
  ],
  "built-in effects after a custom effect, on the bars' box": [
    onBars({}, { type: "vignette" }, { type: "chroma" }),
    "split=2[fxc",
  ],
  "a zoom with a rotation": [
    timeline(
      clip({
        fit: "cover",
        rotate: 30,
        transform: {
          position: { x: 0.5, y: 0.5 },
          scale: [
            { t: 0, v: 1 },
            { t: 2, v: 1.2 },
          ],
        },
      }),
    ),
    "split=2[rotationSource",
  ],
};

describe("every split whose ways meet again stands after the filters of its ways", () => {
  it.each(Object.entries(PLAIN))("%s", (_name, [plan, split]) => {
    const graph = buildRenderCommand(plan, "/o.mp4").filterComplex;
    const { meeting, late } = splitOrder(graph);
    expect(meeting.join("\n"), graph).toContain(split);
    expect(late).toEqual([]);
  });

  it("the lean zoom's mask under a glow over grain, which merges the mask by a darken", () => {
    const zoom = clip({
      fit: "cover",
      glow: 50,
      effects: [{ type: "grain", params: { grain: 10 } }],
      transform: {
        position: { x: 0.5, y: 0.5 },
        scale: [
          { t: 0, v: 1 },
          { t: 2, v: 1.2 },
        ],
      },
    });
    const preScale =
      "scale=w=2304:h=1296:force_original_aspect_ratio=increase:force_divisible_by=2";
    const probe = {
      fmt: "yuv420p",
      source: [1920, 1080] as [number, number],
      scaled: [2304, 1296] as [number, number],
      codec: "h264",
      single: false,
    };
    const graph = buildRenderCommand(timeline(zoom), "/o.mp4", {
      lean: { zoom: true, probed: new Map([[`/a.mp4\n${preScale}`, probe]]) },
    }).filterComplex;
    const { meeting, late } = splitOrder(graph);
    expect(meeting.join("\n"), graph).toContain("split=3[leanpic");
    expect(late).toEqual([]);
  });
});
