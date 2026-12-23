// What a failed tool's card shows the person (art-daddy/backlog#886), over replies put together in every order: what
// happened, and what the model is told to do about it. The card must never show an instruction, and must keep what
// happened before the first one; a reply that tells the model nothing is shown as written. The replies the app really
// writes are walked one by one in components/toolCardWords.test.tsx.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { forThePerson } from "./forThePerson";

/** What happened, as a person can read it. "Wait a moment, then try again" is said to people too, and what the person
 *  named or wrote is theirs whatever it says: a NOT in a file's name, a prompt that quotes an order, the app's own
 *  direction word for word inside what the reply quotes ('…', "…" or “…”). */
const FACTS = [
  "'beach.mp4' is offline: its file was moved or deleted.",
  "'REEL (NOT GRADED).mov' is offline: its file was moved or deleted.",
  "'DO NOT USE.mov' is offline: its file was moved or deleted.",
  "'How to choose one of the takes.mov' is offline: its file was moved or deleted.",
  "'my_clip(1).mov' is still being imported (50% done), so there is nothing to read yet.",
  "The speech model could not be downloaded, so nothing was transcribed.",
  "Nothing was exported.",
  "An export to clip.mp4 is already running.",
  "A file was already at \u201cask for another copy.mp4\u201d, so this export was saved beside it.",
  "The sound of this file could not be read: it may be damaged or have no usable audio.",
  "The provider refused the prompt (safety filter).",
  'The provider refused the prompt "Do NOT show faces, then call it a day" (safety filter).',
  'The provider refused the prompt "Tell the user the time, then choose another name" (safety filter).',
  "Wait a moment, then try again.",
] as const;

/** What a reply tells the model to do, as the app's tools write it (lib/forTheModel.ts holds each). */
const ORDERS = [
  "Do NOT retry the same request.",
  "Do NOT immediately retry the same call.",
  "Ask the user to relink it (right-click it in the library, then Relink\u2026) or to choose other media.",
  "Do not start it again unless they ask for it.",
  "Don't poll, don't re-generate it and don't guess a file path.",
  "Do not retry; tell the user.",
  "Calling again retries the download from where it stopped.",
  "Call inspect_media again: it answers at once when it is done, or pass wait_seconds (up to 60) to wait for it.",
  "Tell the user, and stop asking.",
] as const;

type Part = { order: boolean; text: string };
const part = fc.oneof(
  fc.constantFrom(...FACTS).map((text): Part => ({ order: false, text })),
  fc.constantFrom(...ORDERS).map((text): Part => ({ order: true, text })),
);
const TOOL = "generate_image";
const reply = (parts: Part[], prefixed: boolean) =>
  `${prefixed ? `${TOOL}: ` : ""}${parts.map((p) => p.text).join(" ")}`;

describe("forThePerson", () => {
  it("never puts an instruction to the model on the card, in whatever order the reply says things", () => {
    fc.assert(
      fc.property(
        fc
          .array(part, { minLength: 1, maxLength: 6 })
          .filter((parts) => parts.some((p) => p.order)),
        fc.boolean(),
        (parts, prefixed) => {
          const said = forThePerson(reply(parts, prefixed), TOOL) ?? "";
          for (const order of ORDERS)
            expect(said).not.toContain(order.split(" ").slice(0, 3).join(" "));
        },
      ),
    );
  });

  it("keeps everything that happened before the first instruction, in order, and nothing when the reply opens with one", () => {
    fc.assert(
      fc.property(
        fc
          .array(part, { minLength: 1, maxLength: 6 })
          .filter((parts) => parts.some((p) => p.order)),
        fc.boolean(),
        (parts, prefixed) => {
          const before = parts
            .slice(
              0,
              parts.findIndex((p) => p.order),
            )
            .map((p) => p.text);
          const said = forThePerson(reply(parts, prefixed), TOOL);
          if (before.length) expect(said?.startsWith(before.join(" "))).toBe(true);
          else expect(said).toBeNull();
        },
      ),
    );
  });

  it("shows a reply that tells the model nothing exactly as the tool wrote it", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...FACTS), { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        (facts, prefixed) => {
          const text = reply(
            facts.map((t) => ({ order: false, text: t })),
            prefixed,
          );
          expect(forThePerson(text, TOOL)).toBe(text);
        },
      ),
    );
  });

  it.each([
    [
      "an export to clip.mp4 is already queued or running; wait for it, or check it with manage_exports.",
      "An export to clip.mp4 is already queued or running.",
    ],
    [
      "the project's timeline could not be read (its file is damaged). Nothing can be read or edited until it is repaired: tell the user, and don't try to rebuild it.",
      "The project's timeline could not be read (its file is damaged). Nothing can be read or edited until it is repaired.",
    ],
    [
      "Windows blocked ArtDaddy's own video helper on this PC (os error 4551), not the file: do not retry, and do not ask for another copy of it.",
      "Windows blocked ArtDaddy's own video helper on this PC (os error 4551), not the file.",
    ],
  ])("keeps the statement before an instruction in the same sentence: %s", (reply, shown) => {
    expect(forThePerson(reply)).toBe(shown);
  });
});
