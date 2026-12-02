// The recorded real runs, played through the app's own path: the progress reader and reporter (render.ts), the store (store/exportJob.ts), the words
// (exportWords.ts) and the assistant's export list (exportQueue.ts). The pure rule has its own proof (exportTimeLeft.test.ts, exportTimeLeft.replay.test.ts);
// this file asks a different question: does what a person READS, and what the assistant is TOLD, equal what the rule says for the same feed?
//
// Two artifacts are compared at every report of every run: (1) the answer of the pure rule replayed over the recorded samples on its own, and (2) the answer the
// store holds, the card's line, the dialog's right side and `time_left_s` after the same samples went through the reader, the reporter and the store on a fake
// clock. The words are written out here from the grid (an oracle), not taken from the words function under test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { liveFeedOf, useExportJob } from "../store/exportJob";
import { START, startRun, useKit } from "../test/exportRunKit";
import { REPLAY_RUNS, type ReplayRun } from "./__fixtures__/timeLeftRuns";
import { replayRun, stalledFrom } from "./__fixtures__/replay";
import { __resetFacts3c } from "./exportFacts3c";
import { listExportOutcomes } from "./exportQueue";
import { cellOf, notePace, startPace, type TimeLeft } from "./exportTimeLeft";
import {
  describeDialogProgress,
  describeLiveStatus,
  describeStageLine,
  QUIET_SECONDS,
  shownTimeLeftSeconds,
} from "./exportWords";
import { exportProgressReporter } from "./render";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);

/** What a person should read for an answer of the rule, written out from the grid: "under a minute", whole minutes, then hours and minutes. */
function wordsOf(value: TimeLeft): string {
  if (value.kind === "finishing") return "Finishing";
  if (value.kind === "longer") return "taking longer than expected";
  if (value.kind === "estimating") return "Estimating time";
  if (value.kind !== "left") return "";
  const s = value.seconds;
  if (s < 45) return "under a minute left";
  if (s < 3600) return `about ${s / 60} min left`;
  const rest = (s % 3600) / 60;
  return rest
    ? `about ${Math.floor(s / 3600)} h ${rest} min left`
    : `about ${Math.floor(s / 3600)} h left`;
}

/** One block of ffmpeg's `-progress` output as the lab recorded it: no picture yet is N/A, the last one says end. */
function chunkOf(run: ReplayRun, i: number): string {
  const [, outMs] = run.samples[i];
  const last = i === run.samples.length - 1;
  const frame = Math.max(0, Math.round((outMs / 1000) * 30));
  const position = outMs > 0 ? `${Math.round(outMs * 1000)}` : "N/A";
  return `frame=${frame}\nfps=30\nout_time_us=${position}\nspeed=${outMs > 0 ? "1.0x" : "N/A"}\nprogress=${last ? "end" : "continue"}\n`;
}

interface Seen {
  readonly at: number;
  readonly pure: TimeLeft;
  readonly stored: TimeLeft;
  readonly card: string;
  readonly dialog: string;
  readonly jobDialog: string;
  readonly seconds: number | null;
  /** The render has not moved for the quiet rule's 60 s, counted from the samples alone. */
  readonly quiet: boolean;
}

/** Plays a run through the reporter and the store on a fake clock, and reads every surface after each report. */
function play(run: ReplayRun, id: string): Seen[] {
  const pure = replayRun(run);
  const store = useExportJob;
  store.getState().reset();
  store.setState({ live: null, finishing: {} });
  vi.setSystemTime(START + run.samples[0][0]);
  store.getState().begin(null);
  store.getState().attach(id);
  store.getState().beginLive(id);
  store.getState().setLiveStage(id, "rendering");
  const read = exportProgressReporter({ duration: run.videoSeconds });
  const seen: Seen[] = [];
  let lastMove = run.samples[0][0];
  let best = -1;
  for (let i = 0; i < run.samples.length; i++) {
    const [at, outMs] = run.samples[i];
    vi.setSystemTime(START + at);
    read(chunkOf(run, i));
    if (outMs > best) {
      best = outMs;
      lastMove = at;
    }
    const state = store.getState();
    const live = liveFeedOf(state, id)!;
    const now = Date.now();
    const view = {
      place: null,
      phase: "rendering" as const,
      fraction: state.fraction,
      timeLeft: state.timeLeft,
      speed: state.speed,
    };
    seen.push({
      at,
      pure: pure[i].value,
      stored: live.timeLeft ?? { kind: "none" },
      card: describeLiveStatus(live, now),
      dialog: describeDialogProgress({ ...view, own: live }, now).timeLeft,
      jobDialog: describeDialogProgress({ ...view, own: null }, now).timeLeft,
      seconds: shownTimeLeftSeconds(live, now),
      quiet: (at - lastMove) / 1000 >= QUIET_SECONDS,
    });
  }
  return seen;
}

/** Every disagreement between what the surfaces said and what the pure rule said for the same report. */
function disagreements(run: ReplayRun, seen: Seen[]): string[] {
  const out: string[] = [];
  seen.forEach((s, i) => {
    const expected = s.quiet ? "" : wordsOf(s.pure);
    const where = `${run.id} report ${i} (${(s.at / 1000).toFixed(1)} s)`;
    if (JSON.stringify(s.stored) !== JSON.stringify(s.pure))
      out.push(
        `${where}: the store holds ${JSON.stringify(s.stored)}, the rule said ${JSON.stringify(s.pure)}`,
      );
    const cardOk = expected
      ? s.card.endsWith(` · ${expected}`)
      : !/ left$|Finishing$|taking longer than expected$/.test(s.card);
    if (!cardOk)
      out.push(`${where}: the card says "${s.card}", expected the time part "${expected}"`);
    if (s.dialog !== expected)
      out.push(`${where}: the dialog says "${s.dialog}", expected "${expected}"`);
    if (s.jobDialog !== wordsOf(s.pure))
      out.push(
        `${where}: the dialog's own job says "${s.jobDialog}", expected "${wordsOf(s.pure)}"`,
      );
    const figure = !s.quiet && s.pure.kind === "left" ? s.pure.seconds : null;
    if (s.seconds !== figure)
      out.push(`${where}: the assistant would be told ${s.seconds}, expected ${figure}`);
  });
  return out;
}

beforeEach(() => {
  useExportJob.getState().reset();
});
afterEach(() => {
  useExportJob.getState().reset();
});

/** A spread of the recorded runs: every kind, route and PC profile once, and the slowest and the shortest run. */
const spread = (): ReplayRun[] => {
  const picked = new Map<string, ReplayRun>();
  for (const run of REPLAY_RUNS) {
    const key = `${run.kind}|${run.route}|${run.pc}`;
    if (!picked.has(key)) picked.set(key, run);
  }
  const slowest = [...REPLAY_RUNS].sort((a, b) => b.endMs - a.endMs)[0];
  const shortest = [...REPLAY_RUNS].sort((a, b) => a.endMs - b.endMs)[0];
  return [...new Set([...picked.values(), slowest, shortest])];
};

describe("recorded real runs through the reader, the reporter, the store, the card, the dialog and the assistant's list", () => {
  it("says at every report of every recorded run what the pure rule says for the same feed (the store, the card, the dialog's panel, the dialog's own job, time_left_s)", () => {
    expect(REPLAY_RUNS.length).toBeGreaterThanOrEqual(80);
    let reports = 0;
    let figures = 0;
    for (const run of REPLAY_RUNS) {
      const seen = play(run, `e2e-${run.id}`);
      reports += seen.length;
      figures += seen.filter((s) => s.pure.kind === "left").length;
      expect(disagreements(run, seen)).toEqual([]);
    }
    // the check had something to check: a rule that said nothing would agree with everything
    expect(reports).toBeGreaterThan(15_000);
    expect(figures).toBeGreaterThan(1_000);
  });

  it("says no time on the card before 5 s of pictures and 'Finishing' only from 90 %, on the real feeds, counted from the samples and not from the rule", () => {
    for (const run of spread()) {
      const seen = play(run, `early-${run.id}`);
      const picture = run.samples.find((sample) => sample[1] > 0);
      let finishing = false;
      let timeSaid = 0;
      let highest = 0;
      seen.forEach((s, i) => {
        const fraction = Math.max(0, run.samples[i][1]) / (run.videoSeconds * 1000);
        // a real feed can print a block with no position near its end (N/A, read as 0): what was made stays made
        highest = Math.max(highest, fraction);
        const pictured = picture && s.at >= picture[0] ? (s.at - picture[0]) / 1000 : -1;
        const time = / left$/.test(s.card);
        if (time) timeSaid++;
        if (time && pictured < 5)
          throw new Error(
            `${run.id}: a time on the card ${pictured.toFixed(1)} s after the first picture (${(highest * 100).toFixed(0)} % made)`,
          );
        if (/Finishing$/.test(s.card)) {
          finishing = true;
          if (highest < 0.9)
            throw new Error(`${run.id}: Finishing at ${(highest * 100).toFixed(1)} %`);
        }
        if (finishing && time) throw new Error(`${run.id}: a time on the card after Finishing`);
      });
      if (run.endMs > 40_000) expect(timeSaid, run.id).toBeGreaterThan(0);
    }
  });

  it("a render that stands still for 70 s says no time on the card, the dialog or the assistant's list while it stands, and says one again when it moves", () => {
    let hidden = 0;
    let returned = 0;
    for (const run of REPLAY_RUNS.filter((r) => r.endMs > 90_000).slice(0, 25)) {
      const stalled = stalledFrom(run, 0.5, 70);
      const seen = play(stalled, `stall-${run.id}`);
      expect(disagreements(stalled, seen)).toEqual([]);
      seen.forEach((s, i) => {
        if (s.quiet && wordsOf(s.pure)) {
          hidden++;
          expect(s.seconds).toBeNull();
          expect(s.dialog).toBe("");
          expect(s.card).not.toMatch(/ left$|Finishing$|taking longer than expected$/);
        }
        if (i > 0 && seen[i - 1].quiet && !s.quiet && wordsOf(s.pure)) {
          returned++;
          expect(s.card.endsWith(` · ${wordsOf(s.pure)}`)).toBe(true);
        }
      });
    }
    // the stall really was longer than the quiet rule, and the words did come back
    expect(hidden).toBeGreaterThan(0);
    expect(returned).toBeGreaterThan(0);
  });

  it("an attempt restarted after 95 % does not say 'Finishing' (nor a held 'taking longer') in its first seconds: each attempt has its own memory", () => {
    const run = REPLAY_RUNS.find((r) => r.endMs > 120_000)!;
    const first = play(run, "attempt-1");
    expect(first.some((s) => /Finishing$/.test(s.card))).toBe(true);
    // the app starts the export again as another attempt: a new live feed under a new job id, the clock where it was
    const origin = START + run.samples[run.samples.length - 1][0] + 5_000;
    vi.setSystemTime(origin);
    useExportJob.getState().beginLive("attempt-2");
    useExportJob.getState().setLiveStage("attempt-2", "rendering");
    const live = liveFeedOf(useExportJob.getState(), "attempt-2")!;
    expect(live.timeLeft).toEqual({ kind: "none" });
    expect(describeLiveStatus(live, Date.now())).not.toMatch(/Finishing| left$|taking longer/);
    const read = exportProgressReporter({ duration: run.videoSeconds });
    for (let i = 1; i <= 40; i++) {
      vi.setSystemTime(origin + i * 500);
      const outMs = i * 25;
      read(
        `frame=${Math.max(1, Math.round(outMs / 33))}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=0.05x\nprogress=continue\n`,
      );
    }
    const second = liveFeedOf(useExportJob.getState(), "attempt-2")!;
    // Its own memory: the rule, given nothing but this attempt's reports, says what the card and the store say. After 20 s of a slow render
    // (0.05 times real time) a pace can be read, so a figure is said, from this attempt's pace alone; nothing the first attempt ended on is.
    let own = startPace();
    for (let i = 1; i <= 40; i++)
      own = notePace(own, { at: origin + i * 500, fraction: (i * 25) / (run.videoSeconds * 1000) });
    expect(own.value.kind).toBe("left");
    expect(second.timeLeft).toEqual(own.value);
    expect(describeLiveStatus(second, Date.now())).not.toMatch(/Finishing|taking longer/);
    expect(describeLiveStatus(second, Date.now()).endsWith(` · ${wordsOf(own.value)}`)).toBe(true);
    expect(shownTimeLeftSeconds(second, Date.now())).toBe(
      own.value.kind === "left" ? own.value.seconds : null,
    );
  });

  it("says no time once the render is over (the file is being checked or saved), though the last answer was a figure, and says nothing of the time in the dialog either", () => {
    const run = REPLAY_RUNS.find((r) => r.endMs > 100_000 && r.route === "x264")!;
    const pure = replayRun(run);
    const upTo = pure.findIndex((r) => r.value.kind === "left" && r.fraction > 0.5);
    expect(upTo).toBeGreaterThan(0);
    const partial: ReplayRun = { ...run, samples: run.samples.slice(0, upTo + 1) };
    const seen = play(partial, "after-render");
    expect(seen[seen.length - 1].card).toMatch(/ left$/);
    for (const stage of ["checking", "saving"] as const) {
      useExportJob.getState().setLiveStage("after-render", stage);
      const live = liveFeedOf(useExportJob.getState(), "after-render")!;
      const now = Date.now();
      expect(describeLiveStatus(live, now)).not.toMatch(/ left$|Finishing$|taking longer/);
      expect(shownTimeLeftSeconds(live, now)).toBeNull();
      expect(
        describeDialogProgress(
          {
            own: live,
            place: null,
            phase: "rendering",
            fraction: 0.6,
            timeLeft: live.timeLeft!,
            speed: 1,
          },
          now,
        ).timeLeft,
      ).toBe("");
    }
  });

  it("a render made in parts (the streamed engine's feed through the real sequence reader) says no time in its parts, and ends in 'Finishing'", () => {
    // three producers of 30 s of video each, then the final encode of the whole 90 s: the share is made over 90 + 90 s of work
    const parts = [30, 30, 30];
    const total = 90;
    const reader = exportProgressReporter({ duration: total, stepDurations: [...parts, total] });
    useExportJob.getState().beginLive("streamed");
    useExportJob.getState().setLiveStage("streamed", "rendering");
    let t = 0;
    const said: string[] = [];
    const feed = (step: number, outSeconds: number): void => {
      t += 1000;
      vi.setSystemTime(START + t);
      reader(`artdaddy_step=${step}\n`);
      reader(
        `frame=${Math.round(outSeconds * 30)}\nfps=30\nout_time_us=${Math.round(outSeconds * 1e6)}\nspeed=1.0x\nprogress=continue\n`,
      );
      said.push(describeLiveStatus(liveFeedOf(useExportJob.getState(), "streamed")!, Date.now()));
    };
    for (let part = 0; part < parts.length; part++)
      for (let s = 1; s <= parts[part]; s++) feed(part, s);
    // 90 s of production went by at one second per second: a pace a per-part reading would turn into a figure
    expect(said.some((line) => / left$|Finishing$|taking longer/.test(line))).toBe(false);
    expect(said[said.length - 1]).toMatch(/Rendering part 3 of 3/);
    for (let s = 1; s <= total; s += 3) feed(parts.length, s);
    expect(said[said.length - 1]).toMatch(/Finishing$/);
  });
});

describe("the assistant's export list, on the real feeds", () => {
  it("reports time_left_s only where the card shows a figure, and the figure's own seconds", async () => {
    const run = REPLAY_RUNS.filter((r) => r.endMs > 100_000 && r.route === "x264")[0];
    const pure = replayRun(run);
    const started = await startRun();
    useExportJob.getState().setLiveStage(started.id, "rendering");
    vi.setSystemTime(START + run.samples[0][0]);
    const read = exportProgressReporter({ duration: run.videoSeconds });
    let told = 0;
    let silent = 0;
    let lastMove = run.samples[0][0];
    let best = -1;
    for (let i = 0; i < run.samples.length; i++) {
      const [at, outMs] = run.samples[i];
      vi.setSystemTime(START + at);
      read(chunkOf(run, i));
      if (outMs > best) {
        best = outMs;
        lastMove = at;
      }
      const row = listExportOutcomes().find((r) => r.job_id === started.id)!;
      const value = pure[i].value;
      const quiet = (at - lastMove) / 1000 >= QUIET_SECONDS;
      if (value.kind === "left" && !quiet) {
        expect(row.time_left_s).toBe(value.seconds);
        told++;
      } else {
        expect(Object.prototype.hasOwnProperty.call(row, "time_left_s")).toBe(false);
        silent++;
      }
    }
    expect(told).toBeGreaterThan(20);
    expect(silent).toBeGreaterThan(20);
    await started.end("finish");
  });
});

// QA's slow PC of 2 Dec (qa86-stall): an 8 s 1080x1920 section and its 2.033 s end card (301 pictures at 30 fps), the encoder pinned
// to 2 processors and run 100 ms of every second, then 25 ms of every 4 s from 79 % ("the slow end"). Each run is the page's frame count
// as it changed in QA's own looks (seconds after Save: frame). Before the first picture the output time ran ahead with the sound; in
// the slow end the pictures came in bursts a minute or more apart.
//  - "QA round 2" (run 2026-12-02T02-06-38, on 073c31b8): the bar went from 16 % to 2 % at the first picture, a time was claimed
//    before it, and "taking longer" was said for good.
//  - "QA R19" and "QA R23" (round 3, runs 2026-12-02T04-44-42 and T05-15-33, on 7bbf91eb): after a stall in the slow end the next
//    burst brought back "about 1 min left" with 216 s and 242 s left, the figure held down to 1.5 times the pace of the fast part.
interface QaRun {
  readonly name: string;
  /** The page's frame count, from when it changed: "seconds:frame" pairs. */
  readonly pictures: ReadonlyArray<readonly [number, number]>;
  /** When the slow end began (QA's switch), and when the export was done. */
  readonly slowFrom: number;
  readonly done: number;
}

const picturesOf = (text: string): ReadonlyArray<readonly [number, number]> =>
  text
    .trim()
    .split(/\s+/)
    .map((pair) => pair.split(":").map(Number) as [number, number]);

const QA_RUNS: readonly QaRun[] = [
  {
    name: "QA round 2",
    pictures:
      picturesOf(`27.2:6 33.2:14 38.3:22 44.4:25 49.3:30 54.3:32 60.4:35 65.3:38 71.2:41 77.3:43 83.3:47 89.5:51
      95.4:58 101.3:60 106.3:63 112.4:65 117.2:67 122.3:69 128.3:71 133.4:75 138.3:83 144.5:89 150.2:92 155.4:95 160.4:97
      166.2:99 172.3:102 177.5:106 182.4:113 188.3:119 193.4:123 199.4:125 206.4:129 211.4:133 215.5:134 220.3:137 225.5:145
      231.4:151 236.4:155 240.5:158 246.2:160 251.2:163 257.3:165 261.3:168 266.5:171 272.2:180 277.5:184 283.4:188 288.2:192
      293.2:195 298.2:198 303.4:202 308.4:206 313.4:210 319.4:217 323.3:226 329.4:232 335.4:235 340.3:242 429.9:252 501.1:268
      598.5:278 620.8:298 627:301`),
    slowFrom: 340.3,
    done: 627,
  },
  {
    name: "QA R19",
    pictures:
      picturesOf(`31.5:1 36.4:7 41.5:12 46.6:19 51.5:25 56.6:31 61.5:36 66.6:42 71.5:48 76.6:54 81.5:59 86.6:64
      91.5:69 96.6:75 101.5:81 106.6:87 111.5:92 116.6:98 121.5:104 126.6:109 131.5:115 136.6:120 142.6:126 146.6:133 152.5:138
      157.4:144 162.5:150 167.4:155 172.5:161 177.4:167 182.5:173 186.5:178 192.5:183 197.6:190 202.5:198 207.6:206 212.5:214
      217.6:222 222.5:231 227.6:240 296.8:258 381.7:275 473.3:288 495.8:298 508.3:301`),
    slowFrom: 227.6,
    done: 512.4,
  },
  {
    name: "QA R23",
    pictures:
      picturesOf(`48.4:3 54.2:10 60.2:15 65.3:22 70.4:29 75.2:39 80.3:48 86.2:56 91.3:64 96.3:73 102.3:81 106.2:89
      111.4:93 117.2:96 122.2:98 127.3:102 132.2:107 137.3:113 142.4:118 147.2:123 152.3:128 157.1:133 162.3:139 167.4:144
      172.2:150 177.3:154 182.4:159 187.2:165 192.3:171 197.4:176 203.1:181 208.3:186 213.2:191 218.3:194 224.1:199 229.4:204
      235.2:210 240.3:214 245.1:218 251:222 256.4:228 261.2:232 266.4:238 351.6:250 442.8:264 532.5:279 575.1:294 591.3:301`),
    slowFrom: 266.4,
    done: 593.4,
  },
];
const QA_PICTURES = 301;
const QA_FIRST_REPORT_S = 8;

/** The frame count at `t` seconds after Save, and how far ffmpeg's output time had got: before the first picture the sound ran ahead
 *  (QA's page read 3 %, 11 % and 16 % from it at 11, 16 and 22 s in round 2), after it the sound stays about 1.6 s ahead of the pictures. */
function qaAt(run: QaRun, t: number): { frame: number; outMs: number } {
  let frame = 0;
  for (const [at, f] of run.pictures) if (at <= t + 1e-9) frame = f;
  const end = (QA_PICTURES / 30) * 1000;
  const outMs =
    frame === 0
      ? Math.max(0, (t - QA_FIRST_REPORT_S) * 84)
      : Math.min(end, Math.round((frame / 30) * 1000 + 1600));
  return { frame, outMs };
}

const qaBlock = (run: QaRun, t: number, last: boolean): string => {
  const { frame, outMs } = qaAt(run, t);
  return `frame=${frame}\nfps=0.5\nout_time_us=${outMs * 1000}\ntotal_size=${48 + frame * 25_600}\nspeed=0.05x\nprogress=${last ? "end" : "continue"}\n`;
};

describe("QA's slow encoder of 2 Dec, through the reader, the reporter, the store, the card and the assistant's list", () => {
  interface Look {
    readonly at: number;
    readonly percent: number | null;
    readonly card: string;
    readonly left: number | null;
    readonly row: Record<string, unknown>;
  }

  /** Plays one of QA's runs: ffmpeg's blocks every half second (`every`), or only when its numbers change (`changes`), and a look every half second. */
  async function playQa(run: QaRun, cadence: "every" | "changes"): Promise<Look[]> {
    const started = await startRun();
    useExportJob.getState().setLiveStage(started.id, "rendering");
    const read = exportProgressReporter({ duration: QA_PICTURES / 30, output: { fps: 30 } });
    const looks: Look[] = [];
    let said = "";
    const last = Math.round(run.done * 2);
    for (let tick = QA_FIRST_REPORT_S * 2; tick <= last; tick++) {
      const t = tick / 2;
      vi.setSystemTime(START + t * 1000);
      const block = qaBlock(run, t, tick === last);
      const numbers = block.replace(/progress=.*\n$/, "");
      if (cadence === "every" || numbers !== said) read(block);
      said = numbers;
      if (tick === last) break;
      const now = Date.now();
      const live = liveFeedOf(useExportJob.getState(), started.id)!;
      const line = describeStageLine(live, now);
      const percent = /(\d+)%/.exec(line);
      const row = listExportOutcomes().find((r) => r.job_id === started.id)! as Record<
        string,
        unknown
      >;
      looks.push({
        at: t,
        percent: percent ? Number(percent[1]) : null,
        card: describeLiveStatus(live, now),
        left: shownTimeLeftSeconds(live, now),
        row,
      });
    }
    await started.end("finish");
    return looks;
  }

  it.each(
    QA_RUNS.flatMap((run) =>
      (["every", "changes"] as const).map((cadence) => [run.name, cadence, run] as const),
    ),
  )(
    "%s, ffmpeg reporting %s: the bar never goes back, no time before the first picture, no 'taking longer' before the slow end, 'Estimating time' in it, and no figure under half of what is left from 20 s into it",
    async (_name, cadence, run) => {
      const looks = await playQa(run, cadence);
      const firstPicture = run.pictures[0][0];
      // The bar only goes up (QA's lane rule: 16 % fell to 2 % at the first picture on 073c31b8).
      const drops = looks
        .slice(1)
        .filter(
          (l, i) =>
            l.percent !== null && looks[i].percent !== null && l.percent < looks[i].percent!,
        )
        .map((l) => `${l.at} s: ${l.percent} %`);
      expect(drops).toEqual([]);
      // Before the first picture nothing is claimed: no share and no time ("Estimating time" is not a claim).
      const before = looks.filter((l) => l.at < firstPicture);
      expect(before.length).toBeGreaterThan(30);
      for (const l of before) {
        expect(l.percent, `${l.at} s`).toBe(0);
        expect(l.card, `${l.at} s`).not.toMatch(/ left$|taking longer|Finishing/);
        expect(l.row).not.toHaveProperty("time_left_s");
      }
      expect(before.some((l) => l.card.endsWith(" · Estimating time"))).toBe(true);
      // No "taking longer" from the time before the pictures: the steady first phase never says it.
      expect(
        looks.filter((l) => l.at < run.slowFrom && /taking longer/.test(l.card)).map((l) => l.at),
      ).toEqual([]);
      // The slow end: "Estimating time" is said in it (QA's check), and once it has lasted the rule's 20 s no figure is under half of what
      // was left (QA's R19 and R23: "about 1 min left" with 216 s and 242 s left, after a stall).
      const slow = looks.filter((l) => l.at >= run.slowFrom);
      expect(slow.some((l) => l.card.endsWith(" · Estimating time"))).toBe(true);
      const low = slow
        .filter((l) => l.at >= run.slowFrom + 20 && l.left !== null)
        .filter((l) => cellOf(l.left!).hi < (run.done - l.at) / 2)
        .map((l) => `${l.at} s: said ${l.left} s, ${Math.round(run.done - l.at)} s were left`);
      expect(low).toEqual([]);
      // The figures said never rise more than twice within a minute, and the assistant is told what the card shows, look by look.
      const figures = looks.filter((l) => l.left !== null);
      expect(figures.length).toBeGreaterThan(50);
      for (const b of figures)
        for (const a of figures)
          if (a.at < b.at && b.at - a.at <= 60)
            expect(
              b.left! / a.left!,
              `${a.left} s at ${a.at} s, then ${b.left} s at ${b.at} s`,
            ).toBeLessThanOrEqual(2);
      for (const l of looks) {
        if (l.left !== null) {
          expect(l.row.time_left_s, `${l.at} s`).toBe(l.left);
          expect(l.card.endsWith(" left"), `${l.at} s: ${l.card}`).toBe(true);
        } else expect(l.row, `${l.at} s`).not.toHaveProperty("time_left_s");
        expect(l.row.time_left === "estimating", `${l.at} s: ${l.card}`).toBe(
          l.card.endsWith(" · Estimating time"),
        );
      }
    },
  );
});
