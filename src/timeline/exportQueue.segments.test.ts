// Long exports in segments (exportSegments.ts, art-daddy/backlog#474 phase 3) while they run, as a person and an assistant are told: one bar over
// all the export's steps (its sound, each segment, the join) that never goes back, a time left read from the segments' own pace, and the
// no-progress question. The app process prints a step's mark and then its ffmpeg `-progress` blocks, one step after another, or, while it runs
// steps side by side, each chunk after its own step's mark (src-tauri/src/jobs.rs); these tests print exactly that, on a fake clock, and read the
// store the card, the Export dialog and the assistant's list read. The journeys through the export tool are exportQueue.segmentJobs.test.ts.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { liveFeedOf, useExportJob } from "../store/exportJob";
import { START, startRun, useKit } from "../test/exportRunKit";
import { formatActivityMark } from "./exportActivity";
import { __resetFacts3c } from "./exportFacts3c";
import { cancelExport, joinedProgressReader, listExportRecords } from "./exportQueue";
import { FINISHING_FROM } from "./exportTimeLeft";
import {
  BUSY_RUN_CEILING_SECONDS,
  BUSY_START_CEILING_SECONDS,
  STALL_STOP_SECONDS,
} from "./exportTrace";
import { describeLiveStatus, timeLeftNow } from "./exportWords";
import { exportProgressReporter } from "./render";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);

const FPS = 30;

/** One block of one step's `-progress` output: its own pictures, its own output time, its pace, and whether it is the step's last. */
const block = (frame: number, outMs: number, speed = 1, last = false): string =>
  `frame=${frame}\nfps=${FPS}\nout_time_us=${Math.round(outMs * 1000)}\nspeed=${speed}x\nprogress=${last ? "end" : "continue"}\n`;
/** The app process says which step the text after it is from. */
const mark = (step: number): string => `artdaddy_step=${step}\n`;

/** What the app process keeps with the job of an 82-second export it was handed in segments (render.ts ExportJobPlan): its sound, two segments
 *  of 1,230 frames (41 s each) and the join, which writes the 2,460 frames and the sound into the file. The shape the export tool gives a 41-cut
 *  edit on a PC whose AMD chip passed its test (exportQueue.segmentJobs.test.ts holds the real one to it). */
const SEGMENTED = {
  duration: 82,
  output: { fps: FPS },
  stepDurations: [82, 41, 41, 82],
  stepRoles: ["audio", "segment", "segment", "join"],
};
const PICTURES = 2460;

/** The card's feed of the export `id`, rendering, its time-left rule fresh: the store the card, the Export dialog and the assistant's list read. */
function following(id = "segmented") {
  const store = useExportJob;
  store.getState().reset();
  store.setState({ live: null, finishing: {} });
  store.getState().begin(null);
  store.getState().attach(id);
  store.getState().beginLive(id);
  store.getState().setLiveStage(id, "rendering");
  return () => liveFeedOf(useExportJob.getState(), id)!;
}

/** The output of SEGMENTED as the app process prints it one step at a time, cut into the reports a test looks between: the sound at 40 times
 *  real time, each segment at `perSecond` pictures a second, and the join; one report a second. Each item says what has been made after it. */
function oneAtATime(perSecond = 60): Array<{ text: string; step: number; pictures: number }> {
  const out: Array<{ text: string; step: number; pictures: number }> = [];
  out.push({ text: mark(0), step: 0, pictures: 0 });
  for (let s = 40; s <= 82; s += 40)
    out.push({ text: block(0, Math.min(s, 82) * 1000, 40), step: 0, pictures: 0 });
  out.push({ text: block(0, 82_000, 40, true), step: 0, pictures: 0 });
  let made = 0;
  for (const step of [1, 2]) {
    out.push({ text: mark(step), step, pictures: made });
    for (let frame = 0; frame < 1230; frame += perSecond) {
      out.push({
        text: block(frame, (frame / FPS) * 1000, perSecond / FPS),
        step,
        pictures: made + frame,
      });
    }
    made += 1230;
    out.push({ text: block(1230, 41_000, perSecond / FPS, true), step, pictures: made });
  }
  out.push({ text: mark(3), step: 3, pictures: PICTURES });
  for (let s = 0; s < 82; s += 20.5)
    out.push({ text: block(Math.round(s * FPS), s * 1000, 20), step: 3, pictures: PICTURES });
  out.push({ text: block(PICTURES, 82_000, 20, true), step: 3, pictures: PICTURES });
  return out;
}

describe("the bar of a long export made in segments", () => {
  it("rises once over the sound, every segment and the join, never goes back, and moves with the pictures made alone", () => {
    const feed = following();
    const read = exportProgressReporter(SEGMENTED);
    const seen = oneAtATime().map((report) => {
      read(report.text);
      return { ...report, bar: feed().fraction ?? 0, card: describeLiveStatus(feed(), Date.now()) };
    });
    seen.forEach((now, i) => {
      if (i > 0) expect(now.bar, `report ${i}`).toBeGreaterThanOrEqual(seen[i - 1].bar);
    });
    // The sound makes no picture: nothing on the bar while it is made, however far its output time has got.
    expect(seen.filter((s) => s.step === 0).map((s) => s.bar)).toEqual(
      seen.filter((s) => s.step === 0).map(() => 0),
    );
    // Through the segments the bar is the pictures made: every picture moves it as far, whichever segment makes it.
    const drawn = seen.filter((s) => (s.step === 1 || s.step === 2) && s.pictures > 0);
    const perPicture = drawn.at(-1)!.bar / drawn.at(-1)!.pictures;
    for (const s of drawn)
      expect(s.bar, `${s.pictures} pictures`).toBeCloseTo(s.pictures * perPicture, 9);
    // The last picture leaves the bar in its last tenth, so the join is "Finishing"; the join's end fills it.
    expect(drawn.at(-1)!.pictures).toBe(PICTURES);
    expect(drawn.at(-1)!.bar).toBeGreaterThanOrEqual(FINISHING_FROM);
    expect(drawn.at(-1)!.bar).toBeLessThan(1);
    expect(seen.at(-1)!.bar).toBe(1);
    // One run, not parts: the card never says a part, and says what a render in one go says.
    expect(feed().step).toBeNull();
    expect(feed().steps).toBeNull();
    for (const s of seen) expect(s.card, s.text).toMatch(/^Rendering and encoding/);
  });

  it("counts steps that run side by side once each: the bar is the pictures both segments have made, whatever order their chunks come in", () => {
    const feed = following();
    const read = exportProgressReporter(SEGMENTED);
    const sent = { 1: 0, 2: 0 } as Record<1 | 2, number>;
    const bars: Array<{ pictures: number; bar: number }> = [];
    const look = () => bars.push({ pictures: sent[1] + sent[2], bar: feed().fraction ?? 0 });
    // The sound and the first segment start together, each with a mark of its own; then every chunk carries its step's mark.
    read(mark(0));
    read(mark(1));
    look();
    for (let i = 1; i <= 10; i++) {
      read(mark(0) + block(0, i * 8000, 40, i === 10));
      sent[1] = i * 30;
      read(mark(1) + block(sent[1], (sent[1] / FPS) * 1000, 2));
      look();
    }
    // The sound has ended: the second segment starts beside the first, and their chunks come in turns, a block cut between two chunks of its
    // step with the other's chunk and the app process's activity mark between.
    read(mark(2));
    look();
    for (let i = 1; sent[1] < 1230 || sent[2] < 1230; i++) {
      const next = Math.min(1230, sent[2] + 40);
      const second = block(next, (next / FPS) * 1000, 2, next === 1230);
      const cut = second.indexOf("out_time_us");
      read(mark(2) + second.slice(0, cut));
      if (sent[1] < 1230) {
        sent[1] = Math.min(1230, sent[1] + 30);
        read(mark(1) + block(sent[1], (sent[1] / FPS) * 1000, 2, sent[1] === 1230));
      }
      read(formatActivityMark({ cpuMs: i * 1000, readBytes: 0 }));
      read(mark(2) + second.slice(cut));
      sent[2] = next;
      look();
    }
    // The join starts only after both ended: everything before it counts in full.
    read(mark(3));
    look();
    read(mark(3) + block(PICTURES, 82_000, 20, true));
    look();
    bars.forEach((now, i) => {
      if (i > 0) expect(now.bar, `look ${i}`).toBeGreaterThanOrEqual(bars[i - 1].bar);
    });
    const drawn = bars.filter((b) => b.pictures > 0 && b.pictures < PICTURES);
    const perPicture = bars.find((b) => b.pictures === PICTURES)!.bar / PICTURES;
    for (const b of drawn)
      expect(b.bar, `${b.pictures} pictures`).toBeCloseTo(b.pictures * perPicture, 9);
    expect(bars.at(-1)!.bar).toBe(1);
  });

  it("is told by a page that joins the export late which steps are over, and then reads as the page that started it", async () => {
    // The page that started the export reads all of it; another page joins after a reload, from what the app process kept (the newest block)
    // and which of its steps are over.
    const output = oneAtATime();
    const reloadAt = output.findIndex((r) => r.step === 2 && r.pictures === 1230 + 600);
    const started = following("first-page");
    const reader = exportProgressReporter(SEGMENTED);
    for (const report of output.slice(0, reloadAt + 1)) reader(report.text);
    const full = started().fraction ?? 0;
    expect(full).toBeGreaterThan(0);
    const joined = following("second-page");
    const read = await joinedProgressReader(SEGMENTED, {
      step: 2,
      stdout_tail: output
        .slice(0, reloadAt + 1)
        .map((r) => r.text)
        .join(""),
    });
    expect(joined().fraction).toBeCloseTo(full, 9);
    // And on from there, as the output goes on.
    const end = following("second-page");
    for (const report of output.slice(reloadAt + 1)) read(report.text);
    expect(end().fraction).toBe(1);

    // Steps side by side, joined late: the app process says the first of them not yet done (every step below it ended), here the first segment,
    // the sound being made; the newest block is the second segment's. The first segment, still running, counts what its newest kept block says
    // from the moment the page takes over: nothing it made before is counted later as new (art-daddy/artdaddy#171, review round 2, S3).
    const side = following("side-by-side");
    const late = await joinedProgressReader(SEGMENTED, {
      step: 1,
      stdout_tail:
        mark(0) +
        block(0, 82_000, 40, true) +
        mark(1) +
        block(900, 30_000) +
        mark(2) +
        block(300, 10_000),
    });
    const perPicture = (full - 0) / (1230 + 600);
    expect(side().fraction).toBeCloseTo((900 + 300) * perPicture, 9);
    late(mark(1) + block(960, 32_000));
    expect(side().fraction).toBeCloseTo((960 + 300) * perPicture, 9);
  });
});

/** One block of a step's `-progress` output with every line ffmpeg writes (about 190 bytes), as the app process keeps it with the job. */
function fullBlock(frame: number, outMs: number, speed: number, last = false): string {
  const us = Math.round(outMs * 1000);
  return [
    `frame=${frame}`,
    "fps=30.00",
    "stream_0_0_q=28.0",
    "bitrate=N/A",
    "total_size=N/A",
    `out_time_us=${us}`,
    `out_time_ms=${us}`,
    "out_time=00:00:00.000000",
    "dup_frames=0",
    "drop_frames=0",
    `speed=${speed.toFixed(2)}x`,
    `progress=${last ? "end" : "continue"}`,
    "",
  ].join("\n");
}

/** A long export of five segments, 150 s at 30 pictures a second (its sound, five segments of 900 pictures, the join), run two steps at a time as
 *  the app process runs them (art-daddy/artdaddy#172): the sound and the first segment start together; the first segment is slow, 3 pictures a
 *  second, and each other one, started as a place frees, makes 30 a second, so the second to the fifth all end while the first is still at it. The
 *  join is as long as the bar's last tenth at the first segment's pace, so the time left read from the bar can be held to the truth. */
const FIVE = {
  duration: 150,
  output: { fps: FPS },
  stepDurations: [150, 30, 30, 30, 30, 30, 150],
  stepRoles: ["audio", "segment", "segment", "segment", "segment", "segment", "join"],
};
const FIVE_PICTURES = 4500;
const FIVE_JOIN_SECONDS = (0.1 * FIVE_PICTURES) / (0.9 * 3);
const FIVE_END = 300 + FIVE_JOIN_SECONDS;

/** What the app process prints of FIVE, every half second: a chunk for each running step after its mark, and a bare mark for a step as it starts. */
function fiveTicks(): Array<{ t: number; chunks: string[] }> {
  const ticks: Array<{ t: number; chunks: string[] }> = [{ t: 0, chunks: [mark(0), mark(1)] }];
  const fastFrom = (step: number) => 4 + 30 * (step - 2);
  for (let k = 1; k / 2 <= Math.ceil(FIVE_END) + 1; k++) {
    const t = k / 2;
    const chunks: string[] = [];
    if (t <= 4) chunks.push(mark(0) + fullBlock(0, Math.min(150_000, 40_000 * t), 40, t >= 3.75));
    if (t <= 300)
      chunks.push(
        mark(1) +
          fullBlock(
            Math.min(900, Math.floor(3 * t)),
            (Math.min(900, Math.floor(3 * t)) / FPS) * 1000,
            0.1,
            t >= 300,
          ),
      );
    for (let step = 2; step <= 5; step++) {
      const from = fastFrom(step);
      if (t > from && t <= from + 30) {
        const frame = Math.min(900, Math.round(30 * (t - from)));
        chunks.push(mark(step) + fullBlock(frame, (frame / FPS) * 1000, 1, t >= from + 30));
      }
      if (t === from) chunks.push(mark(step));
    }
    if (t === 300) chunks.push(mark(6));
    if (t > 300 && t - 0.5 < FIVE_END) {
      const share = Math.min(1, (t - 300) / FIVE_JOIN_SECONDS);
      chunks.push(
        mark(6) + fullBlock(Math.round(FIVE_PICTURES * share), 150_000 * share, 0.9, share >= 1),
      );
    }
    ticks.push({ t, chunks });
  }
  return ticks;
}

/** What the app process keeps of FIVE's output at wall second `at`: everything printed so far, cut to its last 64 KiB (jobs.rs TAIL_BYTES). */
function fiveKeptAt(at: number): string {
  return fiveTicks()
    .filter((tick) => tick.t <= at)
    .flatMap((tick) => tick.chunks)
    .join("")
    .slice(-64 * 1024);
}

describe("the bar of a long export made in segments, taken over by a page after a reload", () => {
  const RELOAD = 125;
  /** The look of the card at each half second from the reload on, by a page that watched the export from its start (`joined` null) or one that took
   *  it over at RELOAD, told by the app process's view of the job (JobView: the first step not yet done is the first segment) what `done` says. */
  async function play(joined: { done: unknown } | null) {
    const feed = following(joined ? "joined" : "watched");
    vi.setSystemTime(START + (joined ? RELOAD : 0) * 1000);
    const read = joined
      ? await joinedProgressReader(FIVE, {
          step: 1,
          stdout_tail: fiveKeptAt(RELOAD),
          meta: { _native_steps_done: joined.done },
        })
      : exportProgressReporter(FIVE);
    const looks: Array<{ t: number; bar: number; eta: number | null; said: number | string }> = [];
    const look = (t: number) => {
      const now = timeLeftNow(feed(), Date.now());
      looks.push({
        t,
        bar: feed().fraction ?? 0,
        eta: feed().etaSec,
        said: now.kind === "left" ? now.seconds : now.kind,
      });
    };
    if (joined) look(RELOAD);
    for (const tick of fiveTicks()) {
      if (joined && tick.t <= RELOAD) continue;
      vi.setSystemTime(START + tick.t * 1000);
      for (const chunk of tick.chunks) read(chunk);
      if (tick.t >= RELOAD && !(joined && tick.t === RELOAD)) look(tick.t);
    }
    return looks;
  }

  it("counts in full every segment the app process says is done, far above a slow first one, and reads on as the page that watched it: nothing it made before is counted later as new, and the time left is the time the export has left", async () => {
    const kept = fiveKeptAt(RELOAD);
    expect(kept, "the second segment is gone from the kept output").not.toContain(mark(2));
    expect(kept, "the third one's end is still in it").toContain(mark(3));
    const watched = await play(null);
    const joined = await play({ done: [0, 2, 3, 4, 5] });
    // At the reload: the sound and four segments done, the first one at 375 of its 900 pictures, as the page that watched it all says.
    expect(joined[0].bar).toBeCloseTo((0.9 * (4 * 900 + 375)) / FIVE_PICTURES, 12);
    expect(watched[0].t).toBe(RELOAD);
    expect(joined[0].bar).toBeCloseTo(watched[0].bar, 12);
    // From there on, the same bar and the same raw pace at every look: nothing is counted twice, and nothing late.
    expect(joined.map((l) => l.t)).toEqual(watched.map((l) => l.t));
    joined.forEach((l, i) => {
      expect(l.bar, `${l.t} s`).toBeCloseTo(watched[i].bar, 12);
      expect(l.eta ?? -1, `${l.t} s`).toBeCloseTo(watched[i].eta ?? -1, 6);
    });
    // The page that took over says a figure once it has read 5 s of pictures, and from there to the last tenth it is the time the export has
    // left: the slow segment's pictures still to make at 3 a second, and the join.
    expect(joined.find((l) => typeof l.said === "number")?.t).toBe(RELOAD + 5);
    const figures = joined.filter((l) => typeof l.said === "number" && l.bar < FINISHING_FROM);
    expect(figures.length).toBeGreaterThan(300);
    for (const l of figures) {
      const truly = FIVE_END - l.t;
      expect(
        Math.abs((l.said as number) - truly),
        `${l.t} s: said ${l.said} s, ${truly} s left`,
      ).toBeLessThanOrEqual(Math.max(60, 0.15 * truly));
    }
    expect(joined.some((l) => l.said === "longer")).toBe(false);
  });

  it.each([
    ["a text", "0,2,3,4,5"],
    ["a step twice", [0, 2, 2, 3, 4, 5]],
    ["not in order", [0, 3, 2, 4, 5]],
    ["a step that is not a whole number", [0, 2.5, 3, 4, 5]],
    ["a step below 0", [-1, 2, 3, 4, 5]],
    ["a step as text", [0, "2", 3, 4, 5]],
    ["an object", { 0: 0, 1: 2 }],
  ])(
    "does not read the app process's list of done steps when it is %s: it counts what it would without it",
    async (_what, done) => {
      const joined = await play({ done });
      // The sound (below the first step not yet done) and what the kept output shows: the third to the fifth segments' ends and the first one's
      // newest report; the second segment's end is no longer in it.
      expect(joined[0].bar).toBeCloseTo((0.9 * (3 * 900 + 375)) / FIVE_PICTURES, 12);
    },
  );
});

describe("the time left of a long export made in segments", () => {
  it("is read from the segments' pace: nothing while the sound is made, a figure 5 s into the pictures, and the figure the pace leaves", () => {
    const feed = following();
    const read = exportProgressReporter(SEGMENTED);
    // One report a second: the sound for 4 s, the segments one after the other at 10 pictures a second (246 s), and the join for 20 s, the share
    // of the segments' time it took in the 10-minute replays one segment at a time (art-daddy/backlog#474, 10 Dec 2026: 49 s against 614 s of
    // segments from the first picture).
    const JOIN_SECONDS = 20;
    const seconds: Array<{
      t: number;
      made: number;
      left: number | null;
      kind: string;
      card: string;
      bar: number;
    }> = [];
    let t = 0;
    const say = (text: string, made: number) => {
      t += 1;
      vi.setSystemTime(START + t * 1000);
      read(text);
      const said = timeLeftNow(feed(), Date.now());
      seconds.push({
        t,
        made,
        left: said.kind === "left" ? said.seconds : null,
        kind: said.kind,
        card: describeLiveStatus(feed(), Date.now()),
        bar: feed().fraction ?? 0,
      });
    };
    vi.setSystemTime(START);
    read(mark(0));
    for (let s = 1; s <= 4; s++) say(block(0, Math.min(82, s * 20.5) * 1000, 20.5, s === 4), 0);
    let made = 0;
    for (const step of [1, 2]) {
      read(mark(step));
      for (let frame = 10; frame <= 1230; frame += 10)
        say(block(frame, (frame / FPS) * 1000, 1 / 3, frame === 1230), made + frame);
      made += 1230;
    }
    read(mark(3));
    for (let s = 1; s <= JOIN_SECONDS; s++) {
      const frame = Math.round((PICTURES * s) / JOIN_SECONDS);
      const outMs = (82_000 * s) / JOIN_SECONDS;
      say(block(frame, outMs, 82 / JOIN_SECONDS, s === JOIN_SECONDS), PICTURES);
    }

    // While the sound is made: no figure. The sound's pace (20 times real time) says nothing of the pictures still to make.
    expect(seconds.filter((s) => s.made === 0).every((s) => s.left === null)).toBe(true);
    // The first picture comes at 5 s; five seconds of pictures later there is a figure, and from there one every second until the last tenth.
    const firstPicture = seconds.find((s) => s.made > 0)!.t;
    const figures = seconds.filter((s) => s.left !== null);
    expect(figures[0]?.t, "the first figure").toBe(firstPicture + 5);
    const pictured = seconds.filter((s) => s.t >= firstPicture + 5 && s.bar < FINISHING_FROM);
    expect(pictured.length).toBeGreaterThan(150);
    expect(pictured.every((s) => s.left !== null)).toBe(true);
    // Each figure is the time this run really had left: the pictures still to make at 10 a second, and the join's 19 s.
    for (const s of pictured) {
      const truly = (PICTURES - s.made) / 10 + JOIN_SECONDS;
      expect(
        Math.abs(s.left! - truly),
        `${s.t} s: said ${s.left} s, ${truly} s left`,
      ).toBeLessThanOrEqual(Math.max(60, 0.15 * truly));
    }
    // The last tenth, the join included, is "Finishing".
    expect(
      seconds.filter((s) => s.bar >= FINISHING_FROM).every((s) => s.kind === "finishing"),
    ).toBe(true);
    for (const s of seconds) expect(s.card).not.toMatch(/part \d|Encoding/);
  });

  it("is the time the export really has left when its segments run two at a time at the pace measured on the lab PC, the join's included", () => {
    // The 10-minute replays through the app process with two segments at a time (art-daddy/backlog#474, 10 Dec 2026, the lab PC's AMD chip):
    // the join took 0.121 and 0.098 of the time the segments took. Here: the sound alone for 4 s, the two segments side by side at 5 pictures a
    // second each (246 s), and a join of 27 s, a ninth of the segments' time.
    const JOIN_SECONDS = 27;
    const feed = following();
    const read = exportProgressReporter(SEGMENTED);
    const reports: Array<{ t: number; made: number; eta: number | null }> = [];
    let t = 0;
    const report = (made: number, ...chunks: string[]) => {
      t += 1;
      vi.setSystemTime(START + t * 1000);
      for (const chunk of chunks) read(chunk);
      reports.push({ t, made, eta: feed().etaSec });
    };
    vi.setSystemTime(START);
    read(mark(0));
    for (let s = 1; s <= 4; s++) report(0, mark(0) + block(0, s * 20_500, 20.5, s === 4));
    read(mark(1));
    read(mark(2));
    for (let frame = 5; frame <= 1230; frame += 5) {
      const each = block(frame, (frame / FPS) * 1000, 5 / FPS, frame === 1230);
      report(2 * frame, mark(1) + each, mark(2) + each);
    }
    const end = t + JOIN_SECONDS;
    read(mark(3));
    for (let s = 1; s <= JOIN_SECONDS; s++) {
      const frame = Math.round((PICTURES * s) / JOIN_SECONDS);
      const outMs = (82_000 * s) / JOIN_SECONDS;
      report(PICTURES, mark(3) + block(frame, outMs, 82 / JOIN_SECONDS, s === JOIN_SECONDS));
    }

    // What the slow banner and the assistant's projected total read: the render's own time left, unrounded. From the segments' first pictures to
    // their last, and through the join, it is the time the export really has left, within 3 % or 5 s, about the spread of the replays' joins.
    const drawn = reports.filter((r) => r.made > 0 && r.made < PICTURES);
    expect(drawn).toHaveLength(245);
    const joining = reports.filter((r) => r.t > end - JOIN_SECONDS && r.t < end);
    for (const r of [...drawn, ...joining]) {
      const truly = end - r.t;
      expect(r.eta, `${r.t} s`).not.toBeNull();
      expect(
        Math.abs(r.eta! - truly),
        `${r.t} s: ${r.eta} s said, ${truly} s left`,
      ).toBeLessThanOrEqual(Math.max(5, 0.03 * truly));
    }
  });
});

describe("the bar of any segmented export, whatever its steps and however they run", () => {
  it("never goes back, stands at nothing before the first picture, moves with the pictures alone, leaves only the last tenth for the join and ends full", () => {
    const plans = fc
      .record({
        sound: fc.boolean(),
        segments: fc.array(fc.integer({ min: 1, max: 2400 }), { minLength: 1, maxLength: 6 }),
        // The end card's frames: drawn by the last segment, counted by the join's length and, in some builds, by the last segment's too.
        card: fc.constantFrom(0, 30, 60, 90),
        cardInSegment: fc.boolean(),
        sideBySide: fc.boolean(),
        stride: fc.integer({ min: 1, max: 400 }),
        seed: fc.integer({ min: 0, max: 1_000_000 }),
      })
      .map((p) => {
        const frames = p.segments;
        const window = frames.reduce((total, f) => total + f, 0);
        const steps = [
          ...(p.sound ? [{ duration: window / FPS, role: "audio" }] : []),
          ...frames.map((f, i) => ({
            duration: (f + (p.cardInSegment && i === frames.length - 1 ? p.card : 0)) / FPS,
            role: "segment",
          })),
          { duration: (window + p.card) / FPS, role: "join" },
        ];
        return { ...p, frames, window, steps };
      });
    fc.assert(
      fc.property(plans, (p) => {
        const feed = following();
        const plan = {
          duration: (p.window + p.card) / FPS,
          output: { fps: FPS },
          stepDurations: p.steps.map((s) => s.duration),
          stepRoles: p.steps.map((s) => s.role),
        };
        const read = exportProgressReporter(plan);
        const first = p.sound ? 1 : 0;
        const totals = p.frames.map((f, i) => f + (i === p.frames.length - 1 ? p.card : 0));
        const all = totals.reduce((total, f) => total + f, 0);
        const made = totals.map(() => 0);
        const looks: Array<{ pictures: number; bar: number }> = [];
        const look = () =>
          looks.push({ pictures: made.reduce((a, b) => a + b, 0), bar: feed().fraction ?? 0 });
        let rng = p.seed;
        const next = () => (rng = (rng * 1103515245 + 12345) % 2147483648) / 2147483648;
        if (p.sound) {
          read(mark(0) + block(0, p.window * 500, 30));
          look();
          read(mark(0) + block(0, (p.window / FPS) * 1000, 30, true));
          look();
        }
        // Each segment's pictures in blocks of up to `stride`, in its order or (side by side) two at a time in turns.
        const pending = totals.map((_, i) => first + i);
        const running: number[] = [];
        while (pending.length || running.length) {
          while (running.length < (p.sideBySide ? 2 : 1) && pending.length) {
            const step = pending.shift()!;
            running.push(step);
            read(mark(step));
          }
          const pick = running[Math.floor(next() * running.length)];
          const i = pick - first;
          made[i] = Math.min(totals[i], made[i] + 1 + Math.floor(next() * p.stride));
          const done = made[i] === totals[i];
          read((p.sideBySide ? mark(pick) : "") + block(made[i], (made[i] / FPS) * 1000, 2, done));
          look();
          if (done) running.splice(running.indexOf(pick), 1);
        }
        const joinStep = first + totals.length;
        read(mark(joinStep));
        look();
        read(mark(joinStep) + block(all, ((p.window + p.card) / FPS) * 1000, 20, true));
        look();
        looks.forEach((now, i) => {
          if (i > 0) expect(now.bar).toBeGreaterThanOrEqual(looks[i - 1].bar);
          expect(now.bar).toBeGreaterThanOrEqual(0);
          expect(now.bar).toBeLessThanOrEqual(1);
        });
        const atLast = looks.find((l) => l.pictures === all)!;
        expect(atLast.bar).toBeGreaterThanOrEqual(FINISHING_FROM);
        expect(atLast.bar).toBeLessThan(1);
        for (const l of looks) {
          if (l.pictures === 0) expect(l.bar).toBe(0);
          else if (l.pictures < all) expect(l.bar).toBeCloseTo((l.pictures / all) * atLast.bar, 9);
        }
        expect(looks.at(-1)!.bar).toBe(1);
      }),
      // The same 120 plans every run (a fixed seed), so what the property costs is the same whatever else the PC is doing, and a failure
      // replays. It is CPU work only (about 6 s alone, 43 s on a PC with every core taken at a pre-push run): the limit is sized for the
      // second, and it names a hang, not a speed.
      { numRuns: 120, seed: 20261218 },
    );
  }, 180_000);
});

describe("a render that is not made in segments", () => {
  it("is read as it always was: the streamed engine's parts and its final, and a render in one process", () => {
    const feed = following();
    const published: Array<[number | null, number | null, number | null, number | null]> = [];
    const keep = () => {
      const f = feed();
      published.push([
        f.fraction,
        f.step,
        f.steps,
        f.etaSec === null ? null : Math.round(f.etaSec * 1000) / 1000,
      ]);
    };
    const streamed = exportProgressReporter({
      duration: 82,
      output: { fps: FPS },
      stepDurations: [41, 41, 82],
    });
    for (const step of [0, 1]) {
      streamed(mark(step));
      for (const frame of [0, 600, 1230]) {
        streamed(block(frame, (frame / FPS) * 1000, 3, frame === 1230));
        keep();
      }
    }
    streamed(mark(2));
    for (const s of [0, 41, 82]) {
      streamed(block(s * FPS, s * 1000, 2, s === 82));
      keep();
    }
    const one = following("one");
    const single = exportProgressReporter({ duration: 82, output: { fps: FPS } });
    for (const s of [1, 41, 82]) {
      single(block(s * FPS, s * 1000, 2, s === 82));
      const f = one();
      published.push([
        f.fraction,
        f.step,
        f.steps,
        f.etaSec === null ? null : Math.round(f.etaSec * 1000) / 1000,
      ]);
    }
    // Captured from staging (c9f79d60) by this same feed, before the segments existed.
    expect(published).toEqual(TODAY);
  });
});

/** What the reporter published for the feed above on staging (c9f79d60): [the bar, the step, the steps, the raw time left in s]. */
const TODAY: Array<[number | null, number | null, number | null, number | null]> = [
  [0, 0, 3, 54.667],
  [0.12195121951219512, 0, 3, 48],
  [0.25, 0, 3, 41],
  [0.25, 1, 3, 41],
  [0.3719512195121951, 1, 3, 34.333],
  [0.5, 1, 3, 27.333],
  [0.5, 2, 3, 41],
  [0.75, 2, 3, 20.5],
  [1, 2, 3, 0],
  [0.012195121951219513, null, null, 40.5],
  [0.5, null, null, 20.5],
  [1, null, null, 0],
];

describe("the no-progress question about a long export made in segments", () => {
  /** What the export's own record says of a long export drawn in segments (render.ts `prepareRenderSubmission`): its steps may run side by side. */
  const SEGMENTED_RUN = { plan: { rung: 0, lean: { ran: [], kept: [], segmented: true } } };
  /** Prints `text` as the app process would, every five seconds for `seconds`, with the export's processors idle (one counter for the run) or
   *  busy. */
  function printer(run: Awaited<ReturnType<typeof startRun>>, activity: "idle" | "busy" = "idle") {
    let cpu = 0;
    return async (seconds: number, text: () => string) => {
      for (let s = 0; s < seconds; s += 5) {
        run.jobs.stdout(run.id, text());
        cpu += activity === "busy" ? 7_500 : 5;
        run.jobs.stdout(run.id, formatActivityMark({ cpuMs: cpu, readBytes: 0 }));
        await vi.advanceTimersByTimeAsync(5000);
      }
    };
  }
  const asking = (id: string): boolean => liveFeedOf(useExportJob.getState(), id)?.asking === true;

  it("asks about two segments side by side that keep printing the same blocks: their turns are not progress", async () => {
    const run = await startRun({ meta: SEGMENTED_RUN });
    const every5 = printer(run);
    // The sound is made, and the two segments start side by side.
    run.jobs.stdout(run.id, mark(0) + block(0, 82_000, 40, true) + mark(1) + mark(2));
    // They make pictures for 40 s ...
    let frame = 0;
    await every5(40, () => {
      frame += 50;
      return (
        mark(1) +
        block(frame, (frame / FPS) * 1000, 2) +
        mark(2) +
        block(frame / 2, (frame / 2 / FPS) * 1000, 2)
      );
    });
    // ... and then stand still, both repeating their last block in turns, the processors idle.
    const stuck =
      mark(1) +
      block(frame, (frame / FPS) * 1000, 0) +
      mark(2) +
      block(frame / 2, (frame / 2 / FPS) * 1000, 0);
    await every5(STALL_STOP_SECONDS - 10, () => stuck);
    expect(asking(run.id)).toBe(false);
    await every5(20, () => stuck);
    expect(asking(run.id)).toBe(true);
    expect(cancelExport(run.id, "person_card")).toBe(true);
    await run.end("finish");
    expect(listExportRecords().find((r) => r.job_id === run.id)?.state).toBe("cancelled");
  });

  it("takes a segment that starts as life: a quiet that a new step ends is not asked about, and the new step's own quiet is", async () => {
    const run = await startRun();
    const every5 = printer(run);
    run.jobs.stdout(run.id, mark(0));
    let frame = 0;
    await every5(40, () => {
      frame += 50;
      return block(frame, (frame / FPS) * 1000, 2);
    });
    // The first segment ends; the next one takes long to start (its sources are read and checked), the processors idle.
    run.jobs.stdout(run.id, block(frame, (frame / FPS) * 1000, 2, true));
    await every5(STALL_STOP_SECONDS - 30, () => "");
    expect(asking(run.id)).toBe(false);
    run.jobs.stdout(run.id, mark(1));
    await every5(STALL_STOP_SECONDS - 10, () => "");
    expect(asking(run.id)).toBe(false);
    await every5(20, () => "");
    expect(asking(run.id)).toBe(true);
    expect(cancelExport(run.id, "person_card")).toBe(true);
    await run.end("finish");
  });

  // Each step's silence is its own (art-daddy/artdaddy#171, review round 2, S4): one that stands still beside a sibling that keeps making pictures,
  // and beside the next one that takes the sibling's place, is asked about at its own limit; the question goes when it moves, not when they do.
  it("asks about a segment that stands still beside segments that keep making pictures, at its own 15 minutes, and the question stays until that segment moves", async () => {
    const run = await startRun({ meta: SEGMENTED_RUN });
    const every5 = printer(run, "busy");
    run.jobs.stdout(run.id, mark(0) + block(0, 82_000, 40, true) + mark(1) + mark(2));
    let first = 0;
    let other = 0;
    const at = (frame: number) => (frame / FPS) * 1000;
    // Both make pictures for 40 s.
    await every5(40, () => {
      first += 50;
      other += 50;
      return mark(1) + block(first, at(first), 2) + mark(2) + block(other, at(other), 2);
    });
    // The first stands still, printing its last block again and again, the processors busy; the second goes on to its end, and the third takes
    // its place and goes on.
    const still = () => mark(1) + block(first, at(first), 0);
    let step = 2;
    const going = () => {
      other += 5;
      if (step === 2 && other >= 1230) {
        step = 3;
        other = 0;
        return still() + mark(2) + block(1230, 41_000, 2, true) + mark(3);
      }
      return still() + mark(step) + block(other, at(other), 2);
    };
    await every5(BUSY_RUN_CEILING_SECONDS - 10, going);
    expect(step, "the second segment ended and the third took its place").toBe(3);
    expect(asking(run.id), "not before its own 15 minutes").toBe(false);
    await every5(20, going);
    expect(asking(run.id), "at its own 15 minutes").toBe(true);
    // The others making pictures do not answer it, not even the moment one of them moves, and neither does the app process's beat while more
    // than one runs (it cannot say whose it is) ...
    run.jobs.stdout(run.id, going());
    expect(asking(run.id), "a sibling's picture is no answer").toBe(true);
    run.jobs.stdout(run.id, "artdaddy_verify=1\n");
    expect(asking(run.id), "nor a beat while two run").toBe(true);
    await every5(30, going);
    expect(asking(run.id)).toBe(true);
    // ... the silent one making a picture does.
    first += 1;
    run.jobs.stdout(run.id, mark(1) + block(first, at(first), 1));
    expect(asking(run.id)).toBe(false);
    expect(cancelExport(run.id, "person_card")).toBe(true);
    await run.end("finish");
  });

  it("gives a segment that starts beside one that has made pictures its own 30 minutes for its first picture, not that one's 15", async () => {
    const run = await startRun({ meta: SEGMENTED_RUN });
    const every5 = printer(run, "busy");
    run.jobs.stdout(run.id, mark(0) + block(0, 82_000, 40, true) + mark(1));
    let first = 0;
    const at = (frame: number) => (frame / FPS) * 1000;
    await every5(40, () => {
      first += 20;
      return mark(1) + block(first, at(first), 2);
    });
    // The second starts beside it and makes no picture yet (its blocks say none, its output time standing), the processors busy; the first goes on.
    run.jobs.stdout(run.id, mark(2));
    const beside = () => {
      first += 1;
      return mark(1) + block(first, at(first), 1) + mark(2) + block(0, 0, 0);
    };
    await every5(BUSY_RUN_CEILING_SECONDS + 60, beside);
    expect(asking(run.id), "not at the 15 minutes of a step that has made pictures").toBe(false);
    await every5(BUSY_START_CEILING_SECONDS - BUSY_RUN_CEILING_SECONDS - 60 - 10, beside);
    expect(asking(run.id), "not before its own 30 minutes").toBe(false);
    await every5(20, beside);
    expect(asking(run.id), "at its own 30 minutes").toBe(true);
    expect(cancelExport(run.id, "person_card")).toBe(true);
    await run.end("finish");
  });
});
