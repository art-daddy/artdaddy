// The pinned-release check (src/contract/whisperRelease.e2e.ts) fails for a release that is not there, and only for
// that: a connection to GitHub's API that drops is asked again, a few times and no more (art-daddy/backlog#930). GitHub
// is a stand-in here; nothing reaches the network.
import { describe, expect, it, vi } from "vitest";

import { NO_ANSWER_WAITS_MS, expectPinnedRelease, type Asking } from "./pinnedRelease";

const pin = {
  repo: "ggml-org/whisper.cpp",
  tag: "v1.9.2",
  asset: "whisper-bin-x64.zip",
  missing: "upstream whisper.cpp release 'v1.9.2' not found",
};

/** What Node's fetch threw when GitHub closed the connection before it answered (the CI run of 19 Dec 2026). */
const dropped = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("other side closed"), {
      name: "SocketError",
      code: "UND_ERR_SOCKET",
    }),
  });
const release = (...assets: string[]) =>
  new Response(JSON.stringify({ tag_name: pin.tag, assets: assets.map((name) => ({ name })) }), {
    status: 200,
  });
const notFound = () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
/** An answer whose connection drops while its body is read. */
const cutOff = () =>
  ({ status: 200, text: () => Promise.reject(new TypeError("terminated")) }) as unknown as Response;

/** GitHub as what it does to each request in turn, and the waits the check took between them. */
function github(...turns: Array<Response | Error>) {
  const waits: number[] = [];
  const fetcher = vi.fn(async () => {
    const turn = turns.shift();
    if (turn === undefined) throw new Error("asked more often than GitHub was scripted for");
    if (turn instanceof Error) throw turn;
    return turn;
  });
  const asking: Asking = {
    fetcher: fetcher as unknown as typeof fetch,
    sleep: async (ms) => {
      waits.push(ms);
    },
  };
  return { fetcher, waits, check: () => expectPinnedRelease(pin, { headers: {} }, asking) };
}

describe("the pinned release check", () => {
  it("passes when the connection drops once and the next try finds the release", async () => {
    const gh = github(dropped(), release(pin.asset));
    await expect(gh.check()).resolves.toBeUndefined();
    expect(gh.fetcher).toHaveBeenCalledTimes(2);
    expect(gh.waits).toEqual([NO_ANSWER_WAITS_MS[0]]);
  });

  it("passes when the connection drops while the answer is read and the next try reads it", async () => {
    const gh = github(cutOff(), release(pin.asset));
    await expect(gh.check()).resolves.toBeUndefined();
    expect(gh.fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails at once on a 404, without asking again", async () => {
    const gh = github(notFound(), release(pin.asset));
    await expect(gh.check()).rejects.toThrow(pin.missing);
    expect(gh.fetcher).toHaveBeenCalledTimes(1);
    expect(gh.waits).toEqual([]);
  });

  it("fails at once on a release without the file it downloads, without asking again", async () => {
    const gh = github(release("whisper-blas-bin-x64.zip"), release(pin.asset));
    await expect(gh.check()).rejects.toThrow(`release '${pin.tag}' has no '${pin.asset}'`);
    expect(gh.fetcher).toHaveBeenCalledTimes(1);
    expect(gh.waits).toEqual([]);
  });

  it("still fails when no try gets an answer, after a few tries and a few seconds", async () => {
    const drops = Array.from({ length: 1 + NO_ANSWER_WAITS_MS.length }, () => dropped());
    const gh = github(...drops, release(pin.asset));
    await expect(gh.check()).rejects.toBe(drops[drops.length - 1]);
    expect(gh.fetcher).toHaveBeenCalledTimes(drops.length);
    expect(drops.length).toBeLessThanOrEqual(4);
    expect(gh.waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(10_000);
  });
});
