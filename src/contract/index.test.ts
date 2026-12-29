// The contract is bundled, so the thing worth asserting is no longer "does the fetch recover" —
// it is that the committed catalog is REAL and complete. A bundle regenerated against a broken
// server, or hand-edited, would still import fine and only fail later at a user's tool call.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  allEffects,
  allTools,
  catalogIdentity,
  contractVersion,
  paramSchema,
  replacedToolReply,
  setContract,
  toolByName,
} from ".";
import catalog from "./catalog.json";
import { expensiveToolNames, paramsByTool, toolNames } from "./views";

describe("the bundled catalog", () => {
  it("is populated at import, with no load step to wait for", () => {
    // No await anywhere in this test: an empty catalog here means the app boots with no tools
    // and every MCP call answers "unknown tool".
    expect(allTools().length).toBeGreaterThan(0);
    expect(contractVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("carries descriptions and schemas, not just names", () => {
    // The old fetch existed because the bundle was names-only. If the committed file ever
    // regressed to that, an external agent would get an unusable tool list.
    const withDescription = allTools().filter((t) => t.description.trim().length > 20);
    expect(withDescription.length).toBe(allTools().length);

    const withSchema = allTools().filter((t) => paramSchema(t.name) !== undefined);
    expect(withSchema.length).toBeGreaterThan(allTools().length / 2);
  });

  it("offers only active app tools from the canonical definitions", () => {
    const active = catalog.tools.filter(
      (tool) => tool.status === "active" && tool.surfaces.includes("app"),
    );
    expect(
      allTools()
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(active.map((tool) => tool.name).sort());
    const refused = catalog.tools.filter(
      (tool) => tool.status !== "active" || !tool.surfaces.includes("app"),
    );
    expect(refused.length).toBeGreaterThan(0);
    for (const tool of refused) expect(toolByName(tool.name)).toBeUndefined();
    expect(toolByName("clip_video")).toBeUndefined();
    expect(toolByName("manage_project")).toBeTruthy();
  });

  it("offers no tool it replaced, and each replaced name's reply names an offered tool and one of its actions", () => {
    const replaced = Object.entries(catalog.replaced_tools);
    expect(replaced.length).toBeGreaterThan(0);
    for (const [old, { tool, action }] of replaced) {
      expect(toolByName(old), old).toBeUndefined();
      expect(catalog.removed_tools, old).toContain(old);
      expect(toolByName(tool), old).toBeTruthy();
      const actions = paramSchema(tool)?.properties?.action?.enum ?? [];
      expect(actions, old).toContain(action);
      const reply = replacedToolReply(old);
      expect(reply, old).toContain(`call ${tool} with action '${action}'`);
      expect(reply, old).toMatch(/Nothing was done\.$/);
    }
  });

  it("has no reply for a name it never replaced, an inherited key included", () => {
    for (const name of ["manage_project", "add_clips", "never_a_tool", "__proto__", "toString", ""])
      expect(replacedToolReply(name), name).toBeNull();
  });

  it("names every tool exactly once", () => {
    const names = toolNames();
    expect(new Set(names).size).toBe(names.length);
  });

  it("marks some tools expensive and not all of them", () => {
    // Both directions: an empty set silently disarms the approval gate, and a full one would
    // make every edit prompt for confirmation.
    const paid = expensiveToolNames();
    expect(paid.length).toBeGreaterThan(0);
    expect(paid.length).toBeLessThan(allTools().length);
    for (const n of paid) expect(toolByName(n)?.expensive).toBe(true);
  });

  it("ships the effect registry the renderer clamps with", () => {
    expect(allEffects().length).toBeGreaterThan(0);
    for (const e of allEffects()) expect(typeof e.id).toBe("string");
  });

  it("derives param views for every offered tool", () => {
    expect(Object.keys(paramsByTool()).sort()).toEqual(toolNames());
  });
});

describe("setContract", () => {
  it("replaces the catalog so a test can drive a specific one", () => {
    setContract({
      version: "1.2.3",
      tools: [{ name: "apply_color", expensive: false, description: "adjust color" }],
    });
    expect(contractVersion()).toBe("1.2.3");
    expect(toolByName("apply_color")?.description).toBe("adjust color");
    expect(toolByName("add_clips")).toBeUndefined();

    setContract(catalog as Parameters<typeof setContract>[0]);
    expect(toolByName("add_clips")).toBeTruthy();
  });
});

describe("generated trusted catalog artifacts", () => {
  const script = join(__dirname, "../../scripts/codegen.mjs");
  const canonical = join(__dirname, "catalog.json");

  it("the compiled identity matches the exact authored source, even without a server checkout", () => {
    const source = readFileSync(canonical, "utf8").replace(/\r\n/g, "\n");
    expect(catalogIdentity()).toBe(createHash("sha256").update(source).digest("hex"));
  });

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "artdaddy-catalog-"));
    const client = join(root, "client");
    const server = join(root, "server");
    const source = join(client, "src/contract/catalog.json");
    const artifacts = join(server, "src/akaru/turn/tools/generated");
    mkdirSync(join(client, "scripts"), { recursive: true });
    mkdirSync(join(client, "src/contract"), { recursive: true });
    mkdirSync(join(client, "src/contract/legacy"), { recursive: true });
    mkdirSync(artifacts, { recursive: true });
    copyFileSync(script, join(client, "scripts/codegen.mjs"));
    copyFileSync(canonical, source);
    copyFileSync(
      join(__dirname, "legacy/0.21.5.json"),
      join(client, "src/contract/legacy/0.21.5.json"),
    );
    const run = (check = false, extra: string[] = []) =>
      spawnSync(
        process.execPath,
        [join(client, "scripts/codegen.mjs"), ...(check ? ["--check"] : []), ...extra],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, ARTDADDY_SERVER_DIR: server },
        },
      );
    return { root, client, server, source, artifacts, run };
  }

  it("writes exact source bytes, preserves the old snapshot, and detects artifact drift", () => {
    const environment = fixture();
    try {
      expect(environment.run().status).toBe(0);
      const source = readFileSync(environment.source, "utf8").replace(/\r\n/g, "\n");
      const oldId = createHash("sha256").update(source).digest("hex");
      const identity = JSON.parse(
        readFileSync(join(environment.client, "src/contract/identity.json"), "utf8"),
      );
      expect(identity.id).toBe(oldId);
      expect(readFileSync(join(environment.artifacts, "catalog.json"), "utf8")).toBe(source);
      expect(readFileSync(join(environment.artifacts, `catalogs/${oldId}.json`), "utf8")).toBe(
        source,
      );
      const changed = JSON.parse(source);
      // Any other valid version is a change: derived from the current one, so a release that
      // bumps the catalog does not turn this into "no change" and fail for the wrong reason.
      const [major, minor, patch] = String(changed.version).split(".").map(Number);
      changed.version = `${major}.${minor}.${patch + 1}`;
      writeFileSync(environment.source, JSON.stringify(changed, null, 2) + "\n");
      expect(environment.run(true).status).toBe(1);
      expect(environment.run().status).toBe(0);
      expect(readFileSync(join(environment.artifacts, `catalogs/${oldId}.json`), "utf8")).toBe(
        source,
      );
      writeFileSync(join(environment.artifacts, `catalogs/${oldId}.json`), "{}\n");
      expect(environment.run(true).status).toBe(1);
      expect(environment.run().status).toBe(1);
      expect(readFileSync(join(environment.artifacts, `catalogs/${oldId}.json`), "utf8")).toBe(
        "{}\n",
      );
    } finally {
      rmSync(environment.root, { recursive: true, force: true });
    }
  });

  it.each(["status", "surfaces", "effect", "compatibility"])(
    "refuses invalid %s before emitting a trusted artifact",
    (field) => {
      const environment = fixture();
      try {
        const source = JSON.parse(readFileSync(environment.source, "utf8"));
        if (field === "compatibility") source.compatibility.minimum_generation = 2;
        else source.tools[0][field] = field === "surfaces" ? ["unknown"] : "unknown";
        writeFileSync(environment.source, JSON.stringify(source) + "\n");
        const result = environment.run();
        expect(result.status).toBe(1);
        expect(() => readFileSync(join(environment.artifacts, "catalog.json"))).toThrow();
      } finally {
        rmSync(environment.root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    [
      "an action its tool does not have",
      (entry: Record<string, unknown>) => (entry.action = "delete"),
    ],
    ["a tool that is not offered", (entry: Record<string, unknown>) => (entry.tool = "clip_video")],
    [
      "a reply that does not name its tool",
      (entry: Record<string, unknown>) => (entry.reply = "Nothing was done."),
    ],
  ])("refuses a replaced tool name with %s before emitting a trusted artifact", (_case, spoil) => {
    const environment = fixture();
    try {
      const source = JSON.parse(readFileSync(environment.source, "utf8"));
      const [first] = Object.keys(source.replaced_tools);
      spoil(source.replaced_tools[first]);
      writeFileSync(environment.source, JSON.stringify(source) + "\n");
      const result = environment.run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(first);
      expect(() => readFileSync(join(environment.artifacts, "catalog.json"))).toThrow();
    } finally {
      rmSync(environment.root, { recursive: true, force: true });
    }
  });

  it("refuses a replaced tool name that is not also removed, before emitting a trusted artifact", () => {
    const environment = fixture();
    try {
      const source = JSON.parse(readFileSync(environment.source, "utf8"));
      const [first] = Object.keys(source.replaced_tools);
      source.removed_tools = source.removed_tools.filter((name: string) => name !== first);
      writeFileSync(environment.source, JSON.stringify(source) + "\n");
      expect(environment.run().status).toBe(1);
      expect(() => readFileSync(join(environment.artifacts, "catalog.json"))).toThrow();
    } finally {
      rmSync(environment.root, { recursive: true, force: true });
    }
  });

  it.each(["released-bytes", "canonical-metadata"])(
    "refuses changed legacy %s without replacing retained artifacts",
    (change) => {
      const environment = fixture();
      try {
        expect(environment.run().status).toBe(0);
        const current = readFileSync(join(environment.artifacts, "catalog.json"));
        const legacy = readFileSync(join(environment.artifacts, "legacy.json"));
        if (change === "released-bytes")
          writeFileSync(join(environment.client, "src/contract/legacy/0.21.5.json"), "{}\n");
        else {
          const source = JSON.parse(readFileSync(environment.source, "utf8"));
          source.tools.find((tool: { name: string }) => tool.name === "get_timeline").effect =
            "app-operation";
          writeFileSync(environment.source, JSON.stringify(source) + "\n");
        }
        expect(environment.run().status).toBe(1);
        expect(readFileSync(join(environment.artifacts, "catalog.json")).equals(current)).toBe(
          true,
        );
        expect(readFileSync(join(environment.artifacts, "legacy.json")).equals(legacy)).toBe(true);
      } finally {
        rmSync(environment.root, { recursive: true, force: true });
      }
    },
  );

  it("generates the client identity with the private server checkout absent, and checks it when asked for the client half by name", () => {
    const environment = fixture();
    try {
      rmSync(environment.server, { recursive: true, force: true });
      const generated = environment.run();
      expect(generated.status).toBe(0);
      expect(generated.stdout).toMatch(/server's generated copies were not written/);
      const source = readFileSync(environment.source, "utf8").replace(/\r\n/g, "\n");
      const identity = JSON.parse(
        readFileSync(join(environment.client, "src/contract/identity.json"), "utf8"),
      );
      expect(identity.id).toBe(createHash("sha256").update(source).digest("hex"));
      const clientHalf = environment.run(true, ["--client-only"]);
      expect(clientHalf.status, clientHalf.stderr).toBe(0);
      expect(clientHalf.stdout).toMatch(/server's generated copies were not compared/);
    } finally {
      rmSync(environment.root, { recursive: true, force: true });
    }
  });

  // A check that cannot find the files it compares must say so and fail, never pass on the half it
  // could read: the release's suite lane and a worker's receipt record its exit code as the verdict.
  it.each([
    ["does not exist", (server: string) => rmSync(server, { recursive: true, force: true })],
    [
      "is empty",
      (server: string) => {
        rmSync(server, { recursive: true, force: true });
        mkdirSync(server);
      },
    ],
    [
      "is another checkout",
      (server: string) => {
        rmSync(server, { recursive: true, force: true });
        mkdirSync(join(server, "src"), { recursive: true });
        writeFileSync(join(server, "package.json"), "{}\n");
      },
    ],
    [
      "has the tools but none of their generated files",
      (server: string) => {
        rmSync(join(server, "src/akaru/turn/tools/generated"), { recursive: true, force: true });
        writeFileSync(join(server, "src/akaru/turn/tools/catalog.py"), "\n");
      },
    ],
  ])("--check fails, naming the folder, when the server folder %s", (_case, make) => {
    const environment = fixture();
    try {
      // With the server's copies in place the check passes, so only the folder can fail it below.
      expect(environment.run().status).toBe(0);
      const before = environment.run(true);
      expect(before.status, before.stderr).toBe(0);
      make(environment.server);
      const result = environment.run(true);
      expect(result.status, result.stdout).toBe(1);
      expect(result.stderr).toContain(environment.server);
      expect(result.stderr).toMatch(/ARTDADDY_SERVER_DIR/);
      expect(result.stderr).toMatch(/--client-only/);
      expect(result.stdout).not.toMatch(/codegen complete/);
    } finally {
      rmSync(environment.root, { recursive: true, force: true });
    }
  });
});
