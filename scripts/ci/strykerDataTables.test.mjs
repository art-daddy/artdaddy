import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { Instrumenter } from "@stryker-mutator/instrumenter";
import { PluginKind } from "@stryker-mutator/api/plugin";
import { describe, expect, it } from "vitest";

import base from "../../stryker.config.mjs";
import ci, { candidateFiles, selectedBy } from "../../stryker.ci.mjs";
import {
  DATA_FILES,
  DATA_TABLES,
  dataTablesIgnorer,
  strykerPlugins,
} from "./strykerDataTables.mjs";

const ts = createRequire(import.meta.url)("typescript");

const quiet = Object.fromEntries(
  ["trace", "debug", "info", "warn", "error", "fatal"].flatMap((level) => [
    [level, () => {}],
    [`is${level[0].toUpperCase()}${level.slice(1)}Enabled`, () => false],
  ]),
);
/** The mutants Stryker's own instrumenter makes of a file, with or without the ignorer. */
async function mutantsOf(file, ignorers) {
  const { mutants } = await new Instrumenter(quiet).instrument(
    [{ name: file, content: readFileSync(file, "utf8"), mutate: true }],
    { plugins: null, excludedMutations: [], ignorers },
  );
  return mutants;
}

const parse = (file) =>
  ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
/** A value without the TypeScript around it: `x as const`, `x satisfies T`, `(x)`. */
function unwrap(node) {
  while (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
    node = node.expression;
  return node;
}
/** The initializer of each top-level `const` of a file, by name. */
function topLevelConsts(source) {
  const found = new Map();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (!(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const d of statement.declarationList.declarations)
      if (ts.isIdentifier(d.name) && d.initializer) found.set(d.name.text, d.initializer);
  }
  return found;
}
/** Whether a node runs anything: a function, a call, a `new`, a getter or a setter anywhere inside it. */
function runsCode(node) {
  let found = false;
  const visit = (n) => {
    if (
      ts.isFunctionLike(n) ||
      ts.isCallExpression(n) ||
      ts.isNewExpression(n) ||
      ts.isTaggedTemplateExpression(n) ||
      ts.isClassLike(n)
    )
      found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}
const position = (source, pos) => {
  const { line, character } = source.getLineAndCharacterOfPosition(pos);
  return [line, character];
};
const within = ([line, column], [fromLine, fromColumn], [toLine, toColumn]) =>
  (line > fromLine || (line === fromLine && column >= fromColumn)) &&
  (line < toLine || (line === toLine && column <= toColumn));

describe("the data the mutation run leaves out (scripts/ci/strykerDataTables.mjs)", () => {
  it("is loaded by both runs: the ignorer is a plugin the config names, and the weekly run keeps it", () => {
    expect(strykerPlugins).toEqual([
      { kind: PluginKind.Ignore, name: "data-tables", value: dataTablesIgnorer },
    ]);
    expect(base.plugins).toEqual(["@stryker-mutator/*", "./scripts/ci/strykerDataTables.mjs"]);
    expect(base.ignorers).toEqual(["data-tables"]);
    expect([ci.plugins, ci.ignorers]).toEqual([base.plugins, base.ignorers]);
  });

  it("leaves out of the scope exactly the files of data, and each holds no code", () => {
    const left = base.mutate
      .filter((glob) => glob.startsWith("!") && !/[*?]/.test(glob))
      .map((glob) => glob.slice(1));
    const scope = selectedBy(base.mutate, candidateFiles(base.mutate));
    for (const file of left) {
      const isData = !runsCode(parse(file));
      expect(isData, `${file}: left out of the scope, and data only if it is listed`).toBe(
        Object.hasOwn(DATA_FILES, file),
      );
    }
    for (const file of Object.keys(DATA_FILES)) {
      expect(left, `${file} is listed as data but still mutated`).toContain(file);
      expect(scope).not.toContain(file);
      expect(runsCode(parse(file)), `${file} runs code: it is not data`).toBe(false);
    }
  });

  it("names tables that are top-level constants of data, with nothing in them that runs", () => {
    for (const [file, tables] of Object.entries(DATA_TABLES)) {
      const consts = topLevelConsts(parse(file));
      for (const name of Object.keys(tables)) {
        expect(consts.has(name), `${file} declares no top-level const ${name}`).toBe(true);
        const value = unwrap(consts.get(name));
        expect(
          ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value),
          `${file} ${name} is not a table`,
        ).toBe(true);
        expect(runsCode(value), `${file} ${name} runs code: mutate it`).toBe(false);
      }
    }
  });

  it("names for each file and table the tests that pin it, and each reads that file", () => {
    const entries = [
      ...Object.entries(DATA_FILES).map(([file, { pinnedBy, what }]) => [file, pinnedBy, what]),
      ...Object.entries(DATA_TABLES).flatMap(([file, tables]) =>
        Object.values(tables).map(({ pinnedBy, what }) => [file, pinnedBy, what]),
      ),
    ];
    expect(entries.length).toBeGreaterThan(5);
    for (const [file, pinnedBy, what] of entries) {
      expect(pinnedBy.length, file).toBeGreaterThan(0);
      expect(what.length, file).toBeGreaterThan(20);
      const module = `./${file.split("/").at(-1).replace(/\.ts$/, "")}"`;
      for (const test of pinnedBy) {
        expect(existsSync(test), `${test} no longer exists`).toBe(true);
        expect(readFileSync(test, "utf8"), `${test} does not read ${file}`).toContain(module);
      }
    }
  });

  it("ignores every mutant inside a listed table and no other, by Stryker's own instrumenter", async () => {
    for (const [file, tables] of Object.entries(DATA_TABLES)) {
      const source = parse(file);
      const consts = topLevelConsts(source);
      const spans = Object.keys(tables).map((name) => {
        const value = consts.get(name);
        return [position(source, value.getStart(source)), position(source, value.getEnd())];
      });
      const inTable = (m) =>
        spans.some(
          ([from, to]) =>
            within([m.location.start.line, m.location.start.column], from, to) &&
            within([m.location.end.line, m.location.end.column], from, to),
        );
      const key = (m) =>
        `${m.mutatorName} ${m.location.start.line}:${m.location.start.column} ${m.replacement}`;
      const plain = await mutantsOf(file, []);
      const ignoring = await mutantsOf(file, [dataTablesIgnorer]);
      expect(ignoring.map(key), `${file}: the same mutants, only marked`).toEqual(plain.map(key));
      expect(plain.some((m) => m.status === "Ignored")).toBe(false);
      const ignored = ignoring.filter((m) => m.status === "Ignored");
      expect(ignored.length, `${file}: nothing ignored`).toBeGreaterThan(0);
      expect(ignored.map(key)).toEqual(plain.filter(inTable).map(key));
      expect(
        ignoring.filter((m) => !inTable(m)).length,
        `${file}: its logic is still mutated`,
      ).toBeGreaterThan(10);
    }
  }, 120_000);

  it("ignores nothing of a file it does not list, though the file has a table of the same name", async () => {
    const file = "src/tools/genModels.ts";
    const other = { "src/tools/elsewhere.ts": DATA_TABLES[file] };
    const { tableAt } = await import("./strykerDataTables.mjs");
    const seen = [];
    const ignorer = { shouldIgnore: (path) => (tableAt(path, other) ? "x" : undefined) };
    for (const m of await mutantsOf(file, [ignorer])) if (m.status === "Ignored") seen.push(m);
    expect(seen).toEqual([]);
  });
});
