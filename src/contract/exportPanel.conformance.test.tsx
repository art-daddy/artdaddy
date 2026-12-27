// The agent's `export` tool and the Export window are one surface (art-daddy/backlog#609; the owner, 20 Dec 2026: "the mapping should be 1:1 with the export panel", then "nest all the
// advanced settings under an "advanced" param object ... make sure the default values of all settings are specified"). This guard walks both from their real sources, the window as it
// renders (the real ExportDialog with `quickRoute`, on a PC with a graphics chip so that every row is drawn, and on projects of other sizes and rates) and the tool as the catalog gives it to
// the model, and fails on drift either way:
//  - the window's Quality | Fast toggle is the tool's top-level `mode`, value for value, and `mode` states no default, because a plain call opens where the window does
//    (timeline/exportStart.ts; on a PC where Quality takes a minute or less that is Quality, for every project; elsewhere: timeline/exportItems.plainCall.test.ts);
//  - every row behind the window's "Advanced settings" door is one key of `advanced`, named by its label (lower case, a space written `_`), `advanced` has no key the window lacks, and nothing
//    the window shows is a top-level argument;
//  - every entry a row offers is a value its key takes, and a call with it reaches the exporter as that entry (`readExportCall`, the registry's door); a list's values are the union of what
//    the window offers across projects, both ways;
//  - each key states its default as the window shows it under Quality and, where Fast shows another, under Fast too (and `mode` names Fast's); a key whose default is the same under both
//    carries it as its schema default, and one whose default differs carries none;
//  - a row the window locks under Fast (File size) is a key the tool refuses under `mode` 'fast' except at the locked value, and a row the window leaves open takes every value under Fast.
// What it cannot hold: Frame rate takes any whole number from 1 to 120 (the exporter's range, kept from the old `fps`) while the window lists the rates of its ladder.
import { act, cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toolDefinition, type ParamSchema } from ".";
import { __setExportFlag, type ExportFlagName } from "../api/exportFlags";
import ExportDialog from "../components/ExportDialog";
import {
  processorName,
  resolveExportResources,
  runCapabilityProbe,
  type GraphicsAdapter,
} from "../platform/host";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { amd, harness } from "../test/chipHarness";
import { __resetChipTests } from "../timeline/chipTest";
import { decideExportEncoder, type ExportEncoderDecision } from "../timeline/exportChoice";
import { readExportCall } from "../timeline/exportToolArgs";
import type { RenderWorkload } from "../timeline/renderPlan";

vi.mock("../timeline/exportChoice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/exportChoice")>()),
  decideExportEncoder: vi.fn(),
}));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  runCapabilityProbe: vi.fn(),
  resolveExportResources: vi.fn(),
  processorName: vi.fn(),
}));
vi.mock("../tools/dataRoot", () => ({ appCacheRoot: async () => "C:/cache" }));
vi.mock("../tools/tauri", () => ({
  TauriFs: class {
    async mkdir(): Promise<void> {}
    async remove(): Promise<void> {}
  },
}));
// Where the window starts is timeline/exportStart.ts's rule: here a PC that exports everything in well under a minute, so it opens on Quality (the rest: ExportSettingsView.start.test.tsx).
vi.mock("../components/useExportEstimates", () => import("../test/quickEstimates"));

// The chip row's first look runs the real chip test, whose modules load on first use.
configure({ asyncUtilTimeout: 10_000 });

/** A schema as the catalog writes it: the contract's type leaves out the words and the defaults this guard reads. */
interface Schema extends ParamSchema {
  description?: string;
  default?: unknown;
  additionalProperties?: unknown;
  properties?: Record<string, Schema>;
}

const params = (toolDefinition("export")?.parameters ?? {}) as Schema;
const top: Record<string, Schema> = params.properties ?? {};
/** The tool's name for the window's Quality | Fast toggle. */
const CHOICE_KEY = "mode";
/** The tool's object for the rows behind the window's "Advanced settings" door. */
const ADVANCED_KEY = "advanced";
/** The arguments that say where the file goes and which files are exported apart: the window asks the first in its Save As box after Export and has no row for any of them, so none is a setting. */
const DESTINATION = ["output_path", "output_dir", "media_refs", "clip_ids"];
const mode: Schema = top[CHOICE_KEY] ?? {};
const advanced: Schema = top[ADVANCED_KEY] ?? {};
const settings: Record<string, Schema> = advanced.properties ?? {};

const FLAGS: readonly ExportFlagName[] = [
  "chip_amd",
  "chip_nvidia",
  "chip_intel",
  "chip_default",
  "quick_export",
];

const project = (width: number, height: number, fps: number): RenderWorkload => ({
  width,
  height,
  fps,
  durationSeconds: 120,
  visualClips: 6,
  captionClips: 1,
  audioClips: 1,
  peakVisualLayers: 2,
  peakMediaLayers: 2,
});
/** A 4K project at 60 frames a second: Fast shows another size and another rate than Quality, so every default is read both ways. */
const UHD60 = project(3840, 2160, 60);
/** Projects whose lists between them offer every size and rung of the ladder (8K offers every size below 4K), with a vertical one, a broadcast rate and two with nothing to pick. */
const OTHERS: readonly RenderWorkload[] = [
  project(7680, 4320, 120),
  project(1920, 1080, 30),
  project(1080, 1920, 30),
  project(1280, 720, 60),
  project(3840, 2160, 59.94),
  project(854, 480, 24),
  project(640, 360, 25),
];

type Resources = Awaited<ReturnType<typeof resolveExportResources>>;
function pcWith(adapters: GraphicsAdapter[]): void {
  const scripted = harness(adapters);
  vi.mocked(runCapabilityProbe).mockReset();
  vi.mocked(runCapabilityProbe).mockImplementation((args, options) =>
    scripted.deps.probe(args, options),
  );
  const resources: Resources = {
    total_memory_bytes: null,
    available_memory_bytes: null,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
    adapters,
  };
  vi.mocked(resolveExportResources).mockReset();
  vi.mocked(resolveExportResources).mockResolvedValue(resources);
  vi.mocked(processorName).mockReset();
  vi.mocked(processorName).mockResolvedValue(null);
}

const decision = (): ExportEncoderDecision => ({
  mode: "quality",
  reason: "none",
  showRow: false,
  defaultMode: "quality",
  fullSeconds: 40,
  fastSeconds: null,
  fullGuessed: true,
  tests: [],
  facts: { encoder: "x264", reason: "none", tests: [] },
});

function resetWorld(): void {
  for (const flag of FLAGS) __setExportFlag(flag, true);
  localStorage.clear();
  __resetChipTests();
  useEditor.setState({ timeline: null });
  useExportJob.getState().reset();
  useExportJob.getState().setEngine("auto");
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  vi.mocked(decideExportEncoder).mockReset();
  vi.mocked(decideExportEncoder).mockImplementation(async () => decision());
}
beforeEach(resetWorld);
afterEach(cleanup);

const noop = (): void => undefined;
const settle = () =>
  act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));
const region = () => screen.getByTestId("export-advanced");
/** The chip row has drawn and its look has answered (its note no longer says it is checking). */
const chipSettled = () =>
  waitFor(() => expect(screen.getByTestId("chip-row-note").textContent).not.toMatch(/^Checking/));

/** The Export window as the menu bar opens it for `workload`, with the door to its Advanced settings opened. With `chip`, the PC has a graphics chip and the chip row has answered. */
async function openOn(workload: RenderWorkload, chip: boolean) {
  pcWith(chip ? [amd] : []);
  render(<ExportDialog open quickRoute onCancel={noop} onStart={noop} workload={workload} />);
  const user = userEvent.setup();
  if (chip) await chipSettled();
  else await settle();
  await user.click(screen.getByRole("button", { name: "Advanced settings" }));
  expect(region()).not.toHaveAttribute("hidden");
  return user;
}

/** Everything a person can set, whatever it is drawn as. */
const CONTROLS = [
  "select",
  "textarea",
  'input:not([type="radio"])',
  '[role="radiogroup"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  "button[aria-pressed]",
].join(", ");

interface Entry {
  /** Its value in the page ("" is the project's own). */
  value: string;
  /** Its words on screen. */
  words: string;
}
interface Row {
  /** The label the window shows beside it. */
  label: string;
  /** The tool's name for it: the label in lower case, a space written `_`. */
  key: string;
  entries: Entry[];
  /** The entry it shows. */
  shown: Entry;
  /** The window does not let the person change it. */
  locked: boolean;
}

const keyOf = (label: string): string => label.trim().toLowerCase().replace(/\s+/g, "_");
const words = (node: Element | null | undefined): string => (node?.textContent ?? "").trim();

function rowOf(control: HTMLElement): Row {
  const label = control.parentElement?.firstElementChild;
  if (!label || label === control)
    throw new Error(`a setting with no label of its own: ${control.outerHTML.slice(0, 160)}`);
  const named = { label: words(label), key: keyOf(words(label)) };
  if (control.tagName === "SELECT") {
    const select = control as HTMLSelectElement;
    const entries = Array.from(select.options, (option) => ({
      value: option.value,
      words: words(option),
    }));
    const shown = entries.find((entry) => entry.value === select.value);
    if (!shown) throw new Error(`${named.label} shows no entry of its own list`);
    return { ...named, entries, shown, locked: select.disabled };
  }
  if (control.getAttribute("role") === "radiogroup") {
    const radios = Array.from(control.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    const entries = radios.map((radio) => ({
      value: radio.value,
      words: words(radio.closest("label")),
    }));
    const shown = entries.find((_, i) => radios[i].checked);
    if (!shown) throw new Error(`${named.label} has no choice checked`);
    return { ...named, entries, shown, locked: radios.every((radio) => radio.disabled) };
  }
  throw new Error(
    `a kind of setting this guard cannot read yet (${control.tagName.toLowerCase()} ${control.getAttribute("role") ?? ""}): teach rowOf to read it, and give the export tool's \`advanced\` its key`,
  );
}

/** The rows behind the door, in the order the window draws them. */
const rows = (): Row[] => Array.from(region().querySelectorAll<HTMLElement>(CONTROLS), rowOf);
/** The window's Quality | Fast toggle: the one setting drawn outside the door. */
const choiceGroup = (): HTMLElement => {
  const outside = Array.from(document.body.querySelectorAll<HTMLElement>(CONTROLS)).filter(
    (control) => !region().contains(control),
  );
  expect(
    outside.map((control) => control.getAttribute("aria-label") ?? control.tagName),
    "the settings drawn outside the Advanced settings door",
  ).toHaveLength(1);
  return outside[0];
};

/** The tool's value for a row's entry: the page's own value where the key takes it, a number for a numeric key, else the entry's words in lower case (File size: the page's 'medium' is
 *  the window's "Balanced"). The entry "" is the project's own, which a call says by leaving the key out: undefined. */
function toolValue(schema: Schema, entry: Entry): unknown {
  if (entry.value === "") return undefined;
  if (schema.type === "integer" || schema.type === "number") return Number(entry.value);
  return schema.enum?.includes(entry.value) ? entry.value : entry.words.toLowerCase();
}

function takes(schema: Schema, value: unknown): boolean {
  if (schema.enum) return schema.enum.includes(value);
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (schema.type === "integer" && !Number.isInteger(value)) return false;
  if (schema.type !== "integer" && schema.type !== "number") return false;
  return value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
}

const callWith = (key: string, value: unknown, chosen: Record<string, unknown> = {}) =>
  readExportCall(
    { ...chosen, [ADVANCED_KEY]: value === undefined ? {} : { [key]: value } },
    undefined,
    true,
  );

/** The sentence of a key's text that states its default. */
function defaultSentence(schema: Schema): string {
  return /\bDefault\b[\s\S]*?\.(?=\s|$)/.exec(schema.description ?? "")?.[0] ?? "";
}
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Text that names a value: the project's own for none, else the value as a word of its own. */
const naming = (value: unknown): RegExp =>
  value === undefined
    ? /project's own/
    : new RegExp(`(^|[^\\w.])${escaped(String(value))}([^\\w.]|$)`);

describe("the export tool's `mode` and `advanced` are the Export window's settings, one for one", () => {
  it("draws the Quality | Fast toggle as the one setting outside the door: it is `mode`, value for value, which names no default, and on a PC where Quality takes a minute or less the window opens on Quality", async () => {
    await openOn(UHD60, true);
    const toggle = choiceGroup();
    expect(toggle.getAttribute("role")).toBe("radiogroup");
    const radios = within(toggle).getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((radio) => radio.value)).toEqual(mode.enum);
    expect(radios.map((radio) => words(radio.closest("label")).toLowerCase())).toEqual(mode.enum);
    expect(radios.find((radio) => radio.checked)?.value).toBe("quality");
    // A default would tell the model that a plain call is Quality, but a plain call opens as the window does.
    expect(mode).not.toHaveProperty("default");
    expect(mode.description).toMatch(
      /Leave it out for a plain request: the app picks as its Export window opens/,
    );
  });

  it("has one `advanced` key per row behind the door, named by the row's label, no key the window lacks, and nothing the window shows at the top level", async () => {
    await openOn(UHD60, true);
    const keys = rows().map((row) => row.key);
    // The PC has a chip and the project offers sizes and rates: every row is drawn.
    expect(keys).toContain("graphics_chip");
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(Object.keys(settings).sort());
    expect(
      Object.keys(top)
        .filter((key) => !DESTINATION.includes(key))
        .sort(),
    ).toEqual([ADVANCED_KEY, CHOICE_KEY].sort());
    expect(advanced.type).toBe("object");
    expect(advanced.additionalProperties).toBe(false);
    // Nothing must be set: a call that names nothing is the window's own Export.
    expect(advanced.required ?? []).toEqual([]);
    expect(params.required ?? []).toEqual([]);
  });

  it("takes every entry each row offers, on every project, and the call reaches the exporter as that entry; a list's values are the window's own, both ways", async () => {
    const offered = new Map<string, Set<unknown>>();
    for (const [i, workload] of [UHD60, ...OTHERS].entries()) {
      if (i > 0) {
        cleanup();
        resetWorld();
      }
      await openOn(workload, workload === UHD60);
      for (const row of rows()) {
        const schema = settings[row.key];
        expect(schema, `the window's ${row.label} row has no key in \`advanced\``).toBeDefined();
        for (const entry of row.entries) {
          const value = toolValue(schema, entry);
          const where = `${row.label} "${entry.words}" (${workload.width}x${workload.height}@${workload.fps})`;
          if (value !== undefined) {
            expect(
              takes(schema, value),
              `${where}: advanced.${row.key} does not take ${String(value)}`,
            ).toBe(true);
            offered.set(row.key, (offered.get(row.key) ?? new Set()).add(value));
          }
          const read = callWith(row.key, value);
          expect(read.ok, `${where}: ${read.ok ? "" : read.error}`).toBe(true);
          if (!read.ok) continue;
          const reached = Object.values(read.args).map(String);
          // The door leaves out only the key's own default (the chip's Auto: the window's own switch then decides).
          if (value === undefined || reached.length === 0)
            expect(
              value === undefined || value === schema.default,
              `${where} reached nothing`,
            ).toBe(true);
          else expect(reached, where).toEqual([entry.value]);
        }
      }
    }
    for (const [key, schema] of Object.entries(settings)) {
      if (!schema.enum) continue;
      expect([...(offered.get(key) ?? [])].sort(), `advanced.${key}'s values`).toEqual(
        [...schema.enum].sort(),
      );
    }
  });

  it("states each key's default as the window shows it, under Quality and, where Fast shows another, under Fast", async () => {
    const user = await openOn(UHD60, true);
    const quality = rows();
    await user.click(within(choiceGroup()).getByRole("radio", { name: "Fast" }));
    await chipSettled();
    const fast = rows();
    expect(fast.map((row) => row.key)).toEqual(quality.map((row) => row.key));
    let differs = 0;
    for (const [i, row] of quality.entries()) {
      const schema = settings[row.key];
      const sentence = defaultSentence(schema);
      const shownQuality = toolValue(schema, row.shown);
      const shownFast = toolValue(schema, fast[i].shown);
      expect(sentence, `advanced.${row.key} states no default`).not.toBe("");
      expect(sentence, `advanced.${row.key}'s default under Quality`).toMatch(naming(shownQuality));
      if (shownQuality === shownFast) {
        expect(schema.default, `advanced.${row.key}'s schema default`).toEqual(shownQuality);
        continue;
      }
      differs += 1;
      // One schema default would be wrong under one of the two.
      expect(
        schema.default,
        `advanced.${row.key} defaults apart under Quality and Fast`,
      ).toBeUndefined();
      expect(sentence, `advanced.${row.key}'s default under Fast`).toMatch(/'fast'/);
      expect(sentence, `advanced.${row.key}'s default under Fast`).toMatch(naming(shownFast));
      expect(mode.description, `mode's words for Fast's ${row.label}`).toMatch(naming(shownFast));
    }
    // A 4K project at 60 frames a second: Fast shows its own size and rate, so the case above ran.
    expect(differs).toBeGreaterThanOrEqual(2);
    for (const row of fast.filter((each) => each.locked))
      expect(mode.description, `mode's words for Fast's ${row.label}`).toMatch(
        naming(toolValue(settings[row.key], row.shown)),
      );
  });

  it("refuses under `mode` 'fast' every value of a row the window locks under Fast but the locked one, and takes every value of a row it leaves open", async () => {
    const user = await openOn(UHD60, true);
    expect(rows().filter((row) => row.locked)).toEqual([]);
    await user.click(within(choiceGroup()).getByRole("radio", { name: "Fast" }));
    await chipSettled();
    const fast = rows();
    // File size is locked under Fast today: else this case would hold nothing.
    expect(fast.some((row) => row.locked)).toBe(true);
    for (const row of fast) {
      const schema = settings[row.key];
      for (const entry of row.entries) {
        const read = callWith(row.key, toolValue(schema, entry), { [CHOICE_KEY]: "fast" });
        const where = `Fast with ${row.label} "${entry.words}"`;
        expect(read.ok, `${where}: ${read.ok ? "" : read.error}`).toBe(
          !row.locked || entry.value === row.shown.value,
        );
      }
    }
  });
});
