import { afterEach, describe, expect, it, vi } from "vitest";

// Keep real auth-header logic; spy the 401 side effect.
vi.mock("../api/auth", async (io) => {
  const actual = await io<typeof import("../api/auth")>();
  return { ...actual, notifyAuthFailure: vi.fn() };
});
// Keep the real CreditLimitError class; spy the over-limit side effect.
vi.mock("../api/usage", async (io) => {
  const actual = await io<typeof import("../api/usage")>();
  return { ...actual, markOverLimit: vi.fn() };
});

import { notifyAuthFailure, setClerkTokenProvider, setSessionRenewer } from "../api/auth";
import { SessionExpiredError, SessionRenewalUnavailableError } from "../api/http";
import { isExpected, toUserMessage } from "../lib/errors";
import { apiBase, setApiBase } from "../api/config";
import { identityEpoch } from "../api/identity";
import { CreditLimitError, markOverLimit } from "../api/usage";
import { inferRound, inferRoundStreaming, type InferBody } from "./api";
import { shownTextOf } from "./cutReply";
import { catalogIdentity } from "../contract";
import { ClientUpdateRequiredError } from "../update/updater";

function res(data: unknown, status = 200): Response {
  return new Response(typeof data === "string" ? data : JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
const body: InferBody = { round_input: { user_text: "hi" } };

it.each(["plain", "stream"])(
  "a catalog refusal stops the %s request without retrying",
  async (route) => {
    const fetcher = vi.fn(async () => res({ detail: { error: "client_update_required" } }, 426));
    vi.stubGlobal("fetch", fetcher);
    const operation =
      route === "plain" ? inferRound(body) : inferRoundStreaming(body, () => undefined);
    await expect(operation).rejects.toBeInstanceOf(ClientUpdateRequiredError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const request = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(request[1].body as string).catalog_id).toBe(catalogIdentity());
  },
);

afterEach(() => {
  setClerkTokenProvider(null);
  setSessionRenewer(null);
  setApiBase(null);
  vi.mocked(notifyAuthFailure).mockClear();
});

// UJ-010: the round a stale token lost was the one the user was waiting on. The server refuses a
// token before it runs anything, so the round is renewed and sent again instead of dropped.
describe("a refused round", () => {
  function staleThenRenewed() {
    let token = "stale";
    setClerkTokenProvider(async () => token);
    setSessionRenewer(async () => {
      token = "fresh";
      return true;
    });
  }
  const auths = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls
      .map((c) => ((c as unknown[])[1] as RequestInit).headers as Record<string, string>)
      .map((h) => h.Authorization);

  it("is renewed and sent once more when streamed, and answers without a sign-in prompt", async () => {
    staleThenRenewed();
    const dto = { kind: "text", final_text: "done" };
    const f = vi
      .fn()
      .mockResolvedValueOnce(res("invalid or expired session", 401))
      .mockResolvedValueOnce(sse([frame("result", dto)]));
    vi.stubGlobal("fetch", f);

    await expect(inferRoundStreaming(body, () => {})).resolves.toEqual(dto);

    expect(auths(f)).toEqual(["Bearer stale", "Bearer fresh"]);
    expect(notifyAuthFailure).not.toHaveBeenCalled();
  });

  it("is renewed and sent once more on the plain route too", async () => {
    staleThenRenewed();
    const dto = { kind: "text", final_text: "done" };
    const f = vi.fn().mockResolvedValueOnce(res("nope", 401)).mockResolvedValueOnce(res(dto));
    vi.stubGlobal("fetch", f);

    await expect(inferRound(body)).resolves.toEqual(dto);
    expect(auths(f)).toEqual(["Bearer stale", "Bearer fresh"]);
  });

  it("refused twice, it is the sign-in it always was", async () => {
    staleThenRenewed();
    const f = vi.fn(async () => res("nope", 401));
    vi.stubGlobal("fetch", f);

    await expect(inferRoundStreaming(body, () => {})).rejects.toBeInstanceOf(SessionExpiredError);
    expect(f).toHaveBeenCalledTimes(2);
    expect(notifyAuthFailure).toHaveBeenCalled();
  });

  // Not "sign in again": the stored session is fine, the server just could not be asked.
  it("that cannot even be renewed says the connection, not the sign-in, is the problem", async () => {
    setClerkTokenProvider(async () => {
      throw new SessionRenewalUnavailableError();
    });
    const f = vi.fn();
    vi.stubGlobal("fetch", f);

    const err = await inferRoundStreaming(body, () => {}).catch((e: unknown) => e);

    expect(f).not.toHaveBeenCalled();
    expect(isExpected(err)).toBe(true);
    expect(toUserMessage(err)).toMatch(/connection/i);
    expect(toUserMessage(err)).not.toMatch(/sign in/i);
  });
});

describe("inferRound", () => {
  it("POSTs to /inference with auth + signal and returns the parsed result", async () => {
    setClerkTokenProvider(async () => "tok");
    const dto = { kind: "text", final_text: "ok" };
    const f = vi.fn(async () => res(dto));
    vi.stubGlobal("fetch", f);

    const ctrl = new AbortController();
    const out = await inferRound(body, ctrl.signal);

    expect(out).toEqual(dto);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${apiBase()}/inference`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    // The round carries diagnostics (host OS/arch, app version) on top of the caller's body.
    expect(JSON.parse(init.body as string)).toMatchObject(body);
    // The request rides a signal DERIVED from the caller's (it also carries the round
    // deadline). That the caller's Stop reaches an IN-FLIGHT request is proven in
    // roundTimeout.test.ts; here the round has already finished, so only the wiring is checked.
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(ctrl.signal.aborted).toBe(false);
  });

  // Untyped, this surfaced as "Something went wrong. Please try again." and was reported to
  // Sentry as a crash on every routine token rotation.
  it("notifies auth failure and throws a typed, expected error on 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res("nope", 401)),
    );
    await expect(inferRound(body)).rejects.toBeInstanceOf(SessionExpiredError);
    const err = await inferRound(body).catch((e: unknown) => e);
    expect(isExpected(err)).toBe(true);
    expect(toUserMessage(err)).not.toMatch(/something went wrong/i);
    expect(toUserMessage(err)).toMatch(/sign in/i);
    expect(notifyAuthFailure).toHaveBeenCalled();
  });

  it("throws CreditLimitError + marks over-limit on 402 (parsed detail)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ detail: { error: "credit_limit_reached" } }, 402)),
    );
    await expect(inferRound(body)).rejects.toBeInstanceOf(CreditLimitError);
    expect(markOverLimit).toHaveBeenCalledWith({ error: "credit_limit_reached" }, identityEpoch());
  });

  it("falls back to raw text when the 402 body isn't JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res("too poor", 402)),
    );
    await expect(inferRound(body)).rejects.toBeInstanceOf(CreditLimitError);
    expect(markOverLimit).toHaveBeenCalledWith("too poor", identityEpoch());
  });

  it("throws a generic error on any other non-ok status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res("boom", 500)),
    );
    await expect(inferRound(body)).rejects.toThrow(/500: boom/);
  });
});

/** An SSE response body built from raw frames. */
function sse(frames: string[], status = 200): Response {
  return new Response(new TextEncoder().encode(frames.join("")), {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}
const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe("inferRoundStreaming", () => {
  const dto = { kind: "text", final_text: "hello" };

  it("reports each delta as it arrives and returns the terminal result", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sse([
          frame("delta", { kind: "reasoning", text: "think" }),
          frame("delta", { kind: "text", text: "hel" }),
          frame("delta", { kind: "text", text: "lo" }),
          frame("result", dto),
        ]),
      ),
    );
    const seen: unknown[] = [];

    const out = await inferRoundStreaming(body, (d) => seen.push(d));

    expect(out).toEqual(dto);
    expect(seen).toEqual([
      { kind: "reasoning", text: "think" },
      { kind: "text", text: "hel" },
      { kind: "text", text: "lo" },
    ]);
  });

  it("reassembles the streamed text into what the result carries", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sse([
          frame("delta", { kind: "text", text: "hel" }),
          frame("delta", { kind: "text", text: "lo" }),
          frame("result", dto),
        ]),
      ),
    );
    const chunks: string[] = [];

    const out = await inferRoundStreaming(body, (d) => {
      if (d.kind === "text") chunks.push(d.text);
    });

    expect(chunks.join("")).toBe(out.final_text);
  });

  describe("the server's timing frame", () => {
    const timing = { intake_ms: 250, line_ms: 0, admit_ms: 500, vendor_ms: 11_000, settle_ms: 400 };

    it("is handed to the observer, in order, and is neither a delta nor part of the result", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          sse([
            frame("delta", { kind: "text", text: "hi" }),
            frame("timing", timing),
            frame("result", dto),
          ]),
        ),
      );
      const deltas: unknown[] = [];
      const timings: unknown[] = [];

      const out = await inferRoundStreaming(body, (d) => deltas.push(d), undefined, {
        timing: (t) => timings.push(t),
      });

      expect(timings).toEqual([timing]);
      expect(deltas).toEqual([{ kind: "text", text: "hi" }]);
      // The terminal frame stays the record, exactly as the plain route returns it.
      expect(out).toEqual(dto);
      expect(out).not.toHaveProperty("timing");
    });

    it("does not make a round without an observer, or against a server that never sends one, any different", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => sse([frame("timing", timing), frame("result", dto)])),
      );
      expect(await inferRoundStreaming(body, () => {})).toEqual(dto);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => sse([frame("result", dto)])),
      );
      const timings: unknown[] = [];
      expect(
        await inferRoundStreaming(body, () => {}, undefined, { timing: (t) => timings.push(t) }),
      ).toEqual(dto);
      expect(timings).toEqual([]);
    });

    it("never costs a round its answer, even when the one watching the stopwatch throws", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => sse([frame("timing", timing), frame("result", dto)])),
      );
      const out = await inferRoundStreaming(body, () => {}, undefined, {
        timing: () => {
          throw new Error("observer exploded");
        },
      });
      expect(out).toEqual(dto);
    });
  });

  it("posts to /inference/stream, asking for SSE, with auth and the abort signal", async () => {
    setClerkTokenProvider(async () => "tok");
    const f = vi.fn(async () => sse([frame("result", dto)]));
    vi.stubGlobal("fetch", f);
    const ctrl = new AbortController();

    await inferRoundStreaming(body, () => {}, ctrl.signal);

    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${apiBase()}/inference/stream`);
    const headers = init.headers as Record<string, string>;
    expect(headers.Accept).toBe("text/event-stream");
    expect(headers.Authorization).toBe("Bearer tok");
    // Derived from the caller's signal (it also carries the round deadline); live propagation
    // is covered by roundTimeout.test.ts against an in-flight request.
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(ctrl.signal.aborted).toBe(false);
  });

  it("falls back to the plain round against a server that has no stream route", async () => {
    setApiBase("http://old-a.test");
    const f = vi
      .fn()
      .mockImplementationOnce(async () => res("Not Found", 404))
      .mockImplementation(async () => res(dto));
    vi.stubGlobal("fetch", f);

    const out = await inferRoundStreaming(body, () => {});

    expect(out).toEqual(dto);
    expect((f.mock.calls[1] as unknown as [string])[0]).toBe("http://old-a.test/inference");
  });

  it("remembers per SERVER that there is no stream route, instead of re-asking every round", async () => {
    // A 404 per round would double every request against an older server -- and the memo
    // must be keyed by server, or pointing the app at an up-to-date one would never stream.
    setApiBase("http://old-b.test");
    const f = vi
      .fn()
      .mockImplementationOnce(async () => res("Not Found", 404))
      .mockImplementation(async () => res(dto));
    vi.stubGlobal("fetch", f);

    await inferRoundStreaming(body, () => {});
    const afterFirst = f.mock.calls.length;
    await inferRoundStreaming(body, () => {});

    const urls = f.mock.calls.slice(afterFirst).map((c) => (c as unknown as [string])[0]);
    expect(urls).toEqual(["http://old-b.test/inference"]);

    // a DIFFERENT server is still offered the stream
    setApiBase("http://new-b.test");
    const g = vi.fn(async () => sse([frame("result", dto)]));
    vi.stubGlobal("fetch", g);
    await inferRoundStreaming(body, () => {});
    expect((g.mock.calls[0] as unknown as [string])[0]).toBe("http://new-b.test/inference/stream");
  });

  it("does NOT silently re-run the round when the stream dies after it started", async () => {
    // The failure direction that costs money: the server has already burned tokens for
    // this round, so quietly retrying it on /inference would charge the user twice for
    // one turn. It must surface instead.
    const f = vi.fn(async () => sse([frame("delta", { kind: "text", text: "par" })]));
    vi.stubGlobal("fetch", f);

    await expect(inferRoundStreaming(body, () => {})).rejects.toThrow(/without a result/);
    expect(f).toHaveBeenCalledTimes(1);
  });

  // art-daddy/backlog#899, review round 1, F1: the server settles a round before it sends the round's result frame. A
  // connection that fails after that frame must not turn the answer into a failure: Auto and Try again send a failed
  // round again, as a new paid round.
  describe("a connection that fails after the round's result arrived", () => {
    /** A stream that delivers `frames`, then fails once they are read: the connection drops, or the person presses
     *  Stop (their signal aborts the request, as it does a real connection). */
    function thenFails(frames: string[], failure: "drop" | AbortController) {
      return vi.fn(async (_url: string, init?: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(frames.join("")));
            init?.signal?.addEventListener("abort", () =>
              c.error(new DOMException("The operation was aborted.", "AbortError")),
            );
          },
          // Asked for more once the frames were read: the failure comes there.
          pull(c) {
            if (failure === "drop") c.error(new TypeError("network connection reset"));
            else failure.abort();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      });
    }

    it("returns the answer: the round is not reported as failed, so nothing sends it again", async () => {
      const send = thenFails(
        [frame("delta", { kind: "text", text: "hello" }), frame("result", dto)],
        "drop",
      );
      vi.stubGlobal("fetch", send);
      const seen: unknown[] = [];
      await expect(inferRoundStreaming(body, (d) => seen.push(d))).resolves.toEqual(dto);
      expect(seen).toEqual([{ kind: "text", text: "hello" }]);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("keeps a credit refusal a credit refusal, with the words it showed", async () => {
      vi.mocked(markOverLimit).mockClear();
      const detail = { error: "credit_limit_reached", scope: "global", remaining: 0 };
      const send = thenFails(
        [
          frame("result", {
            kind: "error",
            final_text: "The answer stopped here.",
            credit_limit: detail,
          }),
        ],
        "drop",
      );
      vi.stubGlobal("fetch", send);
      const refusal = await inferRoundStreaming(body, () => {}).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(CreditLimitError);
      expect(shownTextOf(refusal)).toBe("The answer stopped here.");
      expect(markOverLimit).toHaveBeenCalledWith(detail, identityEpoch());
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("still fails when the connection drops before the result: the answer never arrived", async () => {
      vi.stubGlobal("fetch", thenFails([frame("delta", { kind: "text", text: "hel" })], "drop"));
      await expect(inferRoundStreaming(body, () => {})).rejects.toThrow("network connection reset");
    });

    it("still stops when the person presses Stop after the result arrived", async () => {
      const stop = new AbortController();
      vi.stubGlobal("fetch", thenFails([frame("result", dto)], stop));
      await expect(inferRoundStreaming(body, () => {}, stop.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
    });
  });

  it("maps 402 to CreditLimitError just like the plain round", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ detail: { error: "credit_limit_reached" } }, 402)),
    );
    await expect(inferRoundStreaming(body, () => {})).rejects.toBeInstanceOf(CreditLimitError);
    expect(markOverLimit).toHaveBeenCalledWith({ error: "credit_limit_reached" }, identityEpoch());
  });

  it("maps a terminal credit stop after paid output to the same typed refusal without resending", async () => {
    const detail = { error: "credit_limit_reached", scope: "user", used: 101, limit: 100 };
    const send = vi.fn(async () =>
      sse([frame("result", { ...dto, kind: "error", credit_limit: detail })]),
    );
    vi.stubGlobal("fetch", send);
    await expect(inferRoundStreaming(body, () => {})).rejects.toBeInstanceOf(CreditLimitError);
    expect(markOverLimit).toHaveBeenCalledWith(detail, identityEpoch());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("notifies auth failure and throws a typed, expected error on 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res("nope", 401)),
    );
    await expect(inferRoundStreaming(body, () => {})).rejects.toBeInstanceOf(SessionExpiredError);
    expect(notifyAuthFailure).toHaveBeenCalled();
  });
});
