/**
 * The measuring kit run as the command it is, with the programs it starts faked (segmentKit.fakes.cjs): where a run
 * writes, and what it leaves alone. Each run stops at the first test film, when it has its folder and before anything is
 * encoded.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const FILMS = path.join(ROOT, "reports", "qa", "segment-kit", "media");
const STOP = "fixture stop at the first test film";

describe.runIf(process.platform === "win32")("where the measuring kit writes", () => {
  let scratch = "";
  let filmFolders: string[] = [];

  /** One run with `--out`: its exit code and what it printed. */
  function run(out: string): Promise<{ code: unknown; said: string }> {
    const args = [
      ...["--require", path.join(import.meta.dirname, "segmentKit.fakes.cjs")],
      ...[path.join(ROOT, "node_modules", "vite-node", "vite-node.mjs"), path.join("scripts", "qa", "segmentKit.ts")],
      ...["--trial", "--maker", "nvidia", "--edit", "hd", "--ffmpeg", path.join(scratch, "fake-ffmpeg.exe"), "--out", out],
    ];
    return new Promise((resolve) => {
      execFile(process.execPath, args, { cwd: ROOT, timeout: 150_000 }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, said: stdout + stderr }),
      );
    });
  }

  beforeAll(() => {
    fs.mkdirSync(path.join(ROOT, "reports"), { recursive: true });
    scratch = fs.mkdtempSync(path.join(ROOT, "reports", "kit-test-"));
    for (const tool of ["fake-ffmpeg.exe", "fake-ffprobe.exe"]) fs.writeFileSync(path.join(scratch, tool), "never run");
    filmFolders = fs.existsSync(FILMS) ? fs.readdirSync(FILMS) : [];
  });

  afterAll(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
    // Film folders these runs made go only while they are empty.
    for (const name of fs.existsSync(FILMS) ? fs.readdirSync(FILMS) : [])
      if (!filmFolders.includes(name) && fs.readdirSync(path.join(FILMS, name)).length === 0) fs.rmdirSync(path.join(FILMS, name));
  });

  it("leaves what is in the --out folder and in the films' folder as it was when a run stops before encoding", async () => {
    const out = path.join(scratch, "used");
    // Names the kit writes, or removes as scratch, and a file among the films made for an earlier recipe.
    const there = ["work/source.mp4", "report.txt", "result.json", "log.txt", "commands.txt"].map((name) => path.join(out, name));
    const film = path.join(FILMS, "hd", `kept-${randomUUID()}.txt`);
    there.push(film);
    for (const file of there) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "there before the run");
    }
    try {
      const { code, said } = await run(out);
      const changed = there.flatMap((file) => {
        if (!fs.existsSync(file)) return [`deleted ${path.relative(ROOT, file)}`];
        return fs.readFileSync(file, "utf8") === "there before the run" ? [] : [`changed ${path.relative(ROOT, file)}`];
      });
      expect(changed).toEqual([]);
      expect(said).toContain(STOP);
      expect(code).toBe(2);
    } finally {
      fs.rmSync(film, { force: true });
    }
  }, 180_000);

  it("keeps the first run's results when a second run is given the same --out folder", async () => {
    const out = path.join(scratch, "twice");
    const first = await run(out);
    const made = fs.readdirSync(out);
    // One folder of its own, not loose files in the folder it was given.
    expect(made).toHaveLength(1);
    const [one] = made;
    const results = (folder: string): string => fs.readFileSync(path.join(out, folder, "result.json"), "utf8");
    const kept = results(one);
    const second = await run(out);
    const folders = fs.readdirSync(out);
    expect(folders).toHaveLength(2);
    expect(results(one)).toBe(kept);
    for (const folder of folders) expect(results(folder)).toContain(STOP);
    expect(first.said).toContain(`The results: ${path.join(out, one)}`);
    expect(second.said).toContain(`The results: ${path.join(out, folders.find((folder) => folder !== one)!)}`);
  }, 360_000);
});
