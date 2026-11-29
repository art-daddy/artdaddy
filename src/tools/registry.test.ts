import { beforeAll, describe, expect, it } from "vitest";

import { setContract } from "../contract";
import { ClientToolRegistry } from "./registry";

// The dispatch boundary consults the LIVE contract to clamp ranges and to tell a
// strict-mode "unset" null from a null that means something.
beforeAll(() => {
  setContract({
    version: "test",
    tools: [
      { name: "echo", parameters: { type: "object", properties: { a: {} } } },
      { name: "boom", parameters: { type: "object", properties: {} } },
      {
        name: "strict_probe",
        parameters: {
          type: "object",
          properties: {
            width: { type: "integer" },
            height: { type: "integer" },
            aspect_ratio: { type: "string" },
            keep: { type: ["string", "null"] }, // declared nullable ON PURPOSE
            level: { type: "integer", minimum: 0, maximum: 10 },
          },
        },
      },
      {
        name: "nested_probe",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            keyframes: {
              type: "array",
              items: {
                type: "object",
                properties: { t: { type: "integer" }, v: { type: "number" } },
              },
            },
          },
        },
      },
    ],
  });
});

describe("ClientToolRegistry", () => {
  it("cannot register an implementation outside the canonical definitions", () => {
    expect(() =>
      new ClientToolRegistry().register("not_in_the_catalog", () => ({ ok: true })),
    ).toThrow("no client catalog definition");
  });

  it("registers, reports, and runs handlers", async () => {
    const r = new ClientToolRegistry();
    r.register("echo", (args) => ({ echoed: args }));
    expect(r.has("echo")).toBe(true);
    expect(r.names()).toEqual(["echo"]);
    expect(r.size).toBe(1);
    expect(await r.run("echo", { a: 1 })).toEqual({ echoed: { a: 1 } });
  });

  it("throws for an unregistered tool", async () => {
    await expect(new ClientToolRegistry().run("nope", {})).rejects.toThrow(/nope/);
  });

  it("rejects non-object args (null / array) before a handler can dereference them", async () => {
    const r = new ClientToolRegistry();
    r.register("echo", (args) => ({ echoed: args }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await r.run("echo", null as any)).toEqual({
      ok: false,
      error: "echo: arguments must be an object.",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await r.run("echo", [] as any)).toEqual({
      ok: false,
      error: "echo: arguments must be an object.",
    });
  });

  it("turns a throwing handler into a graceful { ok:false } (the dispatch boundary is crash-proof)", async () => {
    const r = new ClientToolRegistry();
    r.register("boom", () => {
      throw new Error("kaboom");
    });
    expect(await r.run("boom", {})).toEqual({ ok: false, error: "boom: kaboom" });
  });

  // The strip is one line in run(); without this test it could be deleted and the
  // whole suite would stay green while all 56 tools silently start seeing null again
  // (Number(null) === 0 -> a 0x0 canvas, a [0,0) window).
  it("STRIPS the nulls strict mode forces, so a handler never sees one", async () => {
    const r = new ClientToolRegistry();
    let seen: Record<string, unknown> | undefined;
    r.register("strict_probe", (args) => {
      seen = args;
      return { ok: true };
    });
    await r.run("strict_probe", { width: null, height: null, aspect_ratio: "16:9" });
    expect(seen).toEqual({ aspect_ratio: "16:9" });
    expect(Object.keys(seen!)).not.toContain("width");
  });

  it("does NOT strip a null the contract declares (null carries meaning there)", async () => {
    const r = new ClientToolRegistry();
    let seen: Record<string, unknown> | undefined;
    r.register("strict_probe", (args) => {
      seen = args;
      return { ok: true };
    });
    await r.run("strict_probe", { keep: null });
    expect(seen).toEqual({ keep: null });
  });

  it("strips before clamping, so an unset number is absent rather than clamped to the minimum", async () => {
    const r = new ClientToolRegistry();
    let seen: Record<string, unknown> | undefined;
    r.register("strict_probe", (args) => {
      seen = args;
      return { ok: true };
    });
    await r.run("strict_probe", { level: null });
    expect(seen).toEqual({}); // NOT { level: 0 }
  });

  // art-daddy/backlog#209. Like the strip above, the read is one line in run(): without this test it
  // could go and every tool would silently start seeing "1920" again.
  it("hands a handler a number the model wrote as text as the number, nested ones included", async () => {
    const r = new ClientToolRegistry();
    const seen: Array<Record<string, unknown>> = [];
    const record = (args: Record<string, unknown>) => {
      seen.push(args);
      return { ok: true };
    };
    r.register("strict_probe", record);
    r.register("nested_probe", record);
    await r.run("strict_probe", { width: "1920", height: "1080", level: "7" });
    await r.run("nested_probe", {
      clip_id: "30",
      keyframes: [
        { t: "0", v: "1" },
        { t: "30", v: "0.25" },
      ],
    });
    expect(seen).toEqual([
      { width: 1920, height: 1080, level: 7 },
      {
        clip_id: "30", // an id is text, whatever it looks like
        keyframes: [
          { t: 0, v: 1 },
          { t: 30, v: 0.25 },
        ],
      },
    ]);
  });

  it("hands on any other text exactly as it came, so the tool answers it as before", async () => {
    const r = new ClientToolRegistry();
    let seen: Record<string, unknown> | undefined;
    r.register("strict_probe", (args) => {
      seen = args;
      return { ok: true };
    });
    // Out of range is not clamped: a number would be, but text the parameter does not take is
    // not read at all.
    await r.run("strict_probe", {
      width: "1920px",
      height: " 1080",
      level: "11",
      aspect_ratio: "16",
    });
    expect(seen).toEqual({ width: "1920px", height: " 1080", level: "11", aspect_ratio: "16" });
    // An empty text is still a strict-mode blank: absent, as before.
    await r.run("strict_probe", { width: "", level: "1e1" });
    expect(seen).toEqual({ level: "1e1" });
  });
});
