// What a failed tool's card shows the person (art-daddy/backlog#886), over replies put together in every order: what
// happened, and what the model is told to do about it. The card must never show an instruction, and must keep what
// happened before the first one; a reply that tells the model nothing is shown as written. The replies the app really
// writes are walked one by one in components/toolCardWords.test.tsx.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { forThePerson } from "./forThePerson";

/** What happened, as a person can read it. "Wait a moment, then try again" is said to people too. */
const FACTS = [
  "'beach.mp4' is offline: its file was moved or deleted.",
  "The speech model could not be downloaded, so nothing was transcribed.",
  "Nothing was exported.",
  "An export to clip.mp4 is already running.",
  "The sound of this file could not be read: it may be damaged or have no usable audio.",
  "The provider refused the prompt (safety filter).",
  "Wait a moment, then try again.",
] as const;

/** What a reply tells the model to do. */
const ORDERS = [
  "Do NOT retry the same request.",
  "Tell the user the service is busy.",
  "Call list_models for options.",
  "Ask the user to relink the file.",
  "Do not start it again unless they ask for it.",
  "Switch to a different model.",
  "Then offer a smaller or cheaper request.",
  "Never guess a ref.",
  "Pass wait_seconds (up to 60) to wait for it.",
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
    ["The file is offline", "; ask the user to relink it."],
    [
      "An export to clip.mp4 is already queued or running",
      "; wait for it, or check it with manage_exports.",
    ],
    ["The speech engine cannot start on this computer", " \u2014 do not retry this file."],
  ])("keeps the statement before an instruction in the same sentence: %s", (fact, order) => {
    expect(forThePerson(`${fact}${order}`)).toBe(`${fact}.`);
  });
});
