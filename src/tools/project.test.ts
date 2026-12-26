import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ClientToolContext } from "./context";
import {
  deleteProjectTool,
  duplicateProjectTool,
  getProjectStateTool,
  listProjectsTool,
  manageProjectTool,
  newProjectTool,
  openProjectTool,
  ProjectRegistry,
  registerProjectTools,
  renameProjectTool,
  setProjectSettingsTool,
} from "./project";
import { ClientToolRegistry } from "./registry";
import { toolDefinitions } from "../contract";
import { emptyStudioState, registerStudioStubs } from "../eval/studio";
import {
  type DirEntry,
  type FsLike,
  isProjectDirDead,
  markProjectDirDead,
  ProjectStoreAccess,
  reviveProjectDir,
} from "./store";
import { registerTestDocument, resetTestDocuments, flushTestDocuments } from "../test/timelineKit";
import { BRAND } from "../brand";
import { ProjectClosingError } from "../project/MutationGate";
import { foreignProjectLock } from "./projectLock";
import { resetImportBatches, withImportBatch } from "../store/importJobs";
import type { PendingApproval } from "../api/types";
import { approvalNote, withPrice } from "../store/approvalNote";
import { loadSession, persistSession, SESSION_REL } from "../store/transcriptFile";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}
function parent(p: string): string {
  const n = norm(p);
  const i = n.lastIndexOf("/");
  return i > 0 ? n.slice(0, i) : n;
}
function base(p: string): string {
  const n = norm(p);
  const i = n.lastIndexOf("/");
  return i >= 0 ? n.slice(i + 1) : n;
}

/** In-memory fs with real directory semantics (readDir/remove/copyFile). */
class MemFs implements FsLike {
  files = new Map<string, string>();
  dirs = new Set<string>();
  private regAncestors(p: string): void {
    let cur = parent(norm(p));
    while (cur && !this.dirs.has(cur)) {
      this.dirs.add(cur);
      const up = parent(cur);
      if (up === cur) break;
      cur = up;
    }
  }
  async exists(p: string): Promise<boolean> {
    const n = norm(p);
    return this.files.has(n) || this.dirs.has(n);
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(norm(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    const n = norm(p);
    this.files.set(n, c);
    this.regAncestors(n);
  }
  async mkdir(p: string): Promise<void> {
    let cur = norm(p);
    while (cur && !this.dirs.has(cur)) {
      this.dirs.add(cur);
      const up = parent(cur);
      if (up === cur) break;
      cur = up;
    }
  }
  async readDir(p: string): Promise<DirEntry[]> {
    const b = norm(p);
    const out = new Map<string, boolean>();
    for (const f of this.files.keys()) if (parent(f) === b) out.set(base(f), false);
    for (const d of this.dirs) if (parent(d) === b) out.set(base(d), true);
    return [...out.entries()].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
  async remove(p: string): Promise<void> {
    const b = norm(p);
    const pre = `${b}/`;
    for (const f of [...this.files.keys()]) if (f === b || f.startsWith(pre)) this.files.delete(f);
    for (const d of [...this.dirs]) if (d === b || d.startsWith(pre)) this.dirs.delete(d);
  }
  async copyFile(src: string, dst: string): Promise<void> {
    const v = this.files.get(norm(src));
    if (v === undefined) throw new Error(`ENOENT ${src}`);
    const n = norm(dst);
    this.files.set(n, v);
    this.regAncestors(n);
  }
}

const DATA = "C:/appdata/ArtDaddy";
const PROJECTS = `${DATA}/projects`;
const ACTIVE = `${PROJECTS}/proj_active`;
const REGISTRY = `${DATA}/projects.json`;

async function mkCtx(): Promise<{ ctx: ClientToolContext; fs: MemFs }> {
  const fs = new MemFs();
  await fs.mkdir(`${ACTIVE}/history`);
  await fs.writeTextFile(
    `${ACTIVE}/internals/project.json`,
    JSON.stringify({
      id: "proj_active",
      name: "Active",
      settings: { canvas: { width: 1080, height: 1920, fps: 30 }, model_id: "gpt-x" },
    }),
  );
  await fs.writeTextFile(
    `${ACTIVE}/internals/timeline.json`,
    JSON.stringify({ units: "frames", canvas: { width: 1080, height: 1920, fps: 30 }, tracks: [] }),
  );
  await fs.writeTextFile(
    REGISTRY,
    JSON.stringify({
      version: 1,
      activeProjectId: "proj_active",
      projects: [
        { id: "proj_active", name: "Active", path: ACTIVE, lastOpenedAt: "2026-01-01T00:00:00Z" },
      ],
    }),
  );
  const store = new ProjectStoreAccess(ACTIVE, fs);
  return { ctx: { store, runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) } }, fs };
}

async function readRegistry(fs: MemFs): Promise<Any> {
  return JSON.parse(await fs.readTextFile(REGISTRY));
}

// Tombstones live in a MODULE-level set keyed by dir, and every test here shares ACTIVE — so any
// test that deletes the project leaves it dead for whatever runs next. It only looked stable
// because the deleting suites happened to run last; `--sequence.shuffle` fails it outright.
afterEach(() => reviveProjectDir(ACTIVE));

describe("ProjectRegistry.fromProjectDir", () => {
  it("derives projects_root + registry path from an active project dir", () => {
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, new MemFs());
    expect(reg.projectsDir).toBe(PROJECTS);
    expect(reg.registryPath).toBe(REGISTRY);
    expect(reg.projectDir("x")).toBe(`${PROJECTS}/x`);
  });
});

describe("ProjectRegistry.projectDir containment (F4)", () => {
  it("rejects an unsafe id instead of building a traversing path", () => {
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, new MemFs());
    expect(reg.projectDir("good_ab12cd")).toBe(`${PROJECTS}/good_ab12cd`); // safe passes through
    for (const bad of ["..", "../evil", "../../etc/passwd", "a/b", "a\\b", ""]) {
      expect(() => reg.projectDir(bad)).toThrow(/unsafe project id/);
    }
  });
});

describe("ProjectRegistry.repairLegacyRootPaths", () => {
  // The rename moved <appData>/Akaru to <appData>/ArtDaddy but left absolute paths in
  // projects.json pointing at the old root. entryDir prefers a recorded path and listLive
  // hides an entry whose directory is missing, so projects vanished from the picker while
  // their files sat safely under the new root. 206 of 210 entries on the dev machine.
  const NEW_ROOT = "C:/appdata/ArtDaddy/projects";
  // Deliberately the OLD name: this test exists to remember it. A blanket rename that
  // "fixes" this constant makes both roots identical and the test stops asserting anything.
  const OLD = "C:/appdata/Akaru/projects";

  async function withEntries(entries: Any[], existing: string[]): Promise<{ reg: Any; fs: MemFs }> {
    const fs = new MemFs();
    for (const dir of existing) await fs.mkdir(dir);
    await fs.writeTextFile(
      "C:/appdata/ArtDaddy/projects.json",
      JSON.stringify({ version: 1, activeProjectId: null, projects: entries }),
    );
    return { reg: ProjectRegistry.fromProjectDir(`${NEW_ROOT}/anything`, fs), fs };
  }

  it("brings back a project whose recorded path still names the old root", async () => {
    const { reg } = await withEntries(
      [{ id: "p1", name: "P1", path: `${OLD}/p1`, lastOpenedAt: "2026-01-01T00:00:00Z" }],
      [`${NEW_ROOT}/p1`],
    );
    expect(await reg.listLive()).toHaveLength(0); // the symptom, before the repair
    const res = await reg.repairLegacyRootPaths();
    expect(res.repaired).toEqual([{ id: "p1", to: `${NEW_ROOT}/p1` }]);
    // The outcome that matters — it is back in the picker, not merely rewritten on disk.
    expect((await reg.listLive()).map((e: Any) => e.id)).toEqual(["p1"]);
  });

  it("leaves an entry alone when its old folder is genuinely still there", async () => {
    // Both roots existed on the dev machine. Repointing a project whose real files are still
    // under the old root would lose them.
    const { reg } = await withEntries(
      [{ id: "p1", name: "P1", path: `${OLD}/p1` }],
      [`${OLD}/p1`, `${NEW_ROOT}/p1`],
    );
    await reg.repairLegacyRootPaths();
    const reg2 = await reg.read();
    expect(reg2.projects[0].path).toBe(`${OLD}/p1`);
  });

  it("never touches a project the user put somewhere else with Save As", async () => {
    const { reg } = await withEntries(
      [{ id: "p1", name: "P1", path: "D:/Work/p1" }],
      [`${NEW_ROOT}/p1`],
    );
    await reg.repairLegacyRootPaths();
    expect((await reg.read()).projects[0].path).toBe("D:/Work/p1");
  });

  it("does nothing on a second run", async () => {
    const { reg } = await withEntries(
      [{ id: "p1", name: "P1", path: `${OLD}/p1` }],
      [`${NEW_ROOT}/p1`],
    );
    await reg.repairLegacyRootPaths();
    expect((await reg.repairLegacyRootPaths()).repaired).toEqual([]);
  });

  it("does not repair a nested path that is not a direct child of the old projects dir", async () => {
    // `<legacy>/projects/a/b` would re-home to `<new>/projects/b`, which is a different place.
    const { reg } = await withEntries(
      [{ id: "p1", name: "P1", path: `${OLD}/a/b` }],
      [`${NEW_ROOT}/b`],
    );
    await reg.repairLegacyRootPaths();
    expect((await reg.read()).projects[0].path).toBe(`${OLD}/a/b`);
  });
});

describe("ProjectRegistry.migrateUnsafeIds (F4)", () => {
  it("re-keys a corrupt id backed by a contained folder, drops a poisoned entry, keeps safe ones", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    // Real, contained folders for the safe entry and the corrupt-key entry.
    await fs.writeTextFile(
      `${PROJECTS}/safe_x/internals/project.json`,
      JSON.stringify({ id: "safe_x", name: "Safe" }),
    );
    await fs.writeTextFile(
      `${PROJECTS}/good2/internals/project.json`,
      JSON.stringify({ id: "good2", name: "Good2" }),
    );
    await reg.write({
      version: 1,
      activeProjectId: "../good2", // active points at the corrupt key
      projects: [
        { id: "safe_x", name: "Safe", path: `${PROJECTS}/safe_x` },
        { id: "../good2", name: "Good2", path: `${PROJECTS}/good2` }, // corrupt key, real contained folder
        { id: "../../evil", name: "Evil", path: "C:/appdata/evil" }, // poisoned: escapes the projects root
      ],
    });

    const res = await reg.migrateUnsafeIds();
    expect(res.migrated).toEqual([{ from: "../good2", to: "good2" }]);
    expect(res.dropped).toEqual(["../../evil"]);
    expect(res.failed).toEqual([]);

    const out = await readRegistry(fs);
    expect(out.projects.map((e: Any) => e.id).sort()).toEqual(["good2", "safe_x"]);
    expect(out.activeProjectId).toBe("good2"); // active followed the repair
    // Every surviving id now resolves to a contained path (no throw).
    for (const e of out.projects) expect(reg.projectDir(e.id)).toBe(`${PROJECTS}/${e.id}`);
  });

  it("is a no-op when every id is already safe", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await fs.writeTextFile(`${PROJECTS}/p/internals/project.json`, JSON.stringify({ id: "p" })); // live dir -> true no-op
    await reg.write({
      version: 1,
      activeProjectId: "p",
      projects: [{ id: "p", name: "P", path: `${PROJECTS}/p` }],
    });
    const res = await reg.migrateUnsafeIds();
    expect(res).toEqual({ migrated: [], dropped: [], failed: [] });
    expect((await readRegistry(fs)).projects.map((e: Any) => e.id)).toEqual(["p"]);
  });

  it("DROPS a corrupt entry whose folder is NESTED, not a direct child (RF10)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await fs.writeTextFile(
      `${PROJECTS}/nested/b/internals/project.json`,
      JSON.stringify({ id: "b" }),
    );
    await reg.write({
      version: 1,
      activeProjectId: null,
      projects: [{ id: "../nested/b", name: "Nested", path: `${PROJECTS}/nested/b` }],
    });
    const res = await reg.migrateUnsafeIds();
    // re-keying to basename "b" would leave projectDir("b")=root/b != root/nested/b,
    // so the entry is DROPPED rather than re-keyed to an inconsistent path.
    expect(res.migrated).toEqual([]);
    expect(res.dropped).toEqual(["../nested/b"]);
    expect((await readRegistry(fs)).projects).toEqual([]);
  });

  it("DROPS a re-key that would collide with an existing safe id (RF10)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await fs.writeTextFile(`${PROJECTS}/dup/internals/project.json`, JSON.stringify({ id: "dup" }));
    await reg.write({
      version: 1,
      activeProjectId: null,
      projects: [
        { id: "dup", name: "Safe Dup", path: `${PROJECTS}/dup` }, // safe, owns id "dup"
        { id: "../dup", name: "Corrupt Dup", path: `${PROJECTS}/dup` }, // basename "dup" collides
      ],
    });
    const res = await reg.migrateUnsafeIds();
    expect(res.migrated).toEqual([]); // can't re-key onto the already-taken "dup"
    expect(res.dropped).toEqual(["../dup"]);
    expect((await readRegistry(fs)).projects.map((e: Any) => e.id)).toEqual(["dup"]);
  });

  it("reassigns an UNSAFE activeProjectId even when every entry id is safe (RF10)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await fs.writeTextFile(`${PROJECTS}/a/internals/project.json`, JSON.stringify({ id: "a" }));
    await fs.writeTextFile(`${PROJECTS}/b/internals/project.json`, JSON.stringify({ id: "b" }));
    await reg.write({
      version: 1,
      activeProjectId: "../evil", // unsafe pointer that matches no entry -> the fast path must NOT skip it
      projects: [
        { id: "a", name: "A", path: `${PROJECTS}/a`, lastOpenedAt: "2026-01-02T00:00:00Z" },
        { id: "b", name: "B", path: `${PROJECTS}/b`, lastOpenedAt: "2026-01-01T00:00:00Z" },
      ],
    });
    const res = await reg.migrateUnsafeIds();
    expect(res).toEqual({ migrated: [], dropped: [], failed: [] }); // entries untouched
    const out = await readRegistry(fs);
    expect(out.projects.map((e: Any) => e.id).sort()).toEqual(["a", "b"]);
    expect(out.activeProjectId).toBe("a"); // reassigned to the newest live one, not left "../evil"
  });

  it("reassigns a safe-but-ORPHAN activeProjectId that names no entry (Q8)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await fs.writeTextFile(`${PROJECTS}/a/internals/project.json`, JSON.stringify({ id: "a" }));
    await fs.writeTextFile(`${PROJECTS}/b/internals/project.json`, JSON.stringify({ id: "b" }));
    await reg.write({
      version: 1,
      activeProjectId: "ghost", // syntactically safe, but matches NO retained entry
      projects: [
        { id: "a", name: "A", path: `${PROJECTS}/a`, lastOpenedAt: "2026-01-02T00:00:00Z" },
        { id: "b", name: "B", path: `${PROJECTS}/b`, lastOpenedAt: "2026-01-01T00:00:00Z" },
      ],
    });
    const res = await reg.migrateUnsafeIds();
    expect(res).toEqual({ migrated: [], dropped: [], failed: [] }); // entries untouched
    const out = await readRegistry(fs);
    expect(out.projects.map((e: Any) => e.id).sort()).toEqual(["a", "b"]);
    expect(out.activeProjectId).toBe("a"); // orphan "ghost" -> newest live, not left as-is
  });

  it("reassigns the orphan active pointer to the newest LIVE project, skipping a missing dir (R6-7)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    // "a" is newer but its folder is MISSING; "b" is older but present on disk.
    await fs.writeTextFile(`${PROJECTS}/b/internals/project.json`, JSON.stringify({ id: "b" }));
    await reg.write({
      version: 1,
      activeProjectId: "ghost", // orphan -> must be reassigned
      projects: [
        { id: "a", name: "A", path: `${PROJECTS}/a`, lastOpenedAt: "2026-01-02T00:00:00Z" }, // newer, dir MISSING
        { id: "b", name: "B", path: `${PROJECTS}/b`, lastOpenedAt: "2026-01-01T00:00:00Z" }, // older, dir present
      ],
    });
    const res = await reg.migrateUnsafeIds();
    expect(res).toEqual({ migrated: [], dropped: [], failed: [] });
    const out = await readRegistry(fs);
    // "a" is newest but its dir is gone (listLive would hide it) -> pick live "b".
    expect(out.activeProjectId).toBe("b");
  });

  it("reassigns active when it names a safe entry whose DIRECTORY is missing (R7-6)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    // active="a" IS a safe registered entry, but a's folder is gone; b is live. The
    // old fast path returned early (a matched a safe entry) leaving active dangling.
    await fs.writeTextFile(`${PROJECTS}/b/internals/project.json`, JSON.stringify({ id: "b" }));
    await reg.write({
      version: 1,
      activeProjectId: "a",
      projects: [
        { id: "a", name: "A", path: `${PROJECTS}/a`, lastOpenedAt: "2026-01-02T00:00:00Z" }, // dir MISSING
        { id: "b", name: "B", path: `${PROJECTS}/b`, lastOpenedAt: "2026-01-01T00:00:00Z" }, // dir present
      ],
    });
    const res = await reg.migrateUnsafeIds();
    expect(res).toEqual({ migrated: [], dropped: [], failed: [] }); // entries untouched
    const out = await readRegistry(fs);
    expect(out.projects.map((e: Any) => e.id).sort()).toEqual(["a", "b"]); // both kept
    expect(out.activeProjectId).toBe("b"); // active moved off the missing-dir "a"
  });

  it("keeps an active pointer at a project that lives OUTSIDE the projects root (Save As)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    // "a" was moved by Save As: nothing at the canonical PROJECTS/a, everything at the
    // recorded path. Before the registry became authoritative this probed the canonical
    // dir, so every moved project read as dead and the active pointer walked off it.
    await fs.writeTextFile(
      "D:/Client Work/Hero/internals/project.json",
      JSON.stringify({ id: "a" }),
    );
    await fs.writeTextFile(`${PROJECTS}/b/internals/project.json`, JSON.stringify({ id: "b" }));
    await reg.write({
      version: 1,
      activeProjectId: "a",
      projects: [
        { id: "a", name: "A", path: "D:/Client Work/Hero", lastOpenedAt: "2026-01-02T00:00:00Z" },
        { id: "b", name: "B", path: `${PROJECTS}/b`, lastOpenedAt: "2026-01-01T00:00:00Z" },
      ],
    });
    await reg.migrateUnsafeIds();
    expect((await readRegistry(fs)).activeProjectId).toBe("a");
    expect(await reg.dirFor("a")).toBe("D:/Client Work/Hero");
    // The id still governs containment: it is validated before the registry is consulted.
    await expect(reg.dirFor("../../evil")).rejects.toThrow(/unsafe project id/);
  });

  it("hides a moved project whose real folder is gone, even with a stale default folder left behind", async () => {
    // The failure direction, and the exact leftover Save As creates: the ORIGINAL folder
    // still sits at PROJECTS/a after the project moved away. If the moved copy is deleted,
    // that leftover must not resurrect it — the recorded path is the only thing that counts.
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await fs.writeTextFile(`${PROJECTS}/a/internals/project.json`, JSON.stringify({ id: "a" }));
    await reg.write({
      version: 1,
      activeProjectId: null,
      projects: [{ id: "a", name: "A", path: "D:/Client Work/Hero" }],
    });
    expect(await reg.listLive()).toEqual([]);
    // And a project that never moved still resolves to the default folder.
    await reg.write({
      version: 1,
      activeProjectId: null,
      projects: [{ id: "a", name: "A", path: `${PROJECTS}/a` }],
    });
    expect((await reg.listLive()).map((e) => e.id)).toEqual(["a"]);
    expect(await reg.dirFor("a")).toBe(`${PROJECTS}/a`);
  });
});

describe("a copy of a project never owns the original's running work", () => {
  const SRC = `${PROJECTS}/hero_a1b2c3`;
  const DEST = "D:/Client Work/Hero Cut";
  const ORDER = "0123456789abcdef0123456789abcdef";

  /** A project with a generation running (its order held by the server, its placeholder still being made), one that finished, and
   *  clips that are not generations at all. */
  async function seeded(): Promise<{ fs: MemFs; jobs: string; library: string }> {
    const fs = new MemFs();
    await fs.writeTextFile(
      `${SRC}/internals/project.json`,
      JSON.stringify({ id: "hero_a1b2c3", name: "Hero" }),
    );
    await fs.writeTextFile(`${SRC}/internals/timeline.json`, JSON.stringify({ tracks: [] }));
    const jobs = JSON.stringify({
      version: 1,
      jobs: [
        {
          id: "running",
          kind: "generation",
          tool: "generate_video",
          label: "a video",
          status: "running",
          media_refs: ["media_gen_run"],
          order_id: ORDER,
          started_by: "chat",
          started_at: 10,
          session: "some-launch",
        },
        {
          id: "finished",
          kind: "generation",
          tool: "generate_image",
          label: "an image",
          status: "done",
          media_refs: ["media_gen_done"],
          order_id: `${ORDER.slice(0, -1)}1`,
          started_at: 5,
          ended_at: 6,
          session: "some-launch",
        },
        {
          id: "export",
          kind: "export",
          tool: "export",
          label: "an export",
          status: "done",
          started_at: 1,
          ended_at: 2,
          session: "some-launch",
        },
      ],
    });
    const library = JSON.stringify({
      version: 1,
      folders: [],
      clips: [
        {
          id: "media_gen_run",
          filename: "run.mp4",
          path: "library/media_gen_run.mp4",
          kind: "video",
          status: "generating",
          added_by: "generation",
        },
        {
          id: "media_gen_done",
          filename: "done.png",
          path: "library/media_gen_done.png",
          kind: "image",
          added_by: "generation",
        },
        {
          id: "media_import",
          filename: "i.mp4",
          path: "library/i.mp4",
          kind: "video",
          added_by: "import",
        },
        {
          id: "media_gen_old_fail",
          filename: "f.png",
          path: "library/f.png",
          kind: "image",
          status: "failed",
          error: "earlier reason",
          added_by: "generation",
        },
        // Not a generation: whatever else may be in progress is not this feature's to fail.
        {
          id: "media_import_busy",
          filename: "busy.mp4",
          path: "library/busy.mp4",
          kind: "video",
          status: "generating",
          added_by: "import",
        },
      ],
    });
    await fs.writeTextFile(`${SRC}/internals/jobs.json`, jobs);
    await fs.writeTextFile(`${SRC}/internals/library.json`, library);
    await fs.writeTextFile(
      REGISTRY,
      JSON.stringify({
        version: 1,
        activeProjectId: "hero_a1b2c3",
        projects: [{ id: "hero_a1b2c3", name: "Hero", path: SRC }],
      }),
    );
    return { fs, jobs, library };
  }

  const readJobs = async (fs: MemFs, dir: string) =>
    JSON.parse(await fs.readTextFile(`${dir}/internals/jobs.json`)).jobs as Any[];
  const readClips = async (fs: MemFs, dir: string) =>
    JSON.parse(await fs.readTextFile(`${dir}/internals/library.json`)).clips as Any[];

  const copies: [string, (fs: MemFs) => Promise<string>][] = [
    [
      "Duplicate",
      async (fs) =>
        (
          await ProjectRegistry.fromProjectDir(ACTIVE, fs).duplicateProject(
            "hero_a1b2c3",
            "Hero copy",
          )
        ).path,
    ],
    [
      "Save As",
      async (fs) =>
        (await ProjectRegistry.fromProjectDir(ACTIVE, fs).saveProjectAs("hero_a1b2c3", DEST)).path,
    ],
  ];

  it.each(copies)(
    "%s: nothing in the copy is running, and nothing in it names an order",
    async (_name, copy) => {
      const { fs } = await seeded();
      const dir = await copy(fs);
      const jobs = await readJobs(fs, dir);
      expect(jobs.filter((j) => j.status === "running")).toEqual([]);
      expect(jobs.some((j) => "order_id" in j)).toBe(false);
      const was = jobs.find((j) => j.id === "running");
      expect(was).toMatchObject({ status: "interrupted", media_refs: ["media_gen_run"] });
      expect(was.error).toMatch(/copied/i);
      expect(typeof was.ended_at).toBe("number");
      expect(jobs.find((j) => j.id === "finished")).toMatchObject({
        status: "done",
        media_refs: ["media_gen_done"],
      });
      expect(jobs.find((j) => j.id === "export")).toMatchObject({ status: "done" });
    },
  );

  it.each(copies)(
    "%s: the placeholder still being made is failed in the copy, and no other clip is touched",
    async (_name, copy) => {
      const { fs } = await seeded();
      const dir = await copy(fs);
      const byId = Object.fromEntries((await readClips(fs, dir)).map((c) => [c.id, c]));
      expect(byId.media_gen_run.status).toBe("failed");
      expect(byId.media_gen_run.error).toMatch(/copied/i);
      expect(byId.media_gen_done.status).toBeUndefined();
      expect(byId.media_import.status).toBeUndefined();
      expect(byId.media_gen_old_fail).toMatchObject({ status: "failed", error: "earlier reason" });
      expect(
        byId.media_import_busy.status,
        "a clip that is not a generation was failed in the copy",
      ).toBe("generating");
    },
  );

  it.each(copies)(
    "%s: the original is left exactly as it was, still owning its order",
    async (_name, copy) => {
      const { fs, jobs, library } = await seeded();
      await copy(fs);
      expect(await fs.readTextFile(`${SRC}/internals/jobs.json`)).toBe(jobs);
      expect(await fs.readTextFile(`${SRC}/internals/library.json`)).toBe(library);
    },
  );

  it.each(copies)(
    "%s: opening the copy finds nothing to take over, so it can never collect or confirm the original's order",
    async (_name, copy) => {
      const { fs } = await seeded();
      const dir = await copy(fs);
      const { JobLedger } = await import("../project/jobLedger");
      const ledger = await JobLedger.open(new ProjectStoreAccess(dir, fs));
      expect(ledger.adopted()).toEqual([]);
      expect(ledger.running()).toEqual([]);
    },
  );

  it.each(copies)(
    "%s: a project with no job record or catalog is copied as it always was, and none is invented",
    async (_name, copy) => {
      const { fs } = await seeded();
      await fs.remove(`${SRC}/internals/jobs.json`);
      await fs.remove(`${SRC}/internals/library.json`);
      const dir = await copy(fs);
      expect(await fs.exists(`${dir}/internals/jobs.json`)).toBe(false);
      expect(await fs.exists(`${dir}/internals/library.json`)).toBe(false);
    },
  );

  // The note of a card waiting in the original's chat (store/approvalNote.ts) is the original's: the copy never had that card,
  // and the copy that asked may still answer it. Opened, the copy's chat says only that the reply was cut short.
  it.each(copies)(
    "%s: the copy's chat keeps no note of a card waiting in the original, and the original keeps its own",
    async (_name, copy) => {
      const { fs } = await seeded();
      const original = new ProjectStoreAccess(SRC, fs);
      const picture: PendingApproval = {
        call_id: "call_1",
        name: "generate_image",
        arguments: { prompt: "a red fox", count: 1 },
        rationale: "I need this for your edit.",
        reasoning_summary: [],
      };
      const note = withPrice(approvalNote("turn-1", [picture]), "call_1", 96);
      expect(
        await persistSession(original, {
          requests: [{ message: { text: "Make the intro better." } } as Any],
          providerSnapshot: null,
          transcriptId: "chat-1",
          approvalNote: note,
        }),
      ).toBe(true);
      const bytes = await fs.readTextFile(`${SRC}/${SESSION_REL}`);
      const { approvalNote: kept, ...chat } = await loadSession(original);
      expect(kept).toEqual(note);

      const dir = await copy(fs);
      const copied = await loadSession(new ProjectStoreAccess(dir, fs));
      expect(copied.approvalNote).toBeUndefined();
      expect(copied).toEqual(chat);
      expect(await fs.readTextFile(`${SRC}/${SESSION_REL}`)).toBe(bytes);
    },
  );

  it("Duplicate: when the copy cannot be made safe it is not made at all: nothing is registered that could adopt the order", async () => {
    const { fs } = await seeded();
    const real = fs.writeTextFile.bind(fs);
    fs.writeTextFile = async (p: string, c: string) => {
      if (p.includes("hero_copy") && p.endsWith("internals/jobs.json"))
        throw new Error("disk full");
      return real(p, c);
    };
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await expect(reg.duplicateProject("hero_a1b2c3", "hero copy")).rejects.toThrow(/disk full/);
    expect((await readRegistry(fs)).projects.map((p: Any) => p.id)).toEqual(["hero_a1b2c3"]);
  });

  it("Save As: when the copy cannot be made safe the project stays where it was", async () => {
    const { fs } = await seeded();
    const real = fs.writeTextFile.bind(fs);
    fs.writeTextFile = async (p: string, c: string) => {
      if (p.startsWith(DEST) && p.endsWith("internals/jobs.json")) throw new Error("disk full");
      return real(p, c);
    };
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await expect(reg.saveProjectAs("hero_a1b2c3", DEST)).rejects.toThrow(/disk full/);
    expect(await reg.dirFor("hero_a1b2c3")).toBe(SRC);
  });
});

describe("ProjectRegistry.saveProjectAs", () => {
  const SRC = `${PROJECTS}/hero_a1b2c3`;
  const DEST = "D:/Client Work/Hero Cut";

  async function seeded(): Promise<MemFs> {
    const fs = new MemFs();
    await fs.writeTextFile(
      `${SRC}/internals/project.json`,
      JSON.stringify({ id: "hero_a1b2c3", name: "Hero" }),
    );
    await fs.writeTextFile(`${SRC}/internals/timeline.json`, JSON.stringify({ tracks: [] }));
    await fs.writeTextFile(`${SRC}/library/media_abc.mp4`, "OWNED-BYTES");
    await fs.writeTextFile(`${SRC}/internals/cache/proxy.mp4`, "DERIVED");
    await fs.writeTextFile(
      REGISTRY,
      JSON.stringify({
        version: 1,
        activeProjectId: "hero_a1b2c3",
        projects: [{ id: "hero_a1b2c3", name: "Hero", path: SRC }],
      }),
    );
    return fs;
  }

  it("copies the project to the chosen folder and edits CONTINUE there", async () => {
    const fs = await seeded();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await reg.saveProjectAs("hero_a1b2c3", DEST);

    // The OUTCOME: the project is at the chosen folder, owned media and all.
    expect(await fs.readTextFile(`${DEST}/internals/timeline.json`)).toBe(
      JSON.stringify({ tracks: [] }),
    );
    expect(await fs.readTextFile(`${DEST}/library/media_abc.mp4`)).toBe("OWNED-BYTES");
    // The id is unchanged, so the route, the open document and undo all still resolve —
    // and every later id->directory hop now lands on the new folder.
    expect(await reg.dirFor("hero_a1b2c3")).toBe(DEST);
    expect((await readRegistry(fs)).activeProjectId).toBe("hero_a1b2c3");
    // Premiere leaves the original file on disk; so do we.
    expect(await fs.exists(`${SRC}/internals/project.json`)).toBe(true);
    // The derived cache is regeneratable and is never copied.
    expect(await fs.exists(`${DEST}/internals/cache/proxy.mp4`)).toBe(false);
  });

  it("never carries a lock to the new folder", async () => {
    const fs = await seeded();
    await fs.writeTextFile(
      `${SRC}/internals/.lock`,
      JSON.stringify({ instance: "another-machine", at: Date.now() }),
    );
    await ProjectRegistry.fromProjectDir(ACTIVE, fs).saveProjectAs("hero_a1b2c3", DEST);
    expect(await foreignProjectLock(fs, DEST)).toBeNull();
    expect(await fs.exists(`${DEST}/internals/.lock`)).toBe(false);
  });

  it("refuses a destination that already holds a project instead of merging into it", async () => {
    const fs = await seeded();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await fs.writeTextFile(`${DEST}/internals/project.json`, JSON.stringify({ id: "other" }));
    await fs.writeTextFile(`${DEST}/internals/timeline.json`, "SOMEONE-ELSES-WORK");
    await expect(reg.saveProjectAs("hero_a1b2c3", DEST)).rejects.toThrow(/already a project/);
    // The failure direction that matters: nothing of theirs was overwritten, and we are
    // still pointed at the original — a half-merge of two projects is unrecoverable by hand.
    expect(await fs.readTextFile(`${DEST}/internals/timeline.json`)).toBe("SOMEONE-ELSES-WORK");
    expect(await reg.dirFor("hero_a1b2c3")).toBe(SRC);
  });

  it("leaves the project where it was when the copy fails part-way", async () => {
    const fs = await seeded();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const realCopy = fs.copyFile.bind(fs);
    fs.copyFile = async (s: string, d: string) => {
      if (s.endsWith("media_abc.mp4")) throw new Error("disk full");
      return realCopy(s, d);
    };
    await expect(reg.saveProjectAs("hero_a1b2c3", DEST)).rejects.toThrow(/disk full/);
    // The registry is repointed only AFTER the copy lands, so the user is still editing
    // the original rather than a folder that is missing half its media.
    expect(await reg.dirFor("hero_a1b2c3")).toBe(SRC);
    expect(await fs.readTextFile(`${SRC}/library/media_abc.mp4`)).toBe("OWNED-BYTES");
  });

  it("refuses a relative destination and is a no-op onto its own folder", async () => {
    const fs = await seeded();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await expect(reg.saveProjectAs("hero_a1b2c3", "Client Work/Hero")).rejects.toThrow(/folder/);
    // Saving onto itself must not try to copy a directory into itself.
    expect(await reg.saveProjectAs("hero_a1b2c3", `${SRC}/`)).toEqual({
      id: "hero_a1b2c3",
      path: SRC,
    });
    expect(await fs.readTextFile(`${SRC}/library/media_abc.mp4`)).toBe("OWNED-BYTES");
  });
});

describe("a project is never copied into its own folder, or over the folder that holds it", () => {
  // Save As offers the project's own name. Open the project's folder in the dialog, press Save, and
  // the copy lists the folder it is filling, copies that into itself, and goes on until Windows
  // refuses the path: one real project ended 41 folders deep (its own name at every level), and
  // every later copy of it failed too.
  const SRC = `${PROJECTS}/hero_a1b2c3`;
  const DEST = "D:/Client Work/Hero Cut";

  async function seeded(): Promise<MemFs> {
    const fs = new MemFs();
    await fs.writeTextFile(
      `${SRC}/internals/project.json`,
      JSON.stringify({ id: "hero_a1b2c3", name: "Hero" }),
    );
    await fs.writeTextFile(`${SRC}/internals/timeline.json`, JSON.stringify({ tracks: [] }));
    await fs.writeTextFile(`${SRC}/library/media_abc.mp4`, "OWNED-BYTES");
    await fs.writeTextFile(
      REGISTRY,
      JSON.stringify({
        version: 1,
        activeProjectId: "hero_a1b2c3",
        projects: [{ id: "hero_a1b2c3", name: "Hero", path: SRC }],
      }),
    );
    return fs;
  }

  /** The disk, with the limit Windows puts on a path: it is what ended the real copy. */
  function withPathLimit(fs: MemFs): MemFs {
    const mkdir = fs.mkdir.bind(fs);
    fs.mkdir = async (p: string) => {
      if (norm(p).length > 260)
        throw new Error("The filename or extension is too long. (os error 206)");
      return mkdir(p);
    };
    return fs;
  }

  /** Every file (with its bytes) and folder, so "wrote nothing" is a comparison, not a hope. */
  const everything = (fs: MemFs): string =>
    JSON.stringify([[...fs.files.entries()].sort(), [...fs.dirs].sort()]);

  const INSIDE: [string, string][] = [
    ["a new folder in it", `${SRC}/Hero`],
    ["a folder in its internals", `${SRC}/internals/Hero`],
    ["a folder deep in its library", `${SRC}/library/a/b/c`],
    ["it written with a trailing slash", `${SRC}/Hero/`],
    ["it written with backslashes", `${SRC}/Hero`.replace(/\//g, "\\")],
    ["it written in other letters (a drive does not tell them apart)", `${SRC.toUpperCase()}/Hero`],
  ];
  const HOLDING: [string, string][] = [
    ["the folder it is in", PROJECTS],
    ["the folder above that", DATA],
    ["that, written with backslashes and other letters", DATA.toUpperCase().replace(/\//g, "\\")],
  ];

  it.each(INSIDE)("Save As into %s is refused, and writes nothing", async (_why, dest) => {
    const fs = withPathLimit(await seeded());
    const before = everything(fs);
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await expect(reg.saveProjectAs("hero_a1b2c3", dest)).rejects.toThrow(/inside its own folder/);
    expect(everything(fs), "the refusal left something on the disk").toBe(before);
    expect(await reg.dirFor("hero_a1b2c3")).toBe(SRC);
  });

  it.each(HOLDING)("Save As onto %s is refused, and writes nothing", async (_why, dest) => {
    const fs = await seeded();
    const before = everything(fs);
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await expect(reg.saveProjectAs("hero_a1b2c3", dest)).rejects.toThrow(/holds it/);
    expect(everything(fs), "the refusal left something on the disk").toBe(before);
    expect(await reg.dirFor("hero_a1b2c3")).toBe(SRC);
  });

  // The other direction: a guard that refuses a folder that merely looks like the project's is a
  // regression too, and the easy way to write this one (a prefix match) does exactly that.
  it.each([
    ["a sibling whose name starts with the project's", `${SRC}_copy`],
    ["a folder with the project's name inside another folder", "D:/Client Work/hero_a1b2c3"],
    ["a folder beside it with a longer name", `${PROJECTS}/hero_a1b2c3x`],
    ["another drive", DEST],
  ])("Save As to %s still works", async (_why, dest) => {
    const fs = await seeded();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await reg.saveProjectAs("hero_a1b2c3", dest);
    expect(await fs.readTextFile(`${dest}/library/media_abc.mp4`)).toBe("OWNED-BYTES");
    expect(await reg.dirFor("hero_a1b2c3")).toBe(dest);
  });

  it("refuses before anything is touched, not even the record that a folder was deleted", async () => {
    const fs = withPathLimit(await seeded());
    const dest = `${SRC}/Hero`;
    markProjectDirDead(dest);
    try {
      const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
      await expect(reg.saveProjectAs("hero_a1b2c3", dest)).rejects.toThrow(/own folder/);
      expect(isProjectDirDead(dest)).toBe(true);
    } finally {
      reviveProjectDir(dest);
    }
  });

  // Every copy goes through one function, so the rule is kept there and not only in the one caller
  // that happened to be seen: a Duplicate whose projects folder lies inside the project it copies.
  it("Duplicate cannot be made to write inside the folder it copies either", async () => {
    const fs = withPathLimit(await seeded());
    const before = everything(fs);
    const reg = new ProjectRegistry(`${SRC}/copies`, REGISTRY, fs);
    await expect(reg.duplicateProject("hero_a1b2c3", "Hero copy")).rejects.toThrow(
      /inside its own folder/,
    );
    expect(everything(fs), "the refusal left something on the disk").toBe(before);
  });
});

describe("a copy holds the edits the person sees, or there is no copy", () => {
  const DEST = "D:/Client Work/Active Cut";
  afterEach(async () => resetTestDocuments());

  const copies: [string, (reg: ProjectRegistry) => Promise<{ path: string }>, RegExp][] = [
    [
      "Duplicate",
      (reg) => reg.duplicateProject("proj_active", "backup"),
      /^no copy was made: the project's latest edits could not be saved into it \(disk full\)$/,
    ],
    [
      "Save As",
      (reg) => reg.saveProjectAs("proj_active", DEST),
      /^the project was not saved there: its latest edits could not be written \(disk full\)$/,
    ],
  ];

  /** The project is open and was just made 720x1280, which its timeline file does not say yet. */
  async function openAndEdited(): Promise<{
    fs: MemFs;
    ctx: ClientToolContext;
    reg: ProjectRegistry;
  }> {
    const { ctx, fs } = await mkCtx();
    registerTestDocument(ACTIVE);
    const edit = (await setProjectSettingsTool({ width: 720, height: 1280 }, ctx)) as Any;
    expect(edit.ok).toBe(true);
    // Saved only now, by the test: the copy has to read the open project, whatever its autosave has done.
    await flushTestDocuments();
    await fs.writeTextFile(
      `${ACTIVE}/internals/timeline.json`,
      JSON.stringify({
        units: "frames",
        canvas: { width: 1080, height: 1920, fps: 30 },
        tracks: [],
      }),
    );
    return { fs, ctx, reg: ProjectRegistry.fromProjectDir(ACTIVE, fs) };
  }

  /** The disk takes no timeline outside the project's own folder. */
  function fullDisk(fs: MemFs): void {
    const real = fs.writeTextFile.bind(fs);
    fs.writeTextFile = async (p: string, c: string) => {
      if (!p.startsWith(ACTIVE) && /internals\/timeline[^/]*\.json$/.test(norm(p)))
        throw new Error("disk full");
      return real(p, c);
    };
  }

  it.each(copies)(
    "%s: it is the timeline on the screen, not the older file",
    async (_name, copy) => {
      const { fs, reg } = await openAndEdited();
      const { path } = await copy(reg);
      const tl = JSON.parse(await fs.readTextFile(`${path}/internals/timeline.json`));
      expect([tl.canvas.width, tl.canvas.height]).toEqual([720, 1280]);
    },
  );

  it.each(copies)(
    "%s: when they cannot be written it says so, and nothing is listed or left to open",
    async (_name, copy, why) => {
      const { fs, reg } = await openAndEdited();
      const listed = await readRegistry(fs);
      const folders = [...fs.dirs].filter((d) => parent(d) === PROJECTS);
      fullDisk(fs);
      await expect(copy(reg)).rejects.toThrow(why);
      expect(await readRegistry(fs)).toEqual(listed);
      expect(await reg.dirFor("proj_active")).toBe(ACTIVE);
      expect([...fs.dirs].filter((d) => parent(d) === PROJECTS)).toEqual(folders);
      expect(await fs.exists(`${DEST}/internals/project.json`)).toBe(false);
    },
  );

  it("Save As: the same folder can be chosen again once there is room", async () => {
    const { fs, reg } = await openAndEdited();
    const real = fs.writeTextFile;
    fullDisk(fs);
    await expect(reg.saveProjectAs("proj_active", DEST)).rejects.toThrow(/disk full/);
    fs.writeTextFile = real;
    await reg.saveProjectAs("proj_active", DEST);
    expect(await reg.dirFor("proj_active")).toBe(DEST);
    const tl = JSON.parse(await fs.readTextFile(`${DEST}/internals/timeline.json`));
    expect([tl.canvas.width, tl.canvas.height]).toEqual([720, 1280]);
  });

  it("the agent's duplicate is an error it can tell the person, never a backup that is not one", async () => {
    const { fs, ctx } = await openAndEdited();
    fullDisk(fs);
    const tools = new ClientToolRegistry();
    registerProjectTools(tools, () => ctx);
    const r = (await tools.run("manage_project", { action: "duplicate", name: "backup" })) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("no copy was made");
    expect((await readRegistry(fs)).projects.map((p: Any) => p.id)).toEqual(["proj_active"]);
  });

  it("a project that is not open is copied as its files are", async () => {
    const { ctx, fs } = await mkCtx();
    fullDisk(fs); // nothing has to be written into it
    const r = (await duplicateProjectTool({ name: "backup" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(await fs.readTextFile(`${PROJECTS}/${r.id}/internals/timeline.json`)).toBe(
      await fs.readTextFile(`${ACTIVE}/internals/timeline.json`),
    );
  });
});

describe("a copy of a project leaves behind only what is the project's", () => {
  // A duplicate failed with "failed to copy file ... internals/transcript.tmp-f3bi3l.json ... (os error
  // 2)": the file was listed, then the write that owned it renamed it into place before the copy got
  // there (2026-10-25, while the project was being transcribed). Nothing that is mid-write belongs in
  // a copy, and a file that vanished since it was listed is not a reason to lose the whole copy.
  const SRC = `${PROJECTS}/hero_a1b2c3`;
  const DEST = "D:/Client Work/Hero Cut";

  async function seeded(): Promise<MemFs> {
    const fs = new MemFs();
    await fs.writeTextFile(
      `${SRC}/internals/project.json`,
      JSON.stringify({ id: "hero_a1b2c3", name: "Hero" }),
    );
    await fs.writeTextFile(`${SRC}/internals/timeline.json`, JSON.stringify({ tracks: [] }));
    await fs.writeTextFile(`${SRC}/internals/transcript.json`, "TRANSCRIPT");
    await fs.writeTextFile(`${SRC}/internals/transcript.tmp-f3bi3l.json`, "HALF-WRITTEN");
    await fs.writeTextFile(`${SRC}/library/media_abc.mp4`, "OWNED-BYTES");
    await fs.writeTextFile(`${SRC}/library/media_abc.mp4.tmp-77aa01`, "HALF-BYTES");
    // Theirs, not the app's: whatever it is called, it is footage the project needs.
    await fs.writeTextFile(`${SRC}/library/holiday.tmp.mp4`, "THEIR-FOOTAGE");
    await fs.writeTextFile(
      REGISTRY,
      JSON.stringify({
        version: 1,
        activeProjectId: "hero_a1b2c3",
        projects: [{ id: "hero_a1b2c3", name: "Hero", path: SRC }],
      }),
    );
    return fs;
  }

  const copies: [string, (fs: MemFs) => Promise<string>][] = [
    [
      "Duplicate",
      async (fs) =>
        (
          await ProjectRegistry.fromProjectDir(ACTIVE, fs).duplicateProject(
            "hero_a1b2c3",
            "Hero copy",
          )
        ).path,
    ],
    [
      "Save As",
      async (fs) =>
        (await ProjectRegistry.fromProjectDir(ACTIVE, fs).saveProjectAs("hero_a1b2c3", DEST)).path,
    ],
  ];

  it.each(copies)(
    "%s: a file still being written is left out, and the finished files are all there",
    async (_name, copy) => {
      const fs = await seeded();
      const dir = await copy(fs);
      expect(await fs.exists(`${dir}/internals/transcript.tmp-f3bi3l.json`)).toBe(false);
      expect(await fs.exists(`${dir}/library/media_abc.mp4.tmp-77aa01`)).toBe(false);
      expect(await fs.readTextFile(`${dir}/internals/transcript.json`)).toBe("TRANSCRIPT");
      expect(await fs.readTextFile(`${dir}/library/media_abc.mp4`)).toBe("OWNED-BYTES");
      expect(await fs.readTextFile(`${dir}/library/holiday.tmp.mp4`)).toBe("THEIR-FOOTAGE");
      // The original is not the copy's to tidy: its writer may still be about to finish it.
      expect(await fs.exists(`${SRC}/internals/transcript.tmp-f3bi3l.json`)).toBe(true);
    },
  );

  it.each(copies)(
    "%s: the real failure: the temp file is renamed away between the listing and the copy",
    async (_name, copy) => {
      const fs = await seeded();
      const realCopy = fs.copyFile.bind(fs);
      fs.copyFile = async (s: string, d: string) => {
        if (s.includes(".tmp-")) {
          await fs.remove(s); // the write that owned it committed, as it does in milliseconds
          throw new Error(`failed to copy file from path: ${s} (os error 2)`);
        }
        return realCopy(s, d);
      };
      const dir = await copy(fs);
      expect(await fs.readTextFile(`${dir}/internals/transcript.json`)).toBe("TRANSCRIPT");
    },
  );

  it.each(copies)(
    "%s: any file that disappears while the copy runs is left out, and is not a failure",
    async (_name, copy) => {
      const fs = await seeded();
      await fs.writeTextFile(`${SRC}/library/media_gone.mp4`, "ABOUT-TO-GO");
      const realCopy = fs.copyFile.bind(fs);
      fs.copyFile = async (s: string, d: string) => {
        if (s.endsWith("media_gone.mp4")) await fs.remove(s); // deleted just now; the copy then fails as the OS does
        return realCopy(s, d);
      };
      const dir = await copy(fs);
      expect(await fs.exists(`${dir}/library/media_gone.mp4`)).toBe(false);
      expect(await fs.readTextFile(`${dir}/library/media_abc.mp4`)).toBe("OWNED-BYTES");
    },
  );

  it.each(copies)(
    "%s: a file that is there and cannot be copied still fails the copy",
    async (_name, copy) => {
      const fs = await seeded();
      const realCopy = fs.copyFile.bind(fs);
      fs.copyFile = async (s: string, d: string) => {
        if (s.endsWith("media_abc.mp4")) throw new Error("disk full");
        return realCopy(s, d);
      };
      await expect(copy(fs)).rejects.toThrow(/disk full/);
    },
  );
});

describe("ProjectRegistry.writeProject tombstone (Q7)", () => {
  afterEach(() => reviveProjectDir(`${PROJECTS}/gone`));

  it("no-ops writeProject on a tombstoned (deleted) dir; resumes after revive", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const jsonPath = `${PROJECTS}/gone/internals/project.json`;
    markProjectDirDead(`${PROJECTS}/gone`);
    // A rename/settings RMW racing a delete must NOT recreate project.json.
    await reg.writeProject("gone", { id: "gone", name: "X" });
    expect(await fs.exists(jsonPath)).toBe(false);
    reviveProjectDir(`${PROJECTS}/gone`);
    await reg.writeProject("gone", { id: "gone", name: "X" });
    expect(await fs.exists(jsonPath)).toBe(true); // writes again once the dir is live
  });
});

describe("ProjectRegistry read/write durability", () => {
  it("write then read round-trips (atomic write)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await reg.write({
      version: 1,
      activeProjectId: "p",
      projects: [{ id: "p", name: "P", path: `${PROJECTS}/p` }],
    });
    const out = await reg.read();
    expect(out.activeProjectId).toBe("p");
    expect(out.projects[0].id).toBe("p");
  });
  it("recovers from a corrupt projects.json (preserves bytes, degrades to empty)", async () => {
    const fs = new MemFs();
    await fs.writeTextFile(REGISTRY, "{ broken json");
    const out = await ProjectRegistry.fromProjectDir(ACTIVE, fs).read();
    expect(out.projects).toEqual([]);
    expect(out.activeProjectId).toBeNull();
    const backups = [...fs.files.keys()].filter((k) => k.startsWith(`${REGISTRY}.corrupt-`));
    expect(backups).toHaveLength(1);
  });
});

describe("registry write serialization (R10)", () => {
  it("concurrent registers don't lose an update (serialized RMW)", async () => {
    const fs = new MemFs();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await reg.write({ version: 1, activeProjectId: null, projects: [] });
    // Two register RMW cycles fired concurrently: without the per-registry lock
    // both read the empty list and the second write clobbers the first. Serialized
    // through updateRegistry, both entries survive.
    await Promise.all([
      reg.register({ id: "a", name: "A", path: `${PROJECTS}/a` }, false),
      reg.register({ id: "b", name: "B", path: `${PROJECTS}/b` }, true),
    ]);
    const out = await reg.read();
    expect(out.projects.map((p) => p.id).sort()).toEqual(["a", "b"]);
    expect(out.activeProjectId).toBe("b");
  });
});

describe("deleteProject → OS Recycle Bin (fs.trash)", () => {
  it("moves the project to the OS trash when fs.trash exists — no app .trash/ fallback", async () => {
    const { fs } = await mkCtx();
    const trashed: string[] = [];
    (fs as Any).trash = async (p: string) => {
      trashed.push(norm(p));
      await fs.remove(p); // OS trash removes it from its original location
    };
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const res = await reg.deleteProject("proj_active");
    expect(res.deleted).toBe(true);
    expect(trashed).toEqual([ACTIVE]); // the OS trash got the project dir
    expect(await fs.exists(ACTIVE)).toBe(false); // gone from its place
    expect(await fs.exists(`${DATA}/.trash`)).toBe(false); // did NOT use the app .trash/ fallback
    const registry = await readRegistry(fs);
    expect(registry.projects.some((p: Any) => p.id === "proj_active")).toBe(false); // deregistered
  });

  it("does NOT permanently delete when fs.trash throws — keeps the project (R12)", async () => {
    const { fs } = await mkCtx();
    (fs as Any).trash = async () => {
      throw new Error("trash denied");
    };
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const res = await reg.deleteProject("proj_active");
    expect(res.deleted).toBe(false);
    expect(res.trashFailed).toBe(true);
    expect(await fs.exists(ACTIVE)).toBe(true); // still on disk (NOT shredded)
    const registry = await readRegistry(fs);
    expect(registry.projects.some((p: Any) => p.id === "proj_active")).toBe(true); // still registered
  });
});

describe("deleteProject trash failure (R12)", () => {
  it("does NOT permanently delete when the trash move throws — keeps the project", async () => {
    const { fs } = await mkCtx();
    // The fs CAN rename, but the move throws (cross-volume / locked / no perms).
    (fs as Any).rename = async () => {
      throw new Error("EXDEV: cross-device link");
    };
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const res = await reg.deleteProject("proj_active");
    expect(res.deleted).toBe(false);
    expect(res.trashFailed).toBe(true);
    expect(res.active_project_id).toBe("proj_active"); // active id unchanged
    expect(await fs.exists(ACTIVE)).toBe(true); // project still on disk (NOT shredded)
    const registry = await readRegistry(fs);
    expect(registry.projects.some((p: Any) => p.id === "proj_active")).toBe(true); // still registered
  });

  it("permanently deletes only when explicitly confirmed", async () => {
    const { fs } = await mkCtx();
    (fs as Any).rename = async () => {
      throw new Error("EXDEV");
    };
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    await reg.deleteProject("proj_active"); // trash fails -> kept
    expect(await fs.exists(ACTIVE)).toBe(true);
    const res = await reg.deleteProject("proj_active", { permanent: true });
    expect(res.deleted).toBe(true);
    expect(await fs.exists(ACTIVE)).toBe(false); // shredded on explicit confirm
    const registry = await readRegistry(fs);
    expect(registry.projects.some((p: Any) => p.id === "proj_active")).toBe(false);
  });
});

describe("deleteProject tombstone (RF4)", () => {
  afterEach(() => reviveProjectDir(ACTIVE));

  it("marks the deleted dir dead so a late background write can't recreate it", async () => {
    const { fs } = await mkCtx();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const res = await reg.deleteProject("proj_active");
    expect(res.deleted).toBe(true);
    expect(await fs.exists(ACTIVE)).toBe(false); // MemFs has no rename -> hard removed
    expect(isProjectDirDead(ACTIVE)).toBe(true);

    // A writer still bound to the old dir fires AFTER the delete: it must no-op,
    // never resurrect the folder as orphan litter.
    const store = new ProjectStoreAccess(ACTIVE, fs);
    await store.writeProjectText(`${ACTIVE}/internals/transcript.json`, "{}");
    expect(await fs.exists(ACTIVE)).toBe(false); // still gone -- no ghost folder
    expect(await fs.exists(`${ACTIVE}/internals/transcript.json`)).toBe(false);
  });

  it("serializes a concurrent settings write against delete so the dir isn't resurrected (R6-6)", async () => {
    const { fs } = await mkCtx();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const jsonPath = `${ACTIVE}/internals/project.json`;
    // A settings RMW (updateProject -> writeProject) racing delete: the per-project
    // lock now serializes them, so whichever runs first the end state is the project
    // GONE + tombstoned, never a resurrected internals/project.json.
    await Promise.all([
      reg.updateProject("proj_active", (pj) => ({ ...pj, name: "Renamed" })),
      reg.deleteProject("proj_active"),
    ]);
    expect(isProjectDirDead(ACTIVE)).toBe(true);
    expect(await fs.exists(jsonPath)).toBe(false); // NOT recreated after the trash
  });

  it("does NOT tombstone when the trash move fails (project stays live)", async () => {
    const { fs } = await mkCtx();
    (fs as Any).rename = async () => {
      throw new Error("EXDEV");
    };
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const res = await reg.deleteProject("proj_active");
    expect(res.trashFailed).toBe(true);
    expect(isProjectDirDead(ACTIVE)).toBe(false); // still live -- writes must keep working
    const store = new ProjectStoreAccess(ACTIVE, fs);
    await store.writeProjectText(`${ACTIVE}/internals/note.txt`, "hi");
    expect(await fs.exists(`${ACTIVE}/internals/note.txt`)).toBe(true);
  });
});

describe("manage_project", () => {
  // Deleting a project is the user's alone (deleteProjectTool is no tool), so no action word reaches it.
  it("refuses an action it does not have, delete included, and does nothing", async () => {
    const { ctx, fs } = await mkCtx();
    const before = await readRegistry(fs);
    for (const action of ["delete", "", "LIST", "open_project", "__proto__", "toString"]) {
      const r = (await manageProjectTool({ action, project_id: "proj_active" }, ctx)) as Any;
      expect(r.ok, action).toBe(false);
      expect(String(r.error), action).toMatch(
        /use one of list, current, open, create, rename, duplicate\. Nothing was done\.$/,
      );
    }
    expect(await readRegistry(fs)).toEqual(before);
    expect(await fs.exists(ACTIVE)).toBe(true);
  });

  it("current names the project the tools act on, and says when none is open", async () => {
    const { ctx, fs } = await mkCtx();
    expect(await manageProjectTool({ action: "current" }, ctx)).toEqual({
      ok: true,
      project_id: "proj_active",
      name: "Active",
    });
    const none = (await manageProjectTool(
      { action: "current" },
      {
        store: new ProjectStoreAccess("", fs),
        runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
      },
    )) as Any;
    expect(none).toMatchObject({ ok: true, project_id: null, name: null });
    expect(String(none.note)).toMatch(/no project is open/i);
  });
});

describe("manage_project list", () => {
  it("returns the active id + live projects", async () => {
    const { ctx } = await mkCtx();
    const r = (await listProjectsTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.active_project_id).toBe("proj_active");
    expect(r.projects).toHaveLength(1);
  });

  it("drops registry entries whose directory is gone", async () => {
    const { ctx, fs } = await mkCtx();
    const reg = await readRegistry(fs);
    reg.projects.push({
      id: "ghost",
      name: "Ghost",
      path: `${PROJECTS}/ghost`,
      lastOpenedAt: "2026-02-01T00:00:00Z",
    });
    await fs.writeTextFile(REGISTRY, JSON.stringify(reg));
    const r = (await listProjectsTool({}, ctx)) as Any;
    expect(r.projects.map((p: Any) => p.id)).toEqual(["proj_active"]); // ghost dropped
  });

  it("errors without a context", async () => {
    expect(((await listProjectsTool({}, null)) as Any).ok).toBe(false);
  });
});

describe("manage_project create", () => {
  it("scaffolds a project and seeds files, and the user stays on the project they have open", async () => {
    const { ctx, fs } = await mkCtx();
    const r = (await newProjectTool({ name: "My Reel", aspect: "16:9" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.canvas).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(await fs.exists(`${PROJECTS}/${r.id}`)).toBe(true);
    expect(await fs.exists(`${PROJECTS}/${r.id}/internals/timeline.json`)).toBe(true);
    const pj = JSON.parse(await fs.readTextFile(`${PROJECTS}/${r.id}/internals/project.json`));
    expect(pj.name).toBe("My Reel");
    expect(pj.settings.canvas.width).toBe(1920);
    // carries the current project's model forward (in project.json)
    expect(pj.settings.model_id).toBe("gpt-x");
    // Listed, but nobody switches to it (owner decision, 2026-10-05): the app's active project,
    // which MCP and the project list read, still names the one being edited.
    const reg = await readRegistry(fs);
    expect(reg.projects.map((p: Any) => p.id)).toContain(r.id);
    expect(reg.activeProjectId).toBe("proj_active");
  });

  it("requires a name", async () => {
    const { ctx } = await mkCtx();
    const r = (await newProjectTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("name is required");
  });

  it("tells the caller it did NOT switch them, and that the user finds it in their project list", async () => {
    // It leaves the caller's session where it was. The note used to open "Created and set active", and an MCP agent
    // read that as "I am on it now", then edited and exported the previous project while reporting the new one. In the
    // app no action of manage_project switches, so the note offers no way to: the agent tells the user where it is.
    const { ctx } = await mkCtx();
    const r = (await newProjectTool({ name: "Side Idea" }, ctx)) as Any;
    const note = String(r.note);
    expect(note).toMatch(/does NOT switch/i);
    expect(note).toContain('"Active"'); // the project still being edited
    expect(note).not.toMatch(/^Created and set active/);
    expect(note).toMatch(/project list/i);
    expect(note).not.toMatch(/set as the app's active project/i);
    expect(note).not.toMatch(/\bswitches\b|action\s*[:=]\s*'open'/i);
  });

  // The shape the person asked for is the one the project is made with, and the reply says the canvas it wrote. The
  // old tool's `aspect_ratio` is no parameter of manage_project's, so the registry refuses it rather than make 9:16.
  it("makes the shape, size and rate asked for, and writes the canvas it reports", async () => {
    const { ctx, fs } = await mkCtx();
    for (const [args, canvas] of [
      [{ aspect: "16:9" }, { width: 1920, height: 1080, fps: 30 }],
      [{}, { width: 1080, height: 1920, fps: 30 }],
      [
        { aspect: "1:1", quality: "720p", fps: 24 },
        { width: 720, height: 720, fps: 24 },
      ],
      [{ quality: "4K" }, { width: 2160, height: 3840, fps: 30 }],
    ] as const) {
      const r = (await newProjectTool({ name: "Shape", ...args }, ctx)) as Any;
      expect(r.canvas, JSON.stringify(args)).toEqual(canvas);
      const pj = JSON.parse(await fs.readTextFile(`${PROJECTS}/${r.id}/internals/project.json`));
      expect(pj.settings.canvas, JSON.stringify(args)).toEqual(canvas);
      const tl = JSON.parse(await fs.readTextFile(`${PROJECTS}/${r.id}/internals/timeline.json`));
      expect([tl.canvas.width, tl.canvas.height], JSON.stringify(args)).toEqual([
        canvas.width,
        canvas.height,
      ]);
    }
  });

  it("refuses a shape it does not know and makes nothing", async () => {
    const { ctx, fs } = await mkCtx();
    const before = await readRegistry(fs);
    const r = (await newProjectTool({ name: "Odd", aspect: "vertical" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/^unknown aspect 'vertical' \(use one of: 16:9, 9:16/);
    expect(await readRegistry(fs)).toEqual(before);
    const tools = new ClientToolRegistry();
    registerProjectTools(tools, () => ctx);
    const old = (await tools.run("manage_project", {
      action: "create",
      name: "Odd",
      aspect_ratio: "16:9",
    })) as Any;
    expect(old.ok).toBe(false);
    expect(String(old.error)).toMatch(/unknown param\(s\) aspect_ratio/);
    expect(await readRegistry(fs)).toEqual(before);
  });

  // It used to become 1 or 120 without a word, and the project looked right until it was exported (art-daddy/backlog#262).
  it.each([0, -24, 121, 500, 29.97, "-24", "25 fps"])(
    "refuses the frame rate %j, says which there are, and makes nothing",
    async (fps) => {
      const { ctx, fs } = await mkCtx();
      const before = await readRegistry(fs);
      const tools = new ClientToolRegistry();
      registerProjectTools(tools, () => ctx);
      const r = (await tools.run("manage_project", { action: "create", name: "Odd", fps })) as Any;
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(/^fps must be a whole number between 1 and 120 \(got /);
      expect(await readRegistry(fs)).toEqual(before);
    },
  );

  it.each([
    [1, 1],
    [120, 120],
    ["24", 24],
    [null, 30], // left out, as a model in strict mode says it
  ])("makes the project at the frame rate %j", async (fps, made) => {
    const { ctx } = await mkCtx();
    const tools = new ClientToolRegistry();
    registerProjectTools(tools, () => ctx);
    const r = (await tools.run("manage_project", { action: "create", name: "Rate", fps })) as Any;
    expect(r.canvas).toEqual({ width: 1080, height: 1920, fps: made });
  });
});

describe("project refs survive a scope-enforcing filesystem (desktop parity)", () => {
  // The desktop fs plugin does not answer `exists` for a path outside its allowed
  // scope - it THROWS. A bare project id (what manage_project's list hands the model) is not
  // an absolute path at all, so probing one raised "forbidden path: <id>" and took
  // down the whole call. MemFs answers false there, which is why every id-based test
  // above passed while opening a project was broken for real users. This models the real
  // rule, and covers EVERY action that resolves a ref - not just the one that was seen
  // failing: rename/duplicate were only ever exercised in their defaulting form.
  class ScopedFs extends MemFs {
    override async exists(p: string): Promise<boolean> {
      if (!norm(p).startsWith(DATA)) throw new Error(`forbidden path: ${p}`);
      return super.exists(p);
    }
  }

  async function scopedCtx(): Promise<{ ctx: ClientToolContext; fs: MemFs }> {
    const { ctx, fs } = await mkCtx();
    const scoped = new ScopedFs();
    (scoped as Any).files = (fs as Any).files;
    (scoped as Any).dirs = (fs as Any).dirs;
    return { ctx: { ...ctx, store: new ProjectStoreAccess(ACTIVE, scoped) }, fs: scoped };
  }

  it("manage_project open accepts a bare id", async () => {
    const { ctx } = await scopedCtx();
    await newProjectTool({ name: "Second" }, ctx);
    const r = (await openProjectTool({ project_id: "proj_active" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.id).toBe("proj_active");
  });

  it("manage_project rename accepts a bare id", async () => {
    const { ctx } = await scopedCtx();
    const b = (await newProjectTool({ name: "Second" }, ctx)) as Any;
    const r = (await renameProjectTool({ project_id: b.id, name: "Renamed" }, ctx)) as Any;
    expect(r.ok).toBe(true);
  });

  it("manage_project duplicate accepts a bare id", async () => {
    const { ctx } = await scopedCtx();
    const b = (await newProjectTool({ name: "Second" }, ctx)) as Any;
    const r = (await duplicateProjectTool({ project_id: b.id }, ctx)) as Any;
    expect(r.ok).toBe(true);
  });

  it("delete_project accepts a bare id", async () => {
    const { ctx } = await scopedCtx();
    const b = (await newProjectTool({ name: "Second" }, ctx)) as Any;
    await openProjectTool({ project_id: "proj_active" }, ctx); // b must not be the open one
    const r = (await deleteProjectTool({ project: b.id }, ctx)) as Any;
    expect(r.ok).toBe(true);
  });

  it("refuses a directory path, inside the projects root or outside it, without the scope error", async () => {
    const { ctx } = await scopedCtx();
    const b = (await newProjectTool({ name: "Second" }, ctx)) as Any;
    await openProjectTool({ project_id: "proj_active" }, ctx);
    // A project is named by its id, never by a folder (art-daddy/backlog#745): its own folder used to
    // open it, which taught an agent to guess folders that held a project only by chance.
    for (const project of [`${PROJECTS}/${b.id}`, "D:/elsewhere/proj_active"]) {
      const r = (await openProjectTool({ project_id: project }, ctx)) as Any;
      expect(r.ok, project).toBe(false);
      expect(String(r.error)).toContain("manage_project with action 'list'");
      // A forbidden absolute path never surfaces the scope error.
      expect(String(r.error)).not.toContain("forbidden");
    }
  });
});

describe("manage_project open", () => {
  it("points to an existing project by id without switching anything", async () => {
    const { ctx, fs } = await mkCtx();
    const b = (await newProjectTool({ name: "Second" }, ctx)) as Any;
    const r = (await openProjectTool({ project_id: b.id }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.id).toBe(b.id);
    expect(r.name).toBe("Second");
    // Owner decision, 2026-10-05: the screen never followed this tool, so it no longer moves the
    // app's active project either; the agent tells the user where to find it.
    expect((await readRegistry(fs)).activeProjectId).toBe("proj_active");
    expect(String(r.note)).toMatch(/project list/i);
    expect(String(r.note)).toContain('"Active"'); // the project still being edited
    expect(String(r.note)).not.toMatch(/^Set active/);
  });

  it("errors when the project is missing", async () => {
    const { ctx } = await mkCtx();
    const r = (await openProjectTool({ project_id: "nope" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("project not found");
  });

  it("requires a project ref", async () => {
    const { ctx } = await mkCtx();
    expect(((await openProjectTool({}, ctx)) as Any).ok).toBe(false);
  });

  it("refuses a project written by a NEWER schema", async () => {
    const { ctx, fs } = await mkCtx();
    await newProjectTool({ name: "Second" }, ctx);
    await fs.writeTextFile(
      `${ACTIVE}/internals/project.json`,
      JSON.stringify({ id: "proj_active", name: "Active", schemaVersion: 999 }),
    );
    const r = (await openProjectTool({ project_id: "proj_active" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain(`newer version of ${BRAND.displayName}`);
    expect((await readRegistry(fs)).activeProjectId).toBe("proj_active");
  });

  it("opens a legacy project.json that has no schemaVersion stamp", async () => {
    const { ctx } = await mkCtx();
    const r = (await openProjectTool({ project_id: "proj_active" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.id).toBe("proj_active");
  });

  it("openProjectData opens the current schema as-is and refuses a newer one", async () => {
    const { fs } = await mkCtx();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const ok = await reg.openProjectData("proj_active");
    expect(ok.ok).toBe(true);
    await fs.writeTextFile(
      `${ACTIVE}/internals/project.json`,
      JSON.stringify({ schemaVersion: 5 }),
    );
    const refused = await reg.openProjectData("proj_active");
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.tooNew).toBe(5);
      expect(refused.current).toBe(1);
    }
  });
});

describe("a project named the wrong way is refused with the way to name one (art-daddy/backlog#745)", () => {
  // An agent that gave the old open_project a folder, a project's name or a parameter it does not take heard
  // "project not found: <x>", "unknown or invalid project: <x>" or "unknown param(s) path" and nothing
  // more, so it guessed another folder. Each refusal now names manage_project's 'list', where the ids
  // are, and never offers a path in place of one. The calls go through the registry, the door the
  // app's agent uses, so its own refusals of the arguments are walked too.
  const SAVED_AS = "D:/Client Work/Teaser";
  const SAVED_ID = "teaser_a1b2c3";
  /** Words that offer a path in place of an id ("id or path", "or a directory path"). */
  const OFFERS_A_PATH = /\bor (?:a |its )?(?:project )?(?:directory |folder )?path\b/i;
  /** The actions of a tool with an `action` that act on the project its project_id names. */
  const ACTS_ON_A_PROJECT: Readonly<Record<string, readonly string[]>> = {
    manage_project: ["open", "rename", "duplicate"],
  };

  async function walk() {
    const { ctx, fs } = await mkCtx();
    // Moved with Save As: the user named its folder, project.json keeps the id, the registry where it is.
    await fs.writeTextFile(
      `${SAVED_AS}/internals/project.json`,
      JSON.stringify({ id: SAVED_ID, name: "Teaser" }),
    );
    const known = await readRegistry(fs);
    known.projects.push({
      id: SAVED_ID,
      name: "Teaser",
      path: SAVED_AS,
      lastOpenedAt: "2026-01-02T00:00:00Z",
    });
    await fs.writeTextFile(REGISTRY, JSON.stringify(known));
    const second = ((await newProjectTool({ name: "Second" }, ctx)) as Any).id as string;
    const tools = new ClientToolRegistry();
    registerProjectTools(tools, () => ctx);
    return { tools, fs, second };
  }

  /** Each way an agent has named a project other than by its id. */
  const wrongWays = (second: string): Array<readonly [string, string]> => [
    ["the project's own folder", `${PROJECTS}/${second}`],
    ["the same folder written the Windows way", `${PROJECTS}/${second}`.replace(/\//g, "\\")],
    ["the folder a project was saved to", SAVED_AS],
    ["a folder on another drive", "E:\\Footage\\My Film"],
    ["a project's name", "Teaser"],
    ["a name with a space", "My Film"],
    ["an id no project has", "teaser"],
    ["a step out of the projects", "../proj_active"],
    ["nothing", ""],
  ];

  function expectTheWayToNameOne(tool: string, result: unknown, what: string): void {
    const r = result as Any;
    expect(r?.ok, `${tool} given ${what}`).toBe(false);
    const error = String(r?.error);
    expect(error, `${tool} given ${what}`).toMatch(/\bmanage_project with action 'list'/);
    expect(error, `${tool} given ${what}`).not.toMatch(OFFERS_A_PATH);
  }

  it("manage_project's open refuses each wrong way, a call it cannot read included, and says how", async () => {
    const { tools, fs, second } = await walk();
    for (const [what, project] of wrongWays(second))
      expectTheWayToNameOne(
        "open",
        await tools.run("manage_project", { action: "open", project_id: project }),
        what,
      );
    // It names a project by project_id alone, so a call it cannot read is a project named the wrong way.
    const unread: Array<readonly [string, unknown]> = [
      ["a path parameter", { action: "open", path: SAVED_AS }],
      ["an id parameter", { action: "open", id: SAVED_ID }],
      ["a folder beside the project", { action: "open", project_id: SAVED_ID, folder: SAVED_AS }],
      // An agent that learnt the parameter before it was project_id.
      ["the parameter's old name", { action: "open", project: SAVED_ID }],
      ["no arguments object", null],
      ["a list for arguments", [SAVED_ID]],
    ];
    for (const [what, args] of unread)
      expectTheWayToNameOne("open", await tools.run("manage_project", args as Any), what);
    expect((await readRegistry(fs)).activeProjectId).toBe("proj_active");
  });

  it("manage_project's rename and duplicate refuse each wrong way, say how, and change nothing", async () => {
    const { tools, fs, second } = await walk();
    const before = await readRegistry(fs);
    for (const [what, project] of wrongWays(second).filter(([, ref]) => ref)) {
      expectTheWayToNameOne(
        "rename",
        await tools.run("manage_project", {
          action: "rename",
          project_id: project,
          name: "Renamed",
        }),
        what,
      );
      expectTheWayToNameOne(
        "duplicate",
        await tools.run("manage_project", { action: "duplicate", project_id: project }),
        what,
      );
    }
    // Nothing renamed, nothing copied: the folder that used to stand for a project no longer does.
    expect(await readRegistry(fs)).toEqual(before);
  });

  it("with no project open, rename and duplicate told of none say so and how to name one", async () => {
    const { fs } = await walk();
    const before = await readRegistry(fs);
    const tools = new ClientToolRegistry();
    registerProjectTools(tools, () => ({
      store: new ProjectStoreAccess("", fs),
      runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
    }));
    for (const [args, verb] of [
      [{ action: "rename", name: "Renamed" }, "rename"],
      [{ action: "duplicate" }, "duplicate"],
    ] as const) {
      const result = await tools.run("manage_project", args);
      expectTheWayToNameOne(verb, result, "no project while none is open");
      expect(String((result as Any).error)).toMatch(new RegExp(`^no project to ${verb}\\. `));
    }
    expect(await readRegistry(fs)).toEqual(before);
  });

  it("the project saved to a folder of the user's opens by the id manage_project's list gives", async () => {
    const { tools } = await walk();
    const listed = (await tools.run("manage_project", { action: "list" })) as Any;
    const teaser = listed.projects.find((p: Any) => p.name === "Teaser");
    expect(teaser?.id).toBe(SAVED_ID);
    expect(
      await tools.run("manage_project", { action: "open", project_id: teaser.id }),
    ).toMatchObject({
      ok: true,
      id: SAVED_ID,
      name: "Teaser",
    });
  });

  // A conformance walk over the catalog, so a tool or an action that comes to take a project is held to the same.
  it("every tool that takes a project refuses a folder, a name and an unknown id that way, and its text offers no path", async () => {
    const { tools, second } = await walk();
    const takers = toolDefinitions().filter(
      (tool) => tool.status !== "withdrawn" && (tool.parameters as Any)?.properties?.project_id,
    );
    // The walk found the tools it must, so a catalog read that finds none cannot pass.
    expect(takers.map((tool) => tool.name)).toEqual(expect.arrayContaining(["manage_project"]));
    for (const tool of takers) {
      expect(tools.has(tool.name), `${tool.name} takes a project; walk it`).toBe(true);
      const properties = (tool.parameters as Any).properties;
      // A tool with actions is walked once per action that acts on a project, each one its catalog offers.
      const actions: ReadonlyArray<string | undefined> = properties.action
        ? (ACTS_ON_A_PROJECT[tool.name] ?? [])
        : [undefined];
      expect(actions.length, `${tool.name}: name its actions that take a project`).toBeGreaterThan(
        0,
      );
      if (properties.action)
        expect(properties.action.enum).toEqual(expect.arrayContaining([...actions]));
      const required = Object.fromEntries(
        ((tool.parameters?.required ?? []) as string[])
          .filter((name) => name !== "project_id" && name !== "action")
          .map((name) => [name, "Renamed"]),
      );
      // rename needs a name before it reads the project; the others take one or ignore it.
      const named = properties.name ? { name: "Renamed" } : {};
      for (const action of actions)
        for (const project of [`${PROJECTS}/${second}`, SAVED_AS, "Teaser", "teaser"])
          expectTheWayToNameOne(
            action ? `${tool.name} ${action}` : tool.name,
            await tools.run(tool.name, {
              ...required,
              ...named,
              ...(action ? { action } : {}),
              project_id: project,
            }),
            project,
          );
      expect(tool.description ?? "", tool.name).not.toMatch(OFFERS_A_PATH);
      expect(
        String((tool.parameters as Any).properties.project_id.description ?? ""),
        tool.name,
      ).not.toMatch(OFFERS_A_PATH);
    }
  });

  // The evals' stand-ins (eval/studio.ts) answer the agent in place of these tools, so a case that
  // names a project the wrong way grades the agent against the app's refusal, never the rig's own.
  it("the evals' stand-ins refuse each wrong way in the real tools' words", async () => {
    const { tools, second } = await walk();
    const studio = new ClientToolRegistry();
    registerStudioStubs(studio, emptyStudioState());
    for (const [what, project] of [...wrongWays(second), ["an id neither holds", "proj_nope"]]) {
      const calls: Array<Record<string, unknown>> = [
        { action: "open", project_id: project },
        // Given no project, these two act on the open one.
        ...(project
          ? [
              { action: "rename", project_id: project, name: "Renamed" },
              { action: "duplicate", project_id: project },
            ]
          : []),
      ];
      for (const args of calls) {
        const real = (await tools.run("manage_project", args)) as Any;
        expect(real?.ok, `${String(args.action)} given ${what}`).toBe(false);
        expect(
          await studio.run("manage_project", args),
          `${String(args.action)} given ${what}`,
        ).toEqual(real);
      }
    }
  });

  // Every action the catalog offers, so an action added to the tool and not to the stand-in fails here.
  it("the evals' stand-ins answer each action in the real tool's shape, with no path", async () => {
    const { tools } = await walk();
    const studio = new ClientToolRegistry();
    registerStudioStubs(studio, emptyStudioState());
    const keysOf = (r: unknown) => Object.keys(r as object).sort();
    const asked: Readonly<
      Record<string, readonly [Record<string, unknown>, Record<string, unknown>]>
    > = {
      list: [{}, {}],
      current: [{}, {}],
      open: [{ project_id: SAVED_ID }, { project_id: "proj_teaser" }],
      create: [
        { name: "Teaser cut", aspect: "16:9", fps: 24 },
        { name: "Teaser cut", aspect: "16:9", fps: 24 },
      ],
      rename: [
        { project_id: SAVED_ID, name: "Teaser v2" },
        { project_id: "proj_teaser", name: "Teaser v2" },
      ],
      duplicate: [
        { project_id: SAVED_ID, name: "Teaser copy" },
        { project_id: "proj_teaser", name: "Teaser copy" },
      ],
    };
    const offered = (
      toolDefinitions().find((tool) => tool.name === "manage_project")?.parameters as Any
    ).properties.action.enum as string[];
    expect(Object.keys(asked).sort()).toEqual([...offered].sort());
    for (const [action, [realArgs, studioArgs]] of Object.entries(asked)) {
      const real = (await tools.run("manage_project", { action, ...realArgs })) as Any;
      const standIn = (await studio.run("manage_project", { action, ...studioArgs })) as Any;
      expect(real?.ok, action).toBe(true);
      expect(standIn?.ok, action).toBe(true);
      expect(keysOf(standIn), action).toEqual(keysOf(real));
      expect(keysOf(standIn), action).not.toContain("path");
      if (Array.isArray(real.projects))
        expect(keysOf(standIn.projects[0]), action).toEqual(keysOf(real.projects[0]));
      if (real.canvas) expect(standIn.canvas, action).toEqual(real.canvas);
    }
  });
});

describe("settings / rename close-gate fence (reviewer blocker 1)", () => {
  afterEach(async () => resetTestDocuments());

  it("REFUSES set_project_settings once the document's gate is CLOSING (settings vs closed gate)", async () => {
    const { ctx, fs } = await mkCtx();
    const doc = registerTestDocument(ACTIVE); // proj_active is OPEN as a document -> settings commits through its gate
    await doc.gate.beginClose(); // the project began closing -> admission closed
    // Now that the canvas change goes through the TIMELINE, the fence is the timeline
    // commit guard: it refuses instead of throwing, but the write still must not land.
    const r = (await setProjectSettingsTool({ width: 720, height: 1280 }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("closed");
    const tl = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/timeline.json`));
    expect(tl.canvas.width).toBe(1080); // the timeline never moved
    const pj = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`));
    expect(pj.settings.canvas.width).toBe(1080); // and the mirror was never reached
  });

  it("REJECTS manage_project's rename once the document's gate is CLOSING", async () => {
    const { ctx, fs } = await mkCtx();
    const doc = registerTestDocument(ACTIVE);
    await doc.gate.beginClose();
    await expect(renameProjectTool({ name: "Nope" }, ctx)).rejects.toBeInstanceOf(
      ProjectClosingError,
    );
    expect(JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`)).name).toBe(
      "Active",
    ); // name unchanged
  });
});

describe("set_project_settings", () => {
  // The tool edits the ACTIVE timeline, so it commits through the open document's
  // gate — these tests need one registered.
  beforeEach(() => {
    registerTestDocument(ACTIVE);
  });
  afterEach(async () => resetTestDocuments());

  // The merge this guards: set_project_settings used to write ONLY project.json's
  // "default canvas for new timelines". There is no create_timeline tool, so nothing
  // ever read it — the model got "ok" while the video was untouched. It is now the ONE
  // canvas tool and must change the ACTIVE timeline; project.json only mirrors it.
  it("resizes the ACTIVE TIMELINE, and mirrors it into project.json", async () => {
    const { ctx, fs } = await mkCtx();
    const r = (await setProjectSettingsTool({ width: 720, height: 1280 }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.resolution).toBe("720x1280");
    expect(r.fps).toBe(30); // fps kept from current
    await flushTestDocuments(); // the commit reaches disk on the document's autosave
    const tl = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/timeline.json`));
    expect(tl.canvas.width).toBe(720); // the thing that renders/exports
    expect(tl.canvas.height).toBe(1280);
    const pj = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`));
    expect(pj.settings.canvas).toEqual({ width: 720, height: 1280, fps: 30 }); // mirror, not a separate truth
  });

  it("changes fps on the TIMELINE and rescales clip frames (the work the old tool never did)", async () => {
    const { ctx, fs } = await mkCtx();
    await fs.writeTextFile(
      `${ACTIVE}/internals/timeline.json`,
      JSON.stringify({
        units: "frames",
        canvas: { width: 1080, height: 1920, fps: 30 },
        tracks: [
          {
            id: "v1",
            kind: "video",
            z: 1,
            clips: [{ id: "a", media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }],
          },
        ],
      }),
    );
    const r = (await setProjectSettingsTool({ fps: 60 }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.changed).toContain("fps");
    await flushTestDocuments();
    const tl = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/timeline.json`));
    expect(tl.canvas.fps).toBe(60);
    // 2s at 30fps must still be 2s at 60fps — the clip doubles in frames.
    expect(tl.tracks[0].clips[0].timeline_out).toBe(120);
    const pj = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`));
    expect(pj.settings.canvas.fps).toBe(60);
  });

  it("leaves project.json untouched when the canvas change itself is refused", async () => {
    const { ctx, fs } = await mkCtx();
    const tiny = (await setProjectSettingsTool({ width: 1, height: 1 }, ctx)) as Any;
    expect(tiny.ok).toBe(false);
    const pj = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`));
    expect(pj.settings.canvas).toEqual({ width: 1080, height: 1920, fps: 30 });
  });

  it("rejects a lone dimension, and refuses a below-minimum canvas", async () => {
    const { ctx } = await mkCtx();
    const lone = (await setProjectSettingsTool({ width: 0 }, ctx)) as Any;
    expect(lone.ok).toBe(false);
    expect(String(lone.error)).toContain("together");
    // The 1x1 hole: a positive-but-absurd size used to be accepted here too.
    const tiny = (await setProjectSettingsTool({ width: 1, height: 1 }, ctx)) as Any;
    expect(tiny.ok).toBe(false);
    expect(String(tiny.error)).toContain("64");
  });

  it("coerces AGREEING aspect_ratio + quality + explicit width/height to the exact dims, silently", async () => {
    const { ctx } = await mkCtx();
    // 1:1 + 1080p + 1080x1080 all describe the same square -> use the exact dims, no complaint.
    const r = (await setProjectSettingsTool(
      { aspect_ratio: "1:1", quality: "1080p", width: 1080, height: 1080 },
      ctx,
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.resolution).toBe("1080x1080");
    expect(r.note).toBeUndefined();
  });

  it("coerces to width/height when the aspect_ratio disagrees, with a note", async () => {
    const { ctx } = await mkCtx();
    // 16:9 (1.78) vs a 1:1 frame -> explicit dims win; the ignored aspect is noted (no reject).
    const r = (await setProjectSettingsTool(
      { aspect_ratio: "16:9", width: 1080, height: 1080 },
      ctx,
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.resolution).toBe("1080x1080");
    expect(String(r.note)).toContain("aspect_ratio");
    expect(String(r.note)).toContain("ignored");
  });

  it("keeps the TIMELINE change when mirroring it into project.json fails", async () => {
    // The two writes are not one transaction. The timeline edit is the one the user
    // asked for and is already committed + undoable, so a failed mirror must NOT be
    // reported as a failed resize — it must say so and leave the video correct.
    const { ctx, fs } = await mkCtx();
    const spy = vi
      .spyOn(ProjectRegistry.prototype, "updateProject")
      .mockRejectedValueOnce(new Error("ENOSPC: no space left on device"));

    const r = (await setProjectSettingsTool({ width: 1280, height: 720 }, ctx)) as Any;
    expect(r.ok).toBe(true); // the resize DID happen
    expect(r.resolution).toBe("1280x720");
    expect(String(r.note)).toContain("ENOSPC"); // and the failure is named, not swallowed
    expect(String(r.note)).toContain("timeline is correct");

    await flushTestDocuments();
    const tl = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/timeline.json`));
    expect(tl.canvas.width).toBe(1280); // the video really is 1280x720
    const pj = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`));
    expect(pj.settings.canvas.width).toBe(1080); // the mirror is stale, as reported
    spy.mockRestore();
  });

  it("re-syncs the stale mirror on the next successful call", async () => {
    // The mirror is derived, so a transient failure must not need manual repair.
    const { ctx, fs } = await mkCtx();
    const spy = vi
      .spyOn(ProjectRegistry.prototype, "updateProject")
      .mockRejectedValueOnce(new Error("transient"));
    await setProjectSettingsTool({ width: 1280, height: 720 }, ctx);
    spy.mockRestore();

    const r = (await setProjectSettingsTool({ fps: 24 }, ctx)) as Any;
    expect(r.ok).toBe(true);
    await flushTestDocuments();
    const pj = JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`));
    expect(pj.settings.canvas).toEqual({ width: 1280, height: 720, fps: 24 }); // caught up
  });

  it("coerces to width/height when the quality preset disagrees, with a note", async () => {
    const { ctx } = await mkCtx();
    // 1920x1080 has a 1080px short edge, but quality says 720p -> dims win; quality noted.
    const r = (await setProjectSettingsTool(
      { quality: "720p", width: 1920, height: 1080 },
      ctx,
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.resolution).toBe("1920x1080");
    expect(String(r.note)).toContain("quality");
    expect(String(r.note)).toContain("ignored");
  });
});

describe("manage_project rename", () => {
  it("renames the current project in project.json + registry", async () => {
    const { ctx, fs } = await mkCtx();
    const r = (await renameProjectTool({ name: "Renamed" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.id).toBe("proj_active");
    expect(JSON.parse(await fs.readTextFile(`${ACTIVE}/internals/project.json`)).name).toBe(
      "Renamed",
    );
    expect((await readRegistry(fs)).projects.find((p: Any) => p.id === "proj_active").name).toBe(
      "Renamed",
    );
  });

  it("writes the registry rename through the locked updateRegistry, not a raw write (F9)", async () => {
    const { ctx, fs } = await mkCtx();
    // The registry half of the rename must go through the per-registry lock so a
    // concurrent register/setActive/delete can't lose it (R10 class).
    const spy = vi.spyOn(ProjectRegistry.prototype, "updateRegistry");
    const r = (await renameProjectTool({ name: "Locked" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1); // exactly the registry rename (updateProject uses its own lock)
    expect((await readRegistry(fs)).projects.find((p: Any) => p.id === "proj_active").name).toBe(
      "Locked",
    );
    spy.mockRestore();
  });

  it("requires a name", async () => {
    const { ctx } = await mkCtx();
    expect(((await renameProjectTool({}, ctx)) as Any).ok).toBe(false);
  });

  it("errors on a missing explicit project", async () => {
    const { ctx } = await mkCtx();
    const r = (await renameProjectTool({ name: "x", project_id: "ghost" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("project not found");
  });
});

describe("manage_project duplicate", () => {
  it("copies the current project into a fresh one and the user keeps editing the original", async () => {
    const { ctx, fs } = await mkCtx();
    const r = (await duplicateProjectTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.name).toBe("Active copy");
    expect(await fs.exists(`${PROJECTS}/${r.id}/internals/timeline.json`)).toBe(true); // media copied
    const pj = JSON.parse(await fs.readTextFile(`${PROJECTS}/${r.id}/internals/project.json`));
    expect(pj.id).toBe(r.id);
    expect(pj.name).toBe("Active copy");
    // The copy is a backup in the project list (owner decision, 2026-10-05). Nobody switches to
    // it: the app's active project, which MCP and the project list read, still names the one
    // being edited. It used to name the copy while the screen and the agent stayed put.
    const reg = await readRegistry(fs);
    expect(reg.projects.map((p: Any) => p.id)).toContain(r.id);
    expect(reg.activeProjectId).toBe("proj_active");
    expect(((await listProjectsTool({}, ctx)) as Any).active_project_id).toBe("proj_active");
  });

  it("copying ANOTHER project does not switch to it either", async () => {
    const { ctx, fs } = await mkCtx();
    const other = (await newProjectTool({ name: "Other" }, ctx)) as Any;
    await ProjectRegistry.fromProjectDir(ACTIVE, fs).setActive("proj_active"); // the user's view
    const r = (await duplicateProjectTool({ project_id: other.id }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(await fs.exists(`${PROJECTS}/${r.id}/internals/project.json`)).toBe(true);
    expect((await readRegistry(fs)).activeProjectId).toBe("proj_active");
  });

  it("the copy never inherits the original's lock", async () => {
    const { ctx, fs } = await mkCtx();
    // Someone else has the original open right now: the original must keep warning, the copy
    // (which nobody has open) must not claim to be open somewhere.
    await fs.writeTextFile(
      `${ACTIVE}/internals/.lock`,
      JSON.stringify({ instance: "another-machine", at: Date.now() }),
    );
    const r = (await duplicateProjectTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(await foreignProjectLock(fs, ACTIVE)).not.toBeNull();
    expect(await foreignProjectLock(fs, `${PROJECTS}/${r.id}`)).toBeNull();
    expect(await fs.exists(`${PROJECTS}/${r.id}/internals/.lock`)).toBe(false);
  });

  it("tells the model it is still editing the original", async () => {
    const { ctx } = await mkCtx();
    const r = (await duplicateProjectTool({ name: "backup" }, ctx)) as Any;
    expect(r.note).toContain('"Active"');
    expect(r.note).toContain('"backup"');
    expect(r.note).not.toMatch(/set active|make it active|now active|switched to/i);
  });

  it("errors on a missing explicit project", async () => {
    const { ctx } = await mkCtx();
    const r = (await duplicateProjectTool({ project_id: "ghost" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("project not found");
  });

  it("does NOT copy the regeneratable derived cache (internals/cache) — authoritative only (invariant 29)", async () => {
    const { ctx, fs } = await mkCtx();
    await fs.writeTextFile(`${ACTIVE}/library/media_a.mp4`, "authoritative-bytes"); // owned media
    await fs.writeTextFile(`${ACTIVE}/internals/cache/gemini/enc.mp4`, "regeneratable"); // derived cache
    await fs.writeTextFile(`${ACTIVE}/internals/cache/downloads/dl.mp4`, "regeneratable");
    const r = (await duplicateProjectTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    const dup = `${PROJECTS}/${r.id}`;
    // Authoritative state IS copied...
    expect(await fs.exists(`${dup}/internals/timeline.json`)).toBe(true);
    expect(await fs.exists(`${dup}/library/media_a.mp4`)).toBe(true);
    // ...but the derived cache is NOT (it rebuilds on demand).
    expect(await fs.exists(`${dup}/internals/cache`)).toBe(false);
    expect(await fs.exists(`${dup}/internals/cache/gemini/enc.mp4`)).toBe(false);
    expect(await fs.exists(`${dup}/internals/cache/downloads/dl.mp4`)).toBe(false);
  });
});

describe("delete_project", () => {
  it("refuses to delete the currently-open project", async () => {
    const { ctx } = await mkCtx();
    const r = (await deleteProjectTool({ project: "proj_active" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("currently open");
  });

  it("deletes another project and reassigns active", async () => {
    const { ctx, fs } = await mkCtx();
    const b = (await newProjectTool({ name: "Doomed" }, ctx)) as Any;
    await ProjectRegistry.fromProjectDir(ACTIVE, fs).setActive(b.id); // b was open last
    const r = (await deleteProjectTool({ project: b.id }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.deleted).toBe(true);
    expect(await fs.exists(`${PROJECTS}/${b.id}`)).toBe(false);
    expect(r.active_project_id).not.toBe(b.id); // reassigned away from the deleted active
  });

  it("requires a project id", async () => {
    const { ctx } = await mkCtx();
    const r = (await deleteProjectTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("never defaults");
  });

  it("errors when the project does not exist", async () => {
    const { ctx } = await mkCtx();
    const r = (await deleteProjectTool({ project: "ghost" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("project not found");
  });
});

describe("project-id containment (R1)", () => {
  const TRAVERSAL = ["../../evil", "..", "../secret", "..\\..\\evil", "a/b"];

  it("manage_project's open rejects every traversal-shaped ref and never leaves the projects root", async () => {
    const { ctx, fs } = await mkCtx();
    for (const ref of TRAVERSAL) {
      const r = (await openProjectTool({ project_id: ref }, ctx)) as Any;
      expect(r.ok).toBe(false);
    }
    // the active project is untouched by the refused opens (no escape / no switch)
    expect((await readRegistry(fs)).activeProjectId).toBe("proj_active");
  });

  it("manage_project's rename + duplicate reject a traversal-shaped ref", async () => {
    const { ctx } = await mkCtx();
    expect(
      ((await renameProjectTool({ name: "x", project_id: "../../evil" }, ctx)) as Any).ok,
    ).toBe(false);
    expect(((await duplicateProjectTool({ project_id: "../../evil" }, ctx)) as Any).ok).toBe(false);
  });

  it("ProjectRegistry.deleteProject refuses an unsafe id without touching the filesystem", async () => {
    const { fs } = await mkCtx();
    const reg = ProjectRegistry.fromProjectDir(ACTIVE, fs);
    const before = await readRegistry(fs);
    const r = await reg.deleteProject("../../proj_active");
    expect(r.deleted).toBe(false);
    expect((await readRegistry(fs)).projects).toEqual(before.projects); // registry unchanged
    expect(await fs.exists(ACTIVE)).toBe(true); // the real dir was never removed
  });
});

describe("get_project_state", () => {
  it("surfaces project.json config", async () => {
    const { ctx } = await mkCtx();
    const r = (await getProjectStateTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.project_id).toBe("proj_active");
    expect(r.model_id).toBe("gpt-x");
    expect(r.name).toBe("Active");
    expect(r.canvas).toEqual({ width: 1080, height: 1920, fps: 30 });
  });

  it("hands the model no path into the project, only media_refs", async () => {
    // The model addresses project media by media_ref; an absolute path is only ever for
    // media that lives OUTSIDE the project. This used to list internals/cache/{downloads,audio}
    // — a directory manage_project's duplicate deliberately does not copy — as if it were the inventory.
    const { ctx, fs } = await mkCtx();
    await fs.writeTextFile(`${ACTIVE}/internals/cache/downloads/a.mp4`, "x");
    await fs.writeTextFile(`${ACTIVE}/internals/cache/audio/vo.wav`, "x");
    await fs.writeTextFile(
      `${ACTIVE}/internals/library.json`,
      JSON.stringify({
        version: 1,
        clips: [{ id: "media_dl", path: "library/media_dl.mp4", filename: "a.mp4", kind: "video" }],
      }),
    );
    const r = (await getProjectStateTool({}, ctx)) as Any;
    expect(r.downloads).toBeUndefined();
    expect(r.audio).toBeUndefined();
    // Assert on the whole payload, not the two fields I happen to remember: any future field
    // carrying an internals path fails here too.
    expect(JSON.stringify(r)).not.toContain("internals");
    // The download is still reachable — as the ref every other tool takes.
    expect(r.library).toEqual([
      { media_ref: "media_dl", filename: "a.mp4", kind: "video", folder: null },
    ]);
  });

  it("reports the library, so an imported asset is not invisible to the model", async () => {
    // The reported failure: a user attached a reference video, the tool answered with two
    // empty CACHE folders, and the model told them "there's nothing to append from the
    // project library yet" and asked them to re-send their own assets.
    const { ctx, fs } = await mkCtx();
    await fs.writeTextFile(
      `${ACTIVE}/internals/library.json`,
      JSON.stringify({
        version: 1,
        clips: [
          {
            id: "media_abc123",
            path: "library/media_abc123.mp4",
            filename: "ref.mp4",
            kind: "video",
            folder: "B-roll",
          },
        ],
      }),
    );
    const r = (await getProjectStateTool({}, ctx)) as Any;
    expect(r.library_count).toBe(1);
    expect(r.library[0]).toMatchObject({
      media_ref: "media_abc123",
      filename: "ref.mp4",
      kind: "video",
      folder: "B-roll",
    });
  });

  it("says when the library list is capped instead of letting it read as complete", async () => {
    const { ctx, fs } = await mkCtx();
    const clips = Array.from({ length: 75 }, (_, i) => ({
      id: `media_${i}`,
      path: `library/media_${i}.mp4`,
      filename: `${i}.mp4`,
      kind: "video",
    }));
    await fs.writeTextFile(
      `${ACTIVE}/internals/library.json`,
      JSON.stringify({ version: 1, clips }),
    );
    const r = (await getProjectStateTool({}, ctx)) as Any;
    expect(r.library_count).toBe(75);
    expect(r.library.length).toBeLessThan(75);
    expect(r.library_truncated).toMatch(/library_op/);
  });

  it("reports an empty library as empty, not as absent", async () => {
    const { ctx } = await mkCtx();
    const r = (await getProjectStateTool({}, ctx)) as Any;
    expect(r.library).toEqual([]);
    expect(r.library_count).toBe(0);
    expect(r.library_truncated).toBeUndefined();
    expect(Object.keys(r)).not.toContain("importing"); // nothing importing: the result is what it always was
  });

  // UJ-088: the state block the app reads for the model's first message is this result; an empty library read as "no media" while the person's files came in.
  it("names the files still being imported beside an empty-looking library, and drops them when they settle", async () => {
    const { ctx } = await mkCtx();
    let open!: () => void;
    const hold = new Promise<void>((res) => (open = res));
    const batch = withImportBatch(ACTIVE, [`D:/shoot/a.mp4`, `D:/shoot/b.mp4`], () => hold);
    try {
      const during = (await getProjectStateTool({}, ctx)) as Any;
      expect(during.library).toEqual([]);
      expect(during.library_count).toBe(0);
      expect(during.importing).toEqual([{ name: "a.mp4" }, { name: "b.mp4" }]);
    } finally {
      open();
      await batch;
      resetImportBatches();
    }
    expect(Object.keys((await getProjectStateTool({}, ctx)) as Any)).not.toContain("importing");
  });

  it("names a file whose drop begins in the middle of the library read: it is in neither the list nor the registry's first look otherwise", async () => {
    const { ctx } = await mkCtx();
    const store = ctx.store as Any;
    const real = store.listClips.bind(store);
    let open!: () => void;
    const hold = new Promise<void>((res) => (open = res));
    let batch: Promise<unknown> = Promise.resolve();
    store.listClips = async () => {
      const clips = await real(); // the library as it was a moment ago
      batch = withImportBatch(ACTIVE, ["D:/shoot/just-dropped.mp4"], () => hold);
      return clips;
    };
    try {
      const r = (await getProjectStateTool({}, ctx)) as Any;
      expect(r.library).toEqual([]);
      expect(r.importing).toEqual([{ name: "just-dropped.mp4" }]);
    } finally {
      open();
      await batch;
      resetImportBatches();
    }
  });

  it("errors without a context", async () => {
    expect(((await getProjectStateTool({}, null)) as Any).ok).toBe(false);
  });
});

describe("project tools — edge cases", () => {
  it("get_project_state falls back to defaults with no project.json", async () => {
    const { ctx, fs } = await mkCtx();
    fs.files.delete(`${ACTIVE}/internals/project.json`);
    const r = (await getProjectStateTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.project_id).toBe("proj_active");
    expect(r.model_id).toBe("");
    expect(r.name).toBeNull();
    expect(r.canvas).toBeNull();
  });

  it("manage_project's open refuses a project's directory path and opens it by its id", async () => {
    const { ctx } = await mkCtx();
    const b = (await newProjectTool({ name: "PathOpen" }, ctx)) as Any;
    const byPath = (await openProjectTool({ project_id: `${PROJECTS}/${b.id}` }, ctx)) as Any;
    expect(byPath.ok).toBe(false); // refs, never paths (art-daddy/backlog#745)
    expect(String(byPath.error)).toContain("manage_project with action 'list'");
    const r = (await openProjectTool({ project_id: b.id }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.id).toBe(b.id);
  });

  it("manage_project's duplicate honours an explicit name", async () => {
    const { ctx } = await mkCtx();
    const r = (await duplicateProjectTool({ name: "Clone X" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.name).toBe("Clone X");
  });

  it("treats a corrupt registry as empty", async () => {
    const { ctx, fs } = await mkCtx();
    await fs.writeTextFile(REGISTRY, "{ not json");
    const r = (await listProjectsTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.active_project_id).toBeNull();
    expect(r.projects).toEqual([]);
  });
});
