// The real server's free refusals (art-daddy/backlog#229; Akaru#50 round 2, the window guard): a round, or a compaction,
// that the server counts over the model's window is refused before anything is sent to the vendor or charged, and the app
// turns the refusal into the "too long" card. The other rows of this lane answer from scripted replies built from the
// server's shapes; these rows send the app's own requests to a real server, so the shapes and the words are the server's.
//
// Run against a local QA server started from the server's integration head with no vendor key: a placeholder key, and
// its Azure endpoint pointed at the recorder this file starts (ARTDADDY_QA_VENDOR_PORT, 8412), which bills nothing,
// answers every request 400 and counts it (README, "I. The real server's free refusals").
//   ARTDADDY_QA_REAL_SERVER=http://127.0.0.1:8411
// Skipped when ARTDADDY_QA_REAL_SERVER is not set.
import { createServer, type Server } from "node:http";
import type { Page, Route } from "@playwright/test";
import { record } from "../../lib/timing";
import type { AgentRig } from "../agent-and-models/lib/qa";
import { compacted, compactTooLong, nothingToCompact } from "./fixtures/replies/compaction";
import { sayAt, stepAt, tooLongRound } from "./fixtures/replies/context";
import { expect, test } from "./lib/rig";

const REAL = (process.env.ARTDADDY_QA_REAL_SERVER ?? "").replace(/\/$/, "");
const VENDOR_PORT = Number(process.env.ARTDADDY_QA_VENDOR_PORT ?? 8412);
const PROJECT = "sweep_qa_ctxw_realserver";
const ASK = "Read the whole interview and pick the strongest opening line";
const ANSWER = "The strongest opening is the smoky-notes line.";
const WINDOW = 272_000;

test.skip(
  !REAL,
  "needs a local QA server from the server's integration head (ARTDADDY_QA_REAL_SERVER)",
);

type Seen = { path: string; status: number; body: string; ms: number };

// The vendor's stand-in: the QA server's only way out to a model. It counts what reaches it and answers nothing useful.
let vendor: Server | undefined;
let vendorSeen = 0;
test.beforeAll(async () => {
  vendor = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      vendorSeen += 1;
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "QA stand-in: no model here", type: "invalid_request_error" },
        }),
      );
    });
  });
  await new Promise<void>((ok, fail) => {
    vendor!.once("error", fail);
    vendor!.listen(VENDOR_PORT, "127.0.0.1", ok);
  });
});
test.afterAll(async () => {
  await new Promise<void>((ok) => (vendor ? vendor.close(() => ok()) : ok()));
});

/** How many requests reached the vendor's stand-in so far. */
function vendorRequests(): number {
  return vendorSeen;
}

/** About `tokens` tokens of plain words, at the server's rough 4 characters a token. */
function padding(tokens: number): string {
  const unit = "The interview runs long on the warm tones, the slow pace and the honey captions. ";
  return unit.repeat(Math.ceil((tokens * 4) / unit.length));
}

/** From now on, the app's requests to `path` go to the real server instead of the scripted one (the first `limit` of
 *  them; later ones go on to the scripted server), the newest message of the chat they carry made `pad` tokens longer,
 *  so the chat is over the window as the server counts it. */
async function viaRealServer(
  page: Page,
  origin: string,
  path: "/inference/stream" | "/inference/compact",
  pad: number,
  seen: Seen[],
  limit = Infinity,
): Promise<void> {
  let forwarded = 0;
  await page.route(`${origin}${path}`, async (route: Route) => {
    const req = route.request();
    if (req.method() !== "POST" || forwarded >= limit) return route.fallback();
    forwarded += 1;
    const body = JSON.parse(req.postData() ?? "{}") as Record<string, unknown>;
    const requests = (
      path === "/inference/stream"
        ? (body.transcript as { requests?: unknown[] } | undefined)?.requests
        : body.requests
    ) as Array<{ message?: { text?: string } }> | undefined;
    const last = requests?.at(-1);
    if (pad && last)
      last.message = { ...last.message, text: `${last.message?.text ?? ""}\n${padding(pad)}` };
    const headers = { ...req.headers() };
    // The QA server lets a caller on this machine in without a sign-in; the rig's test token means nothing to it.
    delete headers.authorization;
    const t0 = Date.now();
    const response = await route.fetch({
      url: `${REAL}${path}`,
      postData: JSON.stringify(body),
      headers,
    });
    const text = await response.text();
    seen.push({ path, status: response.status(), body: text, ms: Date.now() - t0 });
    await route.fulfill({
      status: response.status(),
      headers: {
        ...response.headers(),
        "access-control-allow-origin": req.headers().origin ?? "*",
        "access-control-allow-credentials": "true",
      },
      body: text,
    });
  });
}

/** The result frame of a streamed round, as JSON. */
function resultFrame(sse: string): Record<string, unknown> {
  const frame = sse.split(/\r?\n\r?\n/).find((f) => f.startsWith("event: result"));
  if (!frame) throw new Error(`no result frame in: ${sse.slice(0, 400)}`);
  return JSON.parse(
    frame
      .split(/\r?\n/)
      .find((l) => l.startsWith("data: "))!
      .slice(6),
  ) as Record<string, unknown>;
}

/** The result a scripted reply ends with. */
function scriptedResult(reply: ReturnType<typeof tooLongRound>): Record<string, unknown> {
  if (reply.kind !== "stream") throw new Error("not a streamed reply");
  const last = reply.steps.at(-1) as { result?: Record<string, unknown> };
  return last.result!;
}

async function fullChat(qa: AgentRig, input: number): Promise<void> {
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], input - 1_000),
    sayAt("The captions are on t1.", { input, credits: 1 }),
  );
  await qa.send("add the captions");
  await expect(qa.reply("The captions are on t1.")).toBeVisible();
  await qa.idle();
}

test("RS1: the real server's free refusal (nothing sent to the vendor) is met by one automatic compaction and one more send, with no card", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  const seen: Seen[] = [];
  const vendorBefore = vendorRequests();
  // The message goes to the real server, over its window; the one more send after the compaction (which the real server
  // cannot write without a model) goes to the scripted server, as one that now fits.
  await viaRealServer(qa.page, qa.server.origin, "/inference/stream", 300_000, seen, 1);
  cw.desk.next({ kind: "ok", answer: compacted(["add the captions", ASK]) });
  qa.server.script(sayAt(ANSWER, { input: 60_000, credits: 1 }));
  await cw.watchPane(/The strongest opening/);
  const sent = Date.now();
  await qa.send(ASK);
  await expect(qa.reply(ANSWER)).toBeVisible({ timeout: 60_000 });
  record(
    cw.wait("free refusal, compaction and one more send to the first words, real server"),
    (await cw.textSeenAt(/The strongest opening/)) - sent,
  );
  await qa.idle();
  await qa.page.waitForTimeout(1_500);

  expect(seen).toHaveLength(1);
  const result = resultFrame(seen[0].body);
  expect(result).toMatchObject({ kind: "error", error_code: "context_too_long", window: WINDOW });
  expect(result.input_tokens as number).toBeGreaterThan(WINDOW);
  // Free: nothing measured, nothing booked. What lets the app compact and send again by itself.
  expect(result.context, "no context block: no model call ran").toBeUndefined();
  expect((result.usage as { credits?: number } | undefined)?.credits).toBe(0);
  expect(vendorRequests(), "requests that reached the vendor").toBe(vendorBefore);

  expect(cw.desk.triggers()).toEqual(["auto"]);
  const resent = qa.server.modelRounds().filter((r) => JSON.stringify(r.body).includes(ASK));
  expect(resent, "the one more send").toHaveLength(1);
  expect(JSON.stringify(resent[0].body)).toContain("[This chat was compacted:");
  await expect(cw.tooLongCard).toHaveCount(0);
  await expect(cw.compactDialog).toHaveCount(0);
  await expect(qa.pane).not.toContainText(
    /azure error|context_length_exceeded|grown too long for the AI model/i,
  );

  // The scripted refusal the D rows answer with is the real one: the fields the app reads, with the same values where
  // they decide what the app does.
  const scripted = scriptedResult(tooLongRound(291_000));
  for (const key of [
    "kind",
    "error",
    "error_code",
    "input_tokens",
    "window",
    "usage",
    "history_mode",
  ])
    expect(Object.keys(scripted), `the scripted refusal has ${key}`).toContain(key);
  expect(scripted.context).toBeUndefined();
  expect((scripted.usage as { credits?: number }).credits).toBe(0);
  expect(scripted.finish_reason).toBe(result.finish_reason);
  expect(scripted.history_mode).toBe(result.history_mode);
  expect(scripted.error).toBe(result.error);
});

test("RS2: the real server refuses its summary as well (413, free): the card offers only a new chat, and nothing more is sent", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  const seen: Seen[] = [];
  const vendorBefore = vendorRequests();
  await viaRealServer(qa.page, qa.server.origin, "/inference/stream", 300_000, seen);
  await viaRealServer(qa.page, qa.server.origin, "/inference/compact", 300_000, seen);
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible({ timeout: 60_000 });
  await qa.idle();
  // Give a round the app might still send after the summary was refused the time to reach the server.
  await qa.page.waitForTimeout(3_000);
  await test.info().attach("real-server-sequence.json", {
    body: JSON.stringify(
      seen.map((s) => ({
        path: s.path,
        status: s.status,
        ms: s.ms,
        refused:
          s.path === "/inference/stream"
            ? resultFrame(s.body).error_code
            : (JSON.parse(s.body) as { detail?: { error?: string } }).detail?.error,
      })),
      null,
      2,
    ),
    contentType: "application/json",
  });
  const rounds = seen.filter((s) => s.path === "/inference/stream");
  const compactions = seen.filter((s) => s.path === "/inference/compact");
  expect(compactions, "one automatic compaction, asked of the real server").toHaveLength(1);
  expect(compactions[0].status).toBe(413);
  const detail = (JSON.parse(compactions[0].body) as { detail: Record<string, unknown> }).detail;
  expect(detail).toMatchObject({ error: "context_too_long", window: WINDOW });
  expect(detail.input_tokens as number).toBeGreaterThan(WINDOW);
  // The scripted 413 the D and C rows answer with is the real one's shape.
  expect(Object.keys(detail).sort()).toEqual(Object.keys(compactTooLong().body.detail).sort());
  expect(vendorRequests(), "requests that reached the vendor").toBe(vendorBefore);

  // Once even the summary does not fit, the message is not sent again (rows D4, D4b): the server would only refuse it
  // again, and "Compact and retry" could only fail the same way, so only "Start a new chat" is left.
  expect(rounds, "rounds sent: the refused one only").toHaveLength(1);
  await expect(cw.tooLongCard).toContainText(
    "Your message and the chat are too long for GPT-6 Luna. It wasn't sent.",
  );
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(cw.compactAndRetry).toHaveCount(0);
  await expect(qa.pane).not.toContainText(/service ran into a problem/i);
});

test("RS3: Compact now on a chat with no tool round: the real server says there is nothing to compact; nothing changes", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  qa.server.script(sayAt("Hello. What shall we make?", { input: 40_000, credits: 0.5 }));
  await qa.send("hello");
  await expect(qa.reply("Hello. What shall we make?")).toBeVisible();
  await qa.idle();
  qa.server.script(sayAt("A cooking reel, then.", { input: 41_000, credits: 0.5 }));
  await qa.send("a cooking reel");
  await expect(qa.reply("A cooking reel, then.")).toBeVisible();
  await qa.idle();
  const seen: Seen[] = [];
  const vendorBefore = vendorRequests();
  await viaRealServer(qa.page, qa.server.origin, "/inference/compact", 0, seen);
  await cw.compactByHand();
  await expect(qa.pane).toContainText(/nothing to compact/i, { timeout: 30_000 });
  const compaction = seen.find((s) => s.path === "/inference/compact");
  if (compaction) {
    // The app asked; the server's answer is the scripted one's word for word (row C12 answers with it).
    expect(compaction.status).toBe(409);
    expect(JSON.parse(compaction.body)).toEqual(nothingToCompact().body);
  }
  await expect(qa.reply("Hello. What shall we make?")).toBeVisible();
  await expect(qa.reply("A cooking reel, then.")).toBeVisible();
  await expect(cw.compactedLine).toHaveCount(0);
  expect(vendorRequests(), "requests that reached the vendor").toBe(vendorBefore);
});
