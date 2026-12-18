import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Attachment } from "../api/types";
import { buildPlayheadMention, type Mention } from "../timeline/mentions";
import {
  __resetComposer,
  composerHasDraft,
  isDraft,
  keepDraft,
  keptDraft,
  useComposer,
} from "./composer";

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

// Review of art-daddy/artdaddy#235: Get more credits opens Plans & credits in place of the project, the box goes with
// it, and what it held must be there after Back.
describe("the draft kept while the box is away", () => {
  const image: Attachment = { path: "media_x", kind: "image", caption: "x.png" };
  const chip = buildPlayheadMention(10, 30);
  const empty = { text: "", attachments: [], mentions: [] };

  it("comes back to its own project's box, as often as that box is made, and to no other", () => {
    const draft = { text: "Trim the intro", attachments: [image], mentions: [chip] };
    keepDraft("p1", draft);
    expect(keptDraft("p2")).toBeNull();
    // React makes a box twice in development: the second must find it too.
    expect(keptDraft("p1")).toEqual(draft);
    expect(keptDraft("p1")).toEqual(draft);
  });

  it("counts a file or a chip alone as a draft, and lets go when the box holds nothing", () => {
    keepDraft("p1", { ...empty, attachments: [image] });
    expect(keptDraft("p1")?.attachments).toEqual([image]);
    keepDraft("p1", { ...empty, text: "  \n", mentions: [chip] });
    expect(keptDraft("p1")?.mentions).toEqual([chip]);
    keepDraft("p1", { ...empty, text: " \t " });
    expect(keptDraft("p1")).toBeNull();
  });

  it("gives each project what the last box held, only if that box was its own and held something", () => {
    const content = fc.record({
      text: fc.constantFrom("", "  \n", "Trim the intro"),
      attachments: fc.constantFrom<Attachment[]>([], [image]),
      mentions: fc.constantFrom<Mention[]>([], [chip]),
    });
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom("p1", "p2"), content), { minLength: 1, maxLength: 6 }),
        (boxes) => {
          __resetComposer();
          for (const [project, draft] of boxes) keepDraft(project, draft);
          const [lastProject, last] = boxes[boxes.length - 1];
          const held = isDraft(last.text, last.attachments.length + last.mentions.length);
          for (const project of ["p1", "p2"])
            expect(keptDraft(project)).toEqual(held && project === lastProject ? last : null);
        },
      ),
    );
  });
});
