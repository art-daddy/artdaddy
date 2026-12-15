// The front line of the Export dialog about the graphics chip (#608): a saved Off, or an NVIDIA driver too old for the chip, said where the person
// sees it with "Advanced settings" closed. These tests read what the person would read (the words, the one click) and hold the rules that must
// survive a rewrite: one line at most, Off wins, the way back only on the Off line, the driver hint word for word, and a cost claimed only where the
// row's own Off note claims it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { retiredIn } from "../test/retiredNames";
import { chipAdvice, NVIDIA_MIN_DRIVER, type ChipAdvice } from "./chipAdvice";
import {
  CHIP_NOTICE_WORDS,
  chipNotice,
  offCostsSpeed,
  type ChipNoticeFacts,
  type ChipNoticeLine,
} from "./chipNotice";
import { CHIP_OFF_COST, chipRowModel } from "./chipRow";

// A driver the pinned encoder refuses (560.94) on a chip whose test failed: the hint the row draws today.
const NVIDIA_HINT = chipAdvice({
  adapters: [{ maker: "nvidia", driver: "32.0.15.6094", result: "encode_failed" }],
  processor: null,
});
// Intel graphics the app cannot see, beside an AMD chip.
const INTEL_HINT = chipAdvice({
  adapters: [{ maker: "amd", driver: "31.0.21001.45002", result: "passed" }],
  processor: "Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz",
});

const base: ChipNoticeFacts = {
  found: true,
  pref: "auto",
  verdict: "passed",
  setAside: false,
  flagsOn: true,
  sizeServed: true,
  advice: null,
};
const line = (over: Partial<ChipNoticeFacts>) => chipNotice({ ...base, ...over });

const TAKES_LONGER = /take longer/;

describe("the front line: what the person reads with Advanced settings closed", () => {
  it("the two hints the row draws today are the ones these tests use", () => {
    expect(NVIDIA_HINT?.kind).toBe("nvidia_driver");
    expect(NVIDIA_HINT?.text).toContain("560.94");
    expect(NVIDIA_HINT?.text).toContain(String(NVIDIA_MIN_DRIVER));
    expect(INTEL_HINT?.kind).toBe("intel_graphics");
  });

  it("Off saved where the chip passed its test: the chip is off, exports use the processor and take longer, and one click turns it back on", () => {
    expect(line({ pref: "off" })).toEqual({
      kind: "off",
      text: "Graphics chip is off, so exports use the processor and take longer.",
      action: "turn_on",
    });
    expect(CHIP_NOTICE_WORDS.turnOn).toBe("Turn it back on");
  });

  it("Off saved where Off costs nothing the PC knows of: the line still says the chip is off and where exports run, but claims no cost", () => {
    const plain: ChipNoticeLine = {
      kind: "off",
      text: "Graphics chip is off, so exports use the processor.",
      action: "turn_on",
    };
    // never tested (or the pass is too old to remember), did not pass, set aside, a size the chip does not serve, the server's switches off
    expect(line({ pref: "off", verdict: "unknown" })).toEqual(plain);
    expect(line({ pref: "off", verdict: "not_passed" })).toEqual(plain);
    expect(line({ pref: "off", setAside: true })).toEqual(plain);
    expect(line({ pref: "off", sizeServed: false })).toEqual(plain);
    expect(line({ pref: "off", flagsOn: false })).toEqual(plain);
  });

  it("Auto with an NVIDIA driver too old for the chip: the row's hint, word for word, and no click (the fix is the person's driver)", () => {
    expect(line({ verdict: "not_passed", advice: NVIDIA_HINT })).toEqual({
      kind: "nvidia_driver",
      text: NVIDIA_HINT?.text,
      action: null,
    });
  });

  it("Off and an old NVIDIA driver together: one line, the Off line (the chip is not tested while Off, so its driver does not matter yet)", () => {
    expect(line({ pref: "off", verdict: "not_passed", advice: NVIDIA_HINT })).toEqual({
      kind: "off",
      text: CHIP_NOTICE_WORDS.off,
      action: "turn_on",
    });
  });

  it("no line in the normal case: Auto with no hint, Auto with the Intel hint (it stays in the row), and any PC without a chip", () => {
    expect(line({})).toBeNull();
    expect(line({ verdict: "not_passed" })).toBeNull();
    expect(line({ advice: INTEL_HINT })).toBeNull();
    expect(line({ found: false })).toBeNull();
    expect(line({ found: false, pref: "off" })).toBeNull();
    expect(line({ found: false, advice: NVIDIA_HINT })).toBeNull();
  });

  it("says no number and no multiplier of its own, and none of the retired names or picture claims", () => {
    for (const text of Object.values(CHIP_NOTICE_WORDS)) {
      expect(text).not.toMatch(/\d|×|\bx\d/);
      expect(retiredIn(text)).toEqual([]);
    }
  });
});

const PREFS = ["auto", "off"] as const;
const VERDICTS = ["passed", "not_passed", "unknown"] as const;
const ADVICE: readonly (ChipAdvice | null)[] = [
  null,
  NVIDIA_HINT,
  INTEL_HINT,
  { kind: "nvidia_driver", text: "  " },
];

/** Every set of facts the row can tell, with each kind of advice: 2 x 2 x 3 x 2 x 2 x 2 x 4 = 384. Random draws would meet the one
 *  combination where Off costs speed (a passed chip, not set aside, the switches on, a size it serves) about once in 48; this meets it every time. */
function* everyFacts(): Generator<ChipNoticeFacts> {
  for (const found of [false, true])
    for (const pref of PREFS)
      for (const verdict of VERDICTS)
        for (const setAside of [false, true])
          for (const flagsOn of [false, true])
            for (const sizeServed of [false, true])
              for (const advice of ADVICE)
                yield { found, pref, verdict, setAside, flagsOn, sizeServed, advice };
}
const EVERY = [...everyFacts()];

/** The row's own Off note for the same facts (the 19 Nov rule): whether it says what Off costs. */
const rowSaysOffCosts = (facts: ChipNoticeFacts): boolean => {
  const row = chipRowModel({ ...facts, pref: "off", testing: false, quickFlagOn: true });
  return row.note?.includes(CHIP_OFF_COST) === true;
};

const factsArb: fc.Arbitrary<ChipNoticeFacts> = fc.record({
  found: fc.boolean(),
  pref: fc.constantFrom(...PREFS),
  verdict: fc.constantFrom(...VERDICTS),
  setAside: fc.boolean(),
  flagsOn: fc.boolean(),
  sizeServed: fc.boolean(),
  advice: fc.option(
    fc.record({
      kind: fc.constantFrom("nvidia_driver" as const, "intel_graphics" as const),
      text: fc.string(),
    }),
  ),
});

describe("the front line's rules, over every set of facts", () => {
  it("covers the whole domain once, and both answers of every rule below occur in it", () => {
    expect(EVERY).toHaveLength(384);
    expect(EVERY.some((facts) => rowSaysOffCosts(facts))).toBe(true);
    expect(EVERY.some((facts) => facts.found && !rowSaysOffCosts(facts))).toBe(true);
    const kinds = new Set(EVERY.map((facts) => chipNotice(facts)?.kind ?? "none"));
    expect([...kinds].sort()).toEqual(["none", "nvidia_driver", "off"]);
  });

  it("never throws, and answers no line and no cost for anything that is not facts of the right shape", () => {
    fc.assert(
      fc.property(fc.anything(), (junk) => {
        const answer = chipNotice(junk as ChipNoticeFacts);
        expect(answer === null || ["off", "nvidia_driver"].includes(answer.kind)).toBe(true);
        expect(typeof offCostsSpeed(junk as ChipNoticeFacts)).toBe("boolean");
      }),
    );
    for (const junk of [null, undefined, 0, "off", [], { found: "true", pref: "off" }])
      expect(chipNotice(junk as unknown as ChipNoticeFacts)).toBeNull();
    // nor is Off marked slower, or said to take longer, for anything that is not facts
    for (const junk of [null, undefined, 0, "off", [], { found: "true", verdict: "passed" }])
      expect(offCostsSpeed(junk as unknown as ChipNoticeFacts)).toBe(false);
    // a switch that is neither Auto nor Off is no switch, whatever hint the row had
    for (const pref of [undefined, "", "fast", "full_quality"])
      expect(
        chipNotice({
          ...base,
          pref: pref as unknown as ChipNoticeFacts["pref"],
          advice: NVIDIA_HINT,
        }),
      ).toBeNull();
    // a hint of the wrong shape is no hint
    for (const advice of [
      undefined,
      { kind: "nvidia_driver" },
      { kind: "nvidia_driver", text: 7 },
      "text",
    ])
      expect(chipNotice({ ...base, advice: advice as unknown as ChipAdvice })).toBeNull();
  });

  it("draws a line exactly where a chip is found and either Off is saved or the row has the NVIDIA driver hint", () => {
    const check = (facts: ChipNoticeFacts) => {
      const expected =
        facts.found &&
        (facts.pref === "off" ||
          (facts.advice?.kind === "nvidia_driver" && facts.advice.text.trim() !== ""));
      expect(chipNotice(facts) !== null, JSON.stringify(facts)).toBe(expected);
    };
    EVERY.forEach(check);
    fc.assert(fc.property(factsArb, check));
  });

  it("Off wins: with Off saved the line is the Off line, whatever hint the row had", () => {
    for (const facts of EVERY.filter((each) => each.found && each.pref === "off")) {
      const answer = chipNotice(facts);
      expect(answer?.kind).toBe("off");
      expect(answer?.action).toBe("turn_on");
      expect([CHIP_NOTICE_WORDS.off, CHIP_NOTICE_WORDS.offTakesLonger]).toContain(answer?.text);
    }
  });

  it("offers the one click back to Auto only on the Off line, and the driver line carries the row's hint word for word", () => {
    const check = (facts: ChipNoticeFacts) => {
      const answer = chipNotice(facts);
      if (answer === null) return;
      expect(answer.action === "turn_on").toBe(answer.kind === "off");
      if (answer.kind === "nvidia_driver") expect(answer.text).toBe(facts.advice?.text);
    };
    EVERY.forEach(check);
    fc.assert(fc.property(factsArb, check));
  });

  it("claims that exports take longer exactly where the row's own Off note says what Off costs, and only where the chip would have been used", () => {
    for (const facts of EVERY.filter((each) => each.found && each.pref === "off")) {
      const claims = TAKES_LONGER.test(chipNotice(facts)?.text ?? "");
      expect(claims, JSON.stringify(facts)).toBe(rowSaysOffCosts(facts));
      const wouldBeUsed =
        facts.verdict === "passed" && !facts.setAside && facts.flagsOn && facts.sizeServed;
      expect(claims, JSON.stringify(facts)).toBe(wouldBeUsed);
    }
  });

  it("what Off costs does not depend on where the switch is now, so the Off choice is marked the same on Auto and on Off", () => {
    for (const facts of EVERY) {
      expect(offCostsSpeed({ ...facts, pref: "auto" })).toBe(
        offCostsSpeed({ ...facts, pref: "off" }),
      );
      expect(offCostsSpeed(facts), JSON.stringify(facts)).toBe(
        facts.found && rowSaysOffCosts(facts),
      );
    }
  });
});
