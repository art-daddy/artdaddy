// The person's Cancel of the speech model's download ends only what was asked for before it (art-daddy/backlog#987).
// What decides is when the work was ASKED FOR, never when or what it joins: work asked for before the Cancel ends,
// whatever run it rides and whenever it gets there, and nothing is fetched again for it; work asked for after the Cancel
// gets its words, from the part the download kept, even when it rides a run that Cancel ended.
// Driven through the REAL paths (the indexer's run, every way a request for words comes in, the model's install) with a
// disk in memory, a model of six bytes and the rig's engine, which writes its words at once (speechRig).
import { setImmediate } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

const MODEL_BYTES = Uint8Array.of(1, 2, 3, 4, 5, 6);
vi.mock("./modelManifest", async (original) => {
  const real = await original<typeof import("./modelManifest")>();
  const { createHash } = await import("node:crypto");
  return {
    ...real,
    MODEL_MANIFEST: {
      ...real.MODEL_MANIFEST,
      small: {
        ...real.MODEL_MANIFEST.small,
        bytes: 6,
        sha256: createHash("sha256")
          .update(Uint8Array.of(1, 2, 3, 4, 5, 6))
          .digest("hex"),
      },
    },
  };
});
vi.mock("../api/appEvents", async (original) => ({
  ...(await original<object>()),
  reportAppError: vi.fn(),
  reportTranscription: vi.fn(),
}));
vi.mock("../api/exportFlags", async (original) => ({
  ...(await original<object>()),
  refreshExportFlags: async () => {},
}));
vi.mock("../platform/host", async (original) => ({
  ...(await original<object>()),
  hostInfo: () => ({ os: "windows", arch: "x86_64" }),
}));

import { useModelDownload } from "../store/modelDownload";
import { DIR, freshSource, MODEL, speechRig } from "../test/speechRig";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { addCaptionsTool } from "./captions";
import type { ClientToolContext } from "./context";
import { buildTranscript } from "./inspect";
import { __resetModelDecline } from "./modelDecline";
import {
  __resetModelDownloads,
  __setDownloadPolicy,
  askedNow,
  ensureTranscripts,
  ensureWhisperModel,
  getTranscriptTool,
  PATIENT_DOWNLOAD,
  runWhisper,
  SINGLE_ATTEMPT,
  WHISPER_MODELS,
} from "./transcribe";
import { __resetWorkGate, backgroundTurn } from "./workGate";

type Rig = ReturnType<typeof speechRig>;
type Store = ClientToolContext["store"];

function latch(): { ready: Promise<void>; release: () => void } {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => (release = resolve));
  return { ready, release };
}

/** `ready`, or a failure that says how `work` ended when it ended first. */
function reached(ready: Promise<void>, work: Promise<unknown>, what: string): Promise<void> {
  return Promise.race([
    ready,
    work.then((v) => {
      throw new Error(`${what} ended before the point the test waits for: ${JSON.stringify(v)}`);
    }),
  ]);
}

afterEach(async () => {
  await resetTestDocuments();
  __resetModelDownloads();
  __resetModelDecline();
  __resetWorkGate();
  __setDownloadPolicy(PATIENT_DOWNLOAD);
  vi.unstubAllGlobals();
});

/** The model is not on this PC; an earlier download kept two of its six bytes. The app's start-up download is under way
 *  (its first answer never comes), and the indexer's run of `source` has its turn and is looking whether the model is
 *  on the disk: that look ends when the test lets it. */
async function indexerLookingForTheModel(batch = false) {
  __setDownloadPolicy(SINGLE_ATTEMPT);
  const rig = speechRig();
  rig.files.delete(MODEL);
  const part = `${MODEL}.${WHISPER_MODELS.small.sha256.slice(0, 12)}.part`;
  rig.files.add(part);
  const sizes = new Map([[part, 2]]);
  const sizeOnDisk = rig.store.byteSize;
  rig.store.byteSize = async (p) => sizes.get(p) ?? sizeOnDisk(p);
  Object.assign(rig.store, {
    async appendBytes(p: string, data: Uint8Array) {
      rig.files.add(p);
      sizes.set(p, (sizes.get(p) ?? 0) + data.length);
      return true;
    },
  });
  /** Where each download asked the model's origin to start: the bytes it already had. */
  const fetchedFrom: number[] = [];
  const startUpAsked = latch();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/ggml-small.bin")) throw new Error(`no network here: ${url}`);
    const from = Number(new Headers(init?.headers).get("range")?.match(/\d+/)?.[0] ?? 0);
    fetchedFrom.push(from);
    if (fetchedFrom.length === 1) {
      startUpAsked.release();
      return new Promise<Response>(() => undefined);
    }
    return new Response(MODEL_BYTES.slice(from), {
      status: from === 0 ? 200 : 206,
      headers: {
        "Content-Length": String(MODEL_BYTES.length - from),
        ...(from > 0 && { "Content-Range": `bytes ${from}-5/6` }),
      },
    });
  });
  const startUp = ensureWhisperModel(rig.ctx()).catch(String);
  await reached(startUpAsked.ready, startUp, "the start-up download");

  const turn = await backgroundTurn("whisper");
  const source = freshSource();
  const looking = latch();
  const letItLook = latch();
  let looks = 0;
  const indexerDisk = {
    ...rig.store,
    async exists(p: string) {
      const here = await rig.store.exists(p);
      // The second look for the model is the install's own (the first is the plan's): it holds there.
      if (p === MODEL && ++looks === 2) {
        looking.release();
        await letItLook.ready;
      }
      return here;
    },
  } as unknown as Store;
  const indexCtx = rig.ctx({ store: indexerDisk, background: true });
  // The index's batch of two files, or its run of one.
  const running: Promise<unknown> = batch
    ? ensureTranscripts(indexCtx, [source, freshSource()]).then((outcomes) =>
        outcomes.map((r) => (r.ok ? "words" : String(r.error))),
      )
    : runWhisper(indexCtx, source).then(() => "words");
  const indexer = running.catch(String).finally(() => turn?.());
  await reached(looking.ready, indexer, "the indexer's run");
  return { rig, source, startUp, indexer, letItLook, fetchedFrom };
}

/** The person's Cancel on the model's progress line. */
function pressCancel(): void {
  const cancel = useModelDownload.getState().cancel;
  if (!cancel) throw new Error("the speech model's Cancel was not on the screen");
  cancel();
}

type Setup = Awaited<ReturnType<typeof indexerLookingForTheModel>>;

/** A timeline whose one audio clip plays the first ten seconds of `source`: what get_transcript and add_captions read. */
function oneClipOf(rig: Rig, source: string): void {
  const timeline = `${DIR}/internals/timeline.json`;
  const clip = {
    id: "c1",
    media_ref: source,
    source_in: 0,
    source_out: 300,
    timeline_in: 0,
    timeline_out: 300,
  };
  rig.texts.set(
    timeline,
    JSON.stringify({
      canvas: { width: 1080, height: 1920, fps: 30 },
      tracks: [{ id: "a1", kind: "audio", clips: [clip] }],
    }),
  );
  rig.files.add(timeline);
}

const said = (reply: unknown): string =>
  typeof reply === "string" ? reply : JSON.stringify(reply);

/** inspect_media's transcript of the whole file, as the assistant asks for it: "words", or what the look answered. */
const lookAt = (ctx: ClientToolContext, source: string): Promise<string> =>
  buildTranscript(ctx, source, {
    start: null,
    end: null,
    duration: 10,
    language: "",
    wordTimestamps: true,
    waitMs: 10_000,
  }).then((reply) =>
    Array.isArray(reply.segments) && reply.segments.length ? "words" : said(reply),
  );

type Way = {
  way: string;
  /** The run it finds under way is the index's batch of two files, not its run of one. */
  indexBatch?: boolean;
  /** Asks for the words of `s.source` as the person or the assistant does: "words", or what the request answered. */
  ask: (s: Setup, store: Store) => Promise<string>;
};

/** Every way a request for a file's words comes in. Each one asks again on its own inside (a retry): its re-ask after the
 *  run it rode ended is in every row below. */
const WAYS: Way[] = [
  {
    // inspect_media stamps its ask when it is called, before it probes the file, and hands that to its words
    // (inspectMediaTool). A look at an export is the same look.
    way: "a look (inspect_media)",
    ask: (s, store) => lookAt(askedNow(s.rig.ctx({ store })), s.source),
  },
  {
    way: "a look at a file of the index's batch",
    indexBatch: true,
    ask: (s, store) => lookAt(askedNow(s.rig.ctx({ store })), s.source),
  },
  {
    way: "a batch of clips",
    ask: (s, store) =>
      ensureTranscripts(s.rig.ctx({ store }), [s.source]).then(([outcome]) =>
        outcome.ok ? "words" : String(outcome.error),
      ),
  },
  {
    way: "the assistant's get_transcript",
    ask: (s, store) => {
      oneClipOf(s.rig, s.source);
      return getTranscriptTool({}, s.rig.ctx({ store })).then((reply) =>
        said(reply).includes(`clip of ${s.source.split("/").pop()}`) ? "words" : said(reply),
      );
    },
  },
  {
    way: "add_captions",
    ask: (s, store) => {
      oneClipOf(s.rig, s.source);
      // Captions are an edit: they go into the project's open document.
      registerTestDocument(DIR);
      return addCaptionsTool({}, s.rig.ctx({ store })).then((reply) =>
        reply.ok === true && !said(reply).includes("cancelled") ? "words" : said(reply),
      );
    },
  },
];

/** When the person presses Cancel: against the ask, and against the request's join of the run under way. */
const MOMENTS = [
  "before the ask",
  "right after the ask",
  "while it is on its way to the run",
  "after it joined the run",
] as const;

describe("the model download's Cancel ends what was asked for before it, whatever it joins and whenever", () => {
  it.each(WAYS.flatMap((w) => MOMENTS.map((moment) => [w.way, moment, w] as const)))(
    "%s, with the Cancel %s",
    async (_, moment, way) => {
      const s = await indexerLookingForTheModel(way.indexBatch);
      const atTheRun = latch();
      const goOn = latch();
      // A request's scratch name is its last step before it rides a run of the same file, or starts one of its own.
      const store = {
        ...s.rig.store,
        async prepareWork(rel: string) {
          if (rel.startsWith("transcribe/")) {
            atTheRun.release();
            if (moment === "while it is on its way to the run") await goOn.ready;
          }
          return s.rig.store.prepareWork(rel);
        },
      } as unknown as Store;
      if (moment === "before the ask") {
        pressCancel();
        await s.startUp;
      }
      const asked = way.ask(s, store);
      try {
        if (moment === "right after the ask") pressCancel();
        await Promise.race([atTheRun.ready, asked]);
        if (moment === "while it is on its way to the run") {
          pressCancel();
          await s.startUp;
          goOn.release();
        }
        await Promise.race([setImmediate(), asked]);
        if (moment === "after it joined the run") pressCancel();
        s.letItLook.release();

        const cancelled = expect.stringMatching(/speech model download cancelled/);
        const askedAfter = moment === "before the ask";
        expect({
          reply: await asked,
          indexer: await s.indexer,
          fetchedFrom: s.fetchedFrom,
        }).toEqual({
          reply: askedAfter ? "words" : cancelled,
          // The index's work was asked for before the Cancel: it ends, every time.
          indexer: way.indexBatch ? [cancelled, cancelled] : cancelled,
          // Only work asked for after the Cancel fetches the rest of the model, from the part the download kept.
          fetchedFrom: askedAfter ? [2, 2] : [2],
        });
      } finally {
        goOn.release();
        s.letItLook.release();
        await Promise.allSettled([asked, s.indexer]);
      }
    },
  );
});

/** A look naming the language that the indexer's run of the same file detects rides that run, which has another key
 *  (art-daddy/backlog#150). It gives its place in the work gate back while it rides, which the test sees as the next
 *  background job (a measure of loudness) getting its turn: that is its join. */
describe("the model download's Cancel, and a look naming the language the run under way detects", () => {
  it.each(MOMENTS)("with the Cancel %s", async (moment) => {
    const s = await indexerLookingForTheModel();
    const onItsWay = latch();
    const goOn = latch();
    let identities = 0;
    // The look's first step after the ask: the file's identity, before it finds the run it rides.
    const store = {
      ...s.rig.store,
      async fileIdentity(src: string) {
        if (++identities === 1) {
          onItsWay.release();
          if (moment === "while it is on its way to the run") await goOn.ready;
        }
        return s.rig.store.fileIdentity(src);
      },
    } as unknown as Store;
    if (moment === "before the ask") {
      pressCancel();
      await s.startUp;
    }
    const asked = runWhisper(s.rig.ctx({ store, speechPurpose: "look" }), s.source, undefined, "en")
      .then((t) => (t.words.length > 0 ? "words" : "no words"))
      .catch(String);
    try {
      if (moment === "right after the ask") pressCancel();
      await Promise.race([onItsWay.ready, asked]);
      if (moment === "while it is on its way to the run") {
        pressCancel();
        await s.startUp;
        goOn.release();
      }
      const measured = backgroundTurn("loudness").then((done) => done?.());
      await reached(measured, asked, "the look naming the language");
      if (moment === "after it joined the run") pressCancel();
      s.letItLook.release();

      const cancelled = expect.stringMatching(/speech model download cancelled/);
      const askedAfter = moment === "before the ask";
      expect({ look: await asked, indexer: await s.indexer, fetchedFrom: s.fetchedFrom }).toEqual({
        look: askedAfter ? "words" : cancelled,
        indexer: cancelled,
        fetchedFrom: askedAfter ? [2, 2] : [2],
      });
    } finally {
      goOn.release();
      s.letItLook.release();
      await Promise.allSettled([asked, s.indexer]);
    }
  });
});
