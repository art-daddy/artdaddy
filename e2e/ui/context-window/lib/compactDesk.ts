// The compaction route of the fake ArtDaddy server, for the context-window lane: POST /inference/compact
// answered inside the page's network layer (`page.route`) on the fake server's own origin, as the generation lane
// answers its order desk (e2e/ui/generation/lib/genDesk.ts), because the agent lane's fake server answers only the
// routes it knows. Nothing here calls anything: every answer is scripted by the test, and a compaction that arrives
// with none scripted fails the test, so an extra compaction (a loop, a duplicate after a failure, an automatic one
// nobody's numbers asked for) cannot pass unnoticed.
//
// Each request is kept with what the app sent (the transcript, `typed` words, the focus, the trigger), when it came,
// how it was answered, and whether the app hung up first (a Stop, a reload: the app closed mid-compaction).
import { performance } from "node:perf_hooks";

import type { Page, Request, Route } from "@playwright/test";

import type { CompactAnswer, HttpError } from "../fixtures/replies/compaction";

export interface CompactRequest {
  body: Record<string, unknown>;
  at: number;
  /** How it was answered: the HTTP status, or "held" while a hold keeps it waiting. */
  status: number | "held";
  answeredAt?: number;
  /** The app hung up before the answer (Stop, a page reload): the request failed in the page. */
  left?: boolean;
  /** No outcome was scripted for it. */
  unscripted?: boolean;
}

export type CompactOutcome =
  | { kind: "ok"; answer: CompactAnswer; delayMs?: number }
  | { kind: "http"; error: HttpError; delayMs?: number }
  /** The answer waits until the test calls `release()` (then `then` answers it, worked out from what the app sent
   *  when it is a function), or the app hangs up. */
  | {
      kind: "hold";
      then:
        | Exclude<CompactOutcome, { kind: "hold" }>
        | ((body: Record<string, unknown>) => Exclude<CompactOutcome, { kind: "hold" }>);
    }
  /** The network fails (the server is unreachable). */
  | { kind: "abort" };

export type CompactSource = CompactOutcome | ((body: Record<string, unknown>) => CompactOutcome);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "X-Request-ID, Retry-After",
};

export class CompactDesk {
  readonly requests: CompactRequest[] = [];
  /** An older server has no compaction route: every request is answered 404, as FastAPI answers an unknown path. */
  older = false;
  private readonly queue: CompactSource[] = [];
  private readonly holds: Array<() => void> = [];
  private releasesAhead = 0;
  private readonly pending = new Map<Request, CompactRequest>();

  constructor(private readonly origin: string) {}

  /** Answer POST /inference/compact inside `page`. Call before the app loads. */
  async install(page: Page): Promise<void> {
    await page.route(`${this.origin}/inference/compact`, (route) => this.answer(route));
    page.on("requestfailed", (request) => {
      const seen = this.pending.get(request);
      if (seen) {
        seen.left = true;
        this.pending.delete(request);
      }
    });
  }

  /** Queue how the next compactions are answered, in order. */
  next(...outcomes: CompactSource[]): void {
    this.queue.push(...outcomes);
  }

  /** Let the oldest held compaction be answered. A release given before it is held is kept for it. */
  release(): void {
    const go = this.holds.shift();
    if (go) go();
    else this.releasesAhead += 1;
  }

  get unused(): number {
    return this.queue.length;
  }

  get unscripted(): CompactRequest[] {
    return this.requests.filter((r) => r.unscripted);
  }

  /** The compactions the app asked for, with the trigger it gave ("auto", "manual", "retry"). */
  triggers(): string[] {
    return this.requests.map((r) => String(r.body.trigger ?? ""));
  }

  private async answer(route: Route): Promise<void> {
    const request = route.request();
    if (request.method() === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: {
          ...CORS,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers":
            request.headers()["access-control-request-headers"] ?? "*",
        },
      });
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
    } catch {
      body = { unparsed: request.postData() };
    }
    const seen: CompactRequest = { body, at: performance.now(), status: "held" };
    this.requests.push(seen);
    if (this.older) {
      seen.status = 404;
      seen.answeredAt = performance.now();
      await route.fulfill({
        status: 404,
        headers: { ...CORS, "Content-Type": "application/json" },
        body: JSON.stringify({ detail: "Not Found" }),
      });
      return;
    }
    this.pending.set(request, seen);
    const source = this.queue.shift();
    if (!source) {
      seen.unscripted = true;
      seen.status = 500;
      this.pending.delete(request);
      await route.fulfill({
        status: 500,
        headers: { ...CORS, "Content-Type": "application/json" },
        body: JSON.stringify({ detail: { error: "internal_error" } }),
      });
      return;
    }
    let outcome = typeof source === "function" ? source(body) : source;
    if (outcome.kind === "hold") {
      const then = outcome.then;
      if (this.releasesAhead > 0) this.releasesAhead -= 1;
      else await new Promise<void>((resolve) => this.holds.push(resolve));
      outcome = typeof then === "function" ? then(body) : then;
    }
    if (seen.left) return; // the app hung up while it was held: nothing to answer
    try {
      if (outcome.kind === "abort") {
        await route.abort("internetdisconnected");
        seen.status = 0;
      } else {
        if (outcome.delayMs) await new Promise((r) => setTimeout(r, outcome.delayMs));
        const status = outcome.kind === "ok" ? 200 : outcome.error.status;
        const payload = outcome.kind === "ok" ? outcome.answer : outcome.error.body;
        await route.fulfill({
          status,
          headers: {
            ...CORS,
            "Content-Type": "application/json",
            "X-Request-ID": `qa-compact-${this.requests.length}`,
          },
          body: JSON.stringify(payload),
        });
        seen.status = status;
      }
      seen.answeredAt = performance.now();
    } catch {
      // The page went away (a reload, the test ended) between the hold and the answer.
      seen.left = true;
    } finally {
      this.pending.delete(request);
    }
  }
}
