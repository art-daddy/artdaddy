// From the moment a person or the agent asks for words (captions, get_transcript, a look's transcript) until they have
// them, no NEW background job starts (backlog#760), through the work before their engine too (the file found, its audio
// cut, the model checked): a job the indexer started then ran beside their engine and slowed both. A job already running
// is never stopped, and however the request ends (its words, a transcript already made, a failure, Stop, the file gone,
// the run it rode) the next job starts: a place never given back would stop the indexer for good.
// Driven through the REAL transcription path (speechRig) with the audio cut and the engine held where a test says.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reportAppError, reportTranscription } = vi.hoisted(() => ({
  reportAppError: vi.fn(),
  reportTranscription: vi.fn(),
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError,
  reportTranscription,
}));
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async () => "C:/res/fonts" }));

import { __resetExportFlags } from "../api/exportFlags";
import { __resetSpeechJobs } from "../store/speechJobs";
import { DIR, freshSource, speechRig } from "../test/speechRig";
import { __resetJobSupervisor } from "./jobSupervisor";
import { __resetSpeechSession, isSpeechDeferred } from "./speechAdmission";
import { holdCpuOnly } from "./speechBackend";
import { __resetPlanLog } from "./speechPlanLog";
import { getTranscriptTool, runWhisper, transcribeSpan } from "./transcribe";
import { __resetWaiting } from "./transcriptWait";
import {
  __resetWorkGate,
  backgroundTurn,
  backgroundWorkActive,
  type BackgroundKind,
} from "./workGate";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Rig = ReturnType<typeof speechRig>;

beforeEach(() => {
  localStorage.clear();
  __resetExportFlags();
  __resetPlanLog();
  __resetSpeechSession();
  __resetSpeechJobs();
  __resetWorkGate();
  __resetWaiting();
  reportAppError.mockClear();
  reportTranscription.mockClear();
});
afterEach(() => {
  __resetJobSupervisor();
  __resetWorkGate();
});

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !pred(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(pred()).toBe(true);
}

/** The indexer asking for a turn for its next job: `got()` is the release once granted, else undefined. */
function ask(kind: BackgroundKind) {
  let release: (() => void) | null | undefined;
  let settled = false;
  void backgroundTurn(kind).then((r) => {
    release = r;
    settled = true;
  });
  return { got: () => release, settled: () => settled };
}

/** Work the test lets go on one piece at a time: `begun()` is how many pieces wait or went on, `go(i, v)` lets the
 *  i-th go on with `v`. */
function held<T>() {
  const goes: Array<(v: T) => void> = [];
  return {
    wait: () => new Promise<T>((resolve) => goes.push(resolve)),
    begun: () => goes.length,
    go: (i: number, v: T) => goes[i](v),
  };
}

/** Holds every audio cut of `rig` (ffmpeg) until the test lets it go with an exit code: 0 writes the audio as ffmpeg
 *  would, anything else is a cut that failed (or was killed) and wrote nothing. */
function holdCuts(rig: Rig) {
  const cuts = held<number>();
  const real = rig.runner.run.getMockImplementation()!;
  rig.runner.run.mockImplementation(
    async (program: string, args: string[], signal?: AbortSignal) => {
      if (program === "ffmpeg") {
        const code = await cuts.wait();
        if (code !== 0)
          return { code, stdout: "", stderr: "Invalid data found when processing input" };
      }
      return real(program, args, signal);
    },
  );
  return { begun: cuts.begun, go: (i: number, code = 0) => cuts.go(i, code) };
}

const captions = (rig: Rig, over: Record<string, unknown> = {}) =>
  rig.ctx({ speechPurpose: "captions", ...over });
const STRETCH = { start: 0, end: 30 };

describe("a request waiting for words holds back the indexer's next job", () => {
  it("from the moment captions ask, through the audio cut, until they have their words", async () => {
    const rig = speechRig();
    const cuts = holdCuts(rig);
    const asked = transcribeSpan(captions(rig), freshSource(), STRETCH);
    await until(() => cuts.begun() === 1);
    const whisper = ask("whisper");
    const measure = ask("loudness");
    await tick();
    expect(
      [whisper.settled(), measure.settled()],
      "nothing new starts while the request's audio is cut",
    ).toEqual([false, false]);
    cuts.go(0);
    expect((await asked).parsed.words.length).toBeGreaterThan(0);
    await tick();
    expect([!!whisper.got(), !!measure.got()]).toEqual([true, true]);
  });

  it.each(["the job", "the request"] as const)(
    "never stops a job already running, and the next waits for both (%s ends first)",
    async (first) => {
      const rig = speechRig();
      const cuts = holdCuts(rig);
      const running = await backgroundTurn("whisper");
      const asked = transcribeSpan(captions(rig), freshSource(), STRETCH);
      // The request never waits for the background: its audio is cut beside the job that runs.
      await until(() => cuts.begun() === 1);
      const next = ask("whisper");
      if (first === "the job") running!();
      else {
        cuts.go(0);
        await asked;
      }
      await tick();
      expect(next.settled()).toBe(false);
      if (first === "the job") {
        cuts.go(0);
        await asked;
      } else running!();
      await tick();
      expect(!!next.got()).toBe(true);
    },
  );

  it("between two clips of one get_transcript call: nothing starts after the first clip's words, before the second clip's run", async () => {
    const engines = held<number>();
    const rig = speechRig({ engine: async () => ({ code: await engines.wait() }) });
    const cuts = holdCuts(rig);
    const [a, b] = [freshSource(), freshSource()];
    const clip = (id: string, ref: string, at: number) => ({
      id,
      media_ref: ref,
      source_in: 0,
      source_out: 300,
      timeline_in: at,
      timeline_out: at + 300,
    });
    rig.texts.set(
      `${DIR}/internals/timeline.json`,
      JSON.stringify({
        canvas: { width: 1080, height: 1920, fps: 30 },
        tracks: [{ id: "a1", kind: "audio", clips: [clip("c1", a, 0), clip("c2", b, 300)] }],
      }),
    );
    rig.files.add(`${DIR}/internals/timeline.json`);
    const call = getTranscriptTool({}, rig.ctx()) as Promise<Any>;
    await until(() => cuts.begun() === 1);
    cuts.go(0);
    await until(() => engines.begun() === 1);
    const next = ask("whisper");
    await tick();
    expect(next.settled(), "while the first clip's engine runs").toBe(false);
    engines.go(0, 0);
    await until(() => cuts.begun() === 2);
    await tick();
    expect(next.settled(), "after the first clip's words, as the second clip's audio is cut").toBe(
      false,
    );
    cuts.go(1);
    await until(() => engines.begun() === 2);
    engines.go(1, 0);
    const got = await call;
    expect(got.ok).toBe(true);
    expect(got.clips).toHaveLength(2);
    await tick();
    expect(!!next.got()).toBe(true);
  });

  // The request rides the run the indexer already started for the same file: that run is the engine it waits for, so
  // it holds nothing while it rides. The run is then left for later (the file turned out longer than this PC can do in
  // the cap), and the request makes its own run: it takes its place back before the indexer's turn ends, so the
  // indexer's next file does not start beside it.
  it("gives its place back while it rides the indexer's run of the same file, and takes it back before that turn ends when it must run its own", async () => {
    holdCpuOnly(-1073740791, Date.now()); // the processor at the pace of a PC that measured nothing
    const rig = speechRig({ audioSeconds: 3 * 3600 });
    const cuts = holdCuts(rig);
    const src = freshSource();
    const turn = await backgroundTurn("whisper");
    const indexer = runWhisper(rig.ctx({ background: true }), src)
      .catch((e: unknown) => e)
      .finally(() => turn!());
    await until(() => cuts.begun() === 1);
    const request = runWhisper(captions(rig), src);
    const measure = ask("loudness");
    await until(() => !!measure.got());
    measure.got()!();
    cuts.go(0); // three hours of audio: over the cap, so the indexer's run is left for later
    expect(isSpeechDeferred(await indexer)).toBe(true);
    await until(() => cuts.begun() === 2); // the request's own run cuts its audio again
    const next = ask("whisper");
    await tick();
    expect(next.settled(), "the indexer's next file waits for the request's own run").toBe(false);
    cuts.go(1);
    expect((await request).words.length).toBeGreaterThan(0);
    expect(rig.launches).toHaveLength(1);
    await tick();
    expect(!!next.got()).toBe(true);
  });

  // A request naming the language that the indexer's run of the same file detects waits for that run instead of making a
  // second one beside it (art-daddy/backlog#150): that run is the engine it waits for, so it holds nothing meanwhile either.
  it("gives its place back while it waits for the indexer's run that detects the language it names", async () => {
    const engine = held<void>();
    const rig = speechRig({
      engine: async () => {
        await engine.wait();
        return { code: 0 };
      },
    });
    const src = freshSource();
    const turn = await backgroundTurn("whisper");
    const indexer = runWhisper(rig.ctx({ background: true }), src).finally(() => turn!());
    await until(() => engine.begun() === 1);
    const request = runWhisper(rig.ctx({ speechPurpose: "look" }), src, undefined, "en");
    const measure = ask("loudness");
    await until(() => !!measure.got());
    measure.got()!();
    engine.go(0, undefined);
    const [heard, index] = await Promise.all([request, indexer]);
    expect({ words: heard.words, launches: rig.launches.length }).toEqual({
      words: index.words,
      launches: 1,
    });
    expect(heard.words.length).toBeGreaterThan(0);
  });
});

describe("whatever way a request ends, the next job starts", () => {
  it("its words were already made: answered at once, nothing held", async () => {
    const rig = speechRig();
    const src = freshSource();
    await transcribeSpan(captions(rig), src, STRETCH);
    const cuts = holdCuts(rig);
    const again = await transcribeSpan(captions(rig), src, STRETCH);
    expect(again.existed).toBe(true);
    expect(cuts.begun()).toBe(0);
    const next = ask("whisper");
    await tick();
    expect(!!next.got()).toBe(true);
  });

  it("its audio could not be cut", async () => {
    const rig = speechRig();
    const cuts = holdCuts(rig);
    const asked = transcribeSpan(captions(rig), freshSource(), STRETCH).catch((e: unknown) => e);
    await until(() => cuts.begun() === 1);
    const next = ask("whisper");
    await tick();
    expect(next.settled()).toBe(false);
    cuts.go(0, 1);
    expect(String(await asked)).toMatch(/audio extraction failed/);
    await tick();
    expect(!!next.got()).toBe(true);
    expect(rig.launches).toEqual([]);
  });

  it("the person pressed Stop: given back at once, before the cut it was waiting on has answered", async () => {
    const rig = speechRig();
    const cuts = holdCuts(rig);
    const stop = new AbortController();
    const asked = transcribeSpan(
      captions(rig, { signal: stop.signal }),
      freshSource(),
      STRETCH,
    ).catch((e: unknown) => e);
    await until(() => cuts.begun() === 1);
    const next = ask("whisper");
    await tick();
    expect(next.settled()).toBe(false);
    stop.abort();
    await tick();
    expect(!!next.got(), "Stop gives the place back at once").toBe(true);
    cuts.go(0, 1); // the cut, killed, answers
    expect(String(await asked)).toMatch(/cancelled/);
    expect(rig.launches).toEqual([]);
  });

  it("the file it asked about is gone", async () => {
    const rig = speechRig();
    const lookups = held<null>();
    Object.assign(rig.store, { resolveRef: () => lookups.wait() });
    const asked = transcribeSpan(captions(rig), "library/gone.mp4", STRETCH).catch(
      (e: unknown) => e,
    );
    await until(() => lookups.begun() === 1);
    const next = ask("whisper");
    await tick();
    expect(next.settled(), "while the file is looked for").toBe(false);
    lookups.go(0, null);
    expect(String(await asked)).toMatch(/file not found/);
    await tick();
    expect(!!next.got()).toBe(true);
    expect(backgroundWorkActive()).toBe(true); // the job it let start
    next.got()!();
    expect(backgroundWorkActive()).toBe(false);
  });
});
