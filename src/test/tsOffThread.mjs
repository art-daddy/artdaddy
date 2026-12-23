// Runs one function of a TypeScript module on a thread of its own and posts back what it returns (busyPc.ts, offThread).
// For a test whose work is one block that cannot wait in between, such as building a program of the whole app: on the
// test's own thread a block of over a minute fails the whole vitest run (busyPc.ts says why); here that thread stays
// free while this one works.
//
// The module is compiled as it is and run as CommonJS, so it may import node's modules and packages, never another .ts.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { runInThisContext } from "node:vm";
import { parentPort, workerData } from "node:worker_threads";

import ts from "typescript";

/** @type {{ file: string; fn: string; args: unknown[] }} */
const { file, fn, args } = workerData;
const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
  fileName: file,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
});
const loaded = { exports: {} };
runInThisContext(`(function (exports, require, module, __filename, __dirname) {${outputText}\n})`, {
  filename: file,
})(loaded.exports, createRequire(file), loaded, file, dirname(file));
if (typeof loaded.exports[fn] !== "function") throw new Error(`${file} exports no function ${fn}`);
parentPort.postMessage(await loaded.exports[fn](...args));
