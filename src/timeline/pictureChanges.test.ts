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

/** One picture of a film: the seconds it is shown at and up to, the size its last key frame stated, and what that key frame's header said besides
 *  (a level: ffmpeg does not build its graph again for it). */
interface Picture {
  at: number;
  until: number;
  key: boolean;
  size: string;
  header?: string;
  /** When its packet is read; absent: at its turn. */
  dts?: number;
}
interface Film {
  /** Where the file's own clock starts. */
  start: number;
  rate: string;
  pictures: Picture[];
}

/** A film at 30 frames a second, from its runs: each a key frame and the frames after it, then a pause in which the last one stays. */
function filmOf(
  runs: { frames: number; size: string; pause?: number; header?: string }[],
  start = 0,
  rate = "30/1",
): Film {
  const pictures: Picture[] = [];
  let frame = 0;
  for (const { frames, size, pause = 0, header } of runs) {
    for (let k = 0; k < frames; k++) {
      const [at, stays] = [frame, k === frames - 1 ? 1 + pause : 1];
      frame += stays;
      pictures.push({ at: at / 30, until: frame / 30, key: k === 0, size, header });
    }
  }
  return { start, rate, pictures };
}

/** What each size of a film decodes to: a1 and d4 have one shape, the others not. */
const SIZES: Record<string, string> = { a1: "160x90", b2: "108x108", c3: "64x96", d4: "320x180" };

/** A PC with one file, whose tools read it as ffprobe and ffmpeg do: from the key frame before the second they are sent to, or, `late`, from the
 *  first one after it, where a transport stream's seek can land. `fails` names a read that does not work. */
function pc(file: {
  film: Film;
  bytes: number;
  broken?: boolean;
  late?: boolean;
  fails?:
    | "probe"
    | "header list"
    | "decode"
    | "garbled line"
    | "new picture"
    | "picture list"
    | "list to the end";
  /** ffprobe lists nothing from past the last picture, as for an FLV. */
  nothingPastEnd?: boolean;
  /** Seconds of each piece of a file joined byte by byte: ffprobe's clock starts again with each, ffmpeg's runs on. */
  pieces?: number;
}) {
  const asked: string[] = [];
  /** The stretches its decoders hold at this moment, and the most at once. */
  const held = { now: 0, most: 0 };
  const runner: CommandRunner = {
    run: async (program, args) => {
      asked.push(program);
      if (file.broken) return { code: 1, stdout: "", stderr: "Permission denied" };
      const { start, rate, pictures } = file.film;
      const from = (second: number, late = false, of = pictures) => {
        const keys = of.filter((p) => p.key);
        const key =
          late && second > 0
            ? keys.find((p) => p.at > second)
            : (keys.filter((p) => p.at <= second + 1e-6).pop() ?? of[0]);
        return key ? of.slice(of.indexOf(key)) : [];
      };
      const option = (name: string) =>
        args.flatMap((arg, k) => (arg === name ? [args[k + 1]] : []));
      if (program === "ffmpeg") {
        // What each `-i` reads, from its `-ss` (none: the file's start) up to its `-to`.
        const stretches: { second: number; keys: Picture[] }[] = [];
        let [second, to] = [0, Infinity];
        args.forEach((arg, k) => {
          if (arg === "-ss") second = Number(args[k + 1]);
          if (arg === "-to") to = Number(args[k + 1]);
          if (arg !== "-i") return;
          const end = to;
          const keys = from(second, file.late).filter((p) => p.key && (p.dts ?? p.at) < end);
          stretches.push({ second, keys });
          [second, to] = [0, Infinity];
        });
        if (args.includes("framemd5")) {
          if (file.fails === "header list") return { code: 1, stdout: "", stderr: "Invalid data" };
          // A key frame's dts is right, and its pts, with the pictures between left out, is not.
          const lines = stretches.flatMap(({ second, keys }, k) => [
            `#tb ${k}: 1/90000`,
            ...keys
              .map((p) => {
                const dts = Math.round(((p.dts ?? p.at) - second) * 90000);
                return [k, dts, dts + 120000, 1, 9, p.header ?? p.size];
              })
              .map((row) => row.join(", ")),
          ]);
          return { code: 0, stdout: lines.join("\n"), stderr: "" };
        }
        held.most = Math.max(held.most, (held.now += stretches.length));
        await new Promise((done) => setTimeout(done));
        held.now -= stretches.length;
        if (file.fails === "decode")
          return { code: 1, stdout: "", stderr: "Cannot allocate memory" };
        // Every key frame decoded writes a line, counted from 0 again where ffmpeg builds its graph again.
        const lines = stretches.flatMap(({ second, keys }) => {
          let n = 0;
          return keys
            .filter((p) => file.fails !== "new picture" || p.size === pictures[0].size)
            .map((p, i, decoded) => {
              if (i > 0 && p.size !== decoded[i - 1].size) n = 0;
              const at = (p.at - second).toFixed(6);
              return `[Parsed_showinfo_0 @ 0] n:${String(n++).padStart(4)} pts: 0 pts_time:${at} fmt:yuv420p s:${SIZES[p.size]} i:P`;
            });
        });
        // Another thread's line between two pieces of one of showinfo's.
        if (file.fails === "garbled line")
          lines[0] = lines[0].replace(" fmt:", "\n[h264 @ 0] error\n fmt:");
        return { code: 0, stdout: "", stderr: lines.join("\n") };
      }
      if (file.fails === "probe") return { code: 0, stdout: "", stderr: "" };
      if (file.fails === "picture list" && args.some((arg) => arg.startsWith("packet=pts_time")))
        return { code: 1, stdout: "", stderr: "Invalid data" };
      const { pieces } = file;
      const probed = pieces
        ? pictures.map((p) => ({
            ...p,
            at: p.at % pieces,
            until: (p.at % pieces) + p.until - p.at,
          }))
        : pictures;
      const packets = option("-read_intervals")[0]
        .split(",")
        .flatMap((interval) => {
          const [first, last] = interval.split("%");
          // The app's ffprobe takes a missing end from memory it never set, so such a list can come out empty.
          if (last === "") return [];
          const toEnd = last.startsWith("+") && !last.startsWith("+#");
          if (toEnd && file.fails === "list to the end") return [];
          const second = first === "" ? 0 : Number(first) - start;
          if (file.nothingPastEnd && second > probed[probed.length - 1].at) return [];
          const rest = from(second, false, probed);
          if (last.startsWith("+#")) return rest.slice(0, Number(last.slice(2)));
          const end = toEnd ? rest[0].at + Number(last) : Number(last) - start;
          return rest.filter((p) => p.at < end);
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
  return { ctx: { runner, store: { byteSize: async () => file.bytes } as Any }, asked, held };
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
            // It plays across a change of size exactly when it shows two of them, which here have two shapes.
            const playing = film.pictures.filter((p) => p.until > from + 0.01 && p.at < to - 0.01);
            if (mark) expect(mark.resizes, `clip ${k}`).toBe(sizesOf(playing) > 1);
            if (sizesOf(playing) > 1) expect(mark?.sameShape, `clip ${k}`).toBe(false);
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

  it("are not looked for in a file of key frames alone: one question, and the clip is as before", async () => {
    const everyFrame = Array.from({ length: 60 }, (_, k) => ({ frames: 1, size: `a${k % 2}` }));
    const { ctx, asked } = pc({ film: filmOf(everyFrame), bytes: 1 });
    expect(await marks(ctx, [{ from: 0, to: 2 }])).toEqual([undefined]);
    expect(asked).toEqual(["ffprobe"]);
  });

  const twoShapes = { ends: null, resizes: true, sameShape: false };
  const oneShape = { ends: null, resizes: true, sameShape: true };
  const changingTo = (size: string, rate?: string) =>
    filmOf(
      [
        { frames: 30, size: "a1" },
        { frames: 90, size },
      ],
      0,
      rate,
    );

  it("say whether the sizes they meet have one shape, in a file that states no frame rate too", async () => {
    for (const [film, mark] of [
      [changingTo("b2"), twoShapes],
      [changingTo("d4", "0/0"), oneShape],
    ] as const) {
      __resetPictureChanges();
      expect(await marks(pc({ film, bytes: 1 }).ctx, [{ from: 0, to: 2 }])).toEqual([mark]);
    }
  });

  it.each(["decode", "garbled line", "new picture"] as const)(
    "are taken to meet a change of shape when a read cannot tell, and read again next time: %s",
    async (fails) => {
      const file: Parameters<typeof pc>[0] = { film: changingTo("d4"), bytes: 1, fails };
      const { ctx } = pc(file);
      expect(await marks(ctx, [{ from: 0, to: 2 }])).toEqual([twoShapes]);
      file.fails = undefined;
      expect(await marks(ctx, [{ from: 0, to: 2 }])).toEqual([oneShape]);
    },
  );

  // Nobody knows where such a file's pictures end, so a graph of the clip's own would hold the last one past them (art-daddy/artdaddy#351).
  it.each(["probe", "picture list"] as const)(
    "keep the one graph where the read did not answer, and are read again next time: %s",
    async (fails) => {
      const file: Parameters<typeof pc>[0] = { film: changingTo("d4"), bytes: 1, fails };
      const { ctx } = pc(file);
      expect(await marks(ctx, [{ from: 0, to: 2 }])).toEqual([undefined]);
      file.fails = undefined;
      expect(await marks(ctx, [{ from: 0, to: 2 }])).toEqual([oneShape]);
    },
  );

  it("have every key frame decoded where their headers cannot be listed", async () => {
    const { ctx } = pc({ film: changingTo("d4"), bytes: 1, fails: "header list" });
    expect(await marks(ctx, [{ from: 0, to: 2 }])).toEqual([oneShape]);
  });

  it("are found where a seek lands after the second asked for", async () => {
    // One key frame of each size: a seek that lands late near the change sees only the second.
    const film = filmOf([
      { frames: 1200, size: "a1" },
      { frames: 90, size: "d4" },
    ]);
    const { ctx } = pc({ film, bytes: 1, late: true });
    expect(await marks(ctx, [{ from: 39, to: 42 }])).toEqual([oneShape]);
  });

  it("are read once for a file, again when it was replaced, and again when it did not answer: until then its clips keep the one graph", async () => {
    const changing = filmOf([
      { frames: 30, size: "a1" },
      { frames: 90, size: "b2" },
    ]);
    const file = { film: changing, bytes: 1, broken: true };
    const { ctx, asked } = pc(file);
    const whole = [{ from: 0, to: 2 }];
    expect(await marks(ctx, whole)).toEqual([undefined]);
    file.broken = false;
    expect(await marks(ctx, whole)).toEqual([twoShapes]);
    const reads = asked.length;
    expect(await marks(ctx, whole)).toEqual([twoShapes]);
    expect(asked).toHaveLength(reads);
    Object.assign(file, { film: filmOf([{ frames: 120, size: "a1" }]), bytes: 2 });
    expect(await marks(ctx, whole)).toEqual([undefined]);
    expect(asked.length).toBeGreaterThan(reads);
  });

  it("see one size where the clip stops at the change or starts there, two where it plays across it", async () => {
    const changing = filmOf([
      { frames: 30, size: "a1" },
      { frames: 90, size: "b2" },
    ]);
    const spans = [
      { from: 0, to: 1 },
      { from: 0, to: 1.1 },
      { from: 1, to: 2 },
    ];
    const found = await marks(pc({ film: changing, bytes: 1 }).ctx, spans);
    expect(found.map((mark) => mark?.resizes)).toEqual([false, true, false]);
  });

  it("are found past a clip's end where the export's read still reaches them, pictures being stored ahead of their turn", async () => {
    const film = filmOf(
      [
        { frames: 90, size: "a1" },
        { frames: 90, size: "b2" },
      ],
      0,
      "1/1",
    );
    // At 1 frame a second, B-frames put a key frame two seconds before its turn: the export reads it, and ffmpeg builds its graph again.
    film.pictures[90].dts = 1;
    const found = await marks(pc({ film, bytes: 1 }).ctx, [{ from: 0, to: 1.5 }]);
    expect(found).toEqual([{ ends: null, resizes: false, sameShape: false }]);
  });

  it("are not those whose file's header changes and its picture does not", async () => {
    const levels = filmOf([
      { frames: 30, size: "a1", header: "1f" },
      { frames: 60, size: "a1", header: "28" },
    ]);
    const { ctx, asked } = pc({ film: levels, bytes: 1 });
    expect(await marks(ctx, [{ from: 0, to: 3 }])).toEqual([undefined]);
    // The changed header is looked at: its key frames are decoded.
    expect(asked.filter((program) => program === "ffmpeg")).toHaveLength(2);
  });

  it("are found at every one of many changes, with a few stretches decoded at once", async () => {
    // Four seconds of each size in turn, a clip across each of the sixteen changes and one that meets none.
    const film = filmOf(
      Array.from({ length: 17 }, (_, k) => ({ frames: 120, size: k % 2 ? "b2" : "a1" })),
    );
    const across = Array.from({ length: 16 }, (_, k) => ({ from: 4 * k + 3.75, to: 4 * k + 4.25 }));
    const { ctx, held } = pc({ film, bytes: 1 });
    expect(await marks(ctx, [...across, { from: 1, to: 2 }])).toEqual([
      ...across.map(() => twoShapes),
      undefined,
    ]);
    expect(held.most).toBeLessThanOrEqual(2);
  });

  it("know where their file ends however far before it its last key frame is", async () => {
    const film = filmOf([
      { frames: 30, size: "a1" },
      { frames: 900, size: "b2" },
    ]);
    const [mark] = await marks(pc({ film, bytes: 1 }).ctx, [{ from: 0, to: 40 }]);
    expect(mark?.ends).toBeCloseTo(31, 2);
  });

  it("know where their file ends where it lists nothing from past its last picture", async () => {
    const film = filmOf([
      { frames: 30, size: "a1" },
      { frames: 60, size: "b2" },
    ]);
    const { ctx } = pc({ film, bytes: 1, nothingPastEnd: true });
    const [mark] = await marks(ctx, [{ from: 0, to: 8 }]);
    expect(mark?.ends).toBeCloseTo(3, 2);
  });

  it("are none past what is known of where the pictures end: a list to the end that lists nothing, or pieces joined byte by byte", async () => {
    const film = filmOf([
      { frames: 30, size: "a1" },
      { frames: 30, size: "b2" },
      { frames: 30, size: "a1" },
    ]);
    const failed = pc({ film, bytes: 1, fails: "list to the end" });
    expect(await marks(failed.ctx, [{ from: 0, to: 8 }])).toEqual([undefined]);
    __resetPictureChanges();
    const joined = pc({ film, bytes: 1, pieces: 1 });
    const spans = [
      { from: 0, to: 1.5 },
      { from: 0, to: 2.5 },
    ];
    // Only the clip that ends by the last key frame found, at 2 s, is known to have pictures to its end.
    expect(await marks(joined.ctx, spans)).toEqual([twoShapes, undefined]);
  });

  it("are none where the load had no time left to read them, or the export was cancelled", async () => {
    const film = changingTo("b2");
    const [over, open] = [AbortSignal.abort(), new AbortController().signal];
    for (const stop of [
      { deadline: over, cancel: undefined },
      { deadline: open, cancel: over },
    ]) {
      const { ctx, asked } = pc({ film, bytes: 1 });
      expect(await marks(ctx, [{ from: 0, to: 2 }], stop)).toEqual([undefined]);
      expect(asked).toEqual([]);
    }
  });
});
