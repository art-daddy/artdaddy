// A case's message is sent as the app sends it (art-daddy/backlog#1043, #1044). An @mention is read against the project as it
// is when the message goes, so a case whose mentioned clip was moved or deleted before the message tells the model so, in the
// app's own words: when a case's message is built (composeTurn, which the lab's host uses too) and when the harness drives it.
// A case that says a file did not come through sends the app's note of it. Offline: no network and no model is reached (fetch
// is a spy that throws).
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { driveScripted } from "./reference";
import { GAP_CONTEXT_SCENARIOS } from "./scenarios/gap_context";
import { composeTurn } from "./turns";
import type { Scenario } from "./types";

const WORK = path.resolve("reports", "eval", `turns-${process.pid}`);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the eval turns test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

const byId = (id: string): Scenario => {
  const s = GAP_CONTEXT_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no case ${id}`);
  return s;
};

/** The first message as the harness sends it, in a run whose model only asks back. */
async function firstSent(s: Scenario): Promise<string> {
  const { requests } = await driveScripted(s, [{ text: "Which clip do you mean?" }], {
    workDir: WORK,
  });
  return String(requests[0].round_input.user_text);
}

describe("a case's @mention is read against the project when its message goes", () => {
  it("mention_stale_position: the clip is given where it is now, not where it was mentioned", async () => {
    const s = byId("mention_stale_position");
    const sent = composeTurn(s, 0, s.prompt);
    expect(sent).toContain(
      "  - clip talk on track v1: frames [150, 450), source talk.mp4 (where it is now: it was at frames [0, 300) " +
        "when it was mentioned",
    );
    expect(sent).not.toContain("clip talk on track v1: frames [0, 300)");
    expect(await firstSent(s)).toBe(sent);
  });

  it("mention_clip_no_longer_exists: the clip is said to be gone, and nothing gives its old frames", async () => {
    const s = byId("mention_clip_no_longer_exists");
    const sent = composeTurn(s, 0, s.prompt);
    expect(sent).toContain(
      "  - clip beach (source beach.mp4) was mentioned but is no longer on the timeline",
    );
    expect(sent).not.toContain("[150, 300)");
    expect(await firstSent(s)).toBe(sent);
  });
});

describe("a case's file that did not come through", () => {
  it("is named with the message, in the app's words", () => {
    const s: Scenario = {
      ...byId("attach_never_arrived"),
      turnContext: [{ turn: 0, notArrived: ["B003_C007.braw"] }],
    };
    const sent = composeTurn(s, 0, s.prompt);
    expect(sent.startsWith(`${s.prompt}\n\n[Files that did not come through`)).toBe(true);
    expect(sent).toContain("(refused or failed): B003_C007.braw.");
  });
});
