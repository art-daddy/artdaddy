// The typed half of src/media/playRejection.conformance.test.ts, on a thread of its own. Building the program and checking
// every play() call is one block of work that cannot wait in between: 4 s alone, 101 s on a busy PC (the 0.32.0 release
// lane). On the test's own thread a block of over a minute fails the whole vitest run (busyPc.ts says why); here that
// thread stays free while this one works.
import { relative } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import ts from "typescript";

/** True when the promise this call returns is handled: `.catch(...)`, a two-arg `.then`, or an
 *  `await` inside a `try`. */
function handled(call) {
  let node = call;
  for (;;) {
    const parent = node.parent;
    if (!parent) return false;
    if (ts.isParenthesizedExpression(parent)) {
      node = parent;
      continue;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      const name = parent.name.text;
      const outer = parent.parent;
      if (name === "catch" && outer && ts.isCallExpression(outer)) return true;
      if (name === "then" && outer && ts.isCallExpression(outer) && outer.arguments.length >= 2)
        return true;
      return false;
    }
    if (ts.isAwaitExpression(parent)) {
      for (let a = parent; a; a = a.parent) if (ts.isTryStatement(a)) return true;
      return false;
    }
    return false;
  }
}

/** @type {{ root: string; candidates: string[] }} */
const { root, candidates } = workerData;
const program = ts.createProgram(candidates, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.ReactJSX,
  lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
  strict: true,
  skipLibCheck: true,
  noEmit: true,
});
const checker = program.getTypeChecker();

const mediaCalls = [];
const unhandled = [];
for (const file of candidates) {
  const sf = program.getSourceFile(file);
  if (!sf) continue;
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "play"
    ) {
      const recv = checker.getNonNullableType(
        checker.getTypeAtLocation(node.expression.expression),
      );
      const names = (recv.isUnion() ? recv.types : [recv]).map((t) => checker.typeToString(t));
      if (names.some((n) => /^HTML(Media|Video|Audio)Element$/.test(n))) {
        const where = `${relative(root, file)}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        mediaCalls.push(where);
        if (!handled(node)) unhandled.push(where);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

parentPort.postMessage({ mediaCalls, unhandled });
