// The preview's budget holds only while everything that takes memory goes through the doors that count it (previewBudget.ts,
// art-daddy/backlog#500). A decoder or a texture made anywhere else is memory nobody counts, and nothing in the page shows it:
// it is held by another process of the browser. The web view went to 53 GB that way.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
/** Test pages, which the app does not ship: __probe*.ts beside their own html files. */
const NOT_SHIPPED = /(^|\/)__|^test\/|\.test\.tsx?$|\.e2e\.ts$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.tsx?$/.test(name)) out.push(path.slice(SRC.length + 1).replace(/\\/g, "/"));
  }
  return out;
}

const shipped = walk(SRC).filter((name) => !NOT_SHIPPED.test(name));
const uses = (pattern: RegExp): string[] =>
  shipped.filter((name) => pattern.test(readFileSync(join(SRC, name), "utf8"))).sort();

describe("what takes memory in the preview is made where it is counted", () => {
  it("video decoders: in the file reader alone, which asks its lease first", () => {
    expect(uses(/new VideoDecoder\(/)).toEqual(["preview/videoSource.ts"]);
    // checkClip.ts decodes a tiny clip once a session for each codec that is checked (nativeDecode.ts), and closes it.
    expect(uses(/new VideoSource\(/)).toEqual([
      "preview/checkClip.ts",
      "preview/previewRuntime.ts",
      "preview/videoSource.ts",
    ]);
  });

  it("textures: through the account alone", () => {
    const calls = /(renderer\??|renderer\(\)\??)\.setTexture\(/;
    expect(uses(calls)).toEqual(["preview/previewMemory.ts"]);
    expect(uses(/new PreviewRenderer\(/)).toEqual(["preview/previewRuntime.ts"]);
  }, 30_000);
});
