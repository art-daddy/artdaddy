// What ends a generation once the server has taken its order, walked for EVERY tool that makes something to collect, through the
// real tools, the real job runner and a stand-in order desk (nothing is paid, nothing leaves the test). The server's verdict ends
// the job, in the tool's own words where it has some, and nothing else does. A tool that words a verdict as a plain error leaves
// its placeholder "generating" for the rest of the session with the agent never told (art-daddy/backlog#151): this guards the class.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability/sentry", () => ({
  correlationBody: () => ({ project_id: "p1", transcript_id: "t1" }),
  identifyUser: async () => undefined,
}));
// The beacon for "left running" is checked, not sent: a real one would be one more call to the stand-in server.
vi.mock("../api/appEvents", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportAppError: vi.fn(),
}));

import { toB64 } from "../api/ai";
import { setClerkTokenProvider } from "../api/auth";
import { rateLimitConfig } from "../api/http";
import { __resetOrderPolling, orderPolling } from "../api/orders";
import { clearUsage } from "../api/usage";
import { setPreviewAudioRunner } from "../preview/conformAudio";
import { __resetJobNotes, pendingJobNotes } from "../store/jobNotes";
import { FakeOrderServer, type FakeOrder } from "../test/orderServer";
import { resetTestDocuments } from "../test/timelineKit";
import { registerAudioTools } from "./audio";
import type { ClientToolContext } from "./context";
import { __resetProjectJobs, whenGenerationsSettle } from "./genJobs";
import { registerGenerationTools } from "./generation";
import { RESULT_TOOLS } from "./generationResults";
import { unresolvedRef } from "./refState";
import { ClientToolRegistry } from "./registry";
import { joinPath, ProjectStoreAccess, type DirEntry, type FsLike } from "./store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";

class Fs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  async exists(p: string): Promise<boolean> {
    return this.files.has(joinPath(p)) || this.bytes.has(joinPath(p));
  }
  async readTextFile(p: string): Promise<string> {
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

interface Tool {
  tool: string;
  args: Record<string, unknown>;
  /** The kind of model the tool tells the agent to switch to when the vendor is busy; absent: it passes on the server's words. */
  switchTo?: "image" | "video";
  answer: unknown;
}

const TOOLS: Tool[] = [
  {
    tool: "generate_image",
    args: { prompt: "a paper boat" },
    switchTo: "image",
    answer: {
      result: { ok: true, count: 1 },
      media: [{ b64: toB64(new Uint8Array([1, 2, 3])), ext: ".png" }],
    },
  },
  {
    tool: "generate_video",
    args: { prompt: "a paper boat sailing" },
    switchTo: "video",
    answer: {
      result: { ok: true, count: 1 },
      media: [{ b64: toB64(new Uint8Array([1, 2, 3])), ext: ".mp4" }],
    },
  },
  {
    tool: "generate_voiceover",
    args: { text: "hello there" },
    answer: {
      result: { ok: true, pcm_b64: toB64(new Uint8Array(4)), mime: "audio/l16; rate=24000" },
    },
  },
  {
    tool: "generate_music",
    args: { prompt: "lofi" },
    answer: { result: { ok: true, audio_b64: toB64(new Uint8Array([1, 2, 3])), format: "wav" } },
  },
];

const BUSY = {
  code: "rate_limited",
  message: "The AI provider is busy right now. Please try again in a moment.",
  retryable: true,
};

/** What the server can say about an order it took instead of "here is the result", and the words the job must end with. */
interface Verdict {
  says: string;
  /** The order fails with this... */
  failure?: NonNullable<FakeOrder["failure"]>;
  /** ...or becomes this while the app pauses between two questions about it, as time passing would. */
  then?: (o: FakeOrder) => void;
  words: (t: Tool) => RegExp;
}

const VERDICTS: Verdict[] = [
  {
    says: "the vendor is busy",
    failure: BUSY,
    words: (t) =>
      t.switchTo
        ? new RegExp(`Do NOT retry the same model .* switch to a DIFFERENT ${t.switchTo} model`)
        : /^The AI provider is busy right now/,
  },
  {
    says: "the vendor refused it",
    failure: {
      code: "provider_refused",
      message: "The AI provider refused this request. Try rewording it.",
      retryable: false,
    },
    words: () => /^The AI provider refused this request\. Try rewording it\.$/,
  },
  {
    says: "it did not complete",
    failure: {
      code: "generation_failed",
      message: "The generation did not complete. Nothing was charged to you.",
      retryable: false,
    },
    words: () => /^The generation did not complete\. Nothing was charged to you\.$/,
  },
  {
    says: "credits could not be checked (try again later)",
    failure: {
      code: "metering_unavailable",
      message: "Credits could not be checked right now. Nothing was charged.",
      retryable: true,
    },
    words: () => /^Credits could not be checked right now/,
  },
  {
    says: "the account is out of credits",
    failure: {
      code: "credit_limit_reached",
      message: "You are out of credits. Nothing was charged.",
      retryable: false,
    },
    words: () => /out of credits/,
  },
  {
    says: "the request needs more credits than are left",
    failure: {
      code: "credit_limit_reached",
      message: "This needs up to 24 credits and you have 5 left. Nothing was charged.",
      retryable: false,
      detail: { scope: "user", used: 495, limit: 500, requested: 24, remaining: 5 },
    },
    words: () => /24 credits/,
  },
  {
    says: "the finished result was kept too long and removed",
    then: (o) => {
      o.state = "expired";
    },
    words: () => /not collected within seven days/,
  },
  {
    says: "it has no such order",
    then: (o) => {
      server.orders.delete(o.id);
    },
    words: () => /The server has no record of this generation/,
  },
];

let fs: Fs;
let store: ProjectStoreAccess;
let server: FakeOrderServer;
let sleeps: number;
/** Runs at every pause the app takes between two questions to the server, as time passing would. */
let duringPause: (() => Promise<void> | void) | null;
const realRetries = rateLimitConfig.retries;
const realTransientBackoff = rateLimitConfig.transientBackoffS;

const clips = async (): Promise<Any[]> =>
  JSON.parse(fs.files.get(joinPath(DIR, "internals/library.json")) ?? '{"clips":[]}').clips;
const jobs = async (): Promise<Any[]> =>
  JSON.parse(fs.files.get(joinPath(DIR, "internals/jobs.json")) ?? '{"jobs":[]}').jobs;
const paidCalls = (): string[] => server.calls.filter((c) => c.startsWith("POST /ai/"));
const acks = (): string[] => server.calls.filter((c) => c.endsWith("/ack"));
const theOrder = (): FakeOrder => [...server.orders.values()][0];
/** What an outside agent is told when it asks for the ref. */
const toldOverMcp = (ref: string) => unresolvedRef({ store, surface: "mcp" }, ref, "unknown ref");

beforeEach(() => {
  clearUsage();
  fs = new Fs();
  store = new ProjectStoreAccess(DIR, fs);
  server = new FakeOrderServer();
  sleeps = 0;
  duringPause = null;
  orderPolling.sleep = async () => {
    sleeps += 1;
    if (sleeps > 300) throw new Error("the test ran out of patience: the app kept asking");
    await duringPause?.();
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
  rateLimitConfig.retries = realRetries;
  rateLimitConfig.transientBackoffS = realTransientBackoff;
  setClerkTokenProvider(null);
  clearUsage();
  vi.unstubAllGlobals();
  await resetTestDocuments();
});

/** Ask the real tool, as the in-app agent does, and give back the placeholder ref it answered with at once. */
async function generate(t: Tool): Promise<string> {
  server.behaviour.response = () => t.answer;
  const ctx = {
    store,
    runner: { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) },
    origin: { chatSessionId: "t1", branchId: 0, executionId: 1 },
  } as unknown as ClientToolContext;
  const registry = new ClientToolRegistry();
  registerGenerationTools(registry, () => ctx);
  registerAudioTools(registry, () => ctx);
  const out = (await registry.run(t.tool, { ...t.args })) as Any;
  expect(out).toMatchObject({ ok: true, status: "generating" });
  return out.media_ref ?? out.assets[0].media_ref;
}

/** The job ended as failed with `words`: the placeholder says why, the ledger row is closed, the chat (and through it the agent
 *  that asked) is told, and an outside agent asking for the ref hears it failed instead of being told to come back later. */
async function expectFailed(ref: string, words: RegExp): Promise<void> {
  const row = (await clips()).find((c) => c.id === ref);
  expect(row).toMatchObject({ status: "failed" });
  expect(String(row.error)).toMatch(words);
  expect((await jobs()).map((j) => j.status)).toEqual(["failed"]);
  expect(pendingJobNotes(DIR)).toMatchObject([
    { status: "failed", startedBy: "chat", error: row.error },
  ]);
  const mcp = await toldOverMcp(ref);
  expect(mcp.pending).toBeUndefined();
  expect(mcp.error).toContain(`'${ref}' failed to generate`);
}

/** Nothing about the job has ended: the placeholder is still being made, the ledger row runs and nobody was told anything. */
async function expectStillRunning(ref: string): Promise<void> {
  expect((await clips()).find((c) => c.id === ref)?.status).toBe("generating");
  expect((await jobs()).map((j) => j.status)).toEqual(["running"]);
  expect(pendingJobNotes(DIR)).toEqual([]);
  expect(await toldOverMcp(ref)).toMatchObject({ pending: true, status: "generating" });
}

describe("a generation whose order the server took", () => {
  it("is walked here for every tool that makes something to collect", () => {
    expect(TOOLS.map((t) => t.tool).sort()).toEqual([...RESULT_TOOLS].sort());
  });

  describe.each(TOOLS)("$tool", (t) => {
    it.each(VERDICTS)(
      "ends, failed with why, when the server says $says: once, with no second paid call and nothing confirmed",
      async ({ failure, then, words }) => {
        if (failure) {
          server.behaviour.outcome = "failed";
          server.behaviour.failure = failure;
        } else {
          server.behaviour.pollsUntilDone = 99;
          duringPause = () => {
            const order = theOrder();
            if (order?.state === "running") then?.(order);
          };
        }
        const ref = await generate(t);
        await whenGenerationsSettle();

        await expectFailed(ref, words(t));
        expect(paidCalls()).toHaveLength(1);
        expect(acks()).toEqual([]);
      },
    );

    it("is not ended while the server is still making it, and ends on the busy verdict that follows", async () => {
      server.behaviour.pollsUntilDone = 4;
      server.behaviour.outcome = "failed";
      server.behaviour.failure = BUSY;
      const whileRunning: string[] = [];
      duringPause = async () => {
        const ref = (await clips())[0]?.id as string;
        if (theOrder()?.state !== "running") return;
        await expectStillRunning(ref);
        whileRunning.push(ref);
      };
      const ref = await generate(t);
      await whenGenerationsSettle();

      expect(whileRunning).toEqual([ref, ref, ref]); // the three answers that said it was still being made
      await expectFailed(ref, VERDICTS[0].words(t));
      expect(paidCalls()).toHaveLength(1);
    });

    it("is left running, not failed, when only the app's own download of a finished result keeps failing", async () => {
      server.fault(/^GET https:\/\/storage\.test\//, 1_000, 503);
      const ref = await generate(t);
      await whenGenerationsSettle();

      await expectStillRunning(ref);
      expect(theOrder().state).toBe("ready"); // paid for and still there: the next run collects it
      expect(paidCalls()).toHaveLength(1);
      expect(acks()).toEqual([]);
    });

    it("ends, failed with what it says, when the finished result says the generation failed", async () => {
      const ref = await generate({
        ...t,
        answer: { result: { ok: false, error: "The provider returned nothing for this." } },
      });
      await whenGenerationsSettle();

      await expectFailed(ref, /^The provider returned nothing for this\.$/);
      expect(theOrder().state).toBe("ready"); // not confirmed: the order is kept for the support to find
      expect(acks()).toEqual([]);
    });
  });
});

describe("a generation the vendor is too busy for before the server took the order", () => {
  it.each(TOOLS)(
    "$tool fails at once, with no order made and nothing asked about one",
    async (t) => {
      rateLimitConfig.retries = 0;
      server.fault(/^POST \/ai\//, 1, 429);
      const ref = await generate(t);
      await whenGenerationsSettle();

      await expectFailed(
        ref,
        t.switchTo
          ? new RegExp(`switch to a DIFFERENT ${t.switchTo} model`)
          : /rate-limited \/ out of quota/,
      );
      expect(server.orders.size).toBe(0);
      expect(server.calls.some((c) => c.startsWith("GET /orders"))).toBe(false);
      expect(paidCalls()).toHaveLength(1);
    },
  );
});
