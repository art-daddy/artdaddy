// The person's Cancel of the speech model's download ends only what was asked for before it (art-daddy/backlog#987). A
// request made after the Cancel gets its words, whichever running job it joins: a run that Cancel ended is no answer to
// it, so it asks again, and the download goes on from the part it kept. A request that was already riding a run when the
// Cancel was pressed is stopped by it, as the run's own request is, and nothing is fetched again for it.
// Driven through the REAL paths (the indexer's run, a look's transcript, a batch of clips, the model's install) with a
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
import { freshSource, MODEL, speechRig } from "../test/speechRig";
import type { ClientToolContext } from "./context";
import { buildTranscript } from "./inspect";
import { __resetModelDecline } from "./modelDecline";
import {
  __resetModelDownloads,
  __setDownloadPolicy,
  ensureTranscripts,
  ensureWhisperModel,
  PATIENT_DOWNLOAD,
  peekTranscript,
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

afterEach(() => {
  __resetModelDownloads();
  __resetModelDecline();
  __resetWorkGate();
  __setDownloadPolicy(PATIENT_DOWNLOAD);
  vi.unstubAllGlobals();
});

/** The model is not on this PC; an earlier download kept two of its six bytes. The app's start-up download is under way
 *  (its first answer never comes), and the indexer's run of `source` has its turn and is looking whether the model is
 *  on the disk: that look ends when the test lets it. */
async function indexerLookingForTheModel() {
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
  const indexer = runWhisper(rig.ctx({ store: indexerDisk, background: true }), source)
    .then(() => "words")
    .catch(String)
    .finally(() => turn?.());
  await reached(looking.ready, indexer, "the indexer's run");
  return { rig, source, startUp, indexer, letItLook, fetchedFrom };
}

/** The person's Cancel on the model's progress line. */
function pressCancel(): void {
  const cancel = useModelDownload.getState().cancel;
  if (!cancel) throw new Error("the speech model's Cancel was not on the screen");
  cancel();
}

/** The rig's disk, telling the test when a request has its scratch name: the last step before it joins a run. */
function diskSeenJoining(rig: Rig): { store: Store; joining: Promise<void> } {
  const at = latch();
  const store = {
    ...rig.store,
    prepareWork: async (rel: string) => {
      if (rel.startsWith("transcribe/")) at.release();
      return rig.store.prepareWork(rel);
    },
  } as unknown as Store;
  return { store, joining: at.ready.then(() => setImmediate()).then(() => undefined) };
}

/** inspect_media's transcript of the whole file, as the assistant asks for it. */
const look = (rig: Rig, store: Store, source: string) =>
  buildTranscript(rig.ctx({ store }), source, {
    start: null,
    end: null,
    duration: 10,
    language: "",
    wordTimestamps: true,
    waitMs: 10_000,
  });

describe("the model download's Cancel, and a request that joins a run it ended", () => {
  it("gives a look asked for after the Cancel the file's words, from the part the download kept", async () => {
    const s = await indexerLookingForTheModel();
    pressCancel();
    expect(await s.startUp).toMatch(/speech model download cancelled/);

    const disk = diskSeenJoining(s.rig);
    const asked = look(s.rig, disk.store, s.source);
    await reached(disk.joining, asked, "the look");
    s.letItLook.release();

    expect({
      look: await asked,
      indexer: await s.indexer,
      fetchedFrom: s.fetchedFrom,
    }).toMatchObject({
      look: { segments: [[`clip of ${s.source.split("/").pop()}`, 0, 1]] },
      // The indexer's run was looking for the model when the Cancel was pressed: that one stays stopped.
      indexer: expect.stringMatching(/speech model download cancelled/),
      fetchedFrom: [2, 2],
    });
  });

  it("gives a batch of clips asked for after the Cancel its words, through the batch's own join", async () => {
    const s = await indexerLookingForTheModel();
    pressCancel();
    await s.startUp;

    const disk = diskSeenJoining(s.rig);
    const asked = ensureTranscripts(s.rig.ctx({ store: disk.store }), [s.source]);
    await reached(disk.joining, asked, "the batch");
    s.letItLook.release();

    const [outcome] = await asked;
    expect({
      outcome: outcome.ok ? "words" : String(outcome.error),
      kept: (await peekTranscript(s.rig.ctx(), s.source)) !== null,
      fetchedFrom: s.fetchedFrom,
    }).toEqual({ outcome: "words", kept: true, fetchedFrom: [2, 2] });
  });

  it("stops a look that was already riding the run when the Cancel was pressed, and fetches nothing again", async () => {
    const s = await indexerLookingForTheModel();
    const disk = diskSeenJoining(s.rig);
    const asked = look(s.rig, disk.store, s.source);
    await reached(disk.joining, asked, "the look");

    pressCancel();
    s.letItLook.release();

    expect({
      look: await asked,
      indexer: await s.indexer,
      fetchedFrom: s.fetchedFrom,
    }).toMatchObject({
      look: { status: "failed", error: expect.stringMatching(/speech model download cancelled/) },
      indexer: expect.stringMatching(/speech model download cancelled/),
      fetchedFrom: [2],
    });
  });
});
