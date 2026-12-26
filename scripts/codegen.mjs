// Generate identity and trusted server snapshots from the client-authored catalog.
//
//   node scripts/codegen.mjs                        write identity.json and the server's generated copies
//   node scripts/codegen.mjs --check                compare them, writing nothing; the server's copies are
//                                                   read from ARTDADDY_SERVER_DIR (default ../Akaru)
//   node scripts/codegen.mjs --check --client-only  compare the client half alone (no server checkout)
//
// --check fails when the server folder does not hold the files it compares: a check that cannot see
// them must not pass on the half it could read (art-daddy/backlog#443).
import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLIENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_DIR = process.env.ARTDADDY_SERVER_DIR
  ? resolve(process.env.ARTDADDY_SERVER_DIR) : resolve(CLIENT_DIR, "../Akaru");
const SERVER_TOOLS = join(SERVER_DIR, "src/akaru/turn/tools");
const SOURCE = join(CLIENT_DIR, "src/contract/catalog.json");
const CHECK = process.argv.includes("--check");
const CLIENT_ONLY = process.argv.includes("--client-only");
const SERVER_DIR_FROM = process.env.ARTDADDY_SERVER_DIR
  ? "named by ARTDADDY_SERVER_DIR"
  : "the default, ../Akaru beside this checkout, as ARTDADDY_SERVER_DIR is not set";
const LEGACY_RELEASE = "0.21.5";
const LEGACY_SOURCE_SHA256 = "37a97dc95368bd889d31b358f6e45afacbcabced2e56e19234b55c51b38aa88a";
const LEGACY_SNAPSHOT_ID = "15f51a071da6f7ad5789a5e1e757a37caefdbca21a9d4429eac692279c2e98d5";
const LEGACY_SOURCE = join(CLIENT_DIR, "src/contract/legacy", `${LEGACY_RELEASE}.json`);
// 0.21.5 shipped five project tools that manage_project has since replaced. Its snapshot is immutable and
// was built with their metadata, so the legacy build keeps it here once their definitions are gone (the
// snapshot's id above still proves every byte).
const LEGACY_REPLACED_METADATA = new Map(
  ["duplicate_project", "list_projects", "new_project", "open_project", "rename_project"]
    .map((name) => [name, { effect: "app-operation" }]),
);

function write(path, content) {
  if (CHECK) {
    if (!existsSync(path)) throw new Error(`generated catalog artifact is missing: ${path}`);
    if (readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== content) {
      throw new Error(`generated catalog artifact is stale: ${path}`);
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  console.log("wrote", path);
}

function retain(path, content) {
  if (existsSync(path)) {
    if (readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== content) {
      throw new Error(`immutable catalog artifact was modified: ${path}`);
    }
    return;
  }
  write(path, content);
}

/** Why SERVER_DIR cannot hold the server's generated copies, or null when it can. A check also needs the
 *  copies themselves; a write makes them in a server checkout that has none yet. */
function serverFolderProblem() {
  if (!existsSync(SERVER_DIR)) return "does not exist";
  if (!statSync(SERVER_DIR).isDirectory()) return "is not a folder";
  if (!readdirSync(SERVER_DIR).length) return "is empty";
  if (!existsSync(SERVER_TOOLS)) return "is not a server checkout: it has no src/akaru/turn/tools";
  if (CHECK && !existsSync(join(SERVER_TOOLS, "generated/catalog.json")))
    return "has none of the server's generated tool files (src/akaru/turn/tools/generated/catalog.json)";
  return null;
}

function buildCatalog() {
  const source = readFileSync(SOURCE, "utf8").replace(/\r\n/g, "\n");
  const catalog = JSON.parse(source);
  const compatibility = catalog.compatibility;
  if (!/^\d+\.\d+\.\d+$/.test(catalog.version) ||
      !Number.isSafeInteger(compatibility?.generation) || compatibility.generation < 1 ||
      !Number.isSafeInteger(compatibility?.minimum_generation) || compatibility.minimum_generation < 1 ||
      compatibility.minimum_generation > compatibility.generation) {
    throw new Error("invalid catalog version or compatibility generation");
  }
  if (!Array.isArray(catalog.tools) || !Array.isArray(catalog.effects) || !Array.isArray(catalog.removed_tools)) {
    throw new Error("the client catalog requires tool, effect and removal collections");
  }
  const effects = new Set(["read", "project-mutation", "project-job", "derived-job", "app-operation", "deliverable"]);
  const names = new Set();
  for (const tool of catalog.tools ?? []) {
    if (names.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`);
    if (typeof tool.name !== "string" || !/^[a-z][a-z0-9_]*$/.test(tool.name) ||
        typeof tool.description !== "string" || !tool.description.trim() ||
        tool.parameters?.type !== "object" || !tool.parameters.properties ||
        typeof tool.expensive !== "boolean" || !effects.has(tool.effect) ||
        !["active", "withdrawn"].includes(tool.status) || !Array.isArray(tool.surfaces) ||
        !tool.surfaces.length || new Set(tool.surfaces).size !== tool.surfaces.length ||
        tool.surfaces.some((surface) => !["app", "mcp"].includes(surface)) ||
        (tool.omit_for_native_video !== undefined && typeof tool.omit_for_native_video !== "boolean") ||
        (tool.text_variant !== undefined && (typeof tool.text_variant.description !== "string" ||
          !tool.text_variant.description.trim() || tool.text_variant.parameters?.type !== "object" ||
          !tool.text_variant.parameters.properties))) {
      throw new Error(`incomplete client tool definition: ${tool.name}`);
    }
    names.add(tool.name);
  }
  if (!names.size || catalog.authored_in !== "src/contract/catalog.json") {
    throw new Error("the client-authored catalog is missing or incomplete");
  }
  if (new Set(catalog.removed_tools).size !== catalog.removed_tools.length ||
      catalog.removed_tools.some((name) => typeof name !== "string" || names.has(name))) {
    throw new Error("removed tool tombstones must be unique and cannot have a retained definition");
  }
  const replaced = catalog.replaced_tools ?? {};
  if (typeof replaced !== "object" || Array.isArray(replaced)) {
    throw new Error("replaced_tools must map an old tool name to what replaced it");
  }
  for (const [name, entry] of Object.entries(replaced)) {
    const target = catalog.tools.find((tool) => tool.name === entry?.tool && tool.status === "active");
    const actions = target?.parameters.properties.action?.enum;
    if (!catalog.removed_tools.includes(name) || !target || typeof entry.reply !== "string" ||
        !entry.reply.includes(entry.tool) ||
        (entry.action !== undefined && !(Array.isArray(actions) && actions.includes(entry.action)))) {
      throw new Error(`a replaced tool must be a removed name whose reply names an active tool and its action: ${name}`);
    }
  }
  return { source, catalog, id: createHash("sha256").update(source).digest("hex") };
}

async function main() {
  const { source, catalog, id } = buildCatalog();
  if (process.argv.includes("--import-legacy-release")) {
    if (CHECK) throw new Error("legacy import cannot run in check mode");
    const released = execFileSync("git", ["show", `v${LEGACY_RELEASE}:src/contract/catalog.json`], { cwd: CLIENT_DIR, encoding: "utf8" });
    if (createHash("sha256").update(released).digest("hex") !== LEGACY_SOURCE_SHA256) throw new Error("released legacy catalog differs from its reviewed bytes");
    retain(LEGACY_SOURCE, released);
  }
  const legacySource = readFileSync(LEGACY_SOURCE, "utf8").replace(/\r\n/g, "\n");
  if (createHash("sha256").update(legacySource).digest("hex") !== LEGACY_SOURCE_SHA256) throw new Error("immutable released legacy catalog was modified");
  const released = JSON.parse(legacySource);
  const byName = new Map(catalog.tools.map(tool => [tool.name, tool]));
  const legacy = {
    version: released.version,
    compatibility: { generation: 1, minimum_generation: 1 },
    authored_in: "src/contract/catalog.json",
    retained_release: LEGACY_RELEASE,
    released_bundle_sha256: LEGACY_SOURCE_SHA256,
    tools: released.tools.map(tool => {
      const metadata = byName.get(tool.name) ??
        (catalog.removed_tools.includes(tool.name) ? LEGACY_REPLACED_METADATA.get(tool.name) : undefined);
      if (!metadata) throw new Error(`legacy tool has no canonical metadata: ${tool.name}`);
      return { ...tool, status: "active", surfaces: ["app"], effect: metadata.effect,
        ...(metadata.omit_for_native_video ? { omit_for_native_video: true } : {}),
        ...(tool.name === "inspect_media" ? { text_variant: { description: tool.description, parameters: tool.parameters } } : {}) };
    }),
    effects: released.effects,
    removed_tools: [],
  };
  const legacySnapshot = JSON.stringify(legacy, null, 2) + "\n";
  const legacyId = createHash("sha256").update(legacySnapshot).digest("hex");
  if (legacyId !== LEGACY_SNAPSHOT_ID) throw new Error("immutable legacy snapshot metadata differs from the reviewed release");
  write(join(CLIENT_DIR, "src/contract/identity.json"), JSON.stringify({ version: catalog.version, id }, null, 2) + "\n");
  const problem = CLIENT_ONLY ? null : serverFolderProblem();
  if (CLIENT_ONLY) {
    console.log(`--client-only: the server's generated copies were not ${CHECK ? "compared" : "written"}.`);
  } else if (problem && CHECK) {
    throw new Error(
      `the server's generated copies cannot be compared: ${SERVER_DIR} (${SERVER_DIR_FROM}) ${problem}. ` +
      "Set ARTDADDY_SERVER_DIR to a checkout of the server, or run --check --client-only to check the client half alone.",
    );
  } else if (problem) {
    console.log(`the server's generated copies were not written: ${SERVER_DIR} (${SERVER_DIR_FROM}) ${problem}.`);
  } else {
    const current = join(SERVER_TOOLS, "generated/catalog.json");
    const retained = join(SERVER_TOOLS, "generated/catalogs");
    if (existsSync(retained)) {
      for (const name of readdirSync(retained)) {
        const text = readFileSync(join(retained, name), "utf8").replace(/\r\n/g, "\n");
        if (name !== `${createHash("sha256").update(text).digest("hex")}.json`) {
          throw new Error(`immutable catalog artifact was modified: ${name}`);
        }
      }
    }
    if (!CHECK && existsSync(current)) {
      const previous = readFileSync(current, "utf8").replace(/\r\n/g, "\n");
      const previousId = createHash("sha256").update(previous).digest("hex");
      retain(join(retained, `${previousId}.json`), previous);
    }
    write(current, source);
    retain(join(retained, `${id}.json`), source);
    retain(join(retained, `${legacyId}.json`), legacySnapshot);
    write(join(SERVER_TOOLS, "generated/legacy.json"), JSON.stringify({ releases: { [LEGACY_RELEASE]: legacyId } }, null, 2) + "\n");
  }
  console.log(`client catalog ${catalog.version}: ${catalog.tools.length} retained definitions, ${id}`);
  console.log("codegen complete.");
}

main().catch((err) => {
  console.error("codegen failed:", err.message);
  process.exit(1);
});
