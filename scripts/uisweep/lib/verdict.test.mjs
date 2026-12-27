import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { classify, isKnownBad, verdict } from "./verdict.mjs";

const ran = (name, passed, error = null) => ({ name, passed, error });

describe("the sweep's verdict and exit code", () => {
  it("a run in which every scenario failed exits 1 (it exited 0 when the connection was dead)", () => {
    const results = Array.from({ length: 101 }, (_, i) =>
      ran(`scenario ${i}`, false, "Error: CDP connection closed"),
    );
    expect(verdict(results).exitCode).toBe(1);
  });

  it("a known-bad scenario that fails by a check is expected and does not fail the run", () => {
    const v = verdict([ran("a", true), ran("KNOWN BAD: reordering tracks is one undo", false)]);
    expect(v.expectedFailures).toHaveLength(1);
    expect(v.exitCode).toBe(0);
  });

  it("a known-bad scenario that passes fails the run: the defect is fixed, the mark is stale", () => {
    const v = verdict([ran("a", true), ran("KNOWN BAD: x", true)]);
    expect(v.unexpectedPasses).toHaveLength(1);
    expect(v.exitCode).toBe(1);
  });

  it("a known-bad scenario that threw is a failure: a broken connection hides nothing behind the mark", () => {
    expect(classify(ran("KNOWN BAD: x", false, "Error: CDP connection closed"))).toBe("fail");
  });

  it("a run that ran nothing exits 1", () => {
    expect(verdict([]).exitCode).toBe(1);
  });

  it("only a leading KNOWN BAD marks a scenario", () => {
    expect(isKnownBad("KNOWN BAD: x")).toBe(true);
    expect(isKnownBad("a drag that is KNOWN BAD in name only")).toBe(false);
    expect(isKnownBad(undefined)).toBe(false);
  });

  it("exits 0 exactly when something ran and nothing unexpected happened (any mix of results)", () => {
    const scenario = fc.record({
      bad: fc.boolean(),
      passed: fc.boolean(),
      threw: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(scenario, { maxLength: 40 }), (list) => {
        const results = list.map((s, i) =>
          ran(
            `${s.bad ? "KNOWN BAD: " : ""}s${i}`,
            s.passed,
            s.threw && !s.passed ? "Error: x" : null,
          ),
        );
        const unexpected = list.some((s) => (s.bad ? s.passed || s.threw : !s.passed));
        expect(verdict(results).exitCode).toBe(list.length > 0 && !unexpected ? 0 : 1);
      }),
    );
  });
});
