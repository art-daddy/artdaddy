// The stand-in ArtDaddy service for the real-app generation lane (busy.desktop.mjs): what the shared stand-in
// (scripts/qa/standInServer.mjs) answers, plus the parts a generation needs, all scripted by the lane and in this
// process. Nothing here calls anything: no model, no vendor, no payment.
//
//   - POST /client/compatibility: "supported", for whatever catalog the app presents (as the shared stand-in).
//   - POST /inference/stream: the next scripted model reply, in the server's own wire format (sse_starlette's CRLF
//     framing: `event: delta` frames, then one `event: result` with the round's RoundResult, src/agent/types.ts), as
//     the browser lane's fake server writes it (e2e/ui/agent-and-models/lib/fakeServer.ts). A round with no reply
//     scripted is answered 500 and counted, so an extra round cannot pass unnoticed. The app's "background work
//     finished" rounds have their own queue (answered "Noted." when it is empty), because whether one comes after a
//     restart can vary, and it must never take the reply scripted for the person's next message.
//   - POST /ai/{proxy}/quote: a price. POST /ai/{proxy}: taken as an order (202) from the lane's queue; the same order
//     number again is the same order (200, never a second one); a paid call nothing was queued for is answered 500 and
//     counted. GET /orders/{id} and POST /orders/{id}/ack: the order desk, in the server's shapes (src/api/orders.ts).
//     GET /qa-results/{id}: the private link to a finished result.
//   - GET /usage: a balance. /telemetry/* and /e: 204, unread.
//
// Saved sign-ins (qa skill, rule 12): this lane's build keeps its own (src-tauri/src/build_profile.rs), but a build made
// before art-daddy/backlog#442 read the installed app's keychain entry and sent HIS refresh token to POST
// /auth/desktop/refresh. Every /auth/ route is answered 503
// (never 401 or 403, which would make the app delete the saved sign-in; never new tokens, which would overwrite it), and
// its body is never read. The lane runs the app with the e2e sign-in bypass, under which a renewal that fails sends no
// token at all: so this answers only requests that carry no Authorization header, and refuses any request that carries
// one with 503 without looking at it. Only method, path and status are logged; no body and no header is written anywhere.
import { appendFileSync } from "node:fs";
import http from "node:http";
import { performance } from "node:perf_hooks";

const nowS = () => Date.now() / 1000;
const USAGE = { input_tokens: 1200, output_tokens: 40, reasoning_tokens: 0, cost_usd: 0 };
/** The first line of the message the app sends the model when background work it started has finished (the app's own
 *  words: src/store/jobNotes.ts JOB_WAKE_LEAD). */
export const WAKE_LEAD = "Background work you started earlier has finished:";

/** The `result` of a round that ends in words (RoundResultDTO, src/agent/types.ts). */
export function textResult(text) {
  return {
    kind: "text",
    pending_calls: [],
    final_text: text,
    error: "",
    finish_reason: "stop",
    usage: { ...USAGE },
    provider_snapshot: {},
  };
}

let callSeq = 0;
/** The `result` of a round that asks the app to run tools. */
export function toolCallsResult(calls, rationale = "") {
  return {
    kind: "tool_calls",
    pending_calls: calls.map((c, i) => ({
      call_id: `call_qa_busy_${++callSeq}`,
      name: c.name,
      arguments: c.arguments,
      ...(i === 0 && rationale ? { rationale } : {}),
    })),
    final_text: "",
    error: "",
    finish_reason: "tool_calls",
    usage: { ...USAGE },
    provider_snapshot: {},
  };
}

const wordsOf = (text) => text.match(/\S+\s*/g) ?? [];

/** A reply that streams `text` word by word and ends in words. */
export function say(text) {
  return {
    steps: [...wordsOf(text).map((w) => ({ delta: w })), { result: textResult(text) }],
    note: `says ${text.slice(0, 40)}`,
  };
}

/** A reply that streams a little prose, then asks for these tool calls. */
export function callTools(calls, prose = "") {
  return {
    steps: [
      ...wordsOf(prose).map((w) => ({ delta: w })),
      { result: toolCallsResult(calls, prose) },
    ],
    note: `calls ${calls.map((c) => c.name).join(", ")}`,
  };
}

function frame(event, data) {
  return `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
}

export class GenStandIn {
  constructor({ logFile = "" } = {}) {
    this.logFile = logFile;
    /** method, path, status of every request, in order. */
    this.log = [];
    /** Paid calls (POST /ai/{proxy}, not the quote), in order. */
    this.paid = [];
    /** Paid calls nothing was queued for, and model rounds no reply was scripted for. */
    this.unscripted = { paid: 0, rounds: 0 };
    /** Requests other than a sign-in route that carried an Authorization header (refused unread). */
    this.withToken = 0;
    this.orders = new Map();
    /** Model rounds, as facts read from them (never the body itself). */
    this.rounds = [];
    this.replies = [];
    /** Replies for the app's "background work finished" rounds, kept apart: whether and when the app sends one can
     *  vary (after a restart, art-daddy/backlog#157), and one must never take the reply meant for the person's message.
     *  With none queued, such a round is answered "Noted.". */
    this.wakeReplies = [];
    this.outcomes = new Map();
    this.quote = 24;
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
    return new Promise((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }

  /** Queue the replies for the next model rounds: a reply, or a function of the round (its facts) that returns one. */
  script(...replies) {
    this.replies.push(...replies);
  }

  /** Queue the replies for the next "background work finished" rounds. */
  scriptWake(...replies) {
    this.wakeReplies.push(...replies);
  }

  get unusedReplies() {
    return this.replies.length + this.wakeReplies.length;
  }

  /** Queue how the next paid call to `proxy` is taken: `{ answer }` (an order, running until `finish` or `fail`). */
  next(proxy, outcome) {
    const q = this.outcomes.get(proxy) ?? [];
    q.push(outcome);
    this.outcomes.set(proxy, q);
  }

  calls(proxy) {
    return this.paid.filter((c) => !proxy || c.proxy === proxy);
  }

  /** The order with this number, or the only order of this proxy. */
  order(idOrProxy) {
    const found = this.orders.get(idOrProxy);
    if (found) return found;
    const all = [...this.orders.values()].filter((o) => !idOrProxy || o.proxy === idOrProxy);
    if (all.length !== 1)
      throw new Error(
        `expected one order${idOrProxy ? ` of ${idOrProxy}` : ""}, found ${all.length}`,
      );
    return all[0];
  }

  /** The order is made: the next time the app asks, it is ready, and charged. */
  finish(id) {
    const o = this.order(id);
    o.state = "ready";
    o.charged = 10;
    o.updatedAt = nowS();
    o.decidedAt = performance.now();
  }

  /** The order failed, in the server's words (a failed order is never charged). */
  fail(id, { message, code = "generation_failed", retryable = false, detail } = {}) {
    const o = this.order(id);
    o.state = "failed";
    o.charged = 0;
    o.error = { code, message, retryable, ...(detail ? { detail } : {}) };
    o.updatedAt = nowS();
    o.decidedAt = performance.now();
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

  json(req, res, status, payload) {
    res.writeHead(status, { ...this.cors(req), "content-type": "application/json" });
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
      status = await this.modelRound(req, res, body);
    else if (method === "POST" && /^\/ai\/[a-z_]+\/quote$/.test(path))
      status = this.json(req, res, 200, { priced: true, credits: this.quote });
    else if (method === "POST" && /^\/ai\/[a-z_]+$/.test(path))
      status = this.paidCall(req, res, path.slice(4), body);
    else if (/^\/orders\/[^/]+(\/ack)?$/.test(path))
      status = this.orderDesk(req, res, method, path);
    else if (method === "GET" && path.startsWith("/qa-results/"))
      status = this.link(req, res, path);
    else status = this.json(req, res, 503, { detail: "QA stand-in: no service here" });
    this.note(method, path, status);
  }

  paidCall(req, res, proxy, body) {
    const orderId = typeof body?.order_id === "string" ? body.order_id : undefined;
    const call = { proxy, orderId, at: performance.now(), status: 0 };
    this.paid.push(call);
    const known = orderId ? this.orders.get(orderId) : undefined;
    if (known) {
      call.repeat = true;
      return (call.status = this.json(req, res, 200, { order: this.view(known) }));
    }
    const outcome = this.outcomes.get(proxy)?.shift();
    if (!outcome || !orderId) {
      this.unscripted.paid += 1;
      return (call.status = this.json(req, res, 500, { detail: { error: "internal_error" } }));
    }
    const t = nowS();
    const order = {
      id: orderId,
      proxy,
      state: "running",
      answer: outcome.answer,
      charged: 0,
      createdAt: t,
      updatedAt: t,
      polls: 0,
      downloads: 0,
      acks: 0,
      pollTimes: [],
    };
    this.orders.set(orderId, order);
    return (call.status = this.json(req, res, 202, { order: this.view(order) }));
  }

  view(o) {
    const base = {
      order_id: o.id,
      state: o.state,
      created_at: o.createdAt,
      updated_at: o.updatedAt,
    };
    if (o.state === "ready")
      return {
        ...base,
        charged_credits: o.charged,
        result: {
          url: `${this.url}/qa-results/${encodeURIComponent(o.id)}`,
          bytes: JSON.stringify(o.answer).length,
          content_type: "application/json",
          expires_at: nowS() + 900,
        },
      };
    if (o.state === "collected" || o.state === "expired")
      return { ...base, charged_credits: o.charged };
    if (o.state === "failed") return { ...base, error: o.error };
    return base;
  }

  orderDesk(req, res, method, path) {
    const m = /^\/orders\/([^/]+)(\/ack)?$/.exec(path);
    const o = this.orders.get(decodeURIComponent(m[1]));
    if (!o) return this.json(req, res, 404, { detail: { error: "order_not_found" } });
    if (m[2] && method === "POST") {
      o.acks += 1;
      if (o.state === "ready") o.state = "collected";
    } else {
      o.polls += 1;
      o.pollTimes.push(performance.now());
    }
    return this.json(req, res, 200, { order: this.view(o) });
  }

  link(req, res, path) {
    const o = this.orders.get(decodeURIComponent(path.split("/").pop() ?? ""));
    if (!o || o.state !== "ready") return this.json(req, res, 404, { detail: "no such result" });
    o.downloads += 1;
    return this.json(req, res, 200, o.answer);
  }

  async modelRound(req, res, body) {
    const input = body?.round_input ?? {};
    const extras = Array.isArray(input.extra_texts) ? input.extra_texts.map(String) : [];
    const toolResults = Array.isArray(input.tool_results) ? input.tool_results : [];
    const round = {
      index: this.rounds.length + 1,
      at: performance.now(),
      userText:
        typeof input.user_text === "string" && input.user_text
          ? input.user_text
          : extras.join("\n"),
      toolResults: toolResults.map((r) => ({ name: r?.name, result: r?.result ?? {} })),
    };
    round.wake = round.userText.startsWith(WAKE_LEAD);
    this.rounds.push(round);
    const source = round.wake ? (this.wakeReplies.shift() ?? say("Noted.")) : this.replies.shift();
    if (!source) {
      this.unscripted.rounds += 1;
      round.unscripted = true;
      return this.json(req, res, 500, { detail: { error: "internal_error" } });
    }
    const reply = typeof source === "function" ? source(round) : source;
    round.reply = reply.note;
    res.writeHead(200, {
      ...this.cors(req),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-request-id": `qa-busy-${round.index}`,
    });
    res.flushHeaders?.();
    const echo = body?.history_mode === "client";
    for (const step of reply.steps) {
      if ("delta" in step) res.write(frame("delta", { kind: "text", text: step.delta }));
      else if ("result" in step) {
        const result =
          echo && step.result.kind !== "error"
            ? { ...step.result, history_mode: "client" }
            : step.result;
        res.end(frame("result", result));
        return 200;
      }
    }
    res.end();
    return 200;
  }
}
