// What the background hears of a long file, and when (art-daddy/backlog#222), through the real queue and the real
// transcription path. The engine is a stand-in that hears files the test wrote out (src/test/spokenRig.ts), so what is
// checked is the audio it is handed, turn by turn, and the words the files have afterwards.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reportAppError, sourceDurationSeconds } = vi.hoisted(() => ({
  reportAppError: vi.fn(),
  sourceDurationSeconds: vi.fn(async (..._a: unknown[]) => 0),
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError,
  reportTranscription: vi.fn(),
}));
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async (r: string) => `C:/app/${r}` }));
vi.mock("../preview/mediaProxy", () => ({ processImportedMedia: vi.fn(async () => false) }));
vi.mock("../preview/resolve", () => ({ clearSourceUrlCache: vi.fn() }));
vi.mock("../tools/loudness", () => ({ measureLoudness: vi.fn(async () => ({})) }));
vi.mock("../timeline/placement", async (orig) => ({
  ...(await orig<object>()),
  sourceHasAudio: vi.fn(async () => true),
  sourceDurationSeconds,
}));

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { FakeJobs } from "../test/fakeJobs";
import { DIR } from "../test/speechRig";
import { spokenRig, talk, type SpokenFile } from "../test/spokenRig";
import type { Timeline } from "../timeline/model";
import type { CommandRunner } from "../tools/command";
import { __resetJobSupervisor, __setJobSupervisor } from "../tools/jobSupervisor";
import { __resetSpeechSession } from "../tools/speechAdmission";
import { SPEECH_PACE_KEY } from "../tools/speechPace";
import { __resetPlanLog, recentPlans } from "../tools/speechPlanLog";
import { SPANS_ONLY_FLAG } from "../tools/speechVoiceFilter";
import { __resetVoiceFilter, getTranscriptTool, peekTranscript } from "../tools/transcribe";
import { prioritizeTranscript } from "../tools/transcriptQueue";
import { __resetWorkGate, setExportsBusy } from "../tools/workGate";
import { IndexCoordinator } from "./indexCoordinator";
import { __resetSpeechFailures, retrySpeechFailures, useSpeechFailures } from "./speechFailures";
import { __resetSpeechJobs, cancelSpeechJob, useSpeechJobs } from "./speechJobs";

/** This PC has heard 300 s of audio in `wallS`, `startupS` of them to start. */
const pace = (backend: "gpu" | "cpu", wallS: number, startupS: number): void =>
  localStorage.setItem(SPEECH_PACE_KEY, JSON.stringify([[300, wallS, backend, startupS]]));
/** Half a second for a second of audio. A part is 300 s, and up to 450 s stay in one piece. */
const quick = (backend: "gpu" | "cpu"): void => pace(backend, 154, 4);
/** A processor at the pace of one that was never measured: more than 156 s of audio take it over ten minutes. */
const slowProcessor = (): void => pace("cpu", 1130, 20);

type Use = [file: string, from: number, to: number];
/** A timeline whose audio track plays `uses` (seconds of their files) one after the other. */
function plays(...uses: Use[]): Timeline {
  let at = 0;
  const clips = uses.map(([file, from, to], i) => {
    const start = at;
    at += (to - from) * 30;
    return {
      id: `c${i}`,
      kind: "audio",
      media_ref: file,
      source_in: from * 30,
      source_out: to * 30,
      timeline_in: start,
      timeline_out: at,
    };
  });
  return {
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [{ id: "a1", kind: "audio", clips }],
  } as unknown as Timeline;
}

const open: IndexCoordinator[] = [];
let projects = 0;

/** A project with `files` in its library, and its queue. */
function project(files: Record<string, SpokenFile>) {
  const folder = `/media/${++projects}`;
  const at = (file: string): string => `${folder}/${file}.mp3`;
  const rows = Object.keys(files).map((id) => ({ id, path: at(id), filename: `${id}.mp3` }));
  const rig = spokenRig(Object.fromEntries(rows.map(({ id, path }) => [path, files[id]])));
  Object.assign(rig.store, {
    resolveRef: async (r: string) => rows.find((row) => row.id === r)?.path ?? r,
    readClips: async () => rows,
    listClips: async () => rows,
  });
  /** How long the header of each file says it is, in seconds. */
  const header = new Map(rows.map(({ id }) => [id, files[id].lengthMs / 1000]));
  sourceDurationSeconds.mockImplementation(
    async (_runner, path) => header.get(rows.find((row) => row.path === path)?.id ?? "") ?? 0,
  );

  /** What happens while the n-th decode is at work, from 1. The decode fails when that says so. */
  const during = new Map<number, () => unknown>();
  let decodes = 0;
  /** While set, ffmpeg cannot seek to a stretch, and this happens first. */
  const cuts: { fails?: () => void } = {};
  const { store, runner: engine } = rig.ctx();
  const runner: CommandRunner = {
    ...engine,
    run: async (program, args, signal) => {
      if (program === "ffmpeg" && args.includes("-ss") && cuts.fails) {
        cuts.fails();
        return { code: 1, stdout: "", stderr: "could not seek" };
      }
      if (program === "whisper-cli" && !args.includes(SPANS_ONLY_FLAG))
        if ((await during.get(++decodes)?.()) === "fails")
          return { code: 3, stdout: "", stderr: "error: failed to read audio data" };
      return engine.run(program, args, signal);
    },
  };
  const queue = new IndexCoordinator(store, async () => runner, vi.fn(), vi.fn());
  open.push(queue);

  type Window = { start: number; end: number };
  const wanted: Array<[file: string, window?: Window]> = rows.map(({ id }) => [id]);
  const state = (file: string, window?: Window): string | null =>
    queue.transcriptStatus(at(file), "", window)?.state ?? null;
  const written = (file: string, from = 0, to = Infinity): string[] =>
    files[file].sentences
      .flatMap((s) => s.words)
      .filter((w) => w.from >= from * 1000 && w.to <= to * 1000)
      .map((w) => w.text);
  return {
    rig,
    queue,
    header,
    during,
    cuts,
    state,
    written,
    index: (file: string) => queue.indexSource(at(file)),
    /** The assistant or the person asks for a file, or a stretch of it. */
    ask: (file: string, window?: Window): boolean => {
      wanted.push([file, window]);
      return prioritizeTranscript(DIR, at(file), "", window);
    },
    /** What was decoded, in order, to the nearest ten seconds: where exactly a part begins is speechParts.test.ts's. */
    heard: (): string[] => {
      const about = (s: number): number => 10 * Math.round(s / 10);
      return rig.launches
        .filter((l) => !l.filter)
        .map((l) => {
          const file = rows.find((row) => row.path === l.src)?.id;
          return `${file} ${about(l.from)}-${about(l.to)}`;
        });
    },
    /** The words the file has: null when its whole transcript is not there. */
    words: async (file: string): Promise<string[] | null> =>
      (await peekTranscript(rig.ctx(), at(file)))?.words.map((w) => w.word) ?? null,
    /** Until the queue has had nothing to do for a while. */
    atRest: async (): Promise<void> => {
      for (let calm = 0, seen = -1; calm < 10; seen = rig.launches.length) {
        await new Promise((r) => setTimeout(r, 5));
        const busy = wanted.some((w) => ["running", "queued"].includes(state(...w) ?? ""));
        calm = busy || seen !== rig.launches.length ? 0 : calm + 1;
      }
    },
  };
}

async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !pred(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(pred()).toBe(true);
}
const aMoment = (): Promise<void> => new Promise((r) => setTimeout(r, 50));

beforeEach(() => {
  localStorage.clear();
  quick("gpu");
  __resetExportFlags();
  __resetVoiceFilter();
  __resetPlanLog();
  __resetSpeechSession();
  __resetSpeechJobs();
  __resetSpeechFailures();
  __resetWorkGate();
  reportAppError.mockClear();
  sourceDurationSeconds.mockClear();
});
afterEach(() => {
  for (const queue of open.splice(0)) queue.dispose();
  __resetExportFlags();
  __resetJobSupervisor();
  __resetWorkGate();
  expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([]);
});

/** Pauses for a second every ten, so it can be cut anywhere. */
const LECTURE = talk(1000);

describe("a long file the open timeline plays a little of", () => {
  it("is heard there first, and the rest of it waits behind the other files", async () => {
    const p = project({ lecture: LECTURE, song: talk(200), memo: talk(120) });
    await p.queue.sweep(plays(["lecture", 700, 800], ["song", 0, 200]));
    await p.atRest();
    expect(p.heard()).toEqual([
      "lecture 700-800",
      "song 0-200",
      "memo 0-120",
      "lecture 0-300",
      "lecture 290-710",
      "lecture 800-1000",
    ]);
    for (const file of ["lecture", "song", "memo"])
      expect(await p.words(file), file).toEqual(p.written(file));
  });

  it("has every place it is played at heard before the rest, and before a longer file there", async () => {
    const p = project({ lecture: LECTURE, song: talk(200) });
    await p.queue.sweep(plays(["song", 0, 200], ["lecture", 700, 760], ["lecture", 100, 160]));
    await p.atRest();
    expect(p.heard().slice(0, 3)).toEqual(["lecture 100-160", "lecture 700-760", "song 0-200"]);
    expect(await p.words("lecture")).toEqual(p.written("lecture"));
  });

  it("is no different when it is played almost whole: heard from its start, before what the timeline does not use", async () => {
    const p = project({ memo: talk(60), lecture: LECTURE });
    await p.queue.sweep(plays(["lecture", 50, 950]));
    await p.atRest();
    expect(p.heard()).toEqual([
      "lecture 0-300",
      "lecture 290-590",
      "lecture 580-1000",
      "memo 0-60",
    ]);
  });

  it("is what get_transcript asks for: it needs no engine after the background", async () => {
    slowProcessor();
    const p = project({ lecture: LECTURE });
    const timeline = plays(["lecture", 700, 760]);
    await p.queue.sweep(timeline);
    await p.atRest();
    p.rig.texts.set(`${DIR}/internals/timeline.json`, JSON.stringify(timeline));
    const reply = (await getTranscriptTool({}, p.rig.ctx())) as {
      clips: Array<{ words: Array<[id: number, word: string]> }>;
    };
    expect(reply.clips.flatMap((c) => c.words.map(([, word]) => word))).toEqual(
      p.written("lecture", 700, 760),
    );
    expect(p.heard()).toEqual(["lecture 700-760"]);
  });
});

describe("a request that comes while a long file is heard", () => {
  it("waits for the part being heard, not for the file", async () => {
    const p = project({ lecture: LECTURE, film: talk(3600) });
    p.during.set(1, () => p.ask("film", { start: 30, end: 60 }));
    p.index("lecture");
    await p.atRest();
    expect(p.heard()).toEqual([
      "lecture 0-300",
      "film 30-60",
      "lecture 290-590",
      "lecture 580-1000",
    ]);
  });

  it("for a stretch of that very file goes before the rest of it, which is then not heard twice", async () => {
    const p = project({ lecture: LECTURE });
    p.during.set(1, () => p.ask("lecture", { start: 800, end: 900 }));
    p.index("lecture");
    await p.atRest();
    expect(p.heard()).toEqual([
      "lecture 0-300",
      "lecture 800-900",
      "lecture 290-590",
      "lecture 580-810",
      "lecture 890-1000",
    ]);
    expect(await p.words("lecture")).toEqual(p.written("lecture"));
  });

  it("for all of that file brings the rest of it before what nobody asked for", async () => {
    const p = project({ lecture: LECTURE, memo: talk(120) });
    p.during.set(1, () => p.ask("lecture"));
    await p.queue.sweep(plays(["lecture", 700, 800]));
    await p.atRest();
    expect(p.heard()).toEqual([
      "lecture 700-800",
      "lecture 0-300",
      "lecture 290-710",
      "lecture 800-1000",
      "memo 0-120",
    ]);
  });

  it("waits for one part of each long file asked for before it, and they finish in the order they were asked for", async () => {
    const p = project({ first: LECTURE, second: LECTURE, film: talk(3600) });
    p.during.set(1, () => p.ask("film", { start: 30, end: 60 }));
    p.ask("first");
    p.ask("second");
    await p.atRest();
    expect(p.heard()).toEqual([
      "first 0-300",
      "second 0-300",
      "film 30-60",
      "first 290-590",
      "first 580-1000",
      "second 290-590",
      "second 580-1000",
    ]);
  });

  it("an export too: what is left of the file starts when the export is over", async () => {
    const p = project({ lecture: LECTURE });
    p.during.set(1, () => setExportsBusy(true));
    p.index("lecture");
    await until(() => p.heard().length === 1 && p.state("lecture") === "queued");
    await aMoment();
    expect(p.heard()).toEqual(["lecture 0-300"]);
    setExportsBusy(false);
    await p.atRest();
    expect(p.heard()).toHaveLength(3);
    expect(await p.words("lecture")).toEqual(p.written("lecture"));
  });
});

describe("a long file this PC would take over ten minutes for", () => {
  beforeEach(slowProcessor);

  it("is heard where the open timeline plays a little of it, once, and left alone otherwise", async () => {
    const p = project({ lecture: LECTURE });
    let whileHeard: string | null = null;
    p.during.set(1, () => (whileHeard = p.state("lecture")));
    await p.queue.sweep(plays(["lecture", 700, 760]));
    await p.atRest();
    expect(p.heard()).toEqual(["lecture 700-760"]);
    expect([whileHeard, p.state("lecture")]).toEqual(["left_for_later", "left_for_later"]);

    // Nothing is asked about it again until the timeline plays something of it that was not heard.
    const [asked, planned] = [sourceDurationSeconds.mock.calls.length, recentPlans().length];
    for (const from of [700, 710]) {
      await p.queue.sweep(plays(["lecture", from, 750]));
      await p.atRest();
    }
    expect(sourceDurationSeconds).toHaveBeenCalledTimes(asked);
    expect(recentPlans()).toHaveLength(planned);
    await p.queue.sweep(plays(["lecture", 710, 750], ["lecture", 100, 160]));
    await p.atRest();
    expect(p.heard()).toEqual(["lecture 700-760", "lecture 100-160"]);
  });

  it("is not heard where what is played would take as long, until the clip is cut down", async () => {
    const p = project({ lecture: LECTURE });
    await p.queue.sweep(plays(["lecture", 100, 400]));
    await p.atRest();
    expect(p.heard()).toEqual([]);
    expect(p.state("lecture")).toBe("left_for_later");
    await p.queue.sweep(plays(["lecture", 100, 160]));
    await p.atRest();
    expect(p.heard()).toEqual(["lecture 100-160"]);
  });

  it("is left for later as well when somebody asks for all of it, heard where the timeline plays it", async () => {
    const p = project({ memo: talk(100), lecture: LECTURE, film: talk(3600) });
    p.during.set(1, async () => {
      await p.queue.sweep(plays(["lecture", 700, 760]));
      p.ask("lecture");
      p.ask("film");
    });
    p.index("memo");
    await p.atRest();
    expect(p.heard()).toEqual(["memo 0-100", "lecture 700-760"]);
    expect([p.state("lecture"), p.state("film")]).toEqual(["left_for_later", "left_for_later"]);
    p.ask("lecture"); // and a stretch of it heard does not let the rest in
    await p.atRest();
    expect(p.heard()).toHaveLength(2);
  });

  it("is found out by its audio when its header says less, and is still heard where it is played", async () => {
    const p = project({ lecture: LECTURE });
    p.header.set("lecture", 150);
    await p.queue.sweep(plays(["lecture", 40, 100]));
    await p.atRest();
    expect(p.heard()).toEqual(["lecture 40-100"]);
    expect(p.state("lecture")).toBe("left_for_later");
  });

  it("is heard to its end when this PC slows down after its first part, unless the file itself changed", async () => {
    quick("cpu");
    const p = project({ lecture: LECTURE });
    p.during.set(1, slowProcessor);
    p.index("lecture");
    await p.atRest();
    expect(p.heard()).toEqual(["lecture 0-300", "lecture 290-590", "lecture 580-1000"]);

    quick("cpu");
    const other = project({ lecture: LECTURE });
    other.during.set(1, () => other.header.set("lecture", 3 * 3600));
    other.index("lecture");
    await other.atRest();
    expect(other.heard()).toEqual(["lecture 0-300"]);
    expect(other.state("lecture")).toBe("left_for_later");
  });
});

describe("a long file whose part does not end", () => {
  it("is left alone for good after a Cancel, but for the stretches somebody asks for", async () => {
    const p = project({ lecture: LECTURE, memo: talk(120) });
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    p.rig.asJobs(jobs, (l) => !l.filter && l.from === 699);
    await p.queue.sweep(plays(["lecture", 700, 800]));
    await until(() => p.heard().length === 1 && useSpeechJobs.getState().jobs.length === 1);
    cancelSpeechJob(useSpeechJobs.getState().jobs[0].id);
    await p.atRest();
    expect(p.heard()).toEqual(["lecture 700-800", "memo 0-120"]);
    await p.queue.sweep(plays(["lecture", 100, 160]));
    await p.atRest();
    expect(p.heard()).toHaveLength(2);
    p.ask("lecture", { start: 500, end: 560 });
    await p.atRest();
    expect(p.heard().slice(2)).toEqual(["lecture 500-560"]);
  });

  it("is tried three times where it failed, as any file is, and Retry goes on from there", async () => {
    const p = project({ lecture: LECTURE });
    let failed = 0;
    for (const n of [2, 3, 4, 5]) p.during.set(n, () => (failed++, "fails"));
    for (let sweeps = 0; sweeps < 5; sweeps++) {
      p.index("lecture");
      await p.atRest();
    }
    expect(p.heard()).toEqual(["lecture 0-300"]);
    expect(failed).toBe(3);
    expect(useSpeechFailures.getState().failures).toMatchObject([
      { label: "lecture.mp3", willRetry: false },
    ]);
    expect(reportAppError).toHaveBeenCalledTimes(3);
    reportAppError.mockClear();

    p.during.clear();
    retrySpeechFailures();
    await p.atRest();
    expect(p.heard()).toEqual(["lecture 0-300", "lecture 290-590", "lecture 580-1000"]);
    expect(useSpeechFailures.getState().failures).toEqual([]);
  });

  it("is not begun by a project that closes while its length is read", async () => {
    const p = project({ lecture: LECTURE });
    sourceDurationSeconds.mockImplementation(async () => (p.queue.dispose(), 1000));
    p.ask("lecture");
    await aMoment();
    expect(sourceDurationSeconds).toHaveBeenCalled();
    expect(p.rig.launches).toEqual([]);
  });

  it("starts no run over the whole file for a project that closed while its part could not be cut", async () => {
    const p = project({ lecture: LECTURE });
    p.cuts.fails = () => p.queue.dispose();
    await p.queue.sweep(plays(["lecture", 700, 760]));
    await aMoment();
    expect(p.rig.launches).toEqual([]);
  });
});

it.each(["speech_in_parts", "speech_voice_filter"] as const)(
  "with %s switched off a file is one run, in the place its whole length gives it",
  async (flag) => {
    __setExportFlag(flag, false);
    const p = project({ lecture: LECTURE, song: talk(200), memo: talk(120) });
    p.during.set(1, () => p.ask("memo", { start: 30, end: 60 }));
    await p.queue.sweep(plays(["lecture", 700, 800], ["song", 0, 200]));
    await p.atRest();
    expect(p.heard()).toEqual(["song 0-200", "memo 30-60", "lecture 0-1000", "memo 0-120"]);
    expect(await p.words("lecture")).toEqual(p.written("lecture"));
  },
);
