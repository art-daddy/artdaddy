import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Attachment } from "../api/types";
import { buildPlayheadMention, type Mention } from "../timeline/mentions";
import {
  __resetComposer,
  composerHasDraft,
  isDraft,
  keepDraft,
  keepHomeDraft,
  keptDraft,
  keptHomeDraft,
  plansOpened,
  useComposer,
} from "./composer";
import type { Footage } from "./firstPrompt";

afterEach(__resetComposer);

describe("the chat box's draft, as the wake sees it", () => {
  it("is empty until the box says otherwise, and follows what the box says", () => {
    expect(composerHasDraft()).toBe(false);
    useComposer.getState().setDraft(true);
    expect(composerHasDraft()).toBe(true);
    useComposer.getState().setDraft(false);
    expect(composerHasDraft()).toBe(false);
  });

  it("tells a subscriber only when the answer changes", () => {
    const seen = vi.fn();
    const stop = useComposer.subscribe((s) => seen(s.hasDraft));
    useComposer.getState().setDraft(false);
    useComposer.getState().setDraft(true);
    useComposer.getState().setDraft(true);
    useComposer.getState().setDraft(false);
    stop();
    expect(seen.mock.calls).toEqual([[true], [false]]);
  });

  it.each([
    ["", 0, false],
    ["   \n\t ", 0, false],
    ["continue", 0, true],
    ["", 1, true],
    ["  a ", 0, true],
  ])("counts %j with %i attachments as a draft: %s", (text, attachments, expected) => {
    expect(isDraft(text, attachments)).toBe(expected);
  });
});

// Review of art-daddy/artdaddy#235: Get more credits opens the Credits screen in place of the project or Home, the box
// goes with it, and what it held must be there after Back. Only then: a box made again after the profile, the chat pane
// hidden or another project starts empty, as it always has (and with billing off the Credits screen never opens).
describe("the draft kept while the Credits screen is open in the box's place", () => {
  const image: Attachment = { path: "media_x", kind: "image", caption: "x.png" };
  const chip = buildPlayheadMention(10, 30);
  const empty = { text: "", attachments: [], mentions: [] };
  const clip: Footage = { name: "beach.mp4", path: "C:/footage/beach.mp4" };

  it("comes back to its own project's box, as often as that box is made, and to no other", () => {
    const draft = { text: "Trim the intro", attachments: [image], mentions: [chip] };
    keepDraft("p1", draft);
    plansOpened();
    expect(keptDraft("p2")).toBeNull();
    expect(keptHomeDraft()).toBeNull();
    // React makes a box twice in development: the second must find it too.
    expect(keptDraft("p1")).toEqual(draft);
    expect(keptDraft("p1")).toEqual(draft);
  });

  it("comes back to no box made again without a visit to the Credits screen", () => {
    keepDraft("p1", { ...empty, text: "Trim the intro" });
    expect(keptDraft("p1")).toBeNull();
    keepHomeDraft({ text: "A trailer", footage: [clip], aspect: "9:16" });
    expect(keptHomeDraft()).toBeNull();
    // A visit before the box last said what it held does not count for what it says after.
    plansOpened();
    keepHomeDraft({ text: "A trailer for the trip", footage: [clip], aspect: "9:16" });
    expect(keptHomeDraft()).toBeNull();
  });

  it("counts a file or a chip alone as a draft, and lets go when the box holds nothing", () => {
    keepDraft("p1", { ...empty, attachments: [image] });
    plansOpened();
    expect(keptDraft("p1")?.attachments).toEqual([image]);
    keepDraft("p1", { ...empty, text: "  \n", mentions: [chip] });
    plansOpened();
    expect(keptDraft("p1")?.mentions).toEqual([chip]);
    keepDraft("p1", { ...empty, text: " \t " });
    plansOpened();
    expect(keptDraft("p1")).toBeNull();
  });

  it("on Home, counts footage alone as a draft but not a chosen shape alone", () => {
    keepHomeDraft({ text: "", footage: [clip], aspect: "16:9" });
    plansOpened();
    expect(keptHomeDraft()).toEqual({ text: "", footage: [clip], aspect: "16:9" });
    keepHomeDraft({ text: " ", footage: [], aspect: "9:16" });
    plansOpened();
    expect(keptHomeDraft()).toBeNull();
  });

  it("gives each box what the last box held, only after a visit to the Credits screen since it said so", () => {
    const content = fc.record({
      text: fc.constantFrom("", "  \n", "Trim the intro"),
      attachments: fc.constantFrom<Attachment[]>([], [image]),
      mentions: fc.constantFrom<Mention[]>([], [chip]),
    });
    const home = fc.record({
      text: fc.constantFrom("", " ", "A trailer"),
      footage: fc.constantFrom<Footage[]>([], [clip]),
      aspect: fc.constantFrom("auto", "9:16"),
    });
    const step = fc.oneof(
      fc.tuple(fc.constant("project" as const), fc.constantFrom("p1", "p2"), content),
      fc.tuple(fc.constant("home" as const), home),
      fc.constant(["plans"] as const),
    );
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 8 }), (steps) => {
        __resetComposer();
        let last: (typeof steps)[number] | null = null;
        let plans = false;
        for (const s of steps) {
          if (s[0] === "plans") {
            plansOpened();
            plans = true;
            continue;
          }
          if (s[0] === "project") keepDraft(s[1], s[2]);
          else keepHomeDraft(s[1]);
          last = s;
          plans = false;
        }
        const held =
          last === null || !plans
            ? null
            : last[0] === "project"
              ? isDraft(last[2].text, last[2].attachments.length + last[2].mentions.length)
                ? last
                : null
              : last[0] === "home" && isDraft(last[1].text, last[1].footage.length)
                ? last
                : null;
        for (const project of ["p1", "p2"])
          expect(keptDraft(project)).toEqual(
            held?.[0] === "project" && held[1] === project ? held[2] : null,
          );
        expect(keptHomeDraft()).toEqual(held?.[0] === "home" ? held[1] : null);
      }),
    );
  });
});
