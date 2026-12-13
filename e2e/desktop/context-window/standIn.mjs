// The stand-in ArtDaddy service for the real-app context-window lane (run.mjs, art-daddy/backlog#229): what the
// generation lane's stand-in answers (../generation/standIn.mjs: its sign-in and logging rules are kept here word for
// word), plus the compaction route, all scripted by the lane and in this process. Nothing here calls anything: no
// model, no vendor, no payment.
//
//   - POST /client/compatibility: "supported", for whatever catalog the app presents (as the shared stand-in).
//   - POST /inference/stream: the next scripted model reply (replies.mjs), in the server's own wire format
//     (sse_starlette's CRLF framing: `event: delta` frames, then one `event: result` with the round's result, which
//     carries the `context` block and `usage.credits`). A round with no reply scripted is answered 500 and counted, so
//     an extra round cannot pass unnoticed. The app's "background work finished" rounds have their own queue
//     (answered "Noted." when it is empty), so one can never take the reply scripted for the person's next message.
//   - POST /inference/compact: the next scripted compaction answer, from its own queue (replies.mjs compactOk,
//     compactError, compactHold): answered at once, as an HTTP error, or held until the lane calls `release()`. An app
//     that hangs up first (a Stop, File > Exit, a crash) is noted as `left`. A compaction with nothing scripted is
//     answered 500 and counted, so a loop, a duplicate after a failure or a compaction nobody asked for cannot pass
//     unnoticed. Kept for each: its trigger, whether it carried a focus (yes or no, never the words), how many messages
//     it carried and how many of them carried the person's `typed` words (and how many words: a count, never the
//     words), when it came and how it ended.
//   - POST /ai/{proxy} and /ai/{proxy}/quote: always refused 503 and counted (this lane needs no paid call).
//   - GET /usage: a balance. /telemetry/* and /e: 204, unread.
//
// Saved sign-ins (qa skill, rule 12): this lane's build keeps its own (src-tauri/src/build_profile.rs), but a build made
// before art-daddy/backlog#442 read the installed app's keychain entry and sent HIS refresh token to POST
// /auth/desktop/refresh. Every /auth/ route is answered 503
// (never 401 or 403, which would make the app delete the saved sign-in; never new tokens, which would overwrite it), and
// its body is never read. The lane runs the app with the e2e sign-in bypass, under which a renewal that fails sends no
// token at all: so this answers only requests that carry no Authorization header, and refuses any request that carries
// one with 503 without looking at it. Only method, path and status are logged; no body and no header is written anywhere.
//
// The bodies of the requests it answers stay in this process: the facts the lane judges (which watched needles a round
// carried, its tool results, the person's text) are kept in memory for the checks, and only counts and names reach the
// report (run.mjs).
import { appendFileSync } from "node:fs";
import http from "node:http";
import { performance } from "node:perf_hooks";

import { say } from "./replies.mjs";

/** The first line of the message the app sends the model when background work it started has finished (the app's own
 *  words: src/store/jobNotes.ts JOB_WAKE_LEAD). */
export const WAKE_LEAD = "Background work you started earlier has finished:";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function frame(event, data) {
  return `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
}

/** How many of a compaction's messages carry the person's own words (`typed`), and how many words they come to. */
function typedCount(body) {
  const requests = Array.isArray(body?.requests) ? body.requests : [];
  let messages = 0;
  let words = 0;
  for (const r of requests) {
    const m = r?.message;
    if (!m || m.from_app === true || typeof m.typed !== "string") continue;
    messages += 1;
    words += (m.typed.match(/\S+/g) ?? []).length;
  }
  return { messages, words };
}

export class CtxStandIn {
  constructor({ logFile = "" } = {}) {
    this.logFile = logFile;
    /** method, path, status of every request, in order. */
    this.log = [];
    /** Paid calls (POST /ai/..., the quote included), refused 503, in order: this lane expects none. */
    this.paid = [];
    /** Model rounds no reply was scripted for, and compactions no answer was scripted for. */
    this.unscripted = { rounds: 0, compactions: 0 };
    /** Requests other than a sign-in route that carried an Authorization header (refused unread). */
    this.withToken = 0;
    /** Strings looked for in every model round and compaction body (the fixtures' needles): which of them a request
     *  carried is kept, never the body. */
    this.watch = [];
    /** Model rounds, as facts read from them (never the body itself). */
    this.rounds = [];
    this.replies = [];
    /** Replies for the app's "background work finished" rounds, kept apart: whether and when the app sends one can
     *  vary (after a restart, art-daddy/backlog#157), and one must never take the reply meant for the person's message.
     *  With none queued, such a round is answered "Noted.". */
    this.wakeReplies = [];
    /** Compactions (POST /inference/compact), as facts read from them (never the words they carried). */
    this.compactions = [];
    this.compactQueue = [];
    /** Held compactions waiting for `release()`, oldest first; and releases given before any was held. */
    this.holds = [];
    this.releasesAhead = 0;
    this.usage = { metered: true, used: 12, limit: 500, remaining: 488, over: false };
    this.server = http.createServer((req, res) => void this.answer(req, res));
  }

  async start(port) {
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", resolve);
    });
    this.url = `http://127.0.0.1:${port}`;
    return this;
  }

  close() {
    this.closing = true;
    const closed = new Promise((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
    for (const h of this.holds.splice(0)) h.resolve();
    return closed;
  }

  /** Queue the replies for the next model rounds: a reply, or a function of the round (its facts) that returns one. */
  script(...replies) {
    this.replies.push(...replies);
  }

  /** Queue the replies for the next "background work finished" rounds. */
  scriptWake(...replies) {
    this.wakeReplies.push(...replies);
  }

  /** Queue how the next compactions are answered, in order: an outcome (replies.mjs compactOk, compactError,
   *  compactHold), or a function of the compaction's facts and its body (in this process only) that returns one. */
  compact(...outcomes) {
    this.compactQueue.push(...outcomes);
  }

  /** Let the oldest held compaction be answered. A release given before it is held is kept for it. */
  release() {
    const next = this.holds.shift();
    if (next) next.resolve();
    else this.releasesAhead += 1;
  }

  get unusedReplies() {
    return this.replies.length + this.wakeReplies.length;
  }

  get unusedCompactions() {
    return this.compactQueue.length;
  }

  /** Forget what the last scenario scripted and did not use (so it cannot answer the next one's rounds); how many. */
  drop() {
    const left = {
      replies: this.replies.length,
      wakeReplies: this.wakeReplies.length,
      compactions: this.compactQueue.length,
      releasesAhead: this.releasesAhead,
    };
    this.replies.length = 0;
    this.wakeReplies.length = 0;
    this.compactQueue.length = 0;
    this.releasesAhead = 0;
    return left;
  }

  /** The compactions still held (not answered, the app still waiting). */
  get held() {
    return this.compactions.filter((c) => c.status === "held" && !c.left);
  }

  note(method, path, status) {
    this.log.push(`${method} ${path} ${status}`);
    if (this.logFile)
      appendFileSync(this.logFile, `${new Date().toISOString()} ${method} ${path} ${status}\n`);
  }

  cors(req) {
    return {
      "access-control-allow-origin": req.headers.origin || "*",
      "access-control-allow-credentials": "true",
      "access-control-expose-headers": "X-Request-ID, Retry-After",
      vary: "origin",
    };
  }

  json(req, res, status, payload, headers = {}) {
    res.writeHead(status, { ...this.cors(req), "content-type": "application/json", ...headers });
    res.end(JSON.stringify(payload));
    return status;
  }

  async answer(req, res) {
    const path = (req.url || "/").split("?")[0];
    const method = req.method || "GET";
    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...this.cors(req),
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers":
          req.headers["access-control-request-headers"] || "content-type",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }
    // A sign-in route, or a request that carries somebody's token: 503, unread (see the header of this file).
    if (path.startsWith("/auth/") || req.headers.authorization) {
      if (!path.startsWith("/auth/")) this.withToken += 1;
      req.resume();
      this.note(
        method,
        path,
        this.json(req, res, 503, { detail: "QA stand-in: no sign-in service here" }),
      );
      return;
    }
    if (path.startsWith("/telemetry/") || path === "/e") {
      req.resume();
      res.writeHead(204, this.cors(req));
      res.end();
      this.note(method, path, 204);
      return;
    }
    // A paid route: refused unread, and counted (this lane scripts no paid call; any is a finding).
    if (path.startsWith("/ai/")) {
      req.resume();
      this.paid.push({ method, proxy: path.slice(4), at: performance.now() });
      this.note(
        method,
        path,
        this.json(req, res, 503, { detail: "QA stand-in: no paid service here" }),
      );
      return;
    }
    const raw = await new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", () => resolve(""));
    });
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    let status;
    if (method === "POST" && path === "/client/compatibility") {
      const catalog = body?.catalog_id ?? null;
      status =
        typeof catalog === "string" && catalog
          ? this.json(req, res, 200, {
              catalog_id: catalog,
              supported: true,
              required_update: false,
            })
          : this.json(req, res, 400, { detail: "catalog_id is required" });
    } else if (method === "GET" && path === "/usage") status = this.json(req, res, 200, this.usage);
    else if (method === "POST" && path === "/inference/stream")
      status = await this.modelRound(req, res, body, raw);
    else if (method === "POST" && path === "/inference/compact")
      status = await this.compactRound(req, res, body, raw);
    else status = this.json(req, res, 503, { detail: "QA stand-in: no service here" });
    this.note(method, path, status);
  }

  /** Which watched strings `text` carries. */
  hits(text) {
    return this.watch.filter((n) => text.includes(n));
  }

  async modelRound(req, res, body, raw) {
    const input = body?.round_input ?? {};
    const extras = Array.isArray(input.extra_texts) ? input.extra_texts.map(String) : [];
    const toolResults = Array.isArray(input.tool_results) ? input.tool_results : [];
    const round = {
      index: this.rounds.length + 1,
      at: performance.now(),
      bytes: Buffer.byteLength(raw),
      userText:
        typeof input.user_text === "string" && input.user_text
          ? input.user_text
          : extras.join("\n"),
      toolResults: toolResults.map((r) => ({
        name: r?.name,
        callId: r?.call_id,
        result: r?.result ?? {},
      })),
      /** Watched strings anywhere in the request (the history it re-sends included). */
      hits: this.hits(raw),
      /** Watched strings in this round's own input (the new message, its attachments, the tool results). */
      inputHits: this.hits(JSON.stringify(input)),
    };
    round.wake = round.userText.startsWith(WAKE_LEAD);
    this.rounds.push(round);
    const source = round.wake ? (this.wakeReplies.shift() ?? say("Noted.")) : this.replies.shift();
    if (!source) {
      this.unscripted.rounds += 1;
      round.unscripted = true;
      round.end = "complete";
      round.endedAt = performance.now();
      return this.json(req, res, 500, { detail: { error: "internal_error" } });
    }
    const reply = typeof source === "function" ? source(round) : source;
    round.reply = reply.note;
    if (reply.kind === "http") {
      round.end = "complete";
      round.endedAt = performance.now();
      return this.json(req, res, reply.status, reply.body, {
        "x-request-id": `qa-ctxw-${round.index}`,
      });
    }
    res.writeHead(200, {
      ...this.cors(req),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-request-id": `qa-ctxw-${round.index}`,
    });
    res.flushHeaders?.();
    const left = new Promise((resolve) =>
      res.on("close", () => {
        if (!round.end) {
          round.end = "left";
          round.endedAt = performance.now();
        }
        resolve();
      }),
    );
    const echo = body?.history_mode === "client";
    for (const step of reply.steps) {
      if (round.end) return 200;
      if ("wait" in step) await Promise.race([sleep(step.wait), left]);
      else if ("delta" in step)
        res.write(frame("delta", { kind: step.kind ?? "text", text: step.delta }));
      else if ("result" in step) {
        const result =
          echo && step.result.kind !== "error"
            ? { ...step.result, history_mode: "client" }
            : step.result;
        round.end = "complete";
        round.endedAt = performance.now();
        res.end(frame("result", result));
        return 200;
      }
    }
    if (!round.end) {
      round.end = "complete";
      round.endedAt = performance.now();
      res.end();
    }
    return 200;
  }

  async compactRound(req, res, body, raw) {
    const c = {
      index: this.compactions.length + 1,
      at: performance.now(),
      /** "held" while it waits; then the HTTP status it was answered with, or "left". */
      status: "held",
      trigger: typeof body?.trigger === "string" ? body.trigger : null,
      focus: typeof body?.focus === "string" && body.focus.trim() !== "",
      requests: Array.isArray(body?.requests) ? body.requests.length : 0,
      typed: typedCount(body),
      hits: this.hits(raw),
    };
    this.compactions.push(c);
    res.on("close", () => {
      if (res.writableEnded || this.closing) return;
      c.left = true;
      c.status = "left";
      c.endedAt = performance.now();
      // A held compaction whose app has gone is let go at once: a later release() is for the next one.
      const i = this.holds.findIndex((h) => h.c === c);
      if (i >= 0) this.holds.splice(i, 1)[0].resolve();
    });
    const source = this.compactQueue.shift();
    if (!source) {
      this.unscripted.compactions += 1;
      c.unscripted = true;
      c.status = this.json(req, res, 500, { detail: { error: "internal_error" } });
      c.answeredAt = performance.now();
      return c.status;
    }
    let outcome = typeof source === "function" ? source(c, body) : source;
    if (outcome.kind === "hold") {
      const then = outcome.then;
      if (this.releasesAhead > 0) this.releasesAhead -= 1;
      else await new Promise((resolve) => this.holds.push({ c, resolve }));
      outcome = then;
    }
    if (!c.left && !this.closing && outcome.delayMs) await sleep(outcome.delayMs);
    if (c.left) return "left";
    if (this.closing) {
      // The run ended with it still held: the stand-in let it go, not the app.
      c.status = "unanswered";
      return "unanswered";
    }
    const status = outcome.kind === "ok" ? 200 : outcome.error.status;
    const payload = outcome.kind === "ok" ? outcome.answer : outcome.error.body;
    c.status = this.json(req, res, status, payload, {
      "x-request-id": `qa-ctxw-compact-${c.index}`,
    });
    c.answeredAt = performance.now();
    return c.status;
  }
}
