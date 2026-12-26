// A refusal for credits a chat keeps, read again through the REAL loop and store (art-daddy/backlog#1001). A picture was
// refused while paid plans were closed, and its ref kept the refusal. Paid plans are open now: the agent places the
// picture, and the tool reports the refusal the ref kept. What the model is sent, in that round and in every later one,
// names the way out a refusal made now names, never the Discord; what the chat keeps, on screen and on disk, is the
// refusal as it was made. Only the network and the disk are faked: the loop, the store and the request builder are the
// app's own, and this file imports nothing the change added, so the app before it must fail it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const held = vi.hoisted(() => ({ store: null as unknown, result: {} as Record<string, unknown> }));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    has: (name: string) => name === "add_clips",
    run: vi.fn(async () => ({ ...held.result })),
    store: () => held.store,
  })),
}));
vi.mock("../agent/api", () => ({ inferRound: vi.fn(), inferRoundStreaming: vi.fn() }));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));

import { inferRoundStreaming } from "../agent/api";
import { clearUsage, CreditLimitError, refreshUsage } from "../api/usage";
import { DISCORD_URL } from "../lib/community";
import { samples } from "../test/billingKit";
import { failedPlacementMessage } from "../tools/refState";
import { ProjectStoreAccess, type FsLike } from "../tools/store";
import { jobWakePrompt, resetHistoryModeSupport, useChat } from "./chat";
import { useEditor } from "./editor";
import { persistSessionSoon } from "./transcriptFile";

class MemFs implements FsLike {
  async exists(): Promise<boolean> {
    return false;
  }
  async readTextFile(): Promise<string> {
    throw new Error("ENOENT");
  }
  async writeTextFile(): Promise<void> {}
  async mkdir(): Promise<void> {}
}

const DIR = "C:/proj";
const ASK = "place the picture of the launch";
const REF = "media_gen_launch";
const LABEL = "a picture of the launch";
const TELL = "tell the user";

type Part = Record<string, unknown>;
type Body = {
  round_input: { user_text?: string; tool_results?: Array<{ call_id: string; result: Part }> };
  transcript: { requests: Array<{ message?: { text?: string }; response?: Part[] }> };
  history_mode?: string;
};
const requests: Body[] = [];
/** A server that rebuilds the model's input from the chat (`client`), or an older one that does not. */
let server: "client" | "legacy" = "client";
/** The /usage reply the server gives now. */
let usage = "usage_free_account";

/** The server and the model behind it, as far as this journey needs them: the person's ask is answered by placing the
 *  picture, anything else by a short reply. */
function serve(body: Body): Record<string, unknown> {
  requests.push(body);
  const mode = server === "client" ? { history_mode: "client" } : {};
  const answer = { error: "", usage: {}, provider_snapshot: {}, ...mode };
  return body.round_input.user_text?.includes(ASK)
    ? {
        kind: "tool_calls",
        pending_calls: [{ call_id: "call_1", name: "add_clips", arguments: { media_ref: REF } }],
        final_text: "",
        finish_reason: "tool_calls",
        ...answer,
      }
    : { kind: "text", pending_calls: [], final_text: "Done.", finish_reason: "stop", ...answer };
}

/** A refusal up to where it says what to tell the person, and what it says from there. */
const before = (text: string): string => text.slice(0, text.indexOf(TELL) + TELL.length);
const after = (text: string): string => text.slice(text.indexOf(TELL) + TELL.length);

/** The refusal a picture's request is given with the /usage reply `sample` taken in (a sign-out first). */
async function refusedWith(sample: string): Promise<string> {
  clearUsage();
  usage = sample;
  await refreshUsage();
  return new CreditLimitError({ used: 750, limit: 750 }, "The requested picture was not submitted")
    .message;
}

/** What the agent is told when the picture's job failed for `why`. */
const wakeOf = (why: string): string =>
  jobWakePrompt([
    {
      id: "j1",
      tool: "generate_image",
      label: LABEL,
      status: "failed",
      startedBy: "chat",
      error: why,
    },
  ]);

async function ask(text: string, system = false): Promise<void> {
  await useChat.getState().send(text, [], system ? { system: true } : undefined);
}

const turns = () => useChat.getState().turns;
const placed = (parts: Part[] | undefined): Part | undefined =>
  parts?.find((p) => p.kind === "tool_result" && p.call_id === "call_1");
/** The placing's result as a request's history carries it. */
const resultIn = (body: Body): Part | undefined =>
  placed(body.transcript.requests.flatMap((r) => r.response ?? []));
/** The chat as it was last saved to disk. */
const saved = (): Array<{ message: { text: string }; response: Part[] }> =>
  (persistSessionSoon as Any).mock.calls.at(-1)[1].requests;

/** The refusal the ref kept, made while paid plans were closed. */
let kept = "";
/** The same refusal as one made now, where paid plans are open, would end. */
let asNow = "";

beforeEach(async () => {
  vi.clearAllMocks();
  requests.length = 0;
  server = "client";
  resetHistoryModeSupport();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) =>
      String(url).endsWith("/usage")
        ? new Response(JSON.stringify(samples[usage]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        : new Response(null, { status: 204 }),
    ),
  );
  kept = await refusedWith("usage_billing_off");
  asNow = before(kept) + after(await refusedWith("usage_free_account"));
  held.result = { ok: false, error: failedPlacementMessage(REF, kept) };
  held.store = new ProjectStoreAccess(DIR, new MemFs());
  (inferRoundStreaming as Any).mockImplementation(async (body: Body) => serve(body));
  useEditor.setState({
    projectId: "p1",
    store: { projectDir: DIR, writeProjectText: vi.fn() } as Any,
    timeline: null,
  });
  useChat.setState({
    projectId: "p1",
    turns: [],
    session: null,
    providerSnapshot: null,
    streaming: false,
    pending: null,
    closing: false,
    error: null,
    model: "gpt-5.4",
    effort: "high",
    mode: "autopilot",
  });
});

afterEach(() => {
  clearUsage();
  vi.unstubAllGlobals();
});

describe("a refusal for credits the chat kept, read after paid plans opened", () => {
  it("is told to the model in the very next round as a refusal made now would end, and kept as it was made", async () => {
    expect(kept).toContain(DISCORD_URL);
    expect(asNow).not.toContain(DISCORD_URL);
    await ask(ASK);
    expect(requests).toHaveLength(2);
    const round = requests[1];
    expect(round.round_input.tool_results?.[0].result.error).toBe(
      failedPlacementMessage(REF, asNow),
    );
    expect(resultIn(round)?.error).toBe(failedPlacementMessage(REF, asNow));
    expect((resultIn(round)?.model_result as Part).error).toBe(failedPlacementMessage(REF, asNow));
    expect(JSON.stringify(round)).not.toContain(DISCORD_URL);
    expect(placed(turns()[0].parts)?.error).toBe(failedPlacementMessage(REF, kept));
  });

  it("goes with every later message so, and is saved to disk as it was made", async () => {
    await ask(ASK);
    await ask("thanks");
    const next = requests.at(-1)!;
    expect(next.round_input.user_text).toContain("thanks");
    expect(resultIn(next)?.error).toBe(failedPlacementMessage(REF, asNow));
    expect(JSON.stringify(requests)).not.toContain(DISCORD_URL);
    expect(placed(saved()[0].response)?.error).toBe(failedPlacementMessage(REF, kept));
  });

  it("names the Discord again once paid plans close, for a refusal kept from while they were open", async () => {
    const keptOpen = await refusedWith("usage_free_account");
    const closed = await refusedWith("usage_billing_off");
    held.result = { ok: false, error: failedPlacementMessage(REF, keptOpen) };
    await ask(ASK);
    expect(requests[1].round_input.tool_results?.[0].result.error).toBe(
      failedPlacementMessage(REF, before(keptOpen) + after(closed)),
    );
  });

  it("tells a finished job's failure the same way, and keeps the note as the app wrote it", async () => {
    const wake = wakeOf(kept);
    await ask(wake, true);
    expect(requests[0].round_input.user_text).toContain(`- ${LABEL} FAILED: ${asNow}`);
    await ask("thanks");
    expect(requests.at(-1)!.transcript.requests[0].message?.text).toContain(
      `- ${LABEL} FAILED: ${asNow}`,
    );
    expect(JSON.stringify(requests)).not.toContain(DISCORD_URL);
    expect(turns()[0].userText).toBe(wake);
    expect(saved()[0].message.text).toBe(wake);
  });

  it("sends what the person typed word for word, a refusal they pasted included", async () => {
    const typed = `Why did it say this? ${kept}`;
    await ask(typed);
    expect(requests[0].round_input.user_text).toContain(typed);
    await ask("and now?");
    expect(requests.at(-1)!.transcript.requests[0].message?.text).toContain(typed);
  });
});

describe("the same, on a server that does not rebuild the model's input from the chat (an older one)", () => {
  beforeEach(() => {
    server = "legacy";
  });

  it("words it in the round's own results, and in the history the next message sends", async () => {
    await ask(ASK);
    const round = requests[1];
    expect(round.history_mode).toBeUndefined();
    expect(round.round_input.tool_results?.[0].result.error).toBe(
      failedPlacementMessage(REF, asNow),
    );
    expect(resultIn(round)).toBeUndefined();
    await ask("thanks");
    expect(requests.at(-1)!.history_mode).toBeUndefined();
    expect(resultIn(requests.at(-1)!)?.error).toBe(failedPlacementMessage(REF, asNow));
    expect(JSON.stringify(requests)).not.toContain(DISCORD_URL);
  });
});
