import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

// The frame under the playhead has one rule, frameAtSeconds (./frames.ts): the frame the stage shows. Every place that
// names that moment (the picture, the timeline's playhead line, the readout under the stage, the offline notice, an
// edit made at the playhead) must take it from there. Each used to round the playhead's seconds by hand, three of them
// with Math.floor and the readout not at all, so a Pause between two frames could leave them naming different frames
// (art-daddy/backlog#341). This walks every source file for a playhead multiplied by an fps.
//
// Read from the syntax tree, not grepped, so a line break or extra brackets cannot hide one.

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|e2e)\.tsx?$/.test(name) && !name.startsWith("__"))
      out.push(p);
  }
  return out;
}

/** Every product of a playhead and an fps in `text`, either way round, as "name:line: expression". */
function handMade(name: string, text: string): string[] {
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
      const sides = [node.left.getText(tree), node.right.getText(tree)];
      if (sides.some((s) => /playhead/i.test(s)) && sides.some((s) => /fps/i.test(s))) {
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        found.push(`${name}:${line + 1}: ${node.getText(tree)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

describe("the frame under the playhead", () => {
  it("is taken from frameAtSeconds everywhere, never rounded from the playhead by hand", () => {
    const found = sources(SRC).flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return /playhead/i.test(text) ? handMade(relative(ROOT, file), text) : [];
    });
    expect(found, "take the frame from frameAtSeconds (src/timeline/frames.ts)").toEqual([]);
  });

  it("would see a hand-made one however it is written, and not the right way", () => {
    expect(handMade("a.ts", "const f = Math.floor(state.playhead * fps);")).toHaveLength(1);
    expect(
      handMade("b.ts", "const f = Math.round(\n  canvasFps(t) *\n  (s.playheadSeconds)\n);"),
    ).toHaveLength(1);
    expect(
      handMade("c.ts", "const f = frameAtSeconds(playhead, fps);\nconst s = playheadFrame / fps;"),
    ).toEqual([]);
  });
});
