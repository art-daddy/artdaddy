// A fake ArtDaddy server for the browser lane: a REAL HTTP server on 127.0.0.1 (a port the system
// picks) that answers the routes the app calls, and answers each model round (POST
// /inference/stream) with the next scripted reply (reply.ts). Nothing here reaches a vendor: there
// is no model behind it, so no test can spend money.
//
// What is real: the socket. The app's own fetch, its SSE reader, its abort on Stop, a connection
// cut mid-stream and a slow first byte are what a network does, not what a stub says. What is a
// stand-in: the answers. The app is pointed here by its own runtime server setting (localStorage
// `artdaddy.api_base`, src/api/config.ts), set by the shell before the page loads.
//
// Every request is kept in `seen`, in order, with what the app sent, so a test can check what the
// app ASKED (the model it chose, that a broken round was not sent twice, that a denied paid tool
// never reached the proxy) and not only what it showed.
//
// Each route is answered by method and path the way the server answers it (src/akaru/server/app.py
// in the server's repository): its status and its body, so the app takes the path it takes in use.
// A request no route here models is kept in `unmodelled` and answered 404, and the fixtures fail
// the test on it (art-daddy/backlog#991): a route the app newly calls, or one this file dropped,
// cannot pass as a quiet 404 in the console. Answer it here, or in the test with page.route.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { performance } from "node:perf_hooks";

import { KEEPALIVE_MS, type ReplySource, type Round, type Step } from "./reply";

export interface Seen {
  method: string;
  path: string;
  /** The query string as sent ("?host_notifies=false"), or "" with none. */
  query?: string;
  /** The body as sent: parsed JSON when it was JSON. */
  body: unknown;
  /** performance.now() in the test process when the request arrived. */
  at: number;
  status?: number;
  /** The scripted reply that answered it (model rounds only). */
  reply?: string;
  /** The answer's text written so far (the `text` deltas since the last `reset`), so a test can wait
   *  for "the server has sent these words" as an event rather than for a time. */
  written?: string;
  /** The stream is held open (a `hold` or `hang` step) and waiting. */
  holding?: boolean;
  /** How the answer ended: written to the end, cut by the script, or the app hung up first. */
  end?: "complete" | "cut" | "left";
  endedAt?: number;
  /** The names of the headers the app sent (lower case, as Node reads them), never their values. */
  headers?: string[];
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "X-Request-ID, Retry-After",
};

/** sse_starlette's framing (CRLF), which is what the app reads in production. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
}

const MODEL_ROUTES = new Set(["/inference/stream", "/inference"]);

/** The event routes whose answer says the event was kept: `{"ok": true, "status": "ok"}`. */
const EVENT_ROUTES = new Set([
  "/telemetry/agent",
  "/telemetry/app",
  "/telemetry/editor",
  "/telemetry/export",
]);

const ORDER = /^\/orders\/[^/]+$/;
const ORDER_ACK = /^\/orders\/[^/]+\/ack$/;
const UPLOAD = /^\/uploads\/[^/]+$/;
const BRANDING_FILE = /^\/exports\/branding\/([^/]+)\/([^/]+)$/;

/** The account the QA session is signed in to (what GET /me says). */
const QA_USER = "qa_user";

/** The branding the app bundles, whose files and manifest are the ones the server keeps and sends. */
const BRAND_DIR = new URL("../../../../src-tauri/resources/brand/", import.meta.url);

interface BrandManifest {
  version: string;
  assets: Record<string, { bytes: number; sha256: string }>;
}

/** A query parameter read as the server's bool (pydantic): absent is `fallback`; anything it cannot
 *  read is the 422 the server answers. */
function queryBool(
  params: URLSearchParams,
  name: string,
  fallback: boolean,
): { value: boolean } | { error: unknown } {
  const all = params.getAll(name);
  if (!all.length) return { value: fallback };
  const raw = all[all.length - 1];
  const word = raw.toLowerCase();
  if (["1", "on", "t", "true", "y", "yes"].includes(word)) return { value: true };
  if (["0", "off", "f", "false", "n", "no"].includes(word)) return { value: false };
  return {
    error: {
      type: "bool_parsing",
      loc: ["query", name],
      msg: "Input should be a valid boolean, unable to interpret input",
      input: raw,
    },
  };
}

export class FakeArtDaddy {
  /** Every request, in arrival order. */
  readonly seen: Seen[] = [];
  /** Model rounds that arrived with no reply scripted. A test that leaves any fails (qa.ts). */
  readonly unscripted: Seen[] = [];
  /** Requests to a route this server does not model (answered 404). A test that leaves any fails. */
  readonly unmodelled: Seen[] = [];
  /** What POST /client/compatibility says about this build. */
  supported = true;
  /** What GET /usage reports. */
  usage: Record<string, unknown> = {
    metered: true,
    used: 12,
    limit: 500,
    remaining: 488,
    over: false,
  };
  /** How the paid proxy (/ai/<name>) and its price question (/ai/<name>/quote, `name` ends in
   *  "/quote") answer. It never calls anything: by default a price is not known, as the server says
   *  for a call it cannot price, and a call is refused. */
  aiAnswer: (name: string, body: unknown) => { status: number; body: unknown } = (name) =>
    name.endsWith("/quote")
      ? { status: 200, body: { priced: false } }
      : { status: 503, body: { detail: { error: "internal_error" } } };
  /** How the billing routes (/billing/...) answer. The default is today's server, which has none. Nothing behind them
   *  reaches a payment provider. */
  billingAnswer: (
    method: string,
    path: string,
    body: unknown,
  ) => { status: number; body: unknown } = () => ({
    status: 404,
    body: { detail: "Not Found" },
  });

  private readonly replies: ReplySource[] = [];
  private readonly sockets = new Set<Socket>();
  /** Held streams waiting for `release()`, oldest first; and releases given before any was held. */
  private readonly holds: Array<() => void> = [];
  private releasesAhead = 0;
  private rounds = 0;
  private requestSeq = 0;

  private constructor(
    private readonly server: Server,
    readonly origin: string,
  ) {
    server.on("connection", (socket) => {
      socket.setNoDelay(true);
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    server.on("request", (req, res) => void this.answer(req, res));
  }

  static async start(): Promise<FakeArtDaddy> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    return new FakeArtDaddy(server, `http://127.0.0.1:${port}`);
  }

  /** Queue the replies for the next model rounds, in order: one reply answers one round. */
  script(...replies: ReplySource[]): void {
    this.replies.push(...replies);
  }

  /** Scripted replies no round has used yet. */
  get unused(): number {
    return this.replies.length;
  }

  /** Let the oldest held stream (a `hold` step) go on to its next step. A release given before the
   *  stream reaches its hold is kept for it. */
  release(): void {
    const next = this.holds.shift();
    if (next) next();
    else this.releasesAhead += 1;
  }

  /** The model rounds the app sent, in order (both the streaming and the plain route). */
  modelRounds(): Seen[] {
    return this.seen.filter((s) => s.method === "POST" && MODEL_ROUTES.has(s.path));
  }

  /** Requests to one path (exact), or to every path under a prefix ending in "/". */
  requests(path: string): Seen[] {
    return this.seen.filter((s) =>
      path.endsWith("/") ? s.path.startsWith(path) : s.path === path,
    );
  }

  /** The routes the app called that this server does not model, as the error a test fails with;
   *  null when there were none. */
  unmodelledError(): Error | null {
    if (!this.unmodelled.length) return null;
    const routes = [...new Set(this.unmodelled.map((s) => `${s.method} ${s.path}`))];
    return new Error(
      `the app called ${routes.length} route(s) the fake server does not model: ${routes.join(", ")}. ` +
        "Answer each in fakeServer.ts the way the server does, or in the test with page.route",
    );
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...CORS,
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": req.headers["access-control-request-headers"] ?? "*",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }
    const raw = await readBody(req);
    let body: unknown = raw;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      /* not JSON: kept as text */
    }
    const seen: Seen = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.search,
      body,
      at: performance.now(),
      headers: Object.keys(req.headers).sort(),
    };
    this.seen.push(seen);

    if (seen.method === "POST" && MODEL_ROUTES.has(url.pathname)) {
      await this.modelRound(req, res, seen, url.pathname === "/inference/stream");
      return;
    }
    const json = (status: number, payload: unknown): void => {
      seen.status = status;
      res.writeHead(status, { ...CORS, "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const m = seen.method;
    const p = url.pathname;
    if (m === "GET" && p === "/health") return json(200, { ok: true });
    if (m === "GET" && p === "/auth/verify") return json(200, { ok: true });
    if (m === "POST" && p === "/auth/desktop/refresh") {
      // The QA shell's keychain holds a `qa-refresh-` token, renewed here at start. Any other token
      // is a real person's session (a real dev build pointed here by mistake reads the PC's own
      // keychain): it is answered "unavailable", which never rotates or clears it, and it is never
      // kept in `seen`.
      const token = (body as { refresh_token?: unknown } | null)?.refresh_token;
      seen.body = "[refresh token not recorded]";
      if (typeof token !== "string" || !token.startsWith("qa-refresh-"))
        return json(503, { detail: "desktop authentication is unavailable" });
      return json(200, {
        access_token: fakeAccessToken(),
        refresh_token: `qa-refresh-${++this.requestSeq}`,
        expires_in: 3600,
      });
    }
    if (m === "POST" && p === "/auth/desktop/revoke") {
      seen.body = "[refresh token not recorded]";
      return json(200, { ok: true });
    }
    if (m === "GET" && p === "/me")
      return json(200, {
        user_id: QA_USER,
        email: "",
        display_name: "QA",
        image_url: "",
        metered: true,
      });
    if (m === "GET" && p === "/usage") return json(200, this.usage);
    if (m === "POST" && p === "/client/compatibility") {
      const id = (body as { catalog_id?: unknown } | null)?.catalog_id;
      return json(200, {
        catalog_id: id,
        supported: this.supported,
        required_update: !this.supported,
      });
    }
    if (m === "GET" && p === "/client/export-flags") return json(200, {});
    if (m === "GET" && p === "/exports/policy") {
      // An account no one let off the watermark: the full branding.
      seen.status = 200;
      res.writeHead(200, {
        ...CORS,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ user_id: QA_USER, watermark: true, end_card: true }));
      return;
    }
    const brandFile = m === "GET" ? BRANDING_FILE.exec(p) : null;
    if (brandFile) {
      // A branding file the app could not find in its bundle (the QA shell has none), which it
      // fetches again (src/timeline/brandRecovery.ts).
      const manifest = JSON.parse(
        readFileSync(new URL("manifest.json", BRAND_DIR), "utf8"),
      ) as BrandManifest;
      const asset = decodeURIComponent(brandFile[2]);
      if (brandFile[1] !== manifest.version || !Object.hasOwn(manifest.assets, asset))
        return json(404, { detail: "branding asset not found" });
      seen.status = 200;
      res.writeHead(200, {
        ...CORS,
        "Content-Type": asset.endsWith(".png") ? "image/png" : "video/mp4",
        ETag: `"${manifest.assets[asset].sha256}"`,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(readFileSync(new URL(asset, BRAND_DIR)));
      return;
    }
    if (m === "GET" && p === "/contract/instructions") {
      // The server's shared instructions, which the app hands to MCP clients. This stand-in is not
      // them: a test checks that the app passes on whatever the server said.
      const notifies = queryBool(url.searchParams, "host_notifies", true);
      if ("error" in notifies) return json(422, { detail: [notifies.error] });
      return json(200, {
        instructions: `QA stand-in for the server's shared instructions (host_notifies=${notifies.value}).`,
      });
    }
    if (m === "POST" && p === "/stop") return json(200, { ok: true });
    if (m === "POST" && EVENT_ROUTES.has(p)) return json(200, { ok: true, status: "ok" });
    if (m === "POST" && p === "/telemetry/feedback")
      return json(200, { ok: true, id: `qa-feedback-${++this.requestSeq}` });
    if (m === "POST" && p === "/e") {
      seen.status = 204;
      res.writeHead(204, CORS);
      res.end();
      return;
    }
    if (m === "POST" && p.startsWith("/ai/")) {
      const a = this.aiAnswer(p.slice("/ai/".length), body);
      return json(a.status, a.body);
    }
    if (p === "/billing" || p.startsWith("/billing/")) {
      const a = this.billingAnswer(seen.method, p, body);
      return json(a.status, a.body);
    }
    // No order is ever placed here (the paid proxies refuse unless a test answers them), so the
    // server knows none of the ones the app asks after.
    if ((m === "GET" && ORDER.test(p)) || (m === "POST" && ORDER_ACK.test(p)))
      return json(404, { detail: { error: "order_not_found" } });
    // A server with no bucket for direct uploads: the app sends its clips inline.
    if ((m === "POST" && p === "/uploads") || (m === "DELETE" && UPLOAD.test(p)))
      return json(501, { detail: { error: "uploads_off" } });
    this.unmodelled.push(seen);
    return json(404, { detail: "Not Found" });
  }

  private async modelRound(
    req: IncomingMessage,
    res: ServerResponse,
    seen: Seen,
    streamed: boolean,
  ): Promise<void> {
    const index = ++this.rounds;
    const source = this.replies.shift();
    if (!source) {
      this.unscripted.push(seen);
      seen.status = 500;
      res.writeHead(500, { ...CORS, "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: { error: "internal_error" } }));
      return;
    }
    const body = (seen.body ?? {}) as Record<string, unknown>;
    const reply = typeof source === "function" ? source(roundOf(body, index)) : source;
    seen.reply = reply.note;
    const requestId = `qa-${++this.requestSeq}`;

    if (reply.kind === "drop") {
      seen.end = "cut";
      seen.endedAt = performance.now();
      req.socket.destroy();
      return;
    }
    if (reply.kind === "http") {
      if (reply.delayMs) await sleep(reply.delayMs);
      seen.status = reply.status;
      res.writeHead(reply.status, {
        ...CORS,
        "Content-Type": "application/json",
        "X-Request-ID": requestId,
      });
      res.end(JSON.stringify(reply.body));
      seen.end = "complete";
      seen.endedAt = performance.now();
      return;
    }
    const echoHistory = body.history_mode === "client";
    if (!streamed) {
      // The plain route: the same reply, answered once with its result (an older server's shape).
      const result = reply.steps.find(
        (s): s is Extract<Step, { result: unknown }> => "result" in s,
      );
      seen.status = 200;
      res.writeHead(200, {
        ...CORS,
        "Content-Type": "application/json",
        "X-Request-ID": requestId,
      });
      res.end(JSON.stringify(result ? withHistory(result.result, echoHistory) : {}));
      seen.end = "complete";
      seen.endedAt = performance.now();
      return;
    }
    seen.status = 200;
    res.writeHead(200, {
      ...CORS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Request-ID": requestId,
    });
    res.flushHeaders();
    const left = new Promise<void>((resolve) =>
      res.on("close", () => {
        if (!seen.end) {
          seen.end = "left";
          seen.endedAt = performance.now();
        }
        resolve();
      }),
    );
    seen.written = "";
    for (const step of reply.steps) {
      if (seen.end) return;
      if ("wait" in step) await Promise.race([sleep(step.wait), left]);
      else if ("delta" in step) {
        const kind = step.kind ?? "text";
        res.write(frame("delta", { kind, text: step.delta }));
        if (kind === "text") seen.written += step.delta;
        else if (kind === "reset") seen.written = "";
      } else if ("ping" in step) res.write(": ping\r\n\r\n");
      else if ("result" in step) {
        seen.end = "complete";
        seen.endedAt = performance.now();
        res.end(frame("result", withHistory(step.result, echoHistory)));
        return;
      } else if ("cut" in step) {
        seen.end = "cut";
        seen.endedAt = performance.now();
        req.socket.destroy();
        return;
      } else if ("hold" in step) await this.holdOpen(res, seen, left, true);
      else if ("hang" in step) {
        await this.holdOpen(res, seen, left, false);
        return;
      }
    }
    if (!seen.end) {
      seen.end = "complete";
      seen.endedAt = performance.now();
      res.end();
    }
  }

  /** Keep a stream open, writing a keepalive comment every KEEPALIVE_MS, until `release()` lets it go
   *  on (when `releasable`) or the app hangs up. */
  private async holdOpen(
    res: ServerResponse,
    seen: Seen,
    left: Promise<void>,
    releasable: boolean,
  ): Promise<void> {
    const ping = () => {
      if (!res.writableEnded && !res.destroyed) res.write(": ping\r\n\r\n");
    };
    ping();
    const timer = setInterval(ping, KEEPALIVE_MS);
    seen.holding = true;
    let released: (() => void) | undefined;
    try {
      if (!releasable) await left;
      else if (this.releasesAhead > 0) this.releasesAhead -= 1;
      else
        await Promise.race([
          new Promise<void>((resolve) => {
            released = resolve;
            this.holds.push(resolve);
          }),
          left,
        ]);
    } finally {
      clearInterval(timer);
      seen.holding = false;
      // A stream the app left is no longer waiting: a later release belongs to the next hold.
      const waiting = released ? this.holds.indexOf(released) : -1;
      if (waiting >= 0) this.holds.splice(waiting, 1);
    }
  }
}

/** A token shaped like the real one (a JWT the app reads `sub` and the lifetime from). Unsigned: the
 *  app never verifies it, the server does, and this server accepts anything. */
function fakeAccessToken(): string {
  const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url({ sub: "qa_user", iat: now, exp: now + 3600 })}.qa`;
}

/** The real server echoes `history_mode` when it rebuilt the model's input from the app's transcript. */
function withHistory<T extends { kind: string }>(result: T, echo: boolean): T {
  return echo && result.kind !== "error" ? { ...result, history_mode: "client" as const } : result;
}

function roundOf(body: Record<string, unknown>, index: number): Round {
  const input = (body.round_input ?? {}) as {
    user_text?: unknown;
    extra_texts?: unknown;
    tool_results?: unknown;
  };
  const extras = Array.isArray(input.extra_texts) ? input.extra_texts.map(String) : [];
  const userText = typeof input.user_text === "string" ? input.user_text : extras.join("\n");
  const toolResults = Array.isArray(input.tool_results)
    ? (input.tool_results as Round["toolResults"])
    : [];
  return { body, userText, toolResults, index };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
