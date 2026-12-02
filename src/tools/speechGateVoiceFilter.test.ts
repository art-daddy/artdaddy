// The accuracy gate with the voice filter on (art-daddy/backlog#318, the design's M6). __fixtures__/speechGateVoiceFilter.json
// is the run's own record (written by its script from its transcripts, never by hand): the gate's 21 sets, scored by the
// gate's tools against speechGate.json's stored baseline and rule, for each way the app can use the filter, each with the
// filter arguments it was measured with (measured_with). These tests hold the app to it:
//   * the filter the gate measured is the one the app runs: the same model file, and the shipped mode measured with
//     every argument the app passes; a changed setting changes the voice it hears, so it cannot ship on measurements
//     made with another (the cutter was measured at the design's -vspd 250 only, the mask at 250, 160, 144 and 100);
//   * the mode the app ships keeps every measured language inside the gate's rule, on the chip and on the processor, at
//     the setting the app decodes it with;
//   * every recorded verdict is what the rule in code gives.
// speechGate.json itself is unchanged: in the shipped mode the decode is today's, so its settings still describe it.
import { describe, expect, it } from "vitest";

import witnessData from "./__fixtures__/speechGateVoiceFilter.json";
import { beamFor, clears, DEFAULT_BEAM, GREEDY_BEAM, type GateResult } from "./speechDecoding";
import gateData from "./speechGate.json";
import { processorBeam } from "./speechModel";
import {
  VOICE_FILTER_MODE,
  VOICE_FILTER_MODEL,
  voiceFilterArgs,
  type VoiceFilterMode,
} from "./speechVoiceFilter";

interface Cell extends GateResult {
  error_pct: number;
  ci_low: number;
  verdict: string;
}
type SettingCells = Partial<Record<"G" | "B" | "ZC" | "ZBC" | "Bcpu", Cell | null>>;
interface Witness {
  filter: { model: { file: string; bytes: number; sha256: string } };
  /** Each candidate's mode of the app (null: none of the app's) and the filter arguments its cells were measured with. */
  measured_with: Record<string, { mode: VoiceFilterMode | null; args: string[] | null }>;
  sets: Array<{ set: string; language: string; cells: Record<string, SettingCells> }>;
}
const WITNESS = witnessData as unknown as Witness;
const GATE = gateData as unknown as { rows: Array<{ set: string; language: string }> };

/** The candidates of the record that are the shipped mode run with the filter arguments the app passes. */
const shippedAsMeasured = (): string[] => {
  const args = voiceFilterArgs(VOICE_FILTER_MODEL.file);
  return Object.entries(WITNESS.measured_with)
    .filter(
      ([, m]) => m.mode === VOICE_FILTER_MODE && JSON.stringify(m.args) === JSON.stringify(args),
    )
    .map(([name]) => name);
};

/** The setting a language decodes with on the graphics chip: the full-size file at the beam the gate gives it. */
const onChip = (language: string): "G" | "B" =>
  beamFor("f16", language) === GREEDY_BEAM ? "G" : "B";

/** The setting a language decodes with on the processor: the 8-bit file at the beam the gate cleared it for there,
 *  else the full-size file at the beam the chip's gate gives it (speechModel.ts). The full-size file greedy on the
 *  processor was never measured, with the filter or without it, so a language that would take it is reported. */
const onProcessor = (language: string): string => {
  const beam = processorBeam(language);
  if (beam === GREEDY_BEAM) return "ZC";
  if (beam === DEFAULT_BEAM) return "ZBC";
  return beamFor("f16", language) === DEFAULT_BEAM ? "Bcpu" : "small f16 greedy on the processor";
};

describe("the voice filter the accuracy gate measured", () => {
  it("is the one the app runs: the same model file, and the shipped mode measured with the same arguments", () => {
    expect(WITNESS.filter.model).toEqual({ ...VOICE_FILTER_MODEL });
    expect(
      shippedAsMeasured(),
      `mode ${VOICE_FILTER_MODE} with ${voiceFilterArgs(VOICE_FILTER_MODEL.file).join(" ")}`,
    ).toHaveLength(1);
  });
});

describe("the shipped mode keeps every measured language inside the gate's rule", () => {
  it("on the chip and on the processor, at the setting the app decodes each language with", () => {
    const [measured] = shippedAsMeasured();
    expect(measured).toBeDefined();
    expect(GATE.rows.length).toBeGreaterThan(15);
    const notKept: string[] = [];
    for (const { set, language } of GATE.rows) {
      const cells = WITNESS.sets.find((s) => s.set === set)?.cells[measured];
      for (const setting of [onChip(language), onProcessor(language)]) {
        const cell = cells?.[setting as keyof SettingCells];
        if (!clears(cell ?? undefined))
          notKept.push(
            `${set} ${setting}: ${cell ? `${cell.diff_points} points, upper ${cell.ci_high}` : "not measured"}`,
          );
      }
    }
    expect(notKept).toEqual([]);
  });
});

describe("the recorded cells", () => {
  it("say what the rule in code says", () => {
    let checked = 0;
    for (const { set, cells } of WITNESS.sets)
      for (const [way, bySetting] of Object.entries(cells))
        for (const [setting, cell] of Object.entries(bySetting)) {
          if (!cell) continue;
          expect(clears(cell), `${set} ${way} ${setting}`).toBe(cell.verdict === "pass");
          checked++;
        }
    expect(checked).toBeGreaterThan(100);
  });
});
