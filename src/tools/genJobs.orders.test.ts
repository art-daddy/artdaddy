import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability/sentry", () => ({
  correlationBody: () => ({ project_id: "p1", transcript_id: "t1" }),
  identifyUser: async () => undefined,
}));
// The beacon for "left running" is checked, not sent: a real one would be one more call to the fake server.
vi.mock("../api/appEvents", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportAppError: vi.fn(),
}));

import { setClerkTokenProvider, verifyAccess } from "../api/auth";
import { callAiProxy, toB64 } from "../api/ai";
import { reportAppError } from "../api/appEvents";
import { apiBase } from "../api/config";
import { setSessionUserReader } from "../api/exportOwner";
import { rateLimitConfig, SessionExpiredError } from "../api/http";
import { identityChanged } from "../api/identity";
import {
  __resetOrderPolling,
  LOST_SUBMIT_GRACE_MS,
  orderPolling,
  OrderCollectedError,
  OrderExpiredError,
  OrderFailedError,
  OrderNotFoundError,
} from "../api/orders";
import { __testing as gate, holdUntilVerified, sessionSettled } from "../api/sessionGate";
import { clearUsage, getUsage, refreshUsage } from "../api/usage";
import billingFixtures from "../billing/fixtures/server.json";
import { DISCORD_URL } from "../lib/community";
import {
  CREDIT_LIMIT,
  isCreditRefusal,
  MORE_ON_THE_CREDITS_PAGE,
  NO_OTHER_WAY,
  wordsToSay,
} from "../lib/outOfCredits";
import { setPreviewAudioRunner } from "../preview/conformAudio";
import { APP_SESSION, JobLedgerUnreadableError, JobRecordError } from "../project/jobLedger";
import {
  __resetJobNotes,
  pendingJobNotes,
  registerJobSink,
  SETTLE_WINDOW_MS,
  type SettledJob,
} from "../store/jobNotes";
import {
  __resetWakeHost,
  admitWordsWake,
  registerPendingWords,
  wakeBeginTurn,
  wakeEndTurn,
  wakeTargetOf,
  wakeViewOf,
  type Settled,
} from "../store/speechWakeHost";
import { deferred } from "../test/billingKit";
import { FakeOrderServer, STORAGE } from "../test/orderServer";
import { resetTestDocuments } from "../test/timelineKit";
import { waysAround } from "../test/waysAround";
import {
  __resetProjectJobs,
  openProjectJobs,
  reconcileGenerations,
  submitGeneration,
  whenGenerationsSettle,
  type GenerationRunContext,
} from "./genJobs";
import { decodeImages } from "./generationResults";
import { endProjectSession } from "./coordinator";
import type { ClientToolContext } from "./context";
import * as importModule from "./import";
import { pendingMediaState, registerPendingClip } from "./import";
import { unresolvedRef } from "./refState";
import { joinPath, ProjectStoreAccess, type DirEntry, type FsLike } from "./store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const ID = "0123456789abcdef0123456789abcdef";
const PREVIOUS = "a-previous-launch";

class Fs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  /** The next this-many writes of a file fail, as a locked file or a busy disk does for a moment. */
  failWrites = 0;
  /** The next this-many reads of a text file fail with an I/O error. */
  failReads = 0;
  async exists(p: string): Promise<boolean> {
    const n = joinPath(p);
    return this.files.has(n) || this.bytes.has(n);
  }
  async readTextFile(p: string): Promise<string> {
    if (this.failReads > 0) {
      this.failReads -= 1;
      throw new Error("EIO: i/o error");
    }
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(joinPath(p), c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const v = this.bytes.get(joinPath(p));
    if (!v) throw new Error("ENOENT");
    return v;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      throw new Error("EBUSY: resource busy or locked");
    }
    this.bytes.set(joinPath(p), b);
  }
  async readDir(): Promise<DirEntry[]> {
    return [];
  }
  async mkdir(): Promise<void> {}
  async remove(p: string): Promise<void> {
    this.files.delete(joinPath(p));
    this.bytes.delete(joinPath(p));
  }
}

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0,
]);
const VIDEO = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 1, 2]);
const PCM = new Uint8Array(48_000); // one second of 24 kHz mono 16-bit silence
const MUSIC = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4, 5, 6]);

const ANSWERS: Record<string, unknown> = {
  generate_image: {
    result: { ok: true, count: 1 },
    media: [{ b64: toB64(PNG), ext: ".png", kind: "image" }],
  },
  generate_video: {
    result: { ok: true, count: 1 },
    media: [{ b64: toB64(VIDEO), ext: ".mp4", kind: "video" }],
  },
  voiceover: { result: { ok: true, pcm_b64: toB64(PCM), mime: "audio/l16; rate=24000" } },
  music: { result: { ok: true, audio_b64: toB64(MUSIC), format: "wav", lyrics: "la la" } },
};

let fs: Fs;
let store: ProjectStoreAccess;
let server: FakeOrderServer;
let sleeps: number[];
const realTransientBackoff = rateLimitConfig.transientBackoffS;

const clips = async (): Promise<Any[]> =>
  JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json"))).clips;
const jobs = async (): Promise<Any[]> =>
  JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/jobs.json"))).jobs;

beforeEach(() => {
  clearUsage();
  vi.mocked(reportAppError).mockClear();
  fs = new Fs();
  store = new ProjectStoreAccess(DIR, fs);
  server = new FakeOrderServer();
  server.behaviour.response = (proxy) => ANSWERS[proxy] ?? ANSWERS.generate_image;
  sleeps = [];
  orderPolling.sleep = async (ms: number) => {
    sleeps.push(ms);
    if (sleeps.length > 300) throw new Error("the test ran out of patience: the code kept asking");
  };
  rateLimitConfig.transientBackoffS = 0.001;
  setClerkTokenProvider(async () => "tok");
  setPreviewAudioRunner(async () => null);
  vi.stubGlobal("fetch", server.fetch);
});

afterEach(async () => {
  __resetProjectJobs();
  __resetJobNotes();
  __resetOrderPolling();
  rateLimitConfig.transientBackoffS = realTransientBackoff;
  setClerkTokenProvider(null);
  clearUsage();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await resetTestDocuments();
});

/** What a generation tool does with the context it is given. */
const imageRun = (ctx: GenerationRunContext) =>
  callAiProxy(
    "generate_image",
    { args: { prompt: "a van" }, media: {}, order_id: ctx.orderId },
    undefined,
    { onOrder: ctx.orderAccepted },
  ).then((dto) => decodeImages(dto));

const submitImage = (extra: Partial<Parameters<typeof submitGeneration>[0]> = {}) =>
  submitGeneration({
    store,
    work: undefined,
    tool: "generate_image",
    label: "an image",
    mediaKind: "image",
    count: 1,
    filename: () => "van.png",
    origin: { chatSessionId: "t1", branchId: 0, executionId: 1 } as Any,
    run: imageRun,
    ...extra,
  });

describe("a generation sent as an order", () => {
  it("lands the file, settles the job and confirms receipt, in that order", async () => {
    const seenAtConfirm: { status?: string; size?: number }[] = [];
    server.onAck = () => {
      const [row] = JSON.parse(fs.files.get(joinPath(DIR, "internals/library.json"))!).clips;
      seenAtConfirm.push({ status: row.status, size: row.size_bytes });
    };
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();

    const [row] = await clips();
    expect(row).toMatchObject({ id: media_refs[0] });
    expect(row.status).toBeUndefined();
    expect(await fs.readBytes(joinPath(DIR, `library/${media_refs[0]}.png`))).toEqual(PNG);
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "done", tool: "generate_image", started_by: "chat" });
    expect(job.order_id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect([...server.orders.keys()]).toEqual([job.order_id]);
    expect(server.orders.get(job.order_id)?.state).toBe("collected");
    expect(seenAtConfirm).toEqual([{ status: undefined, size: PNG.length }]);
    expect(pendingJobNotes(DIR).map((n) => [n.status, n.startedBy])).toEqual([["done", "chat"]]);
  });

  it("writes the order number into the ledger BEFORE the paid call goes out", async () => {
    let atCall: Any;
    await submitImage({
      run: async (ctx) => {
        atCall = (await jobs()).find((j) => j.order_id === ctx.orderId);
        return imageRun(ctx);
      },
    });
    await whenGenerationsSettle();
    expect(atCall).toMatchObject({ status: "running", tool: "generate_image", started_by: "chat" });
  });

  it("gives every generation its own order number", async () => {
    await submitImage();
    await submitImage({ filename: () => "van2.png" });
    await whenGenerationsSettle();
    expect(new Set((await jobs()).map((j) => j.order_id)).size).toBe(2);
  });

  it("fails the job with the server's own words when the order failed, and confirms nothing", async () => {
    server.behaviour.outcome = "failed";
    server.behaviour.failure = {
      code: "provider_refused",
      message: "Azure refused it.",
      retryable: false,
    };
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();
    expect((await clips())[0]).toMatchObject({
      id: media_refs[0],
      status: "failed",
      error: "Azure refused it.",
    });
    expect((await jobs())[0]).toMatchObject({ status: "failed", error: "Azure refused it." });
    expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
    expect(pendingJobNotes(DIR).map((n) => n.status)).toEqual(["failed"]);
  });

  it("is served as before by a server that answers inline, and confirms nothing", async () => {
    server.behaviour.orders = false;
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done" });
    expect(server.calls.some((c) => c.includes("/orders"))).toBe(false);
  });

  it("does not confirm a result it could not land", async () => {
    const huge = new Uint8Array(PNG); // a PNG header declaring 60000 x 60000: more than any decoder will take
    huge.set([0, 0, 0xea, 0x60], 16);
    huge.set([0, 0, 0xea, 0x60], 20);
    server.behaviour.response = () => ({
      result: { ok: true, count: 1 },
      media: [{ b64: toB64(huge), ext: ".png" }],
    });
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "failed" });
    expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
    expect([...server.orders.values()][0].state).toBe("ready");
  });

  it("leaves the job running, and fails nothing, when this build may no longer ask about the order", async () => {
    server.behaviour.pollsUntilDone = 99;
    server.fault(/^GET \/orders/, 1, 426);
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "running" });
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    expect(pendingJobNotes(DIR)).toEqual([]);
  });
});

// What a generation was charged is kept on its job, saved, for the chat's "Credits used by this chat" (agent/toolCredits.ts):
// the server's own figure from the order, nothing for what was never charged, and null (not known) when the app was not told.
describe("what a generation was charged, kept on its job", () => {
  const charged = async () => (await jobs())[0].charged_credits;

  it("is the order's own figure once it is delivered (the fixture's 96)", async () => {
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done", charged_credits: 96 });
  });

  it("is not known while the server says the order's bill is not settled", async () => {
    server.billPending = true;
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0].status).toBe("done");
    expect(await charged()).toBeNull();
  });

  it("is nothing for an order the server failed, as a failed order is never charged", async () => {
    server.behaviour.outcome = "failed";
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0].status).toBe("failed");
    expect(await charged()).toBe(0);
  });

  it("is not known for a result the server lost after it may have charged it", async () => {
    server.behaviour.outcome = "failed";
    server.behaviour.failure = {
      code: "result_lost",
      message: "The finished result could not be found any more.",
    };
    await submitImage();
    await whenGenerationsSettle();
    expect(await charged()).toBeNull();
  });

  it("is nothing for a call the server refused before any order existed", async () => {
    server.fault(/^POST \/ai/, 1, 402);
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0].status).toBe("failed");
    expect(server.orders.size).toBe(0);
    expect(await charged()).toBe(0);
  });

  it("is not known for an answer given inline, which says nothing of what it cost", async () => {
    server.behaviour.orders = false;
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0].status).toBe("done");
    expect(await charged()).toBeNull();
  });

  it("is the order's figure for a generation taken over after the app was closed", async () => {
    await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done", charged_credits: 96 });
  });
});

describe("how long a generation may take", () => {
  const gate = () => {
    let release: () => void = () => undefined;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { open, release };
  };

  it("is not limited while the server holds it as an order, however long it takes", async () => {
    vi.useFakeTimers();
    const hold = gate();
    orderPolling.sleep = async () => hold.open;
    server.behaviour.pollsUntilDone = 2;
    const { media_refs } = await submitImage();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000); // three hours
    expect((await jobs())[0]).toMatchObject({ status: "running" });
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    hold.release();
    await vi.advanceTimersByTimeAsync(1);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done" });
  });

  it("is still limited when the server never got the call and the answer never comes: it asks, hears the server has no such order, asks again after the grace, and gives up", async () => {
    vi.useFakeTimers();
    server.fault(/^POST \/ai/, 1, "hang");
    await submitImage();
    await vi.advanceTimersByTimeAsync(21 * 60_000);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "failed" });
    expect((await jobs())[0].error).toMatch(/never came back/);
    expect(server.calls.filter((c) => c.startsWith("GET /orders"))).toHaveLength(2); // the server said no, twice
    expect(sleeps).toContain(LOST_SUBMIT_GRACE_MS);
    expect(server.orders.size).toBe(0);
    expect(pendingJobNotes(DIR).map((n) => n.status)).toEqual(["failed"]);
  });

  it("does not give up on a call whose answer never came when the server DID take it: it collects the result", async () => {
    vi.useFakeTimers();
    server.fault(/^POST \/ai/, 1, "hang-after");
    const { media_refs } = await submitImage();
    await vi.advanceTimersByTimeAsync(21 * 60_000);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
    expect(await fs.readBytes(joinPath(DIR, `library/${media_refs[0]}.png`))).toEqual(PNG);
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "done" });
    expect(job.error).toBeUndefined();
    expect(server.orders.get(job.order_id)?.state).toBe("collected");
    expect(pendingJobNotes(DIR).map((n) => n.status)).toEqual(["done"]);
  });

  // The laptop sleeps, or the connection is lost, right after the submit: its answer is lost, and nothing can reach the server for
  // hours. The clock that gives up on a call that never answers runs out meanwhile, but the server HAS the order, and has charged it.
  it("does not give up on an order the server took when nothing could reach the server for hours", async () => {
    vi.useFakeTimers();
    orderPolling.sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    server.fault(/^POST \/ai/, 1, "lose-answer");
    server.fault(/^GET \/orders/, 400, "drop");
    const { media_refs } = await submitImage();
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "done" });
    expect(job.error).toBeUndefined();
    expect(server.orders.get(job.order_id)?.state).toBe("collected");
    expect(server.calls.filter((c) => c.startsWith("POST /ai/"))).toHaveLength(1); // never sent again
  });

  it("keeps waiting, with the job running, when it is time to give up but the server cannot be reached to ask", async () => {
    vi.useFakeTimers();
    orderPolling.sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    server.fault(/^POST \/ai/, 1, "hang");
    server.fault(/^GET \/orders/, 1000, "drop");
    const { media_refs } = await submitImage();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect((await jobs())[0]).toMatchObject({ status: "running" });
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    expect(pendingJobNotes(DIR)).toEqual([]);
  });

  it("leaves the job running, and fails nothing, when it is time to give up and this build may no longer ask", async () => {
    vi.useFakeTimers();
    server.fault(/^POST \/ai/, 1, "hang");
    server.fault(/^GET \/orders/, 1, 426);
    const { media_refs } = await submitImage();
    await vi.advanceTimersByTimeAsync(21 * 60_000);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "running" });
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    expect(pendingJobNotes(DIR)).toEqual([]);
  });

  it("gives up with the same words on a tool whose results the app could not bring back, without asking the server", async () => {
    vi.useFakeTimers();
    server.fault(/^POST \/ai/, 1, "hang");
    await submitImage({ tool: "some_other_tool", run: imageRun });
    await vi.advanceTimersByTimeAsync(21 * 60_000);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "failed" });
    expect((await jobs())[0].error).toMatch(/never came back/);
    expect(server.calls.some((c) => c.startsWith("GET /orders"))).toBe(false);
  });
});

// ── the app was closed while the server was making it ─────────────────────────────────────────────────────────────────

/** A generation the previous launch started and the app closed on: its placeholders and its ledger row. */
async function closedMidGeneration(
  tool: string,
  opts: {
    kind?: string;
    count?: number;
    startedBy?: "chat" | "elsewhere" | null;
    filename?: string;
  } = {},
): Promise<string[]> {
  const kind = opts.kind ?? "image";
  const ids = Array.from({ length: opts.count ?? 1 }, (_, i) => `media_gen_old${i}`);
  for (const id of ids)
    await registerPendingClip(store, {
      id,
      filename: opts.filename ?? `old.${kind === "image" ? "png" : "mp4"}`,
      kind,
    });
  await fs.writeTextFile(
    joinPath(DIR, "internals/jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          id: "job-old",
          kind: "generation",
          tool,
          label: "something",
          status: "running",
          media_refs: ids,
          order_id: ID,
          // `null` leaves it out, as a record written before the field existed would
          ...(opts.startedBy === null ? {} : { started_by: opts.startedBy ?? "chat" }),
          started_at: 1000,
          session: PREVIOUS,
        },
      ],
    }),
  );
  return ids;
}

describe("opening a project's job state", () => {
  /** A placeholder whose file is already on disk while its row still says it is being made. */
  async function landedButNotFlipped(): Promise<void> {
    await registerPendingClip(store, { id: "media_gen_landed", filename: "a.png", kind: "image" });
    await fs.writeBytes(joinPath(DIR, "library/media_gen_landed.png"), PNG);
  }

  it("finishes placeholders whose bytes had landed", async () => {
    await landedButNotFlipped();
    await openProjectJobs(store);
    expect(await pendingMediaState(store, "media_gen_landed")).toBe("ready");
  });

  it("does not do that again when the caller has only just done exactly that", async () => {
    await landedButNotFlipped();
    await openProjectJobs(store, { reconciled: true });
    expect(await pendingMediaState(store, "media_gen_landed")).toBe("generating");
  });

  it("still takes over a generation the server holds, whichever way it is opened", async () => {
    for (const reconciled of [false, true]) {
      __resetProjectJobs();
      fs = new Fs();
      store = new ProjectStoreAccess(DIR, fs);
      server.orders.clear();
      const ids = await closedMidGeneration("generate_image");
      server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
      await openProjectJobs(store, { reconciled });
      await whenGenerationsSettle();
      expect(await pendingMediaState(store, ids[0])).toBe("ready");
    }
  });

  it("is cached for the launch: a second open is the same job state, and settled orders are not asked about again", async () => {
    await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    const first = await openProjectJobs(store);
    await whenGenerationsSettle();
    server.calls.length = 0;
    expect(await openProjectJobs(store)).toBe(first);
    await whenGenerationsSettle();
    expect(server.calls).toEqual([]);
  });
});

// ── a placeholder nothing is making any more ──────────────────────────────────────────────────────────────────────────

describe("a placeholder nothing is making any more", () => {
  /** A job that failed after its project had closed: the ledger row says so, but the catalog flip was refused, so the clip is still
   *  "being made". */
  async function failedWhileClosed(id: string, error?: string): Promise<void> {
    await registerPendingClip(store, { id, filename: "late.png", kind: "image" });
    await fs.writeTextFile(
      joinPath(DIR, "internals/jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "job-late",
            kind: "generation",
            tool: "generate_image",
            label: "an image",
            status: "failed",
            ...(error ? { error } : {}),
            media_refs: [id],
            started_at: 1,
            ended_at: 2,
            session: APP_SESSION,
          },
        ],
      }),
    );
  }

  it("is failed with the job's own reason when the project is opened, instead of spinning for ever", async () => {
    await failedWhileClosed("media_gen_late", "the provider refused this");
    await openProjectJobs(store);
    expect(await pendingMediaState(store, "media_gen_late")).toBe("failed");
    expect((await clips())[0].error).toBe("the provider refused this");
  });

  it("is failed with a plain sentence when no record of the job is left", async () => {
    await registerPendingClip(store, { id: "media_gen_lost", filename: "lost.png", kind: "image" });
    await openProjectJobs(store);
    expect(await pendingMediaState(store, "media_gen_lost")).toBe("failed");
    expect((await clips())[0].error).toMatch(/did not finish/i);
    expect((await clips())[0].error).toMatch(/charged/i);
  });

  it("is failed even when the project's job state was opened before and is cached", async () => {
    const ledger = await openProjectJobs(store);
    await failedWhileClosed("media_gen_late", "the provider refused this");
    await reconcileGenerations(store);
    expect(await openProjectJobs(store)).toBe(ledger);
    expect(await pendingMediaState(store, "media_gen_late")).toBe("failed");
  });

  it("is left alone while a job of this launch is making it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { media_refs } = await submitImage({ run: async (ctx) => (await held, imageRun(ctx)) });
    await reconcileGenerations(store);
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    release();
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
  });

  it("is left alone while the server is still making what an earlier launch asked for", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.behaviour.pollsUntilDone = 5;
    server.seed(ID, "generate_image", "running", ANSWERS.generate_image);
    await openProjectJobs(store);
    expect(await pendingMediaState(store, ids[0])).toBe("generating");
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, ids[0])).toBe("ready");
  });

  it("is not failed when its file has arrived: that is finished, not lost", async () => {
    await registerPendingClip(store, { id: "media_gen_landed", filename: "a.png", kind: "image" });
    await fs.writeBytes(joinPath(DIR, "library/media_gen_landed.png"), PNG);
    await reconcileGenerations(store);
    expect(await pendingMediaState(store, "media_gen_landed")).not.toBe("failed");
  });

  it("never touches a clip that is not a generation in progress", async () => {
    await fs.writeTextFile(
      joinPath(DIR, "internals/library.json"),
      JSON.stringify({
        version: 1,
        folders: [],
        clips: [
          {
            id: "imported",
            filename: "i.mp4",
            path: "library/i.mp4",
            kind: "video",
            added_by: "import",
          },
          {
            id: "ready_gen",
            filename: "g.png",
            path: "library/g.png",
            kind: "image",
            added_by: "generation",
          },
          {
            id: "other_failed",
            filename: "f.png",
            path: "library/f.png",
            kind: "image",
            added_by: "generation",
            status: "failed",
            error: "earlier",
          },
          {
            id: "imported_pending",
            filename: "p.mp4",
            path: "library/p.mp4",
            kind: "video",
            status: "generating",
            added_by: "import",
          },
        ],
      }),
    );
    await openProjectJobs(store);
    const after = Object.fromEntries((await clips()).map((c) => [c.id, c]));
    expect(after.imported.status).toBeUndefined();
    expect(after.ready_gen.status).toBeUndefined();
    expect(after.other_failed).toMatchObject({ status: "failed", error: "earlier" });
    expect(after.imported_pending.status).toBe("generating");
  });

  it("is left alone, and nothing is concluded, when the project's job record cannot be read", async () => {
    await registerPendingClip(store, { id: "media_gen_maybe", filename: "m.png", kind: "image" });
    const jobsFile = joinPath(DIR, "internals/jobs.json");
    await fs.writeTextFile(
      jobsFile,
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "job-live",
            kind: "generation",
            tool: "generate_image",
            label: "an image",
            status: "running",
            media_refs: ["media_gen_maybe"],
            started_at: 1,
            session: "another-launch",
          },
        ],
      }),
    );
    const realRead = fs.readTextFile.bind(fs);
    fs.readTextFile = async (p: string) => {
      if (p === jobsFile) throw new Error("EACCES: the file is locked");
      return realRead(p);
    };
    await openProjectJobs(store);
    // What the unreadable file says about this clip is unknown: it may well be a generation that is still running.
    expect(
      await pendingMediaState(store, "media_gen_maybe"),
      "a placeholder was failed on the strength of a record nobody could read",
    ).toBe("generating");
    const refusal = await reconcileGenerations(store).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(JobLedgerUnreadableError);
    expect((refusal as JobLedgerUnreadableError).reason).toContain("EACCES: the file is locked");
    expect(await pendingMediaState(store, "media_gen_maybe")).toBe("generating");
  });

  it("says the finished file is missing, and not that the job never finished, when its own record says it was done", async () => {
    await registerPendingClip(store, { id: "media_gen_gone", filename: "gone.png", kind: "image" });
    await fs.writeTextFile(
      joinPath(DIR, "internals/jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "job-done",
            kind: "generation",
            tool: "generate_image",
            label: "an image",
            status: "done",
            media_refs: ["media_gen_gone"],
            started_at: 1,
            ended_at: 2,
            session: APP_SESSION,
          },
        ],
      }),
    );
    await openProjectJobs(store);
    expect(await pendingMediaState(store, "media_gen_gone")).toBe("failed");
    const [row] = await clips();
    expect(row.error).toMatch(/could not be found in the project/);
    expect(row.error).not.toMatch(/did not finish/);
  });

  it("does every placeholder of the project in one go", async () => {
    for (const id of ["media_gen_a", "media_gen_b", "media_gen_c"])
      await registerPendingClip(store, { id, filename: `${id}.png`, kind: "image" });
    await openProjectJobs(store);
    expect(
      await Promise.all(
        ["media_gen_a", "media_gen_b", "media_gen_c"].map((id) => pendingMediaState(store, id)),
      ),
    ).toEqual(["failed", "failed", "failed"]);
  });
});

// ── what ends a generation that is being waited for ───────────────────────────────────────────────────────────────────

describe("a generation still being waited for", () => {
  const verdicts: [string, (orderId: string) => Error][] = [
    ["the server has no such order", (id) => new OrderNotFoundError(id)],
    ["the result expired uncollected", () => new OrderExpiredError()],
    ["the result was already taken", () => new OrderCollectedError()],
    [
      "the order failed",
      () => new OrderFailedError("Azure refused it.", "provider_refused", false),
    ],
  ];

  it.each(verdicts)(
    "is ended, with the placeholders failed and the server's own words, when %s",
    async (_label, make) => {
      const { media_refs } = await submitImage({
        run: async (ctx) => {
          ctx.orderAccepted();
          throw make(ctx.orderId);
        },
      });
      await whenGenerationsSettle();
      const row = (await jobs())[0];
      expect(row.status).toBe("failed");
      expect(row.error).toBe(make(row.order_id).message);
      expect(await pendingMediaState(store, media_refs[0])).toBe("failed");
    },
  );

  it.each([
    ["the connection drops", () => new TypeError("Failed to fetch")],
    ["something this build cannot make sense of", () => new Error("500: boom")],
  ])(
    "is left running, not failed, when %s: that is not the server's verdict",
    async (_label, make) => {
      const { media_refs } = await submitImage({
        run: async (ctx) => {
          ctx.orderAccepted();
          throw make();
        },
      });
      await whenGenerationsSettle();
      expect((await jobs())[0]).toMatchObject({ status: "running" });
      expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    },
  );
});

// ── whose generation it is ────────────────────────────────────────────────────────────────────────────────────────────

describe("whose generation it is", () => {
  const A = "user_account_a";
  const B = "user_account_b";
  afterEach(() => setSessionUserReader(null));

  /** The closed-on generation of ``closedMidGeneration``, stamped as sent by ``owner`` to ``api`` (a record from before this was
   *  kept has neither). */
  async function stampedClosedOn(stamp: { owner?: string; api?: string }): Promise<string[]> {
    const ids = await closedMidGeneration("generate_image");
    const file = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/jobs.json")));
    Object.assign(file.jobs[0], stamp);
    await fs.writeTextFile(joinPath(DIR, "internals/jobs.json"), JSON.stringify(file));
    return ids;
  }

  it("is recorded with the job, with the server it was sent to", async () => {
    setSessionUserReader(() => A);
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ owner: A, api: apiBase() });
  });

  it("is not invented when nobody is known", async () => {
    setSessionUserReader(() => null);
    await submitImage();
    await whenGenerationsSettle();
    expect("owner" in (await jobs())[0]).toBe(false);
  });

  it.each([
    ["another account", { owner: A }, () => setSessionUserReader(() => B)],
    [
      "another server",
      { api: "https://some-other-server.example" },
      () => setSessionUserReader(() => A),
    ],
  ])(
    "is not written off on a 'no such order' asked as %s: that is no verdict about the order, which is left for its owner",
    async (_label, stamp, signIn) => {
      const ids = await stampedClosedOn(stamp);
      signIn();
      await openProjectJobs(store); // the server has no such order for whoever is asking
      await whenGenerationsSettle();
      expect((await jobs())[0]).toMatchObject({ status: "running" });
      expect(await pendingMediaState(store, ids[0])).toBe("generating");
      expect(vi.mocked(reportAppError)).toHaveBeenCalledWith(
        expect.stringMatching(/generation_left_running/),
      );
    },
  );

  it("is still written off on a 'no such order' when the account and server are the ones it was sent as", async () => {
    const ids = await stampedClosedOn({ owner: A, api: apiBase() });
    setSessionUserReader(() => A);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "interrupted" });
    expect(await pendingMediaState(store, ids[0])).toBe("failed");
  });

  it("is still written off on a 'no such order' sent to the production server by its earlier name, which is the same server", async () => {
    // An earlier app recorded the hosting provider's own name; this one reaches the same server by ours.
    expect(apiBase()).toBe("https://api.artdaddy.app");
    const ids = await stampedClosedOn({
      owner: A,
      api: "https://akaru-server.ambitioustree-4d826744.centralindia.azurecontainerapps.io",
    });
    setSessionUserReader(() => A);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "interrupted" });
    expect(await pendingMediaState(store, ids[0])).toBe("failed");
  });

  it("is still written off for a job from before the owner was kept, and when nobody can say who is asking now", async () => {
    // A job from before the owner was kept is asked about by anyone; a job WITH an owner is asked about by nobody we can name.
    for (const [stamp, asking] of [
      [{}, A],
      [{}, null],
      [{ owner: A }, null],
    ] as const) {
      __resetProjectJobs();
      fs = new Fs();
      store = new ProjectStoreAccess(DIR, fs);
      const ids = await stampedClosedOn(stamp);
      setSessionUserReader(() => asking);
      await openProjectJobs(store);
      await whenGenerationsSettle();
      expect((await jobs())[0], JSON.stringify({ stamp, asking })).toMatchObject({
        status: "interrupted",
      });
      expect(await pendingMediaState(store, ids[0])).toBe("failed");
    }
  });

  it("is respected by a generation still being waited for: signing in as someone else does not write off a paid order", async () => {
    setSessionUserReader(() => A);
    const { media_refs } = await submitImage({
      run: async (ctx) => {
        ctx.orderAccepted();
        setSessionUserReader(() => B); // the person signs in as someone else while the server makes it
        throw new OrderNotFoundError(ctx.orderId);
      },
    });
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "running", owner: A });
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
  });

  it("is not in the way of the verdict the account that sent it gets", async () => {
    setSessionUserReader(() => A);
    const { media_refs } = await submitImage({
      run: async (ctx) => {
        ctx.orderAccepted();
        throw new OrderNotFoundError(ctx.orderId);
      },
    });
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "failed" });
    expect(await pendingMediaState(store, media_refs[0])).toBe("failed");
  });

  // The app as it runs on the desktop: a request of an account goes out only for the account it belongs to, and only once the
  // server has confirmed that one as signed in (api/sessionGate.ts).
  describe("once someone else signs in on this PC", () => {
    /** Every request about the order, in turn, and whose token it carried ("nobody": the private link takes none). */
    let asked: string[];
    /** Long enough for anything that was going to be asked or landed to have been. */
    const quiet = () => new Promise((resolve) => setTimeout(resolve, 30));

    async function signIn(account: string): Promise<void> {
      identityChanged();
      const claims = JSON.stringify({ sub: account, iat: 1, exp: 4_000_000_000 });
      const token = `h.${Buffer.from(claims).toString("base64url")}.s`;
      setClerkTokenProvider(async () => token);
      setSessionUserReader(() => account);
      await verifyAccess();
      sessionSettled("verified");
    }

    beforeEach(() => {
      asked = [];
      const orders = server.fetch;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url.endsWith("/auth/verify")) return new Response('{"ok":true}');
        const token = new Headers(init?.headers).get("Authorization");
        const who = token
          ? JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub
          : "nobody";
        if (url.startsWith(STORAGE)) asked.push(`download, ${who}`);
        else if (url.includes("/orders/"))
          asked.push(`${url.endsWith("/ack") ? "confirm" : "poll"}, ${who}`);
        return orders(url, init);
      });
      holdUntilVerified();
    });
    afterEach(() => gate.reset());

    it.each([
      ["the server still holds", false],
      ["had landed but was not confirmed when the app closed", true],
    ])(
      "leaves a result that %s for its owner, who gets it when they are back",
      async (_, landed) => {
        const ids = await stampedClosedOn({ owner: A, api: apiBase() });
        if (landed) {
          await fs.writeBytes(joinPath(DIR, `library/${ids[0]}.png`), PNG);
          const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
          delete cat.clips[0].status;
          await fs.writeTextFile(joinPath(DIR, "internals/library.json"), JSON.stringify(cat));
        }
        const order = server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
        await signIn(B);
        await openProjectJobs(store);
        await quiet();
        expect(asked).toEqual([]);
        expect(order.state).toBe("ready");
        expect((await jobs())[0]).toMatchObject({ status: "running" });
        expect(pendingJobNotes(DIR)).toEqual([]);

        await signIn(A);
        await whenGenerationsSettle();
        expect(asked).toEqual(
          landed ? [`confirm, ${A}`] : [`poll, ${A}`, "download, nobody", `confirm, ${A}`],
        );
        expect(order.state).toBe("collected");
        expect((await jobs())[0]).toMatchObject({ status: "done", media_refs: ids });
        expect(await pendingMediaState(store, ids[0])).toBe("ready");
      },
    );

    it("stops asking about a generation in the middle of the wait, and collects it for its owner later", async () => {
      server.behaviour.pollsUntilDone = 3;
      await signIn(A);
      let pauses = 0;
      orderPolling.sleep = async () => {
        pauses += 1;
        if (pauses > 20) throw new Error("the code kept asking");
        if (pauses === 2) await signIn(B);
      };
      const { media_refs } = await submitImage();
      await quiet();
      expect(asked).toEqual([`poll, ${A}`, `poll, ${A}`]);
      expect((await jobs())[0]).toMatchObject({ status: "running", owner: A });
      expect(await pendingMediaState(store, media_refs[0])).toBe("generating");

      await signIn(A);
      await whenGenerationsSettle();
      expect(asked.slice(2)).toEqual([`poll, ${A}`, "download, nobody", `confirm, ${A}`]);
      expect((await jobs())[0]).toMatchObject({ status: "done" });
      expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
    });

    /** As the app signs out (useAuth.markLocked): the gate refuses the session and the sign-in moves on. */
    function signOut(): void {
      setClerkTokenProvider(async () => null);
      sessionSettled("refused");
      clearUsage();
    }

    it.each([
      ["generate_image", "image", "png", "generate_image"],
      ["generate_video", "video", "mp4", "generate_video"],
      ["generate_voiceover", "audio", "wav", "voiceover"],
      ["generate_music", "audio", "wav", "music"],
    ])(
      "gives a %s whose submit's reply was lost as its owner signed out the grace once they are back, and sends it once",
      async (tool, kind, ext, proxy) => {
        await signIn(A);
        const orders = globalThis.fetch;
        let order = "";
        let posts = 0;
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
          if (!url.includes("/ai/")) return orders(url, init);
          posts += 1;
          order = JSON.parse(String(init?.body)).order_id;
          signOut();
          throw new TypeError("Failed to fetch"); // the reply is lost while the server is still taking the call in
        });
        orderPolling.sleep = async (ms) => {
          if (ms === LOST_SUBMIT_GRACE_MS) server.seed(order, proxy, "ready", ANSWERS[proxy]);
        };
        const { media_refs } = await submitImage({
          tool,
          mediaKind: kind,
          filename: () => `out.${ext}`,
          run: (ctx) =>
            callAiProxy(proxy, { args: {}, media: {}, order_id: ctx.orderId }).then(() => []),
        });
        await quiet();
        expect((await jobs())[0]).toMatchObject({ status: "running", owner: A });

        await signIn(A);
        await whenGenerationsSettle();
        expect(posts).toBe(1);
        expect(asked).toEqual([`poll, ${A}`, `poll, ${A}`, "download, nobody", `confirm, ${A}`]);
        expect((await jobs())[0]).toMatchObject({ status: "done" });
        expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
        expect(server.orders.get(order)?.state).toBe("collected");
      },
    );

    it("starts the grace again for a project come back to when its owner signs out in the middle of it", async () => {
      const ids = await stampedClosedOn({ owner: A, api: apiBase() }); // the server has not taken the call in yet
      await signIn(A);
      let graces = 0;
      orderPolling.sleep = async (ms) => {
        if (ms !== LOST_SUBMIT_GRACE_MS) return;
        graces += 1;
        if (graces === 1) signOut();
        else server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
      };
      await openProjectJobs(store);
      await quiet();
      expect((await jobs())[0]).toMatchObject({ status: "running" });

      await signIn(A);
      await whenGenerationsSettle();
      expect(asked).toEqual([
        `poll, ${A}`,
        `poll, ${A}`,
        `poll, ${A}`,
        "download, nobody",
        `confirm, ${A}`,
      ]);
      expect((await jobs())[0]).toMatchObject({ status: "done", media_refs: ids });
    });

    it("records nothing for a generation asked for under a session the server then refuses", async () => {
      const submitted = submitImage().catch((e: unknown) => e);
      await quiet();
      sessionSettled("refused");
      const outcome = await submitted;
      expect(server.calls).toEqual([]);
      expect(fs.files.has(joinPath(DIR, "internals/jobs.json"))).toBe(false);
      expect(outcome).toBeInstanceOf(SessionExpiredError);
    });
  });
});

// ── what coming back to many finished generations costs ────────────────────────────────────────────────────────────────

describe("taking over several generations at once", () => {
  it("fetches and lands at most as many at once as live generations do, and gets through them all", async () => {
    const ids: string[] = [];
    const jobsOnFile: unknown[] = [];
    for (let n = 0; n < 6; n += 1) {
      const id = `media_gen_many${n}`;
      const order = `${ID.slice(0, -1)}${n}`;
      await registerPendingClip(store, { id, filename: `m${n}.png`, kind: "image" });
      ids.push(id);
      jobsOnFile.push({
        id: `job-many${n}`,
        kind: "generation",
        tool: "generate_image",
        label: "an image",
        status: "running",
        media_refs: [id],
        order_id: order,
        started_by: "elsewhere",
        started_at: n,
        session: PREVIOUS,
      });
      server.seed(order, "generate_image", "ready", ANSWERS.generate_image);
    }
    await fs.writeTextFile(
      joinPath(DIR, "internals/jobs.json"),
      JSON.stringify({ version: 1, jobs: jobsOnFile }),
    );
    let downloading = 0;
    let most = 0;
    const real = server.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://storage.test/")) {
        downloading += 1;
        most = Math.max(most, downloading);
        await new Promise((resolve) => setTimeout(resolve, 5));
        try {
          return await real(input, init);
        } finally {
          downloading -= 1;
        }
      }
      return real(input, init);
    });
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(3);
    for (const id of ids) expect(await pendingMediaState(store, id)).toBe("ready");
  });

  it("refreshes the balance once an adopted generation is done: its charge is on the account by then", async () => {
    await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(server.calls).toContain("GET /usage");
  });
});

// ── a job that cannot be recorded is not started ─────────────────────────────────────────────────────────────────────

describe("a generation whose record cannot be saved", () => {
  function jobsFileFails(): void {
    const real = fs.writeTextFile.bind(fs);
    fs.writeTextFile = async (p: string, c: string) => {
      if (p.includes("jobs.json")) throw new Error("disk full");
      return real(p, c);
    };
  }

  it("is not started: no paid call goes out, nothing is left spinning, and the person is told nothing was charged", async () => {
    await openProjectJobs(store);
    jobsFileFails();
    const run = vi.fn(imageRun);
    const error = (await submitImage({ run }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(JobRecordError);
    expect(error.message).toMatch(/nothing was charged/i);
    expect(run).not.toHaveBeenCalled();
    expect(server.calls.filter((c) => c.startsWith("POST /ai/"))).toEqual([]);
    const rows = await clips();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed" });
    expect(rows[0].error).toMatch(/not started/i);
  });

  it("does not leave the next generation unable to start once the disk recovers", async () => {
    await openProjectJobs(store);
    const real = fs.writeTextFile.bind(fs);
    jobsFileFails();
    await expect(submitImage()).rejects.toBeInstanceOf(JobRecordError);
    fs.writeTextFile = real;
    await submitImage();
    await whenGenerationsSettle();
    expect((await jobs()).filter((j) => j.status === "done")).toHaveLength(1);
  });

  it("is refused outright when the file that holds the other jobs cannot be read, and that file is left as it is", async () => {
    await fs.writeTextFile(
      joinPath(DIR, "internals/jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "keep",
            kind: "generation",
            tool: "x",
            label: "x",
            status: "done",
            started_at: 1,
            session: PREVIOUS,
          },
        ],
      }),
    );
    const before = await fs.readTextFile(joinPath(DIR, "internals/jobs.json"));
    const realRead = fs.readTextFile.bind(fs);
    fs.readTextFile = async (p: string) => {
      if (p.includes("jobs.json")) throw new Error("EACCES");
      return realRead(p);
    };
    const run = vi.fn(imageRun);
    await expect(submitImage({ run })).rejects.toBeInstanceOf(JobLedgerUnreadableError);
    expect(run).not.toHaveBeenCalled();
    fs.readTextFile = realRead;
    expect(await fs.readTextFile(joinPath(DIR, "internals/jobs.json"))).toBe(before);
    expect((await clips())[0]).toMatchObject({ status: "failed" });
  });
});

describe("who a generation was started by", () => {
  it("is recorded as someone else when it did not come from this chat, and the chat is not woken for it", async () => {
    await submitImage({ origin: undefined });
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done", started_by: "elsewhere" });
    expect(pendingJobNotes(DIR)).toEqual([]);
  });
});

describe("coming back after the app was closed", () => {
  it("collects a result the server finished while the app was away, and puts it where the placeholder was", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    await openProjectJobs(store);
    await whenGenerationsSettle();

    expect(await pendingMediaState(store, ids[0])).toBe("ready");
    expect(await fs.readBytes(joinPath(DIR, `library/${ids[0]}.png`))).toEqual(PNG);
    expect((await jobs())[0]).toMatchObject({
      id: "job-old",
      status: "done",
      media_refs: ids,
      order_id: ID,
    });
    expect(server.orders.get(ID)?.state).toBe("collected");
    expect(pendingJobNotes(DIR).map((n) => [n.id, n.status, n.startedBy])).toEqual([
      ["job-old", "done", "chat"],
    ]);
  });

  it("goes on waiting for one the server is still making, and collects it when it lands", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.behaviour.pollsUntilDone = 4;
    server.seed(ID, "generate_image", "running", ANSWERS.generate_image);
    await openProjectJobs(store);
    expect((await jobs())[0]).toMatchObject({ status: "running", session: APP_SESSION });
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, ids[0])).toBe("ready");
    expect((await jobs())[0]).toMatchObject({ status: "done" });
  });

  it("waits out a server that is out of reach when the app comes back, and then collects", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    server.fault(/^GET \/orders/, 3, "drop");
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, ids[0])).toBe("ready");
    expect(sleeps.slice(0, 3)).toEqual([2000, 4000, 8000]);
  });

  it("tells the person, and fails the placeholders, when the server failed it", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.behaviour.failure = {
      code: "provider_refused",
      message: "Azure refused it.",
      retryable: false,
    };
    server.seed(ID, "generate_image", "failed");
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await clips())[0]).toMatchObject({
      id: ids[0],
      status: "failed",
      error: "Azure refused it.",
    });
    expect((await jobs())[0]).toMatchObject({ status: "failed", error: "Azure refused it." });
    expect(pendingJobNotes(DIR).map((n) => n.status)).toEqual(["failed"]);
  });

  it("says so, and that it was charged, when the result waited longer than the server keeps it", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "expired");
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, ids[0])).toBe("failed");
    const [job] = await jobs();
    expect(job.status).toBe("failed");
    expect(job.error).toMatch(/seven days/);
    expect(job.error).toMatch(/charged/);
  });

  it("closes the job out the way it always was, with the placeholders failed, when the server has never heard of it", async () => {
    const ids = await closedMidGeneration("generate_image");
    await openProjectJobs(store);
    await whenGenerationsSettle();
    const [job] = await jobs();
    expect(job.status).toBe("interrupted");
    expect(job.error).toMatch(/closed before this finished; it may still have been charged/);
    expect(await pendingMediaState(store, ids[0])).toBe("failed");
    expect(pendingJobNotes(DIR).map((n) => n.status)).toEqual(["failed"]);
    expect(server.calls.filter((c) => c.startsWith("GET /orders"))).toHaveLength(2);
    expect(sleeps).toContain(LOST_SUBMIT_GRACE_MS);
  });

  it("finishes the bookkeeping, and only that, when the app stopped after the file landed and before it said so", async () => {
    const ids = await closedMidGeneration("generate_image");
    // the file had landed: the placeholder is already final, and the server still waits to hear
    await fs.writeBytes(joinPath(DIR, `library/${ids[0]}.png`), PNG);
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    delete cat.clips[0].status;
    await fs.writeTextFile(joinPath(DIR, "internals/library.json"), JSON.stringify(cat));
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    const before = await fs.readBytes(joinPath(DIR, `library/${ids[0]}.png`));
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done" });
    expect(server.orders.get(ID)?.state).toBe("collected");
    expect(server.calls.some((c) => c.startsWith("GET https://storage.test"))).toBe(false); // nothing was downloaded again
    expect(await fs.readBytes(joinPath(DIR, `library/${ids[0]}.png`))).toBe(before);
  });

  it("does not undo a placeholder that already landed when another one of the same job did not", async () => {
    const ids = await closedMidGeneration("generate_image", { count: 2 });
    await fs.writeBytes(joinPath(DIR, `library/${ids[0]}.png`), PNG);
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    delete cat.clips[0].status;
    await fs.writeTextFile(joinPath(DIR, "internals/library.json"), JSON.stringify(cat));
    server.behaviour.failure = { code: "provider_refused", message: "Refused.", retryable: false };
    server.seed(ID, "generate_image", "failed");
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, ids[0])).toBe("ready");
    expect(await pendingMediaState(store, ids[1])).toBe("failed");
  });

  it("only fills the placeholders that are still empty, and leaves one that already landed exactly as it is", async () => {
    const ids = await closedMidGeneration("generate_image", { count: 2 });
    const earlier = new Uint8Array([...PNG.slice(0, 20), 0, 0, 0, 3, ...PNG.slice(24)]); // what landed before the app closed
    const second = new Uint8Array([...PNG.slice(0, 20), 0, 0, 0, 2, ...PNG.slice(24)]);
    await fs.writeBytes(joinPath(DIR, `library/${ids[0]}.png`), earlier);
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    delete cat.clips[0].status;
    await fs.writeTextFile(joinPath(DIR, "internals/library.json"), JSON.stringify(cat));
    server.seed(ID, "generate_image", "ready", {
      result: { ok: true, count: 2 },
      media: [
        { b64: toB64(PNG), ext: ".png", kind: "image" },
        { b64: toB64(second), ext: ".png", kind: "image" },
      ],
    });
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await fs.readBytes(joinPath(DIR, `library/${ids[0]}.png`))).toBe(earlier);
    expect(await fs.readBytes(joinPath(DIR, `library/${ids[1]}.png`))).toEqual(second);
    expect((await jobs())[0]).toMatchObject({ status: "done", media_refs: ids });
    expect(server.orders.get(ID)?.state).toBe("collected");
  });

  it("does not wake the conversation for a failure of something it did not start either", async () => {
    await closedMidGeneration("generate_image", { startedBy: "elsewhere" });
    server.behaviour.failure = {
      code: "provider_refused",
      message: "Azure refused it.",
      retryable: false,
    };
    server.seed(ID, "generate_image", "failed");
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "failed", error: "Azure refused it." });
    expect(pendingJobNotes(DIR)).toEqual([]);
  });

  it("re-muxes a music bed it brings back with the same ffmpeg step the tool uses, when there is an ffmpeg", async () => {
    const REMUXED = new Uint8Array([9, 9, 9, 9]);
    const ran: string[] = [];
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (program: string, args: string[]) => {
            ran.push(program);
            if (program === "ffmpeg") await fs.writeBytes(args[args.length - 1], REMUXED);
            return { code: 0, stdout: "{}", stderr: "" };
          },
        }) as Any,
    );
    await closedMidGeneration("generate_music", { kind: "audio", filename: "x.wav" });
    server.seed(ID, "music", "ready", ANSWERS.music);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(ran).toContain("ffmpeg");
    expect(await fs.readBytes(joinPath(DIR, String((await clips())[0].path)))).toEqual(REMUXED);
    expect((await jobs())[0]).toMatchObject({ status: "done" });
  });

  it("does not wake the conversation for something it did not start", async () => {
    await closedMidGeneration("generate_image", { startedBy: "elsewhere" });
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done" });
    expect(pendingJobNotes(DIR)).toEqual([]);
  });

  it("does not wake the conversation when the record does not say who asked: not knowing is the safe side", async () => {
    await closedMidGeneration("generate_image", { startedBy: null });
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "done" });
    expect(pendingJobNotes(DIR)).toEqual([]);
  });

  it("puts every image of a batch where its own placeholder is", async () => {
    const ids = await closedMidGeneration("generate_image", { count: 2 });
    const second = new Uint8Array([...PNG.slice(0, 20), 0, 0, 0, 2, ...PNG.slice(24)]); // a different image: 1 x 2
    server.seed(ID, "generate_image", "ready", {
      result: { ok: true, count: 2 },
      media: [
        { b64: toB64(PNG), ext: ".png", kind: "image" },
        { b64: toB64(second), ext: ".png", kind: "image" },
      ],
    });
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await fs.readBytes(joinPath(DIR, `library/${ids[0]}.png`))).toEqual(PNG);
    expect(await fs.readBytes(joinPath(DIR, `library/${ids[1]}.png`))).toEqual(second);
    expect((await jobs())[0]).toMatchObject({ status: "done", media_refs: ids });
  });

  it("is told which placeholders the provider returned nothing for, as a live generation is", async () => {
    const ids = await closedMidGeneration("generate_image", { count: 2 });
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image); // one image for two placeholders
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, ids[0])).toBe("ready");
    expect(await pendingMediaState(store, ids[1])).toBe("failed");
    const [job] = await jobs();
    expect(job.status).toBe("done");
    expect(job.error).toMatch(/content filter/);
    expect(server.orders.get(ID)?.state).toBe("collected");
  });

  it("leaves a generation that could never have been an order exactly as it was", async () => {
    await registerPendingClip(store, { id: "media_gen_old0", filename: "old.png", kind: "image" });
    await fs.writeTextFile(
      joinPath(DIR, "internals/jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "plain",
            kind: "generation",
            tool: "generate_image",
            label: "x",
            status: "running",
            media_refs: ["media_gen_old0"],
            started_at: 1,
            session: PREVIOUS,
          },
        ],
      }),
    );
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "interrupted" });
    expect(server.calls).toEqual([]);
  });

  it("asks about each order once, however often the project is opened", async () => {
    await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    await Promise.all([openProjectJobs(store), openProjectJobs(store)]);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(
      server.calls.filter((c) => c.startsWith("POST /orders") && c.endsWith("/ack")),
    ).toHaveLength(1);
  });

  it("brings back every kind of generation the same way the tool would have made it", async () => {
    const cases: [string, string, string, (bytes: Uint8Array) => void][] = [
      ["generate_video", "video", "generate_video", (b) => expect(b).toEqual(VIDEO)],
      [
        "generate_voiceover",
        "audio",
        "voiceover",
        (b) => expect(String.fromCharCode(...b.slice(0, 4))).toBe("RIFF"),
      ],
      ["generate_music", "audio", "music", (b) => expect(b).toEqual(MUSIC)],
    ];
    for (const [tool, kind, proxy, check] of cases) {
      __resetProjectJobs();
      fs = new Fs();
      store = new ProjectStoreAccess(DIR, fs);
      const ids = await closedMidGeneration(tool, {
        kind,
        filename: kind === "audio" ? "x.wav" : "x.mp4",
      });
      server.orders.clear();
      server.seed(ID, proxy, "ready", ANSWERS[proxy]);
      await openProjectJobs(store);
      await whenGenerationsSettle();
      expect(await pendingMediaState(store, ids[0])).toBe("ready");
      const row = (await clips())[0];
      check(await fs.readBytes(joinPath(DIR, String(row.path))));
      if (tool === "generate_voiceover")
        expect(row.source).toMatchObject({ sample_rate: 24000, channels: 1, duration_s: 1 });
      if (tool === "generate_music")
        expect(row.source).toMatchObject({ lyrics: "la la", sample_rate: 48000 });
      expect((await jobs())[0]).toMatchObject({ status: "done" });
    }
  });

  it("gives up on a result it cannot read, says why, and keeps the order for the support to find", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ["not", "a", "result"]);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "failed" });
    expect((await jobs())[0].error).toMatch(/could not be (read|brought back)/);
    expect(await pendingMediaState(store, ids[0])).toBe("failed");
    expect(server.orders.get(ID)?.state).toBe("ready");
  });

  it("does nothing about a tool it does not know how to collect for: it says so and never asks the server", async () => {
    await closedMidGeneration("export");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    await openProjectJobs(store);
    await whenGenerationsSettle();
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "failed" });
    expect(job.error).toMatch(/cannot be brought back by this version of the app/);
    expect(server.calls.filter((c) => c.includes("/orders") || c.includes("/ai/"))).toEqual([]); // it never asks about an order
    expect(server.orders.get(ID)?.state).toBe("ready");
  });
});

// ── a refusal for credits on an order the app takes over (art-daddy/backlog#848) ─────────────────────────────────────
//
// The app hears an order's refusal for credits after a restart, or for a call that never answered in time, as well as live.
// Whoever hears it, the person, the chat and an outside agent are told it in the app's own words: where paid plans are open
// they name the Credits page as the one way to more credits and tell the agent to suggest no other; with billing off, the
// words they always had. Never the server's bare words, which name no way out and read, to the agent, as a generation that
// failed and may be made again.

/** What the server's order desk fails an order with for each shape of refusal, with the numbers the order carries. */
const REFUSED = {
  "one request needs more than is left": {
    code: "credit_limit_reached",
    message: "This needs up to 24 credits and you have 5 left. Nothing was charged.",
    retryable: false,
    detail: { scope: "user", used: 495, limit: 500, requested: 24, remaining: 5 },
  },
  "the credits are used up": {
    code: "credit_limit_reached",
    message: "You are out of credits. Nothing was charged.",
    retryable: false,
    detail: { scope: "user", used: 500, limit: 500 },
  },
};
const REFUSAL_SHAPES = Object.keys(REFUSED) as (keyof typeof REFUSED)[];

/** Paid plans open for the account, as the server's own /usage reply says. */
async function plansOpen(): Promise<void> {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(JSON.stringify(billingFixtures.samples.usage_free_account), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  await refreshUsage();
  vi.stubGlobal("fetch", server.fetch);
  expect(getUsage().billing).toBeDefined();
}

/** The server says billing is off for the account: a reply to /usage with no billing in it. */
async function billingOff(): Promise<void> {
  vi.stubGlobal("fetch", async () => Response.json(billingFixtures.samples.usage_billing_off));
  await refreshUsage();
  vi.stubGlobal("fetch", server.fetch);
  expect(getUsage()).toMatchObject({ metered: true });
  expect(getUsage().billing).toBeUndefined();
}

/** The job ended on the app's refusal for credits, and everyone was told it in the same words: the ledger, the placeholder (which
 *  then offers more credits), the chat's note, and an outside agent asking for the ref, who is never told to generate it again.
 *  Nothing was charged or confirmed. Gives back the words, and what the outside agent was told. */
async function expectTheAppsRefusal(ref: string): Promise<{ error: string; toTheAgent: string }> {
  const [job] = await jobs();
  expect(job).toMatchObject({ status: "failed", charged_credits: 0 });
  expect(isCreditRefusal(job.error)).toBe(true);
  expect((await clips()).find((c) => c.id === ref)).toMatchObject({
    status: "failed",
    error: job.error,
  });
  expect(pendingJobNotes(DIR)).toMatchObject([{ status: "failed", error: job.error }]);
  const mcp = (await unresolvedRef({ store, surface: "mcp" }, ref, "unknown ref")) as Any;
  expect(mcp.error).toContain(`'${ref}' failed to generate`);
  expect(isCreditRefusal(mcp.error)).toBe(true);
  expect(mcp.error).not.toMatch(/generate it again/i);
  expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
  return { error: job.error, toTheAgent: mcp.error };
}

/** Where paid plans are open: the words to say name the Credits page as the way to more credits, the agent is told once to suggest
 *  no other way, and nothing it reads suggests one (src/test/waysAround.ts), the Discord included. */
function expectCreditsTheOnlyWay({
  error,
  toTheAgent,
}: {
  error: string;
  toTheAgent: string;
}): void {
  expect(wordsToSay(error)).toContain(MORE_ON_THE_CREDITS_PAGE);
  expect(error.split(NO_OTHER_WAY)).toHaveLength(2);
  expect(error).not.toContain(DISCORD_URL);
  for (const read of [error, toTheAgent])
    expect(waysAround(read, { allAboutCredits: true })).toEqual([]);
}

// The reviewer's replays of rounds 2 and 3 (#264), kept as they were written (round 3's look at the balance before the
// verdicts reads its billing field itself: the balance leaves the field out rather than holding it empty). Each puts two
// credit verdicts in one order, and the newest of them decides whether a ready transcript is held.
describe("round 2 reviewer replays", () => {
  const healthy = {
    ...billingFixtures.samples.usage_billing_off,
    used: 400,
    limit: 500,
    remaining: 100,
    over: false,
  };
  const continued = expect.objectContaining({ kind: "words", media_refs: ["media_interview"] });

  function waitingForWords() {
    const chat = { dir: DIR, session: "t1" };
    const delivered: SettledJob[] = [];
    registerJobSink(DIR, {
      isIdle: () => true,
      admit: (job) => admitWordsWake(DIR, chat.session, job),
      deliver: (jobs) => delivered.push(...jobs),
    });
    const target = wakeTargetOf(
      {
        store,
        origin: { chatSessionId: chat.session, branchId: 0, executionId: 1 },
      } as ClientToolContext,
      "audio-source",
      "media_interview",
    );
    if (!target) throw new Error("the speech wake must be on");
    const settled = deferred<Settled>();
    wakeBeginTurn(chat, 1, false);
    registerPendingWords(target, "interview", 30, settled.promise);
    wakeEndTurn(chat, 1, "done");
    return { chat, delivered, settle: () => settled.resolve({ ok: true }) };
  }

  afterEach(() => __resetWakeHost());

  it("does not hold a transcript for an older refusal that lands after a newer refusal proves headroom", async () => {
    vi.useFakeTimers();
    const [old] = await closedMidGeneration("generate_image", { startedBy: "elsewhere" });
    server.behaviour.pollsUntilDone = 2;
    server.behaviour.outcome = "failed";
    server.behaviour.failure = REFUSED["the credits are used up"];
    server.seed(ID, "generate_image", "running");

    const oldVerdictMade = deferred<void>();
    const deliverOldVerdict = deferred<void>();
    let usageReads = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/usage")
        return ++usageReads === 1 ? Response.json(healthy) : new Response(null, { status: 503 });
      const reply = await server.fetch(input, init);
      if (path === `/orders/${ID}` && server.orders.get(ID)?.state === "failed") {
        oldVerdictMade.resolve();
        await deliverOldVerdict.promise;
      }
      return reply;
    });

    try {
      await refreshUsage();
      const wake = waitingForWords();
      await openProjectJobs(store);
      await oldVerdictMade.promise;
      server.behaviour.failure = REFUSED["one request needs more than is left"];
      server.behaviour.pollsUntilDone = 1;
      await expect(
        callAiProxy("generate_image", {
          args: { prompt: "another picture" },
          media: {},
          order_id: "0123456789abcdef0123456789abcdea",
        }),
      ).rejects.toMatchObject({ code: "credit_request_unaffordable" });
      expect(getUsage()).toMatchObject({ over: false, remaining: 5 });

      deliverOldVerdict.resolve();
      await whenGenerationsSettle();
      expect(await pendingMediaState(store, old)).toBe("failed");
      wake.settle();
      await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
      expect(
        wake.delivered,
        `transcription ready: ${JSON.stringify(wakeViewOf(wake.chat).ready)}`,
      ).toEqual([continued]);
    } finally {
      deliverOldVerdict.resolve();
    }
  });

  it("keeps a transcript held after a newer refusal and a late older successful usage reply", async () => {
    vi.useFakeTimers();
    server.behaviour.outcome = "failed";
    server.behaviour.failure = REFUSED["the credits are used up"];
    const oldUsageMade = deferred<void>();
    const deliverOldUsage = deferred<void>();
    let usageReads = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname !== "/usage") return server.fetch(input, init);
      const reply = Response.json(healthy);
      if (++usageReads === 2) {
        oldUsageMade.resolve();
        await deliverOldUsage.promise;
      }
      return reply;
    });
    await refreshUsage();
    const wake = waitingForWords();
    const oldUsage = refreshUsage();
    try {
      await oldUsageMade.promise;
      await expect(
        callAiProxy("generate_image", { args: { prompt: "a picture" }, media: {}, order_id: ID }),
      ).rejects.toMatchObject({ code: CREDIT_LIMIT });
      deliverOldUsage.resolve();
      await oldUsage;
      wake.settle();
      await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
      expect(wake.delivered).toEqual([]);
      expect(wakeViewOf(wake.chat).ready).toMatchObject({ held: "credits" });
      await refreshUsage();
      expect(wake.delivered).toEqual([continued]);
    } finally {
      deliverOldUsage.resolve();
      await oldUsage;
    }
  });

  it.each(["off", "live", "unknown"] as const)(
    "round 3 reviewer replay: delivers a ready transcript when a later server verdict proves headroom (billing %s)",
    async (mode) => {
      vi.useFakeTimers();
      server.behaviour.pollsUntilDone = 2;
      server.behaviour.outcome = "failed";
      const refusal = REFUSED["one request needs more than is left"];
      server.behaviour.failure = refusal;

      const accepted = deferred<void>();
      const deliverAcceptance = deferred<void>();
      const stillHeld = {
        ...billingFixtures.samples.usage_billing_off,
        used: 471,
        limit: 500,
        held: 29,
        remaining: 0,
        pause_scope: "user",
        over: true,
        ...(mode === "live" ? { billing: "live" } : {}),
      };
      let heldOnServer = true;
      let failedRereads = 0;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path === "/usage") {
          if (heldOnServer && mode !== "unknown") return Response.json(stillHeld);
          failedRereads += 1;
          return new Response(null, { status: 503 });
        }
        if (path === "/ai/generate_image") {
          const body = JSON.parse(String(init?.body)) as { order_id: string };
          if (body.order_id === ID) {
            return Response.json(
              { detail: { error: CREDIT_LIMIT, scope: "user", used: 471, limit: 500 } },
              { status: 402 },
            );
          }
          const reply = await server.fetch(input, init);
          accepted.resolve();
          await deliverAcceptance.promise;
          return reply;
        }
        if (path.startsWith("/orders/") && [...server.orders.values()][0]?.polls === 1) {
          // A different job settles between the running reply and this order's reservation.
          heldOnServer = false;
        }
        return server.fetch(input, init);
      });

      const wake = waitingForWords();
      try {
        const {
          media_refs: [ref],
        } = await submitImage({ origin: undefined });
        await accepted.promise;
        if (mode === "unknown") {
          await expect(
            callAiProxy("generate_image", {
              args: { prompt: "another picture" },
              media: {},
              order_id: ID,
            }),
          ).rejects.toMatchObject({ code: CREDIT_LIMIT });
        } else {
          await refreshUsage();
        }
        expect(getUsage()).toMatchObject({ over: true, remaining: 0 });
        expect(getUsage().billing).toBe(mode === "live" ? "live" : undefined);

        const priorFailedReads = failedRereads;
        deliverAcceptance.resolve();
        await whenGenerationsSettle();
        expect(heldOnServer).toBe(false);
        expect(failedRereads).toBeGreaterThan(priorFailedReads);
        const [job] = await jobs();
        expect(job).toMatchObject({ status: "failed", charged_credits: 0 });
        expect(isCreditRefusal(job.error)).toBe(true);
        expect(await pendingMediaState(store, ref)).toBe("failed");
        wake.settle();
        await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
        expect(
          wake.delivered,
          `transcription ready: ${JSON.stringify(wakeViewOf(wake.chat).ready)}`,
        ).toEqual([continued]);
      } finally {
        deliverAcceptance.resolve();
      }
    },
  );

  // The same three replays with the server's number on every verdict (art-daddy/backlog#1020). The verdict numbered highest
  // decides whether the ready transcript is held, whatever order the verdicts arrive in, and the next reading that shows
  // credit lets it go, once.
  const numbered = (refusal: (typeof REFUSED)[keyof typeof REFUSED], seq: number) => ({
    ...refusal,
    detail: { ...refusal.detail, balance_seq: seq },
  });

  it.each([
    { seq: 21, outcome: "is delivered" },
    { seq: 23, outcome: "stays held until the next reading" },
  ])(
    "with numbers: an order the app took over refused for used-up credits at $seq, heard after a live refusal at 22 that left 5: the transcript $outcome",
    async ({ seq }) => {
      vi.useFakeTimers();
      const [old] = await closedMidGeneration("generate_image", { startedBy: "elsewhere" });
      server.behaviour.pollsUntilDone = 2;
      server.behaviour.outcome = "failed";
      server.behaviour.failure = numbered(REFUSED["the credits are used up"], seq);
      server.seed(ID, "generate_image", "running");

      const oldVerdictMade = deferred<void>();
      const deliverOldVerdict = deferred<void>();
      let usageReads = 0;
      let released = false;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path === "/usage") {
          if (released) return Response.json({ ...healthy, balance_seq: 24 });
          return ++usageReads === 1
            ? Response.json({ ...healthy, balance_seq: 20 })
            : new Response(null, { status: 503 });
        }
        const reply = await server.fetch(input, init);
        if (path === `/orders/${ID}` && server.orders.get(ID)?.state === "failed") {
          oldVerdictMade.resolve();
          await deliverOldVerdict.promise;
        }
        return reply;
      });

      try {
        await refreshUsage();
        const wake = waitingForWords();
        await openProjectJobs(store);
        await oldVerdictMade.promise;
        server.behaviour.failure = numbered(REFUSED["one request needs more than is left"], 22);
        server.behaviour.pollsUntilDone = 1;
        await expect(
          callAiProxy("generate_image", {
            args: { prompt: "another picture" },
            media: {},
            order_id: "0123456789abcdef0123456789abcdea",
          }),
        ).rejects.toMatchObject({ code: "credit_request_unaffordable" });
        expect(getUsage()).toMatchObject({ over: false, remaining: 5 });

        deliverOldVerdict.resolve();
        await whenGenerationsSettle();
        expect(await pendingMediaState(store, old)).toBe("failed");
        expect(getUsage()).toMatchObject(
          seq > 22 ? { over: true, remaining: 0 } : { over: false, remaining: 5 },
        );
        wake.settle();
        await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
        expect(wake.delivered).toEqual(seq > 22 ? [] : [continued]);
        released = true;
        await refreshUsage();
        expect(wake.delivered).toEqual([continued]);
      } finally {
        deliverOldVerdict.resolve();
      }
    },
  );

  it.each([
    { late: 13, outcome: "is delivered" },
    { late: 11, outcome: "stays held until the next reading" },
  ])(
    "with numbers: a healthy reading sent before a live used-up refusal at 12 and heard after it, numbered $late: the transcript $outcome",
    async ({ late }) => {
      vi.useFakeTimers();
      server.behaviour.outcome = "failed";
      server.behaviour.failure = numbered(REFUSED["the credits are used up"], 12);
      const oldUsageMade = deferred<void>();
      const deliverOldUsage = deferred<void>();
      const readings = [10, late, 14];
      let usageReads = 0;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        if (new URL(String(input)).pathname !== "/usage") return server.fetch(input, init);
        const reply = Response.json({ ...healthy, balance_seq: readings[usageReads] });
        if (++usageReads === 2) {
          oldUsageMade.resolve();
          await deliverOldUsage.promise;
        }
        return reply;
      });
      await refreshUsage();
      const wake = waitingForWords();
      const oldUsage = refreshUsage();
      try {
        await oldUsageMade.promise;
        await expect(
          callAiProxy("generate_image", { args: { prompt: "a picture" }, media: {}, order_id: ID }),
        ).rejects.toMatchObject({ code: CREDIT_LIMIT });
        expect(getUsage()).toMatchObject({ over: true, remaining: 0 });
        deliverOldUsage.resolve();
        await oldUsage;
        expect(getUsage()).toMatchObject(
          late > 12 ? { over: false, remaining: 100 } : { over: true },
        );
        wake.settle();
        await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
        expect(wake.delivered).toEqual(late > 12 ? [continued] : []);
        await refreshUsage();
        expect(usageReads).toBe(3);
        expect(wake.delivered).toEqual([continued]);
      } finally {
        deliverOldUsage.resolve();
        await oldUsage;
      }
    },
  );

  it.each(
    (["off", "live", "unknown"] as const).flatMap((mode) => [
      { mode, seq: 31, outcome: "is delivered" },
      { mode, seq: 25, outcome: "stays held until the next reading" },
    ]),
  )(
    "with numbers, billing $mode: this run's order refused for needing more at $seq, after a used-up verdict at 30: the transcript $outcome",
    async ({ mode, seq }) => {
      vi.useFakeTimers();
      server.behaviour.pollsUntilDone = 2;
      server.behaviour.outcome = "failed";
      server.behaviour.failure = numbered(REFUSED["one request needs more than is left"], seq);

      const accepted = deferred<void>();
      const deliverAcceptance = deferred<void>();
      const usedUp = {
        ...billingFixtures.samples.usage_billing_off,
        used: 471,
        limit: 500,
        held: 29,
        remaining: 0,
        pause_scope: "user",
        over: true,
        balance_seq: 30,
        ...(mode === "live" ? { billing: "live" } : {}),
      };
      let usageReads = 0;
      let released = false;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path === "/usage") {
          if (released) return Response.json({ ...healthy, balance_seq: 32 });
          return mode !== "unknown" && ++usageReads === 1
            ? Response.json(usedUp)
            : new Response(null, { status: 503 });
        }
        if (path === "/ai/generate_image") {
          const body = JSON.parse(String(init?.body)) as { order_id: string };
          if (body.order_id === ID) {
            return Response.json(
              {
                detail: {
                  error: CREDIT_LIMIT,
                  scope: "user",
                  used: 471,
                  limit: 500,
                  balance_seq: 30,
                },
              },
              { status: 402 },
            );
          }
          const reply = await server.fetch(input, init);
          accepted.resolve();
          await deliverAcceptance.promise;
          return reply;
        }
        return server.fetch(input, init);
      });

      const wake = waitingForWords();
      try {
        const {
          media_refs: [ref],
        } = await submitImage({ origin: undefined });
        await accepted.promise;
        if (mode === "unknown") {
          await expect(
            callAiProxy("generate_image", {
              args: { prompt: "another picture" },
              media: {},
              order_id: ID,
            }),
          ).rejects.toMatchObject({ code: CREDIT_LIMIT });
        } else {
          await refreshUsage();
        }
        expect(getUsage()).toMatchObject({ over: true, remaining: 0 });

        deliverAcceptance.resolve();
        await whenGenerationsSettle();
        const [job] = await jobs();
        expect(job).toMatchObject({ status: "failed", charged_credits: 0 });
        expect(isCreditRefusal(job.error)).toBe(true);
        expect(await pendingMediaState(store, ref)).toBe("failed");
        expect(getUsage()).toMatchObject(
          seq > 30 ? { over: false, remaining: 5 } : { over: true, remaining: 0 },
        );
        wake.settle();
        await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
        expect(wake.delivered).toEqual(seq > 30 ? [continued] : []);
        released = true;
        await refreshUsage();
        expect(wake.delivered).toEqual([continued]);
      } finally {
        deliverAcceptance.resolve();
      }
    },
  );
});

// The reviewer's replays of round 1 (#289), in this file's words. The shared pause on free AI is not the account's own row:
// the server's number on a verdict says which of two verdicts on the account's credits is newer, and nothing of the pause.
// Of two readings that say how the pause stands, the one the app asked for last is the newer. And only a reading ends a
// pause: a refusal for the account's own credits says nothing of the shared window.
describe("the shared pause is its own fact (#289, round 1 replays)", () => {
  const paused = {
    ...billingFixtures.samples.usage_billing_off,
    used: 400,
    limit: 500,
    remaining: 100,
    over: true,
    pause_scope: "global",
  };
  const open = { ...paused, over: false, pause_scope: null };
  const continued = expect.objectContaining({ kind: "words", media_refs: ["media_interview"] });

  /** A transcript the chat was told was not ready finishes while free AI is paused, so it is held for credits. */
  async function heldForThePause() {
    const chat = { dir: DIR, session: "t1" };
    const delivered: SettledJob[] = [];
    registerJobSink(DIR, {
      isIdle: () => true,
      admit: (job) => admitWordsWake(DIR, chat.session, job),
      deliver: (jobs) => delivered.push(...jobs),
    });
    const target = wakeTargetOf(
      {
        store,
        origin: { chatSessionId: chat.session, branchId: 0, executionId: 1 },
      } as ClientToolContext,
      "audio-source",
      "media_interview",
    );
    if (!target) throw new Error("the speech wake must be on");
    const settled = deferred<Settled>();
    wakeBeginTurn(chat, 1, false);
    registerPendingWords(target, "interview", 30, settled.promise);
    wakeEndTurn(chat, 1, "done");
    settled.resolve({ ok: true });
    await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
    expect(delivered).toEqual([]);
    expect(wakeViewOf(chat).ready).toMatchObject({ held: "credits" });
    return { chat, delivered };
  }

  afterEach(() => __resetWakeHost());

  it.each([
    ["it carries the same number (the account's row was not written in between)", 11],
    ["it carries no number (a server that gives none)", undefined],
  ])("the reading asked for last ends the pause when it says so, though %s", async (_, seq) => {
    vi.useFakeTimers();
    const asked = [deferred<void>(), deferred<void>()];
    const answer = [deferred<Response>(), deferred<Response>()];
    let reads = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (new URL(String(input)).pathname !== "/usage")
        throw new Error(`nothing else is asked: ${String(input)}`);
      const read = reads++;
      if (read === 0) return Response.json({ ...paused, balance_seq: 10 });
      asked[read - 1].resolve();
      return answer[read - 1].promise;
    });
    await refreshUsage();
    const { delivered } = await heldForThePause();
    // Two readings out at once. The server answers the one asked for first after a write to the account: still paused.
    // Then the window opens, and it answers the one asked for last: open.
    const first = refreshUsage();
    await asked[0].promise;
    const last = refreshUsage();
    await asked[1].promise;
    answer[0].resolve(Response.json({ ...paused, balance_seq: 11 }));
    await first;
    expect(getUsage()).toMatchObject({ over: true, globalPaused: true });
    answer[1].resolve(Response.json(seq === undefined ? open : { ...open, balance_seq: seq }));
    await last;
    expect(getUsage()).toMatchObject({ over: false, used: 400, remaining: 100 });
    expect(getUsage().globalPaused).toBeUndefined();
    expect(delivered).toEqual([continued]);
  });

  it("an order taken over and refused for more than is left keeps the pause until a reading ends it", async () => {
    vi.useFakeTimers();
    await closedMidGeneration("generate_image", { startedBy: "elsewhere" });
    server.behaviour.failure = {
      code: "credit_limit_reached",
      message: "This needs up to 120 credits and you have 100 left. Nothing was charged.",
      retryable: false,
      detail: {
        scope: "user",
        used: 400,
        limit: 500,
        requested: 120,
        remaining: 100,
        balance_seq: 11,
      },
    };
    server.seed(ID, "generate_image", "failed");
    let windowOpen = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/usage")
        return Response.json(
          windowOpen ? { ...open, balance_seq: 12 } : { ...paused, balance_seq: 10 },
        );
      return server.fetch(input, init);
    });
    await refreshUsage();
    const { chat, delivered } = await heldForThePause();
    await openProjectJobs(store);
    await whenGenerationsSettle();
    // Its refusal is numbered after the reading, so its figures are shown; it is for the account's own credits, so it says
    // nothing of the shared window, and the transcript stays held.
    expect(getUsage()).toMatchObject({
      used: 400,
      limit: 500,
      remaining: 100,
      over: true,
      globalPaused: true,
    });
    expect(delivered).toEqual([]);
    expect(wakeViewOf(chat).ready).toMatchObject({ held: "credits" });
    windowOpen = true;
    await refreshUsage();
    expect(getUsage()).toMatchObject({ over: false, remaining: 100 });
    expect(delivered).toEqual([continued]);
  });
});

describe("a refusal for credits on an order the app takes over", () => {
  it("still delivers transcription from a healthy account after an old order was refused while credits were held", async () => {
    vi.useFakeTimers();
    const [old] = await closedMidGeneration("generate_image", { startedBy: "elsewhere" });
    server.behaviour.failure = {
      code: "credit_limit_reached",
      message: "This needs up to 24 credits and you have 0 left. Nothing was charged.",
      retryable: false,
      detail: { scope: "user", used: 400, limit: 500, requested: 24, remaining: 0 },
    };
    server.seed(ID, "generate_image", "failed");
    const currentBalance = {
      ...billingFixtures.samples.usage_billing_off,
      used: 400,
      limit: 500,
      remaining: 100,
      over: false,
    };
    let answerOrder!: () => void;
    const delayedOrder = new Promise<void>((resolve) => (answerOrder = resolve));
    let failNextUsage = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/usage") {
        if (failNextUsage) {
          failNextUsage = false;
          return new Response(null, { status: 503 });
        }
        return Response.json(currentBalance);
      }
      if (url.pathname === `/orders/${ID}`) await delayedOrder;
      return server.fetch(input, init);
    });

    try {
      await openProjectJobs(store);
      const chat = { dir: DIR, session: "t1" };
      const delivered: SettledJob[] = [];
      registerJobSink(DIR, {
        isIdle: () => true,
        admit: (job) => admitWordsWake(DIR, chat.session, job),
        deliver: (jobs) => delivered.push(...jobs),
      });
      const target = wakeTargetOf(
        {
          store,
          origin: { chatSessionId: chat.session, branchId: 0, executionId: 1 },
        } as ClientToolContext,
        "audio-source",
        "media_interview",
      );
      if (!target) throw new Error("the speech wake must be on");
      let finishWords!: (result: Settled) => void;
      const words = new Promise<Settled>((resolve) => (finishWords = resolve));
      wakeBeginTurn(chat, 1, false);
      registerPendingWords(target, "interview", 30, words);
      wakeEndTurn(chat, 1, "done");
      await refreshUsage();
      expect(getUsage()).toMatchObject({ remaining: 100, over: false });
      expect(getUsage().billing).toBeUndefined();

      failNextUsage = true;
      answerOrder();
      await whenGenerationsSettle();
      expect(await pendingMediaState(store, old)).toBe("failed");
      expect((await jobs())[0]).toMatchObject({ status: "failed", charged_credits: 0 });

      finishWords({ ok: true });
      await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
      expect(delivered, `transcription ready: ${JSON.stringify(wakeViewOf(chat).ready)}`).toEqual([
        expect.objectContaining({ kind: "words", media_refs: ["media_interview"] }),
      ]);
    } finally {
      answerOrder();
      __resetWakeHost();
    }
  });

  it("does not save a Discord referral for a live-billing account before the first usage response arrives", async () => {
    const [ref] = await closedMidGeneration("generate_image");
    server.behaviour.failure = REFUSED["the credits are used up"];
    server.seed(ID, "generate_image", "failed");
    let answerUsage!: () => void;
    const delayedUsage = new Promise<void>((resolve) => (answerUsage = resolve));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/usage") {
        await delayedUsage;
        return Response.json({ ...billingFixtures.samples.usage_free_account, billing: "live" });
      }
      return server.fetch(input, init);
    });
    const firstUsage = refreshUsage();
    try {
      await openProjectJobs(store);
      await vi.waitFor(async () => expect((await jobs())[0]).toMatchObject({ status: "failed" }), {
        timeout: 5000,
      });
    } finally {
      answerUsage();
      await firstUsage;
    }
    await whenGenerationsSettle();
    expect(getUsage().billing).toBe("live");
    const mcp = (await unresolvedRef({ store, surface: "mcp" }, ref, "unknown ref")) as {
      error: string;
    };
    expect(mcp.error).not.toContain(DISCORD_URL);
  });

  describe.each(REFUSAL_SHAPES)("%s", (shape) => {
    it("is told in the app's words, Credits the only way to more, when the app comes back after it was closed", async () => {
      await plansOpen();
      const ids = await closedMidGeneration("generate_image");
      server.behaviour.failure = REFUSED[shape];
      server.seed(ID, "generate_image", "failed");
      await openProjectJobs(store);
      await whenGenerationsSettle();

      expectCreditsTheOnlyWay(await expectTheAppsRefusal(ids[0]));
      expect(server.calls.filter((c) => c.startsWith("POST /ai/"))).toEqual([]);
    });

    it("is told in the same words for a call whose answer never came in time", async () => {
      await plansOpen();
      vi.useFakeTimers();
      server.behaviour.outcome = "failed";
      server.behaviour.failure = REFUSED[shape];
      server.fault(/^POST \/ai/, 1, "hang-after");
      const { media_refs } = await submitImage();
      await vi.advanceTimersByTimeAsync(21 * 60_000);
      await whenGenerationsSettle();

      expectCreditsTheOnlyWay(await expectTheAppsRefusal(media_refs[0]));
      expect(server.calls.filter((c) => c.startsWith("POST /ai/"))).toHaveLength(1); // never sent again
    });
  });

  // Billing is off once the server said so for the account; before any reply it is not known (art-daddy/backlog#848).
  it("keeps the words it always had while billing is off: the Discord, where the credits are used up", async () => {
    await billingOff();
    const ids = await closedMidGeneration("generate_image");
    server.behaviour.failure = REFUSED["the credits are used up"];
    server.seed(ID, "generate_image", "failed");
    await openProjectJobs(store);
    await whenGenerationsSettle();

    const { error } = await expectTheAppsRefusal(ids[0]);
    expect(error.split(DISCORD_URL)).toHaveLength(2);
    expect(error).not.toContain(NO_OTHER_WAY);
    expect(wordsToSay(error)).toBeNull();
  });
});

// ── a result that is ready has been charged: only the server's own word gives up on it ───────────────────────────────

const STORAGE_GET = /^GET https:\/\/storage\.test\//;

describe("a result that is ready has been charged, so only the server's own verdict gives up on it", () => {
  it.each([
    ["the connection drops", "drop" as const],
    ["it answers 503", 503],
    ["it answers 429", 429],
    ["the answer is cut off half way", "cut-body" as const],
    ["it answers 400, as Google does for a link that ran out", 400],
    ["it answers 403", 403],
  ])("is collected all the same when, again and again, %s", async (_trouble, kind) => {
    server.fault(STORAGE_GET, 7, kind); // well past the four tries the download used to make
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();

    expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
    expect(await fs.readBytes(joinPath(DIR, `library/${media_refs[0]}.png`))).toEqual(PNG);
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "done" });
    expect(server.orders.get(job.order_id)?.state).toBe("collected");
    expect(pendingJobNotes(DIR).map((n) => n.status)).toEqual(["done"]);
  });

  it("is collected the same way by an app that comes back to it", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    server.fault(STORAGE_GET, 3, "cut-body");
    server.fault(STORAGE_GET, 3, "drop");
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, ids[0])).toBe("ready");
    expect((await jobs())[0]).toMatchObject({ status: "done" });
    expect(server.orders.get(ID)?.state).toBe("collected");
  });

  it("ends with the server's verdict, and says it was charged, when the result expires while it is being fetched", async () => {
    server.onDownload = (order) => {
      if (order) order.state = "expired"; // the file is gone by the time the link is followed
    };
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, media_refs[0])).toBe("failed");
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "failed" });
    expect(job.error).toMatch(/charged/);
  });

  it("does not fail a result the server still says is ready because its link keeps failing: the job waits for the next run, which collects it", async () => {
    server.fault(STORAGE_GET, 99, 404);
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();

    const [job] = await jobs();
    expect(job).toMatchObject({ status: "running" });
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    expect(server.orders.get(job.order_id)?.state).toBe("ready");
    expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
    expect(pendingJobNotes(DIR)).toEqual([]);
    expect(sleeps.length).toBeLessThan(60); // it does not ask for ever
    expect(reportAppError).toHaveBeenCalledWith(expect.stringContaining("generation_left_running"));

    // The next launch, with the trouble over.
    server.clearFaults();
    __resetProjectJobs();
    await fs.writeTextFile(
      joinPath(DIR, "internals/jobs.json"),
      (await fs.readTextFile(joinPath(DIR, "internals/jobs.json"))).replace(APP_SESSION, PREVIOUS),
    );
    await openProjectJobs(store);
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
    expect((await jobs())[0]).toMatchObject({ status: "done" });
    expect(server.orders.get(job.order_id)?.state).toBe("collected");
  });

  it("fails a result that is not a result at all, once, and keeps the order for the support to find", async () => {
    server.behaviour.response = () => ["not", "a", "result"];
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, media_refs[0])).toBe("failed");
    expect((await jobs())[0]).toMatchObject({ status: "failed" });
    expect([...server.orders.values()][0].state).toBe("ready");
    expect(server.calls.filter((c) => STORAGE_GET.test(c)).length).toBe(1);
  });

  it("leaves a job running, not failed, when something unexpected goes wrong after the server took the order", async () => {
    const { media_refs } = await submitImage({
      run: async (ctx) => {
        ctx.orderAccepted();
        throw new Error("something nobody expected");
      },
    });
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({ status: "running" });
    expect(await pendingMediaState(store, media_refs[0])).toBe("generating");
    expect(pendingJobNotes(DIR)).toEqual([]);
  });

  it("still fails a job at once when the call is refused before the server took it", async () => {
    const { media_refs } = await submitImage({
      run: async () => {
        throw new Error("400: that prompt is not allowed");
      },
    });
    await whenGenerationsSettle();
    expect((await jobs())[0]).toMatchObject({
      status: "failed",
      error: "400: that prompt is not allowed",
    });
    expect(await pendingMediaState(store, media_refs[0])).toBe("failed");
  });

  it("leaves an adopted job running, not failed, when something unexpected goes wrong while it is being taken over", async () => {
    const ids = await closedMidGeneration("generate_image");
    server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
    // The first thing taking an order over does is read the state of its placeholders: make that fail, once.
    const spy = vi
      .spyOn(importModule, "pendingMediaState")
      .mockRejectedValueOnce(new Error("EIO: i/o error"));
    try {
      await openProjectJobs(store);
      await whenGenerationsSettle();
    } finally {
      spy.mockRestore();
    }
    expect((await jobs())[0]).toMatchObject({ status: "running" });
    expect(await pendingMediaState(store, ids[0])).toBe("generating");
    expect(server.orders.get(ID)?.state).toBe("ready");
    expect(pendingJobNotes(DIR)).toEqual([]);
    expect(reportAppError).toHaveBeenCalledWith(expect.stringContaining("EIO"));
  });
});

describe("saving a collected result", () => {
  it("tries again when writing the file fails for a moment, and then lands it and confirms receipt", async () => {
    fs.failWrites = 2;
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();
    expect(await pendingMediaState(store, media_refs[0])).toBe("ready");
    expect((await jobs())[0]).toMatchObject({ status: "done" });
    expect(server.orders.get((await jobs())[0].order_id)?.state).toBe("collected");
  });

  it("fails the job, says the file is kept, and confirms nothing, when the file cannot be written at all", async () => {
    fs.failWrites = 99;
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "failed" });
    expect(job.error).toMatch(/kept for 7 days/);
    expect(await pendingMediaState(store, media_refs[0])).toBe("failed");
    expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
    expect(server.orders.get(job.order_id)?.state).toBe("ready");
  });

  it("does not confirm an output whose row could not be finished because the project closed: the server keeps the only copy of its details", async () => {
    server.onDownload = () => endProjectSession(DIR);
    const { media_refs } = await submitImage();
    await whenGenerationsSettle();
    expect(await fs.readBytes(joinPath(DIR, `library/${media_refs[0]}.png`))).toEqual(PNG); // the bytes are safe on disk
    expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
    expect([...server.orders.values()][0].state).toBe("ready");
  });

  describe("when it is collected after the app was closed", () => {
    it("lands the file and confirms receipt", async () => {
      const ids = await closedMidGeneration("generate_image");
      server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
      await openProjectJobs(store);
      await whenGenerationsSettle();
      expect(await pendingMediaState(store, ids[0])).toBe("ready");
      expect(server.orders.get(ID)?.state).toBe("collected");
    });

    it("confirms nothing, and says the file is kept, when it cannot be written at all", async () => {
      const ids = await closedMidGeneration("generate_image");
      server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
      fs.failWrites = 99;
      await openProjectJobs(store);
      await whenGenerationsSettle();
      const [job] = await jobs();
      expect(job).toMatchObject({ status: "failed" });
      expect(job.error).toMatch(/kept for 7 days/);
      expect(await pendingMediaState(store, ids[0])).toBe("failed");
      expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
      expect(server.orders.get(ID)?.state).toBe("ready");
    });

    it("confirms nothing when the project closed before the row could be finished: the server keeps the only copy of its details", async () => {
      await closedMidGeneration("generate_image");
      server.seed(ID, "generate_image", "ready", ANSWERS.generate_image);
      server.onDownload = () => endProjectSession(DIR);
      await openProjectJobs(store);
      await whenGenerationsSettle();
      expect([...fs.bytes.values()].some((b) => b.length === PNG.length)).toBe(true); // the bytes are safe on disk
      expect(server.calls.some((c) => c.includes("/ack"))).toBe(false);
      expect(server.orders.get(ID)?.state).toBe("ready");
    });
  });
});
