import { describe, expect, it } from "vitest";

import {
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  EFFORT_LABELS,
  EFFORTS,
  MODEL_LABELS,
  PICKER_MODELS,
  effortLabel,
  effortsFor,
  modelLabel,
} from "./chatControls";

describe("the assistant's controls", () => {
  it("start on a model the picker offers, at an effort every model it offers accepts", () => {
    expect(PICKER_MODELS).toContain(DEFAULT_MODEL);
    for (const model of PICKER_MODELS) expect(effortsFor(model)).toContain(DEFAULT_EFFORT);
  });

  it("start at medium effort, and high is still one the person can pick, for every model", () => {
    expect(DEFAULT_EFFORT).toBe("medium");
    for (const model of PICKER_MODELS) expect(effortsFor(model)).toContain("high");
  });

  it("never offer an effort outside the list, and offer each model at least one", () => {
    for (const model of PICKER_MODELS) {
      const offered = effortsFor(model);
      expect(offered.length).toBeGreaterThan(0);
      for (const effort of offered) expect(EFFORTS).toContain(effort);
    }
  });
});

// The message box names the model and the effort it runs at (art-daddy/backlog#229). Every value the controls offer
// needs a name of its own: without one the box shows the bare id.
describe("the names the message box gives the controls", () => {
  it("name every model the picker offers with a label of its own, no two alike", () => {
    for (const model of PICKER_MODELS) {
      expect(Object.hasOwn(MODEL_LABELS, model), model).toBe(true);
      expect(modelLabel(model)).toBe(MODEL_LABELS[model]);
      expect(modelLabel(model).trim(), model).not.toBe("");
    }
    expect(new Set(PICKER_MODELS.map(modelLabel)).size).toBe(PICKER_MODELS.length);
  });

  it("name every effort with a label of its own, no two alike", () => {
    for (const effort of EFFORTS) {
      expect(Object.hasOwn(EFFORT_LABELS, effort), effort).toBe(true);
      expect(effortLabel(effort)).toBe(EFFORT_LABELS[effort]);
      expect(effortLabel(effort).trim(), effort).not.toBe("");
    }
    expect(new Set(EFFORTS.map(effortLabel)).size).toBe(EFFORTS.length);
  });

  it("name a value they have no label for by the value itself, even one every object has", () => {
    for (const value of [
      "gpt-6.2-sol",
      "",
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "valueOf",
    ]) {
      expect(modelLabel(value), value).toBe(value);
      expect(effortLabel(value), value).toBe(value);
    }
  });
});
