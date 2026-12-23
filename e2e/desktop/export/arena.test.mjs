// The export scratch a QA lane judges, without an app (art-daddy/backlog#860): only what the export under test made. A folder already in
// the app's export scratch when the export began (an earlier run's, a killed app's) is never its own and is never moved or removed; every
// folder the export made must be gone at its end. The rule is arena.mjs; scenarios/18-segments.mjs (p3) and 17-8k-memory.mjs (qa186)
// judge by it. 0.32.0's QA: a folder another run left on 8 Dec failed p3's "its scratch folder is gone" though the export's own were gone.
//
//   node --test e2e/desktop/export/arena.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { IDENTIFIER } from "./app.mjs";
import { arenaDir, arenaLook, arenaWatch, idOf, isRender, ownSince } from "./arena.mjs";
import { scratchWatcher } from "./scenarios/17-8k-memory.mjs";
import { nothingLeft, scratchRecord } from "./scenarios/18-segments.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const MiB = 2 ** 20;
/** The folder of the card: left on 8 Dec, still in the arena ten days later. */
const OLD = "render-ac208fe8-534f-406e-a06f-9e8379e10012-ef28ceea56f5120f";
const MINE = "render-5b0e6a51-77c2-4d0e-9a31-2f4c1d9e8b70-0123456789abcdef";
const GONE = "segmented: its scratch folder is gone";
const windowsOnly = { skip: process.platform !== "win32" && "the lanes run on Windows, where a folder or file made again has a new identity" };

/** A folder of the test's own under the worktree's reports (ignored by git), removed when the test ends. */
function scratch(t) {
  mkdirSync(path.join(ROOT, "reports", "qa"), { recursive: true });
  const dir = mkdtempSync(path.join(ROOT, "reports", "qa", "arena-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** The app's data under `home` for the test (LOCALAPPDATA), as the lane's app has it; its export arena, made. */
function appData(t, home) {
  const was = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = home;
  t.after(() => {
    if (was === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = was;
  });
  const arena = path.join(home, IDENTIFIER, "work", "exports");
  mkdirSync(arena, { recursive: true });
  assert.equal(arenaDir(), arena);
  return arena;
}

/** A folder as an earlier render left it (the card's: a graph and a list of parts), and its identity. */
function leftBehind(arena, name) {
  mkdirSync(path.join(arena, name, "native-stream-O4R8ol"), { recursive: true });
  writeFileSync(path.join(arena, name, "part0_graph.ffgraph"), "[0:v]null[v]\n");
  writeFileSync(path.join(arena, name, "native-stream-O4R8ol", "segments.ffconcat"), "ffconcat version 1.0\n");
  return idOf(statSync(path.join(arena, name), { bigint: true }));
}

/** A file of `bytes` (its length set, nothing written). */
function sized(file, bytes) {
  writeFileSync(file, "");
  truncateSync(file, bytes);
}

/** The export's record as the lane keeps it in p3.json (a JSON round trip), its scratch part from its watch, the rest of an export that
 *  left nothing else. */
function recordOf(watch) {
  return JSON.parse(JSON.stringify({ file: path.join(ROOT, "p3 segmented.mp4"), encodersGoneMs: 300, ...scratchRecord(watch), partials: [], journal: [] }));
}

/** The lane's end-of-export checks on `run` (18-segments' nothingLeft), by name. */
function verdicts(run) {
  const checks = new Map();
  nothingLeft({ check: (name, ok, detail) => checks.set(name, { ok: !!ok, detail: String(detail ?? "") }) }, "segmented", run);
  return checks;
}

test("the card's repro: a folder an older run left is not the export's; with its own gone the check passes, and the old one is left be", (t) => {
  const arena = appData(t, scratch(t));
  const oldId = leftBehind(arena, OLD);
  mkdirSync(path.join(arena, "keep-me"));
  // As the lane watches an export: a look as its dialog opens, looks while it runs, one when it has ended.
  const watch = arenaWatch(arenaDir(), isRender);
  mkdirSync(path.join(arena, MINE));
  watch.look();
  rmSync(path.join(arena, MINE), { recursive: true });
  const run = recordOf(watch);
  assert.deepEqual(run.scratches, [{ dir: path.join(arena, MINE), gone: true }]);
  const gone = verdicts(run).get(GONE);
  assert.equal(gone.ok, true, gone.detail);
  assert.match(gone.detail, /1 folder\(s\) of its own seen while it ran, none left \(1 there before, not its own\)/);
  assert.equal(new Map(arenaLook(arena)).get(OLD), oldId, "the older run's folder is where it was, the same one");
  assert.ok(existsSync(path.join(arena, OLD, "native-stream-O4R8ol", "segments.ffconcat")));
});

test("a folder the export made and left fails the check, named, and the older run's folder is not named", (t) => {
  const arena = appData(t, scratch(t));
  leftBehind(arena, OLD);
  const watch = arenaWatch(arenaDir(), isRender);
  mkdirSync(path.join(arena, MINE));
  watch.look();
  const run = recordOf(watch);
  assert.deepEqual(run.scratches, [{ dir: path.join(arena, MINE), gone: false }]);
  const gone = verdicts(run).get(GONE);
  assert.equal(gone.ok, false);
  assert.equal(gone.detail, path.join(arena, MINE));
});

test("a folder the export made after its last look is caught when the check looks", (t) => {
  const arena = appData(t, scratch(t));
  leftBehind(arena, OLD);
  const watch = arenaWatch(arenaDir(), isRender);
  mkdirSync(path.join(arena, MINE));
  watch.look();
  rmSync(path.join(arena, MINE), { recursive: true });
  const run = recordOf(watch);
  const late = "render-9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f-fedcba9876543210";
  mkdirSync(path.join(arena, late));
  const gone = verdicts(run).get(GONE);
  assert.equal(gone.ok, false);
  assert.equal(gone.detail, path.join(arena, late));
});

test("an export that made no folder of its own does not pass on the older run's folder", (t) => {
  const arena = appData(t, scratch(t));
  leftBehind(arena, OLD);
  const watch = arenaWatch(arenaDir(), isRender);
  watch.look();
  const run = recordOf(watch);
  assert.deepEqual(run.scratches, []);
  assert.equal(verdicts(run).get(GONE).ok, false);
});

test("a folder removed and made again under an old name after the look is the export's: by its identity, not its name", windowsOnly, (t) => {
  const arena = appData(t, scratch(t));
  const oldId = leftBehind(arena, OLD);
  const watch = arenaWatch(arenaDir(), isRender);
  rmSync(path.join(arena, OLD), { recursive: true });
  mkdirSync(path.join(arena, OLD));
  watch.look();
  assert.notEqual(new Map(arenaLook(arena)).get(OLD), oldId);
  const run = recordOf(watch);
  assert.deepEqual(run.scratches, [{ dir: path.join(arena, OLD), gone: false }]);
  const gone = verdicts(run).get(GONE);
  assert.equal(gone.ok, false);
  assert.equal(gone.detail, path.join(arena, OLD));
});

test("the 8K lane's watch of the scratch counts only the files its export made", (t) => {
  const home = scratch(t);
  const root = path.join(home, "work");
  const old = path.join(root, "exports", OLD);
  mkdirSync(old, { recursive: true });
  sized(path.join(old, "frames.nut"), 40 * MiB);
  writeFileSync(path.join(old, "part0_graph.ffgraph"), "[0:v]null[v]\n");
  const copyTo = path.join(home, "scratch-copy");
  const watch = scratchWatcher(copyTo, root);
  const mine = path.join(root, "exports", MINE);
  mkdirSync(mine);
  sized(path.join(mine, "frames.nut"), 40 * MiB);
  writeFileSync(path.join(mine, "part0_graph.ffgraph"), "[0:v]scale=8192:4096[v]\n");
  const seen = watch.stop();
  const own = (name) => path.join("exports", MINE, name);
  assert.deepEqual(seen.big, [{ rel: own("frames.nut"), MiB: 40 }]);
  assert.equal(seen.maxFiles, 2);
  assert.equal(seen.maxTotalMiB, 40);
  assert.deepEqual(seen.alreadyThere, { files: 2, MiB: 40 });
  assert.deepEqual(seen.copied, [own("part0_graph.ffgraph")]);
  assert.ok(!existsSync(path.join(copyTo, "exports", OLD)), "nothing of the older run's folder is copied");
  assert.ok(existsSync(path.join(old, "frames.nut")) && existsSync(path.join(old, "part0_graph.ffgraph")), "the older run's files are where they were");
});

test("the 8K lane's watch counts a file removed and made again under an old name after its first look", windowsOnly, (t) => {
  const root = path.join(scratch(t), "work");
  const old = path.join(root, "exports", OLD);
  mkdirSync(old, { recursive: true });
  sized(path.join(old, "frames.nut"), 40 * MiB);
  const watch = scratchWatcher(null, root);
  rmSync(path.join(old, "frames.nut"));
  sized(path.join(old, "frames.nut"), 40 * MiB);
  assert.deepEqual(watch.stop().big, [{ rel: path.join("exports", OLD, "frames.nut"), MiB: 40 }]);
});

const name = fc.stringMatching(/^render-[0-9a-f]{1,12}$/);
const id = fc
  .record({ dev: fc.bigInt({ min: 1n, max: 2n ** 32n }), ino: fc.bigInt({ min: 1n, max: 2n ** 64n - 1n }), birthtimeNs: fc.bigInt({ min: 0n, max: 2n ** 63n }) })
  .map(idOf);
const byName = { selector: (e) => e.name };

test("an entry that was there before and is the same one is never the export's; every name that was not there is", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.record({ name, id, was: fc.boolean(), stays: fc.boolean() }), byName), (entries) => {
      const before = entries.filter((e) => e.was).map((e) => [e.name, e.id]);
      const now = entries.filter((e) => !e.was || e.stays).map((e) => [e.name, e.id]);
      const made = entries.filter((e) => !e.was).map((e) => [e.name, e.id]);
      assert.deepEqual(ownSince(before, now), made);
      assert.deepEqual(ownSince(JSON.parse(JSON.stringify(before)), now), made, "a look kept in a run's record judges the same");
      assert.deepEqual(ownSince(new Map(before), now), made);
    }),
  );
});

test("an entry made again under a name that was there, with another identity, is the export's", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.record({ name, id, again: id, remade: fc.boolean() }), byName), (entries) => {
      fc.pre(entries.every((e) => e.id !== e.again));
      const before = entries.map((e) => [e.name, e.id]);
      const now = entries.map((e) => [e.name, e.remade ? e.again : e.id]);
      assert.deepEqual(
        ownSince(before, now).map(([n]) => n),
        entries.filter((e) => e.remade).map((e) => e.name),
      );
    }),
  );
});

test("an entry under a name that was there whose identity could not be read, then or now, is taken as the one that was there", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.record({ name, id, again: id, unread: fc.constantFrom("before", "now", "both") }), byName), (entries) => {
      const before = entries.map((e) => [e.name, e.unread === "now" ? e.id : null]);
      const now = entries.map((e) => [e.name, e.unread === "before" ? e.again : null]);
      assert.deepEqual(ownSince(before, now), []);
    }),
  );
});
