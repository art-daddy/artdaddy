// UJ-087: the canvas rule (timeline/canvasAuto.ts `prepareCanvas`) is enforced at the doors that put media on an empty timeline, so a door that forgets it is the bug: the person
// drops pictures and is never asked, or the agent places them and is never told. The doors are two tools and two editor commands; this walks the source and fails when one of them
// stops calling it, or when the person's doors stop handing it the question (`confirmCanvasChange`). The behaviour of the rule itself is tested in canvasAuto.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), "utf8");

/** The text of one declaration: from its marker to the start of the next marker (or the end of the file). A marker that has moved fails here, instead of
 *  letting the slice run to the end of the file where another door's call would satisfy the check. */
function section(text: string, from: string, to?: string): string {
  const start = text.indexOf(from);
  expect(start, `${from} not found: the walk needs updating`).toBeGreaterThanOrEqual(0);
  const end = to ? text.indexOf(to, start + from.length) : -1;
  if (to)
    expect(end, `${to} not found after ${from}: the walk needs updating`).toBeGreaterThan(start);
  return text.slice(start, end > start ? end : undefined);
}

const walk = (dir: string): string[] =>
  readdirSync(path.resolve(process.cwd(), dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`],
  );

describe("every door that puts media on an empty timeline settles the canvas first (UJ-087)", () => {
  const placement = read("src/timeline/placement.ts");
  const commands = read("src/store/editorCommands.ts");

  // The two tools, the person's two commands and the code that defines or registers them are the only places that place clips. A new one has to be added here WITH its canvas rule.
  // Test support (src/test) is not a door: a kit that puts a clip on a fake disk for a suite is never reached from the app.
  it("no other source file places clips: a new door must be listed here and call prepareCanvas", () => {
    const files = walk("src")
      .filter((f) => /\.tsx?$/.test(f) && !/\.(test|e2e)\.tsx?$/.test(f))
      .filter((f) => !f.startsWith("src/test/"))
      .filter((f) =>
        /\b(addClipsTool|insertClipsTool|placeEntries|wouldLand|resolveAddSpecs|placeClips|insertClips)\(/.test(
          read(f),
        ),
      );
    expect(files.sort()).toEqual([
      "src/store/editorCommands.ts",
      "src/timeline/operations.ts",
      "src/timeline/ops.ts",
      "src/timeline/placement.ts",
    ]);
  });
  it.each([
    [
      "the agent's add_clips",
      section(
        placement,
        "export async function addClipsTool(",
        "export async function resolveAddSpecs",
      ),
    ],
    [
      "the agent's insert_clips",
      section(
        placement,
        "export async function insertClipsTool(",
        "export function addTextClipsTool",
      ),
    ],
  ])("%s calls prepareCanvas before it resolves or places anything", (_name, body) => {
    const at = body.indexOf("prepareCanvas(");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(
      body.search(/placeEntries|resolveAddSpecs|resolveInsertEntry|ctxApplyOp/),
    );
  });

  it.each([
    [
      "the person's library drag (addClip)",
      section(commands, "addClip: async (", "addClips: async ("),
    ],
    [
      "the person's drop or multi-import (addClips)",
      section(commands, "addClips: async (", "processImport: async ("),
    ],
  ])("%s settles the canvas before it counts or places anything", (_name, body) => {
    expect(body.indexOf("settleCanvas(")).toBeGreaterThanOrEqual(0);
    expect(body.indexOf("settleCanvas(")).toBeLessThan(
      body.search(/canvasFps|addClipsTool|placeEntries|resolveAddSpecs/),
    );
  });

  it("...and asks the person: prepareCanvas gets confirmCanvasChange, the setting that may answer in its place, and whether the clips would land", () => {
    const settle = section(commands, "const settleCanvas = async (", "const refusedDelete = (");
    expect(settle).toMatch(
      /prepareCanvas\([^;]*confirmCanvasChange\([^;]*useCanvasSetting\b[^;]*wouldLand\(/,
    );
  });
});
