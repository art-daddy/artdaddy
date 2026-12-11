// Runs every generate.mjs function once into the folder given as argv[2] and prints the facts they return
// as JSON, for verify_documents.py to check against the files with its own readers.
//   node e2e/ui/context-window/fixtures/make/check_generators.mjs <out-dir>
import path from "node:path";
import process from "node:process";

import {
  FIXTURES,
  bigCsv,
  bigLog,
  hugeText,
  manifest,
  manyFiles,
  minifiedJson,
  pdfOver20MB,
  textLines,
  unicodePath,
} from "../generate.mjs";

const out = process.argv[2];
if (!out) throw new Error("usage: node check_generators.mjs <out-dir>");

const facts = {
  FIXTURES,
  manifestFiles: manifest().files.length,
  textLines: textLines(out),
  textLinesCustom: textLines(out, "short.txt", 12, {
    needles: [{ text: "NEEDLE-CUSTOM-7", line: 7 }],
  }),
  bigLog: bigLog(out),
  minifiedJson: minifiedJson(out),
  bigCsv: bigCsv(out),
  hugeText: hugeText(out),
  pdfOver20MB: pdfOver20MB(out),
  manyFiles: manyFiles(out),
  unicodePath: unicodePath(path.join(out, "unicode"), path.join(FIXTURES, "interview.srt")),
};
process.stdout.write(JSON.stringify(facts, null, 2) + "\n");
