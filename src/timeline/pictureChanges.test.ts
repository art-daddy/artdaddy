// What an export asks of a file to learn where its picture changes (pictureChanges.ts), on a PC whose ffprobe and ffmpeg answer from a film written
// down here: which clips get a graph of their own, and how far their file goes. What the shipped tools really answer is judged in
// pictureChanges.smoke.e2e.ts; the reads' deadline and Cancel in render.probeDeadline.test.ts and exportAutoRestart.test.ts.
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import type { CommandRunner } from "../tools/command";
import type { ReadStop } from "./exportReads";
import type { Timeline } from "./model";
import {
  PICTURE_CHANGE_FIELD,
  __resetPictureChanges,
  notePictureChanges,
  type PictureChange,
} from "./pictureChanges";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

afterEach(__resetPictureChanges);

/** A read of an export's preparation that nothing ends: no deadline that comes, and no Cancel (exportReads.ts). */
const OPEN_READ: ReadStop = { deadline: new AbortController().signal, cancel: undefined };

/** One picture of a film: the seconds it is shown at and up to, and the size its last key frame stated. */
interface Picture {
  at: number;
  until: number;
  key: boolean;
  size: string;
}
interface Film {
  /** Where the file's own clock starts. */
  start: number;
  rate: string;
  pictures: Picture[];
}

/** A film at 30 frames a second, from its runs: each a key frame and the frames after it, then a pause in which the last one stays. */
function filmOf(
  runs: { frames: number; size: string; pause?: number }[],
  start = 0,
  rate = "30/1",
): Film {
  const pictures: Picture[] = [];
  let frame = 0;
  for (const { frames, size, pause = 0 } of runs) {
    for (let k = 0; k < frames; k++) {
      const [at, stays] = [frame, k === frames - 1 ? 1 + pause : 1];
      frame += stays;
      pictures.push({ at: at / 30, until: frame / 30, key: k === 0, size });
    }
  }
  return { start, rate, pictures };
}

/** A PC with one file, whose tools read it as ffprobe and ffmpeg do: from the key frame before the second they are sent to. */
function pc(file: { film: Film; bytes: number; broken?: boolean }) {
  const asked: string[] = [];
  const runner: CommandRunner = {
    run: async (program, args) => {
      asked.push(program);
      if (file.broken) return { code: 1, stdout: "", stderr: "Permission denied" };
      const { start, rate, pictures } = file.film;
      const from = (second: number) => {
        const keys = pictures.filter((p) => p.key && p.at <= second + 1e-6);
        return pictures.slice(pictures.indexOf(keys[keys.length - 1] ?? pictures[0]));
      };
      const option = (name: string) =>
        args.flatMap((arg, k) => (arg === name ? [args[k + 1]] : []));
      if (program === "ffmpeg") {
        const ends = option("-to");
        const lines = option("-ss").flatMap((second, k) => [
          `#tb ${k}: 1/90000`,
          ...from(Number(second))
            .filter((p) => p.key && p.at < Number(ends[k]))
            .map((p) => [k, "NOPTS", Math.round((p.at - Number(second)) * 90000), 1, 9, p.size])
            .map((row) => row.join(", ")),
        ]);
        return { code: 0, stdout: lines.join("\n"), stderr: "" };
      }
      const packets = option("-read_intervals")[0]
        .split(",")
        .flatMap((interval) => {
          const [first, last] = interval.split("%");
          const rest = from(first === "" ? 0 : Number(first) - start);
          return last.startsWith("+#")
            ? rest.slice(0, Number(last.slice(2)))
            : rest.filter((p) => p.at + start < Number(last));
        })
        .map(({ at, until, key }) => ({
          ...{ pts_time: (at + start).toFixed(6), duration_time: (until - at).toFixed(6) },
          flags: key ? "K__" : "___",
        }));
      const streams = [{ codec_name: "h264", r_frame_rate: rate }];
      const format = { start_time: start.toFixed(6) };
      return { code: 0, stdout: JSON.stringify({ packets, streams, format }), stderr: "" };
    },
  };
  return { ctx: { runner, store: { byteSize: async () => file.bytes } as Any }, asked };
}

/** What an export's clips of the file carry after its load. */
async function marks(
  ctx: ReturnType<typeof pc>["ctx"],
  spans: { from: number; to: number }[],
  stop: ReadStop = OPEN_READ,
): Promise<(PictureChange | undefined)[]> {
  const clips = spans.map(({ from, to }, k) => ({
    ...{ id: String(k), kind: "video", media_ref: "/joined.mp4" },
    ...{ timeline_in: 0, timeline_out: to - from, source_in: from, source_out: to },
  }));
  const timeline = { tracks: [{ id: "v", kind: "video", clips }] } as Any as Timeline;
  await notePictureChanges(ctx, timeline, stop);
  return timeline.tracks[0].clips!.map((clip) => clip[PICTURE_CHANGE_FIELD] as Any);
}

describe("the clips an export gives a graph of their own", () => {
  it("are those that show pictures of two sizes: never one that shows no picture, never one of a file of one size; and each knows where its file ends", async () => {
    const runs = fc.array(
      fc.record({
        frames: fc.integer({ min: 2, max: 90 }),
        size: fc.constantFrom("a1", "b2", "c3"),
        pause: fc.oneof({ weight: 4, arbitrary: fc.constant(0) }, fc.integer({ max: 900, min: 1 })),
      }),
      { minLength: 1, maxLength: 12 },
    );
    const frames = fc.record({ first: fc.nat(900), count: fc.integer({ min: 1, max: 300 }) });
    await fc.assert(
      fc.asyncProperty(
        runs,
        fc.array(frames, { minLength: 1, maxLength: 24 }),
        fc.constantFrom(0, 1.4),
        async (made, clips, start) => {
          __resetPictureChanges();
          const film = filmOf(made, start);
          const spans = clips.map(({ first, count }) => ({
            from: first / 30,
            to: (first + count) / 30,
          }));
          const found = await marks(pc({ film, bytes: 1 }).ctx, spans);
          const last = film.pictures[film.pictures.length - 1];
          const sizesOf = (shown: Picture[]) => new Set(shown.map((p) => p.size)).size;
          found.forEach((mark, k) => {
            const { from, to } = spans[k];
            const shown = film.pictures.filter((p) => p.at > from - 0.01 && p.at < to - 0.01);
            if (sizesOf(shown) > 1) expect(mark, `clip ${k}`).toBeDefined();
            if (shown.length === 0 || sizesOf(film.pictures) === 1)
              expect(mark, `clip ${k}`).toBeUndefined();
            // Just before the last picture's end: later than the picture, sooner than anything that would come after it.
            if (mark && last.until > to + 0.01) expect(mark.ends, `clip ${k}`).toBeNull();
            if (mark && last.until < to - 0.01) {
              expect(mark.ends, `clip ${k}`).toBeGreaterThan(last.at);
              expect(mark.ends, `clip ${k}`).toBeLessThan(last.until - 0.001);
            }
          });
        },
      ),
    );
  });

  it("are not looked for in a file of key frames alone, or one that states no frame rate: one question, and the clip is as before", async () => {
    const changes = [
      { frames: 30, size: "a1" },
      { frames: 30, size: "b2" },
    ];
    const everyFrame = Array.from({ length: 60 }, (_, k) => ({ frames: 1, size: `a${k % 2}` }));
    for (const film of [filmOf(everyFrame), filmOf(changes, 0, "0/0")]) {
      __resetPictureChanges();
      const { ctx, asked } = pc({ film, bytes: 1 });
      expect(await marks(ctx, [{ from: 0, to: 2 }])).toEqual([undefined]);
      expect(asked).toEqual(["ffprobe"]);
    }
  });

  it("are read once for a file, again when it was replaced, and again when it did not answer: until then its clips get the graph", async () => {
    const oneSize = filmOf([{ frames: 120, size: "a1" }]);
    const file = { film: oneSize, bytes: 1, broken: true };
    const { ctx, asked } = pc(file);
    const whole = [{ from: 0, to: 2 }];
    expect(await marks(ctx, whole)).toEqual([{ ends: null }]);
    file.broken = false;
    expect(await marks(ctx, whole)).toEqual([undefined]);
    const reads = asked.length;
    expect(await marks(ctx, whole)).toEqual([undefined]);
    expect(asked).toHaveLength(reads);
    const changing = filmOf([
      { frames: 30, size: "a1" },
      { frames: 90, size: "b2" },
    ]);
    Object.assign(file, { film: changing, bytes: 2 });
    expect(await marks(ctx, whole)).toEqual([{ ends: null }]);
  });

  it("are every video clip whose file the load had no time left to read, and none of a cancelled export", async () => {
    const film = filmOf([{ frames: 60, size: "a1" }]);
    const [over, open] = [AbortSignal.abort(), new AbortController().signal];
    for (const [stop, mark] of [
      [{ deadline: over, cancel: undefined }, { ends: null }],
      [{ deadline: open, cancel: over }, undefined],
    ] as const) {
      const { ctx, asked } = pc({ film, bytes: 1 });
      expect(await marks(ctx, [{ from: 0, to: 1 }], stop)).toEqual([mark]);
      expect(asked).toEqual([]);
    }
  });
});
