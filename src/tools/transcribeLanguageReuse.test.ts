// A transcript made with the language detected answers a request that names a language when the language the engine
// detected IS that one (art-daddy/backlog#150): captions asked for in English on a clip the background already transcribed
// and heard as English use those words instead of running the engine again. Never the other way round (a transcript made
// in a named language never answers a request that names none) and never when the two differ. Driven through the REAL
// transcription path (the peek, runWhisper, transcribeSpan, the batch, a look, the one-run-per-file join) with a fake app
// process whose jobs a test plays: what is checked is what the engine is asked to run and the words each caller gets.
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
import { __resetSpeechJobs, cancelSpeechJob } from "../store/speechJobs";
import { FakeJobs } from "../test/fakeJobs";
import { flagValues, freshSource, speechRig, transcriptJson } from "../test/speechRig";
import { buildTranscript } from "./inspect";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "./jobSupervisor";
import { __resetSpeechSession } from "./speechAdmission";
import { lastSpeechLanguage } from "./speechDecoding";
import { isSpeechCancelled } from "./speechFailure";
import { __resetPlanLog } from "./speechPlanLog";
import {
  __resetVoiceFilter,
  ensureTranscript,
  ensureTranscripts,
  peekTranscript,
  runWhisper,
  transcribeSpan,
  transcriptCacheSlot,
  type TranscribeWindow,
} from "./transcribe";
import { __resetWaiting } from "./transcriptWait";
import { __resetWorkGate } from "./workGate";

type Rig = ReturnType<typeof speechRig>;

let jobs: FakeJobs;
beforeEach(() => {
  localStorage.clear();
  __resetExportFlags();
  __resetPlanLog();
  __resetSpeechSession();
  __resetSpeechJobs();
  __resetWorkGate();
  __resetWaiting();
  __resetVoiceFilter();
  reportAppError.mockClear();
  reportTranscription.mockClear();
  jobs = new FakeJobs();
  __setJobSupervisor(jobs);
});
afterEach(() => __resetJobSupervisor());

async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !pred(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(pred()).toBe(true);
}
/** Long enough for a request to have started a run of its own, had it been going to. */
async function ticks(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
}
/** What `p` came to, once it has: read with {@link until}, so a build that never settles it fails at once. */
function watch<T>(p: Promise<T>): { done: boolean; value?: T; error?: unknown } {
  const w: { done: boolean; value?: T; error?: unknown } = { done: false };
  p.then(
    (value) => Object.assign(w, { done: true, value }),
    (error: unknown) => Object.assign(w, { done: true, error }),
  );
  return w;
}
const whisperJobs = (): JobSpec[] => jobs.submitted.filter((s) => s.program === "whisper-cli");
/** The process of job `spec` ends having written, for every file it was handed, a transcript that says `text` in
 *  `language`: what whisper writes as the language it decoded in (the one it detected, or the one it was told). */
function finish(rig: Rig, spec: JobSpec, text: string, language: string, stderr = ""): void {
  for (const out of flagValues(spec.args, "-of")) {
    rig.texts.set(`${out}.json`, transcriptJson(text, language));
    rig.files.add(`${out}.json`);
  }
  jobs.exit(spec.id, 0, stderr);
}
const said = (t: { words: Array<{ word: string }> } | null | undefined): string[] | null =>
  t ? t.words.map((w) => w.word) : null;
/** What `p` comes to without the engine being asked to run again: a build that runs it again fails here at once, instead
 *  of waiting on a job no test will finish. */
async function withoutRunning<T>(p: Promise<T>): Promise<T> {
  const before = whisperJobs().length;
  const w = watch(p);
  await until(() => w.done || whisperJobs().length > before);
  expect(whisperJobs().length, "the engine is not asked to run again").toBe(before);
  if (w.error !== undefined) throw w.error;
  return w.value as T;
}

/** The background transcribes `src` (or the stretch `window` of it) with the language detected, and the engine hears
 *  `language`. */
async function heardInBackground(
  rig: Rig,
  src: string,
  language: string,
  text: string,
  window: TranscribeWindow | null = null,
): Promise<void> {
  const before = whisperJobs().length;
  const run = runWhisper(rig.ctx({ background: true }), src, undefined, undefined, window);
  await until(() => whisperJobs().length === before + 1);
  const spec = whisperJobs()[before];
  expect(flagValues(spec.args, "-l"), "the background asks for no language").toEqual(["auto"]);
  finish(rig, spec, text, language);
  expect(said(await run)).toEqual([text]);
}

describe("a transcript made with the language detected answers a request in the language it heard", () => {
  it("captions in English on a clip the background heard as English use its words: the engine does not run again", async () => {
    const rig = speechRig();
    const src = freshSource();
    await heardInBackground(rig, src, "en", "hello");
    expect(said(await peekTranscript(rig.ctx(), src, undefined, "en"))).toEqual(["hello"]);
    expect(said(await withoutRunning(runWhisper(rig.ctx(), src, undefined, "en")))).toEqual([
      "hello",
    ]);
    // Named as callers name it: a regional tag, or the language's name, is the same language.
    expect(said(await withoutRunning(runWhisper(rig.ctx(), src, undefined, "en-US")))).toEqual([
      "hello",
    ]);
    expect(
      await withoutRunning(
        ensureTranscript(rig.ctx({ background: true }), src, undefined, "english"),
      ),
    ).toMatchObject({ existed: true });
    // The stretch captions ask for is answered by the whole file's words, as the same language's are.
    const span = await withoutRunning(
      transcribeSpan(rig.ctx({ speechPurpose: "captions" }), src, { start: 0.2, end: 0.8 }, "en"),
    );
    expect(span.existed).toBe(true);
    expect(said(span.parsed)).toEqual(["hello"]);
    expect(whisperJobs()).toHaveLength(1);
  });

  it("a stretch the background heard on its own as English answers the English request for that stretch", async () => {
    const rig = speechRig();
    const src = freshSource();
    const stretch = { start: 30, end: 90 };
    await heardInBackground(rig, src, "en", "there", stretch);
    const got = await withoutRunning(transcribeSpan(rig.ctx(), src, stretch, "en"));
    expect(got.existed).toBe(true);
    expect(said(got.parsed)).toEqual(["there"]);
    // On the file's clock, as the stretch's own transcript is.
    expect(got.parsed.words[0].start_seconds).toBe(30);
    expect(whisperJobs()).toHaveLength(1);
  });

  it("a look that names the language reads the words the background heard in it at once", async () => {
    const rig = speechRig();
    const src = freshSource();
    await heardInBackground(rig, src, "en", "hello");
    const look = await withoutRunning(
      buildTranscript(rig.ctx(), src, {
        start: null,
        end: null,
        duration: 60,
        wordTimestamps: true,
        language: "en",
        waitMs: 250,
      }),
    );
    expect(look).toMatchObject({ language: "en" });
    expect((look.words as Array<[string, number, number]>).map((row) => row[0])).toEqual(["hello"]);
    expect(whisperJobs()).toHaveLength(1);
  });

  it("a batch that names the language finds the files heard in it and runs only the others, together", async () => {
    const rig = speechRig();
    const [a, b, c] = [freshSource(), freshSource(), freshSource()];
    await heardInBackground(rig, a, "en", "alpha");
    await heardInBackground(rig, b, "es", "beta");
    const batch = watch(
      ensureTranscripts(rig.ctx({ background: true }), [a, b, c], undefined, "en"),
    );
    await until(() => whisperJobs().length === 3);
    const run = whisperJobs()[2];
    // b was heard as Spanish and c was never heard: they run, in English, in one launch; a does not run again.
    expect(flagValues(run.args, "-f")).toHaveLength(2);
    expect(flagValues(run.args, "-l")).toEqual(["en"]);
    finish(rig, run, "word", "en");
    await until(() => batch.done);
    expect(batch.value).toEqual([
      { ok: true, existed: true },
      { ok: true, existed: false },
      { ok: true, existed: false },
    ]);
    expect(whisperJobs()).toHaveLength(3);
  });

  it("a language the engine detected unsurely still answers the request that names it: the file was decoded in it", async () => {
    const rig = speechRig();
    const src = freshSource();
    const run = runWhisper(rig.ctx({ background: true }), src);
    await until(() => whisperJobs().length === 1);
    const [spec] = whisperJobs();
    const wav = flagValues(spec.args, "-f")[0];
    finish(
      rig,
      spec,
      "hello",
      "en",
      `main: processing '${wav}' (16000 samples, 1.0 sec), 6 threads, 1 processors, lang = auto\n` +
        "whisper_full_with_state: auto-detected language: en (p = 0.310000)\n",
    );
    expect(said(await run)).toEqual(["hello"]);
    // Premise: the engine was unsure, so this PC does not take English for its language.
    expect(lastSpeechLanguage()).toBeNull();
    expect(said(await withoutRunning(runWhisper(rig.ctx(), src, undefined, "en")))).toEqual([
      "hello",
    ]);
    expect(whisperJobs()).toHaveLength(1);
  });
});

describe("never when the languages differ, and never the other way round", () => {
  it("a Spanish request on a clip heard as English runs, in Spanish, once, and each language keeps its own words", async () => {
    const rig = speechRig();
    const src = freshSource();
    await heardInBackground(rig, src, "en", "hello");
    expect(await peekTranscript(rig.ctx(), src, undefined, "es")).toBeNull();
    const run = runWhisper(rig.ctx(), src, undefined, "es");
    await until(() => whisperJobs().length === 2);
    expect(flagValues(whisperJobs()[1].args, "-l")).toEqual(["es"]);
    finish(rig, whisperJobs()[1], "hola", "es");
    expect(said(await run)).toEqual(["hola"]);
    expect(said(await peekTranscript(rig.ctx(), src, undefined, "en"))).toEqual(["hello"]);
    expect(said(await peekTranscript(rig.ctx(), src, undefined, "es"))).toEqual(["hola"]);
    expect(whisperJobs()).toHaveLength(2);
  });

  it("a transcript made in a named language never answers a request that names none", async () => {
    const rig = speechRig();
    const src = freshSource();
    const named = runWhisper(rig.ctx(), src, undefined, "en");
    await until(() => whisperJobs().length === 1);
    finish(rig, whisperJobs()[0], "hello", "en");
    await named;
    expect(await peekTranscript(rig.ctx(), src)).toBeNull();
    await heardInBackground(rig, src, "en", "hello");
    expect(whisperJobs()).toHaveLength(2);
  });

  it("a transcript that does not say what language it was heard in answers no named language", async () => {
    const rig = speechRig();
    const src = freshSource();
    const { namespace, key } = await transcriptCacheSlot(rig.ctx(), src);
    const unsaid = JSON.parse(transcriptJson("hello")) as { result?: unknown };
    delete unsaid.result;
    rig.kept.set(`${namespace}|${key}`, unsaid);
    expect(said(await peekTranscript(rig.ctx(), src)), "premise: it is kept").toEqual(["hello"]);
    expect(await peekTranscript(rig.ctx(), src, undefined, "en")).toBeNull();
  });
});

describe("a run with the language detected that is still going", () => {
  it("is waited for by a request that names the language it hears, which gets its words: one run", async () => {
    const rig = speechRig();
    const src = freshSource();
    const background = runWhisper(rig.ctx({ background: true }), src);
    await until(() => whisperJobs().length === 1);
    const asked = watch(runWhisper(rig.ctx(), src, undefined, "en"));
    await ticks();
    expect(whisperJobs(), "no second run while the first is going").toHaveLength(1);
    expect(asked.done).toBe(false);
    finish(rig, whisperJobs()[0], "hello", "en");
    expect(said(await background)).toEqual(["hello"]);
    await until(() => asked.done);
    expect(said(asked.value)).toEqual(["hello"]);
    expect(whisperJobs()).toHaveLength(1);
  });

  it("that hears another language leaves the request to run once more, in its own: exactly one more run", async () => {
    const rig = speechRig();
    const src = freshSource();
    const background = runWhisper(rig.ctx({ background: true }), src);
    await until(() => whisperJobs().length === 1);
    const asked = watch(runWhisper(rig.ctx(), src, undefined, "en"));
    await ticks();
    expect(whisperJobs()).toHaveLength(1);
    finish(rig, whisperJobs()[0], "hola", "es");
    expect(said(await background)).toEqual(["hola"]);
    await until(() => whisperJobs().length === 2);
    expect(flagValues(whisperJobs()[1].args, "-l")).toEqual(["en"]);
    finish(rig, whisperJobs()[1], "hello", "en");
    await until(() => asked.done);
    expect(said(asked.value)).toEqual(["hello"]);
    await ticks();
    expect(whisperJobs()).toHaveLength(2);
  });

  it("whose caller left leaves the request to make its own run", async () => {
    const rig = speechRig();
    const src = freshSource();
    const away = new AbortController();
    const look = runWhisper(rig.ctx({ signal: away.signal }), src).catch((e: unknown) => e);
    await until(() => whisperJobs().length === 1);
    // The background's request: a look's would queue behind this look in any case (looks run one at a time), so it could
    // not show that it waits for the run going instead of starting one of its own.
    const asked = watch(runWhisper(rig.ctx({ background: true }), src, undefined, "en"));
    await ticks();
    expect(
      whisperJobs(),
      "the request waits for the run going: no run of its own yet",
    ).toHaveLength(1);
    expect(asked.done).toBe(false);
    away.abort();
    expect(String(await look)).toMatch(/transcription cancelled/);
    await until(() => whisperJobs().length === 2);
    expect(flagValues(whisperJobs()[1].args, "-l")).toEqual(["en"]);
    finish(rig, whisperJobs()[1], "hello", "en");
    await until(() => asked.done);
    expect(said(asked.value)).toEqual(["hello"]);
  });

  it("stopped by the person answers the request that waited for it as stopped too: nothing starts behind their back", async () => {
    const rig = speechRig();
    const src = freshSource();
    const background = runWhisper(rig.ctx({ background: true }), src).catch((e: unknown) => e);
    await until(() => whisperJobs().length === 1);
    const asked = watch(runWhisper(rig.ctx(), src, undefined, "en"));
    await ticks();
    expect(cancelSpeechJob(whisperJobs()[0].id)).toBe(true);
    expect(isSpeechCancelled(await background)).toBe(true);
    await until(() => asked.done);
    expect(isSpeechCancelled(asked.error)).toBe(true);
    await ticks();
    expect(whisperJobs()).toHaveLength(1);
  });

  it("is left by a caller that leaves while it waits, told it was cancelled; the run is not touched and keeps its words", async () => {
    const rig = speechRig();
    const src = freshSource();
    const background = runWhisper(rig.ctx({ background: true }), src);
    await until(() => whisperJobs().length === 1);
    const away = new AbortController();
    const asked = watch(runWhisper(rig.ctx({ signal: away.signal }), src, undefined, "en"));
    await ticks();
    away.abort();
    await until(() => asked.done);
    expect(String(asked.error)).toMatch(/transcription cancelled/);
    expect(jobs.killed).toEqual([]);
    finish(rig, whisperJobs()[0], "hello", "en");
    expect(said(await background)).toEqual(["hello"]);
    expect(said(await peekTranscript(rig.ctx(), src, undefined, "en"))).toEqual(["hello"]);
    expect(whisperJobs()).toHaveLength(1);
  });

  it("is waited for by a batch that names the language it hears, which runs only the other files", async () => {
    const rig = speechRig();
    const [a, b, c] = [freshSource(), freshSource(), freshSource()];
    const going = runWhisper(rig.ctx({ background: true }), a);
    await until(() => whisperJobs().length === 1);
    const batch = watch(
      ensureTranscripts(rig.ctx({ background: true }), [a, b, c], undefined, "en"),
    );
    await until(() => whisperJobs().length === 2);
    const together = whisperJobs()[1];
    expect(flagValues(together.args, "-f"), "a is not run again").toHaveLength(2);
    finish(rig, whisperJobs()[0], "alpha", "en");
    expect(said(await going)).toEqual(["alpha"]);
    finish(rig, together, "word", "en");
    await until(() => batch.done);
    expect(batch.value).toEqual([
      { ok: true, existed: false },
      { ok: true, existed: false },
      { ok: true, existed: false },
    ]);
    expect(said(await peekTranscript(rig.ctx(), a, undefined, "en"))).toEqual(["alpha"]);
    expect(whisperJobs()).toHaveLength(2);
  });
});
