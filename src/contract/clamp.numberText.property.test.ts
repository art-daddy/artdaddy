// Property tests of the rule that a number written as text is read as the number (numbersFromText,
// src/contract/clamp.ts; art-daddy/backlog#209), in both directions, over every numeric parameter
// of the real catalog:
//   - every number a parameter takes, written as plain text, reaches the tool as that same number;
//   - nothing else does: units, padding, signs, exponents, hex, expressions, empty or blank text,
//     NaN, Infinity, a number out of the parameter's range, a fraction where it takes an integer,
//     a number that is not one of its values. Those reach the tool exactly as they came.
// The oracle for "plain decimal" is JSON's own reading of the text (no exponent, no spaces), not
// the implementation's pattern, so the two can disagree and the test can fail.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { type ParamSchema } from ".";
import { numbersFromText } from "./clamp";
import { at, label, place, positions, takesNumber, typesOf } from "../test/numericParams";

const NUMERIC = positions(takesNumber).filter((p) => p.variant === "parameters");
const RUNS = { numRuns: 500, seed: 0x209 } as const;

const integerOnly = (s: ParamSchema): boolean => !typesOf(s).includes("number");

/** The number JSON reads from `text` when the text is a plain decimal: JSON takes it as a number,
 *  and it has no exponent and no spaces. Undefined otherwise. */
function plainJsonNumber(text: string): number | undefined {
  if (/[eE\s]/.test(text)) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "number" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Does the parameter take `n`: finite, an integer where it must be one, in range, one of its values. */
function takes(s: ParamSchema, n: number): boolean {
  if (!Number.isFinite(n)) return false;
  if (integerOnly(s) && !Number.isInteger(n)) return false;
  if (s.minimum !== undefined && n < s.minimum) return false;
  if (s.maximum !== undefined && n > s.maximum) return false;
  return !s.enum || s.enum.includes(n);
}

/** What the tool must receive for `text`: the number when the text is a plain decimal the
 *  parameter takes, the text itself otherwise. */
function expected(s: ParamSchema, text: string): unknown {
  const n = plainJsonNumber(text);
  return n !== undefined && takes(s, n) ? n : text;
}

const position = fc.constantFrom(...NUMERIC);

/** A number the parameter takes, written the plain way (and sometimes with trailing zeros). */
function takenText(s: ParamSchema): fc.Arbitrary<string> {
  if (s.enum) return fc.constantFrom(...s.enum.filter((v) => typeof v === "number").map(String));
  const lo = s.minimum ?? -100_000;
  const hi = s.maximum ?? 100_000;
  if (integerOnly(s)) return fc.integer({ min: Math.ceil(lo), max: Math.floor(hi) }).map(String);
  return fc
    .tuple(fc.integer({ min: Math.ceil(lo * 1000), max: Math.floor(hi * 1000) }), fc.boolean())
    .map(([m, padded]) => (padded ? (m / 1000).toFixed(4) : String(m / 1000)));
}

/** Text built around a number the parameter takes that is not a plain decimal. */
const PREFIXES = ["+", " ", "\t", "\n", "0", "0x", ".", "(", "$", "\u00a0", "\u200b", "1 "];
const SUFFIXES = [
  " ",
  "\n",
  "px",
  "%",
  "fps",
  "s",
  "e0",
  "E2",
  "/2",
  "*1",
  "-1",
  "+1",
  ".",
  ",000",
  "_0",
  ")",
  "\u00a0",
];

describe("a number the parameter takes, written as plain text, reaches the tool as that number", () => {
  it("at every numeric parameter, nested ones included", () => {
    fc.assert(
      fc.property(
        position.chain((p) => fc.tuple(fc.constant(p), takenText(p.schema))),
        ([p, text]) => {
          const n = JSON.parse(text) as number;
          expect(takes(p.schema, n), `${label(p)} generated ${text}`).toBe(true);
          const out = numbersFromText(p.tool, place(p.path, text));
          expect(Object.is(at(out, p.path), n), `${label(p)} ${text}`).toBe(true);
          expect(out).toEqual(numbersFromText(p.tool, place(p.path, n)));
        },
      ),
      RUNS,
    );
  });
});

describe("nothing that is not a plain number the parameter takes gets through", () => {
  it("units, padding, signs, exponents, expressions around a number it takes", () => {
    fc.assert(
      fc.property(
        position.chain((p) =>
          fc.tuple(
            fc.constant(p),
            takenText(p.schema),
            fc.oneof(
              fc.constantFrom(...PREFIXES).map((a) => (t: string) => a + t),
              fc.constantFrom(...SUFFIXES).map((a) => (t: string) => t + a),
            ),
          ),
        ),
        ([p, text, wrap]) => {
          const junk = wrap(text);
          const call = place(p.path, junk);
          expect(
            at(numbersFromText(p.tool, call), p.path),
            `${label(p)} ${JSON.stringify(junk)}`,
          ).toBe(junk);
        },
      ),
      RUNS,
    );
  });

  it("a number out of the parameter's range, a fraction where it takes an integer, a value it does not list", () => {
    const bounded = NUMERIC.filter(
      (p) =>
        p.schema.minimum !== undefined ||
        p.schema.maximum !== undefined ||
        p.schema.enum ||
        integerOnly(p.schema),
    );
    fc.assert(
      fc.property(
        fc.constantFrom(...bounded).chain((p) => {
          const s = p.schema;
          const options: Array<fc.Arbitrary<string>> = [];
          if (s.maximum !== undefined)
            options.push(
              fc.integer({ min: 1, max: 1_000_000 }).map((d) => String(s.maximum! + d / 100)),
            );
          if (s.minimum !== undefined)
            options.push(
              fc.integer({ min: 1, max: 1_000_000 }).map((d) => String(s.minimum! - d / 100)),
            );
          if (integerOnly(s))
            options.push(
              fc
                .tuple(
                  fc.integer({ min: -100_000, max: 100_000 }),
                  fc.integer({ min: 1, max: 999 }),
                )
                .map(([i, f]) => `${i}.${String(f).padStart(3, "0")}`),
            );
          if (s.enum)
            options.push(
              fc
                .integer({ min: -1000, max: 1000 })
                .filter((n) => !s.enum!.includes(n))
                .map(String),
            );
          return fc.tuple(fc.constant(p), fc.oneof(...options));
        }),
        ([p, text]) => {
          // Built to be out of reach; the oracle confirms it before the boundary is asked.
          expect(expected(p.schema, text), `${label(p)} ${text}`).toBe(text);
          expect(
            at(numbersFromText(p.tool, place(p.path, text)), p.path),
            `${label(p)} ${text}`,
          ).toBe(text);
        },
      ),
      RUNS,
    );
  });

  it("empty or blank text, and the words JavaScript reads as numbers", () => {
    fc.assert(
      fc.property(
        position,
        fc.oneof(
          fc.string({
            unit: fc.constantFrom(" ", "\t", "\n", "\r", "\u00a0", "\u2003"),
            maxLength: 4,
          }),
          fc.constantFrom(
            "NaN",
            "Infinity",
            "-Infinity",
            "+Infinity",
            "-",
            ".",
            "e",
            "0x1A",
            "0b1",
            "0o7",
            "1n",
          ),
        ),
        (p, junk) => {
          expect(at(numbersFromText(p.tool, place(p.path, junk)), p.path)).toBe(junk);
        },
      ),
      RUNS,
    );
  });
});

describe("both directions at once, against JSON's own reading of the text", () => {
  it("any text made of digits, signs, points, exponents and spaces gets exactly what the rule says", () => {
    const numberish = fc.string({
      unit: fc.constantFrom("0", "1", "2", "5", "9", "-", "+", ".", "e", "E", " ", "x", "_", ","),
      maxLength: 8,
    });
    fc.assert(
      fc.property(
        position,
        fc.oneof(numberish, fc.string(), fc.string({ unit: "binary" })),
        (p, text) => {
          const got = at(numbersFromText(p.tool, place(p.path, text)), p.path);
          expect(
            Object.is(got, expected(p.schema, text)),
            `${label(p)} ${JSON.stringify(text)} -> ${String(got)}`,
          ).toBe(true);
        },
      ),
      RUNS,
    );
  });
});

describe("a call with nothing written as text is handed on untouched", () => {
  /** Does `value` hold text anywhere (keys aside)? */
  const holdsText = (value: unknown): boolean =>
    typeof value === "string" ||
    (Array.isArray(value)
      ? value.some(holdsText)
      : !!value && typeof value === "object" && Object.values(value).some(holdsText));

  it("a number, null, or anything else that is not text, at any parameter is the same object out", () => {
    // Every position, not only the numeric ones: a null where an object goes (set_transition's
    // transition_in: null removes the transition) must pass as it came, not trip the walk.
    fc.assert(
      fc.property(
        fc.constantFrom(...positions(() => true)),
        fc.oneof(
          fc.double(),
          fc.integer(),
          fc.boolean(),
          fc.constant(null),
          fc.anything({ maxDepth: 2 }),
        ),
        (p, value) => {
          fc.pre(!holdsText(value));
          const call = place(p.path, value);
          expect(numbersFromText(p.tool, call)).toBe(call);
        },
      ),
      RUNS,
    );
  });

  it("never changes the call it was given: what it reads goes into a copy", () => {
    // The call's record (the trace, the agent's activity) keeps what the model sent.
    fc.assert(
      fc.property(
        position.chain((p) => fc.tuple(fc.constant(p), fc.oneof(takenText(p.schema), fc.string()))),
        ([p, text]) => {
          const call = place(p.path, text);
          const before = structuredClone(call);
          numbersFromText(p.tool, call);
          expect(call).toEqual(before);
        },
      ),
      RUNS,
    );
  });

  it("reading twice is reading once", () => {
    fc.assert(
      fc.property(position, fc.oneof(fc.string(), fc.integer().map(String)), (p, text) => {
        const once = numbersFromText(p.tool, place(p.path, text));
        expect(numbersFromText(p.tool, once)).toEqual(once);
      }),
      RUNS,
    );
  });
});
