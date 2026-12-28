// Execution-conformance — the DISPATCH half of the split-brain guard. conformance.test.ts
// proves the client REGISTERS every tool the server advertises in /contract/tools; this
// proves every advertised tool is actually DISPATCHABLE: the crash-proof registry.run
// turns any missing-arg / garbage-arg / hallucinated-param call into a graceful
// { ok:false } — never a throw, never a non-object — for the WHOLE contract surface.
// (fuzz.property.test.ts fuzzes the validator; this pins the registry boundary per tool.)
import { describe, expect, it } from "vitest";

import { seededCtx, videoRunner } from "../test/timelineKit";
import { createToolRegistry } from "../tools";
import { retiredParams } from "./params";
import { toolNames } from "./views";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const CONTRACT = toolNames();

describe("registry dispatch is crash-proof across the whole contract", () => {
  it("every advertised tool is registered (a handler exists)", async () => {
    const { store } = await seededCtx(videoRunner);
    const registry = createToolRegistry(() => ({ store, runner: videoRunner }));
    const missing = CONTRACT.filter((n) => !registry.has(n));
    expect(missing).toEqual([]);
  });

  it.each(CONTRACT)(
    "%s: empty / garbage args -> structured result, never a throw",
    async (name) => {
      const { store } = await seededCtx(videoRunner);
      const registry = createToolRegistry(() => ({ store, runner: videoRunner }));
      // Empty args exercise the handler's own missing-required-arg guard; the run()
      // boundary catches any throw and returns { ok:false }. Either way it must be a
      // structured tool-result object (never undefined / a primitive / an exception).
      for (const args of [{}, { properties: {} }] as Any[]) {
        const r = (await registry.run(name, args)) as Any;
        expect(r !== null && typeof r === "object", `${name} ${JSON.stringify(args)}`).toBe(true);
      }
      // A hallucinated top-level param is rejected LOUDLY (ok:false) for every tool —
      // the split-brain canary a compile check can't provide.
      const rp = (await registry.run(name, { not_a_real_param_xyz: true })) as Any;
      expect(rp.ok, name).toBe(false);
      expect(String(rp.error)).toMatch(/unknown param/i);
    },
  );
});

// A call on a param its tool no longer takes (a conversation begun on an older version, a model that remembers the old call) is still refused before any handler runs, and the
// refusal says where the setting went; the export tool's door had its own hint, which the registry's refusal used to hide.
describe("a retired param through the real registry", () => {
  const SAMPLE: Record<string, unknown> = { resolution: "720p", quality: "high", fps: 24 };
  it.each(retiredParams())(
    "$tool $param: refused, and told it is $movedTo now",
    async ({ tool, param, movedTo }) => {
      const { store } = await seededCtx(videoRunner);
      const registry = createToolRegistry(() => ({ store, runner: videoRunner }));
      const reply = (await registry.run(tool, { [param]: SAMPLE[param] ?? "x" })) as Any;
      // Only the refusal: no job, no file.
      expect(Object.keys(reply).sort()).toEqual(["error", "ok"]);
      expect(reply.ok).toBe(false);
      expect(reply.error).toContain(`${tool}: unknown param(s) ${param}. Allowed: `);
      expect(reply.error).toContain(
        `${param} is no longer an argument of ${tool}: pass it as ${movedTo}.`,
      );
    },
  );
});
