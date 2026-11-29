// A number written as text is read as the number, at every numeric parameter of every tool
// (art-daddy/backlog#209). Some models send "1920" where the schema says integer; before this, the
// canvas resolver read the text as "not given" and the call still said ok, a keyframe stored the
// text, and other tools refused it and cost the agent a round trip.
//
// The rule (numbersFromText, src/contract/clamp.ts): a text that is EXACTLY a plain decimal and
// that the parameter itself takes is read as that number; every other text reaches the tool as it
// came, so the tool answers it as it always has. This file walks the REAL bundled catalog, so a
// tool or parameter added there is held to the rule with nobody updating a list; the property
// tests beside it (clamp.numberText.property.test.ts) push random texts through the same walk.
import { describe, expect, it } from "vitest";

import { allEffects, toolDefinition, type ParamSchema } from ".";
import { numbersFromText, numberWrittenAsText } from "./clamp";
import { resolveEffect, resolveGrade } from "../timeline/effectRegistry";
import {
  ITEM,
  at,
  label,
  place,
  positions,
  takesNumber,
  typesOf,
  type Position,
} from "../test/numericParams";

const NUMERIC = positions(takesNumber);
/** Positions that take text and no number: ids, words, enums of words. */
const TEXT_ONLY = positions((s) => typesOf(s).includes("string") && !takesNumber(s));

const integerOnly = (s: ParamSchema): boolean => !typesOf(s).includes("number");

/** Does the parameter itself take `n`? The rule's own words: an integer where it must be one,
 *  inside its minimum and maximum, one of its values. */
function takes(s: ParamSchema, n: number): boolean {
  if (integerOnly(s) && !Number.isInteger(n)) return false;
  if (s.minimum !== undefined && n < s.minimum) return false;
  if (s.maximum !== undefined && n > s.maximum) return false;
  return !s.enum || s.enum.includes(n);
}

/** Plain-decimal texts of numbers this position takes (each of its values, for an enum). */
function validTexts(s: ParamSchema): string[] {
  const candidates = s.enum
    ? s.enum.filter((v): v is number => typeof v === "number")
    : [s.minimum, s.maximum, 0, 1, 24, 1920, -2, 0.5, 12.75, -0.25].filter(
        (v): v is number => v !== undefined,
      );
  return [...new Set(candidates.filter((n) => takes(s, n)).map(String))];
}

/** Texts this position must NOT read as a number, built around one it does take. */
function invalidTexts(s: ParamSchema): string[] {
  const v = validTexts(s)[0];
  const out = [
    `${v}px`,
    ` ${v}`,
    `${v} `,
    `${v}\n`,
    `+${v}`,
    `${v}e0`,
    `${v}E1`,
    `${v}/1`,
    `${v}*1`,
    `(${v})`,
    `${v}.`,
    `0${v}`,
    `${v},000`,
    `${v}_0`,
    "",
    " ",
    "\t",
    "NaN",
    "Infinity",
    "-Infinity",
    "0x10",
    "1e3",
    ".5",
    "١٩٢٠", // Arabic-Indic digits
    "１９２０", // full-width digits
    "1 920",
    "null",
    "true",
    `1${"0".repeat(400)}`, // a plain decimal past the largest double: Infinity, which nothing takes
  ];
  if (s.maximum !== undefined) out.push(String(s.maximum + 1));
  if (s.minimum !== undefined) out.push(String(s.minimum - 1));
  if (integerOnly(s)) out.push(`${Math.trunc(Number(v))}.5`);
  if (s.enum) out.push(String(Math.max(...s.enum.filter((x) => typeof x === "number")) + 1));
  return out;
}

describe("the walk finds every numeric parameter of the catalog, nested ones included", () => {
  it("is not trivially small, and reaches inside arrays and arrays of arrays", () => {
    // Guards the walk itself: a walk that stopped at the top level would pass everything below.
    expect(NUMERIC.length).toBeGreaterThan(150);
    expect(NUMERIC.some((p) => p.path.includes(ITEM))).toBe(true);
    expect(NUMERIC.some((p) => p.path.filter((s) => s === ITEM).length >= 2)).toBe(true);
    expect(NUMERIC.map(label)).toEqual(
      expect.arrayContaining([
        "set_project_settings.size.width",
        "set_project_settings.fps",
        "set_keyframes.keyframes[].t",
        "ripple_delete.ranges[].start",
        "apply_color.masterCurve[][]",
        "manage_project.fps",
        "inspect_media(text variant).max_frames",
      ]),
    );
  });

  it("finds a plain-decimal value every position takes", () => {
    for (const p of NUMERIC) expect(validTexts(p.schema), label(p)).not.toHaveLength(0);
  });
});

describe("conformance: every numeric parameter reads a number written as text as that number", () => {
  it.each(NUMERIC.map((p) => [label(p), p] as [string, Position]))(
    "%s",
    (_name, { tool, path, schema }) => {
      for (const text of validTexts(schema)) {
        const number = JSON.parse(text) as number;
        const out = numbersFromText(tool, place(path, text));
        expect(Object.is(at(out, path), number), `${text} -> ${String(at(out, path))}`).toBe(true);
        // The same call as if the number had been sent, nothing else touched.
        expect(out).toEqual(numbersFromText(tool, place(path, number)));
      }
    },
  );
});

describe("conformance: anything that is not a plain number the parameter takes reaches the tool as it came", () => {
  it.each(NUMERIC.map((p) => [label(p), p] as [string, Position]))(
    "%s",
    (_name, { tool, path, schema }) => {
      for (const text of invalidTexts(schema)) {
        const call = place(path, text);
        const out = numbersFromText(tool, call);
        expect(at(out, path), JSON.stringify(text)).toBe(text);
        expect(out).toEqual(call);
      }
    },
  );
});

describe("text where a parameter takes no number is never read as one", () => {
  it("leaves digits alone at every position that takes text and no number (an id, a title, a word)", () => {
    expect(TEXT_ONLY.length).toBeGreaterThan(50);
    for (const { tool, path } of TEXT_ONLY) {
      for (const text of ["1920", "24", "0", "-1", "0.5"]) {
        const call = place(path, text);
        expect(numbersFromText(tool, call), `${tool} ${text}`).toBe(call);
      }
    }
  });

  it("leaves a free-form object's insides alone (the model's own data)", () => {
    // apply_effects' params is an object the schema leaves open; the effect registry reads it.
    const call = { clip_ids: ["c"], add: [{ type: "blur", params: { radius: "8" } }] };
    expect(numbersFromText("apply_effects", call)).toBe(call);
  });

  it("leaves a call to a tool the catalog does not know alone", () => {
    const call = { n: "5" };
    expect(numbersFromText("not_a_tool", call)).toBe(call);
  });
});

describe("guards on the catalog the rule depends on", () => {
  it("every numeric parameter uses only the constraints the rule checks", () => {
    // A new constraint (exclusiveMinimum, multipleOf, ...) on a numeric parameter would let text
    // through that the parameter does not take: teach numberWrittenAsText the keyword first.
    const known = new Set(["type", "minimum", "maximum", "enum", "description", "default"]);
    const unknown = NUMERIC.flatMap((p) =>
      Object.keys(p.schema)
        .filter((k) => !known.has(k))
        .map((k) => `${label(p)}: ${k}`),
    );
    expect(unknown).toEqual([]);
  });

  it("the only parameters that take a number OR text are the font sizes, whose text is a named tier", () => {
    // At such a parameter a plain decimal could, in principle, be meant as text. For the font
    // size it cannot: its text is 's' | 'm' | 'l' | 'xl', and "48" read as text renders at the
    // fallback size. A new parameter of this kind must be checked the same way, then listed here.
    const both = NUMERIC.filter((p) => typesOf(p.schema).includes("string"));
    expect(both.map(label).sort()).toEqual([
      "add_captions.style.size",
      "add_text_clips.entries[].content[].style.size",
      "add_text_clips.entries[].style.size",
      "update_text.content[].style.size",
      "update_text.style.size",
    ]);
    for (const p of both)
      expect(String((p.schema as { description?: string }).description)).toMatch(/named tier/);
  });

  it("the text-only variant's numeric parameters are the main schema's, so the boundary reads them", () => {
    // The boundary reads by the tool's main parameters; a variant parameter the main schema lacks,
    // or declares differently, would be sent to a model and not read the way it says.
    const rule = (s: ParamSchema) => ({
      type: s.type,
      minimum: s.minimum,
      maximum: s.maximum,
      enum: s.enum,
    });
    for (const p of NUMERIC.filter((q) => q.variant === "text_variant")) {
      const main = NUMERIC.find(
        (q) => q.variant === "parameters" && label(q) === label(p).replace("(text variant)", ""),
      );
      expect(main && rule(main.schema), label(p)).toEqual(rule(p.schema));
    }
  });
});

describe("the effect registry's numbers (apply_effects' params, apply_color's knobs)", () => {
  // These sit in a free-form object the boundary does not walk; the registry's own resolver reads
  // them. A number written as text must still land as the same stored value.
  interface Param {
    key: string;
    type: string;
    minimum: number | null;
    maximum: number | null;
    default: unknown;
  }
  const effects = allEffects() as unknown as Array<{ id: string; kind: string; params: Param[] }>;
  const sample = (p: Param): number =>
    p.maximum ?? (typeof p.default === "number" && p.default !== 0 ? p.default : 1);

  it("an effect parameter written as text is stored as the number", () => {
    let checked = 0;
    for (const e of effects.filter((x) => x.kind === "video" || x.kind === "audio")) {
      for (const p of e.params.filter((q) => q.type === "number")) {
        const n = sample(p);
        const kind = e.kind as "video" | "audio";
        const asText = resolveEffect({ type: e.id, params: { [p.key]: String(n) } }, kind);
        expect(asText, `${e.id}.${p.key}`).toEqual(
          resolveEffect({ type: e.id, params: { [p.key]: n } }, kind),
        );
        expect(asText.effect, `${e.id}.${p.key}`).toBeDefined();
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("a colour knob written as text is stored as the number", () => {
    let checked = 0;
    for (const e of effects.filter((x) => x.kind === "color")) {
      for (const p of e.params.filter((q) => q.type === "number")) {
        const n = sample(p);
        expect(resolveGrade({ [p.key]: String(n) }), p.key).toEqual(resolveGrade({ [p.key]: n }));
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(5);
  });
});

describe("numberWrittenAsText, case by case", () => {
  const fps = toolDefinition("set_project_settings")!.parameters!.properties!.fps; // integer 1..120
  const opacity = toolDefinition("set_clip_properties")!.parameters!.properties!.opacity; // number 0..1
  const duration = toolDefinition("generate_video")!.parameters!.properties!.duration; // 4 | 6 | 8

  it("reads the plain forms", () => {
    expect(numberWrittenAsText(fps, "24")).toBe(24);
    expect(numberWrittenAsText(fps, "120")).toBe(120); // the maximum itself
    expect(numberWrittenAsText(fps, "1")).toBe(1); // the minimum itself
    expect(numberWrittenAsText(fps, "24.0")).toBe(24); // a whole number with a zero fraction
    expect(numberWrittenAsText(opacity, "0.5")).toBe(0.5);
    expect(numberWrittenAsText(opacity, "0")).toBe(0);
    expect(numberWrittenAsText(duration, "6")).toBe(6);
  });

  it("refuses what the parameter would not take", () => {
    expect(numberWrittenAsText(fps, "121")).toBeUndefined();
    expect(numberWrittenAsText(fps, "0")).toBeUndefined();
    expect(numberWrittenAsText(fps, "23.976")).toBeUndefined();
    expect(numberWrittenAsText(opacity, "1.01")).toBeUndefined();
    expect(numberWrittenAsText(opacity, "-0.01")).toBeUndefined();
    expect(numberWrittenAsText(duration, "5")).toBeUndefined();
  });

  it("refuses at a parameter that takes no number", () => {
    expect(numberWrittenAsText({ type: "string" }, "24")).toBeUndefined();
    expect(numberWrittenAsText({ type: "boolean" }, "1")).toBeUndefined();
    expect(numberWrittenAsText({}, "24")).toBeUndefined();
  });

  it("reads a negative number and a negative zero as JSON does", () => {
    expect(numberWrittenAsText({ type: "integer" }, "-30")).toBe(-30);
    expect(Object.is(numberWrittenAsText({ type: "number" }, "-0"), -0)).toBe(true);
  });
});
