// Whether a release a script pins is really on GitHub, asked of GitHub's API (src/contract/whisperRelease.e2e.ts).
//
// A dropped connection is not an answer. A CI run on 19 Dec 2026 failed the Linux export job on "fetch failed" (the
// other side closed the connection) with nothing wrong in the pins. So a request that got no answer at all, before or
// while its body was read, is asked again after a short wait, twice at most. Whatever GitHub answers is the verdict at
// once: a release that is gone (a 404), or one without the file the script downloads, fails on the first answer.
import { expect } from "vitest";

/** The waits before each new try of a request that got no answer: two more tries, four seconds of waiting in all. */
export const NO_ANSWER_WAITS_MS: readonly number[] = [1_000, 3_000];

/** What a request is made with; the tests' stand-ins. */
export interface Asking {
  /** The global fetch (the test network guard's) when not given. */
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The answer to a GET: its status and its whole body as text. A request that got no answer is asked again after each of
 *  NO_ANSWER_WAITS_MS in turn. No answer is what fetch rejects with a TypeError for (the Fetch standard's network
 *  error), and reading a body whose connection dropped does the same; anything else thrown is not a dropped connection
 *  and is thrown at once. Any answer, whatever its status, is returned at once. When the last try gets no answer
 *  either, its error is thrown. */
export async function askUntilAnswered(
  url: string,
  init: RequestInit,
  asking: Asking = {},
): Promise<{ status: number; body: string }> {
  const fetcher = asking.fetcher ?? globalThis.fetch;
  const sleep = asking.sleep ?? pause;
  for (let tried = 0; ; tried++) {
    try {
      const res = await fetcher(url, init);
      return { status: res.status, body: await res.text() };
    } catch (error) {
      if (!(error instanceof TypeError) || tried >= NO_ANSWER_WAITS_MS.length) throw error;
      await sleep(NO_ANSWER_WAITS_MS[tried]);
    }
  }
}

/** A release a script pins. */
export interface Pin {
  /** `owner/name` on GitHub. */
  repo: string;
  tag: string;
  /** The file the script downloads from it, when it downloads one by name. */
  asset?: string;
  /** What the failure says when the release is not there. */
  missing: string;
}

/** Fails, as a test fails, unless GitHub's API answers that release `pin.tag` of `pin.repo` exists, with `pin.asset`
 *  among its files when one is named. */
export async function expectPinnedRelease(
  pin: Pin,
  init: RequestInit,
  asking?: Asking,
): Promise<void> {
  const { status, body } = await askUntilAnswered(
    `https://api.github.com/repos/${pin.repo}/releases/tags/${encodeURIComponent(pin.tag)}`,
    init,
    asking,
  );
  expect(status, pin.missing).toBe(200);
  if (pin.asset === undefined) return;
  const names = ((JSON.parse(body) as { assets?: Array<{ name: string }> }).assets ?? []).map(
    (a) => a.name,
  );
  expect(names, `release '${pin.tag}' has no '${pin.asset}'`).toContain(pin.asset);
}
