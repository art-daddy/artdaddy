// The data the mutation run does not mutate (stryker.config.mjs leaves the files out of its scope, and names this file in
// `plugins` and its ignorer in `ignorers`). The server's mutation run leaves the numbers of a table built at load time
// out for the same reason: a test that pinned each entry would only restate the table, so a planted change in one
// measures nothing. Worse here: a table is built when its file loads, and the weekly run leaves load-time code out
// (`ignoreStatic`) except where some test happens to load the file INSIDE a test; then only that test is run against the
// change, while the tests that do read the table (they import it at the top) are never asked. So a table's survivors
// said nothing about its tests (29 Nov: 248 of the 288 planted changes in the language table survived, next to a test
// that compares the table with the engine's own, entry by entry).
//
// What stands instead: each table is pinned by the conformance tests named beside it, which hold the table to something
// outside it (the engine's source, the tool catalog, a standard) in the normal test lane. A table holds no function, so
// the code that reads a table is mutated as before. scripts/ci/strykerDataTables.test.mjs fails if a name here stops
// naming a table or a file of data, or if the ignorer leaves out anything else.
//
// Nothing is imported here: the workflow lists its shards (stryker.ci.mjs) before any package is installed.
import { relative, sep } from "node:path";

/** Files of data, left out of the scope in stryker.config.mjs: file -> the tests that pin it. */
export const DATA_FILES = {
  "src/timeline/fontMetrics.data.ts": {
    pinnedBy: ["src/timeline/fontMetrics.test.ts"],
    what: "generated from the shipped fonts; the test compares every number with the font files",
  },
  "src/timeline/costTable.ts": {
    pinnedBy: ["src/timeline/costTable.test.ts"],
    what: "placeholder prices of the held export-time guess; the test holds the table's shape and its sums",
  },
};

/** Tables inside files of logic: file -> top-level `const` -> the tests that pin it. */
export const DATA_TABLES = {
  "src/tools/whisperLanguages.ts": {
    WHISPER_LANGUAGES: {
      pinnedBy: ["src/tools/whisperLanguages.test.ts"],
      what: "the engine's own table at the pinned release, every code and name",
    },
    LANGUAGE_ALIASES: {
      pinnedBy: [
        "src/tools/whisperLanguages.iso.conformance.test.ts",
        "src/tools/whisperLanguages.test.ts",
      ],
      what: "every ISO 639-2 code and one-word name of a language the engine knows leads to it",
    },
  },
  "src/tools/genModels.ts": {
    IMAGE_MODELS: {
      pinnedBy: [
        "src/tools/genModels.conformance.test.ts",
        "src/tools/genModels.offer.conformance.test.ts",
      ],
      what: "the image models, sizes, counts, qualities and references the catalog offers",
    },
    VIDEO_MODELS: {
      pinnedBy: [
        "src/tools/genModels.conformance.test.ts",
        "src/tools/genModels.offer.conformance.test.ts",
      ],
      what: "the video models, lengths, sizes and frames the catalog offers",
    },
    TTS_MODELS: {
      pinnedBy: [
        "src/tools/genModels.conformance.test.ts",
        "src/tools/genModels.offer.conformance.test.ts",
      ],
      what: "the voice models the catalog offers, each running a vendor model of its own",
    },
    MUSIC_MODELS: {
      pinnedBy: [
        "src/tools/genModels.conformance.test.ts",
        "src/tools/genModels.offer.conformance.test.ts",
      ],
      what: "the music models the catalog offers, and the one it names for sung lyrics",
    },
    TTS_VOICES: {
      pinnedBy: ["src/tools/genModels.conformance.test.ts"],
      what: "the voice count, default and examples the catalog names",
    },
    TTS_LANGUAGES: {
      pinnedBy: ["src/tools/genModels.offer.conformance.test.ts"],
      what: "the languages list_models says a voiceover speaks: real codes, each once, the catalog's examples among them",
    },
    DEFAULTS: {
      pinnedBy: ["src/tools/genModels.conformance.test.ts"],
      what: "the defaults the catalog names are the models that run",
    },
  },
};

/** A path as a key of the lists above: from the repository root (the working folder of a run), with "/". */
export const repoPath = (fileName, root = process.cwd()) =>
  relative(root, fileName).split(sep).join("/");

/** The name of the listed table whose value `path` (a Babel node path) is, or undefined: the initializer of a
 *  top-level `const` (exported or not) that DATA_TABLES names for the file being instrumented. */
export function tableAt(path, tables = DATA_TABLES) {
  const declarator = path.parentPath;
  if (path.key !== "init" || !declarator?.isVariableDeclarator()) return undefined;
  const declaration = declarator.parentPath;
  if (!declaration?.isVariableDeclaration() || declaration.node.kind !== "const") return undefined;
  const top = declaration.parentPath?.isExportNamedDeclaration()
    ? declaration.parentPath.parentPath
    : declaration.parentPath;
  if (!top?.isProgram()) return undefined;
  const fileName = path.hub?.file?.opts?.filename;
  const names = fileName ? tables[repoPath(fileName)] : undefined;
  const name = declarator.node.id?.name;
  return names && Object.hasOwn(names, name) ? name : undefined;
}

/** The ignorer, as Stryker's plugin loader reads it (what declareValuePlugin(PluginKind.Ignore, ...) returns). */
export const dataTablesIgnorer = {
  shouldIgnore(path) {
    const name = tableAt(path);
    return name
      ? `data table ${name}, pinned by its conformance tests (scripts/ci/strykerDataTables.mjs)`
      : undefined;
  },
};

export const strykerPlugins = [{ kind: "Ignore", name: "data-tables", value: dataTablesIgnorer }];
