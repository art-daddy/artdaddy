// That a project was asked about its shape (timeline/canvasQuestion.ts) is kept in its project.json: it goes where the project goes, and a
// question never costs a project anything else in that file. Judged by the bytes on a disk in memory.
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProjectDisk } from "../test/projectDisk";
import { makeRunner, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { packProject } from "../timeline/pack";
import type { ClientToolContext } from "./context";
import {
  canvasAskedRound,
  renameProjectTool,
  saveCanvasAsked,
  setProjectSettingsTool,
} from "./project";
import { joinPath, ProjectStoreAccess } from "./store";

const DATA = "C:/data/ArtDaddy";
const DIR = `${DATA}/projects/proj_1`;
const FILE = `${DIR}/internals/project.json`;
const CANVAS = { width: 1080, height: 1920, fps: 30 };
const SAVED = {
  id: "proj_1",
  name: "Holiday",
  schemaVersion: 1,
  createdAt: "2026-12-01T10:00:00.000Z",
  modifiedAt: "2026-12-02T10:00:00.000Z",
  settings: { canvas: CANVAS, grade: "warm" },
  from_a_newer_app: { kept: [1, 2, 3] },
};

function computer(projectJson: string = JSON.stringify(SAVED)) {
  const disk = new ProjectDisk();
  disk.put(
    `${DATA}/projects.json`,
    JSON.stringify({
      version: 1,
      activeProjectId: "proj_1",
      projects: [{ id: "proj_1", name: "Holiday", path: DIR }],
    }),
  );
  disk.put(FILE, projectJson);
  disk.put(
    `${DIR}/internals/timeline.json`,
    JSON.stringify({
      units: "frames",
      canvas: CANVAS,
      tracks: [{ id: "v1", kind: "video", z: 1, clips: [] }],
    }),
  );
  return {
    disk,
    read: async () => JSON.parse(await disk.readTextFile(FILE)) as Record<string, unknown>,
    /** The project, opened: what was kept in memory the last time is gone. */
    open: (dir = DIR) =>
      ({
        store: new ProjectStoreAccess(dir, disk),
        runner: makeRunner(() => ({ code: 0, stdout: "", stderr: "" })),
      }) as unknown as ClientToolContext,
  };
}

afterEach(() => resetTestDocuments());

describe("that a project was asked", () => {
  it("is kept beside everything else in its file, and stays when the project is renamed or reshaped", async () => {
    const { open, read } = computer();
    expect(await canvasAskedRound(open())).toBeNull();
    await saveCanvasAsked(open(), 7);
    expect(await read()).toEqual({ ...SAVED, canvas_question: { round: 7 } });

    expect(await renameProjectTool({ name: "Summer" }, open())).toMatchObject({ ok: true });
    registerTestDocument(DIR);
    const wide = { width: 1920, height: 1080, fps: 24 };
    const reshaped = await setProjectSettingsTool(wide, open());
    expect(reshaped.ok, JSON.stringify(reshaped)).toBe(true);
    expect(await read()).toMatchObject({
      name: "Summer",
      settings: { canvas: wide, grade: "warm" },
      canvas_question: { round: 7 },
    });
    expect(await canvasAskedRound(open())).toBe(7);
  });

  it.each(["the answer", "the new name"])(
    "is not lost to another change saved in the same moment, nor the other way round: %s first",
    async (which) => {
      const answer = (ctx: ClientToolContext) => saveCanvasAsked(ctx, 7);
      const rename = (ctx: ClientToolContext) => renameProjectTool({ name: "Summer" }, ctx);
      const [first, second] = which === "the answer" ? [answer, rename] : [rename, answer];
      // The second one starts a step later each time, until the first is through before it starts: every way the two can overlap.
      let together = true;
      for (let steps = 0; together && steps < 1000; steps++) {
        const { open, read } = computer();
        const ctx = open();
        let through = false;
        const started = first(ctx).then(() => {
          through = true;
        });
        for (let i = 0; i < steps; i++) await Promise.resolve();
        together = !through;
        await Promise.all([started, second(ctx)]);
        expect(await read(), `started ${steps} steps later`).toMatchObject({
          name: "Summer",
          canvas_question: { round: 7 },
        });
      }
      expect(together).toBe(false);
    },
  );

  it("goes with the project to another folder or another computer, in a copy or a packed project", async () => {
    const here = computer();
    await saveCanvasAsked(here.open(), 7);
    const copies = { copied: here.disk.snapshot(DIR), packed: new Map<string, Uint8Array>() };
    const { zip } = await packProject(here.open().store);
    expect(strFromU8(unzipSync(zip)["internals/project.json"])).toContain("canvas_question");
    for (const [name, bytes] of Object.entries(unzipSync(zip)))
      copies.packed.set(`${DIR}/${name}`, bytes);

    for (const [how, files] of Object.entries(copies)) {
      const there = computer();
      const moved = "D:/Videos/From a friend";
      for (const [path, bytes] of files)
        there.disk.put(joinPath(moved, path.slice(DIR.length)), bytes);
      expect(await canvasAskedRound(there.open(moved)), how).toBe(7);
    }
  });

  it.each(["", '{"id": "proj_1", "na', "null", "[]", '"text"', "{}"])(
    "is only remembered until the project closes when project.json holds %j, which is left as it is",
    async (broken) => {
      const { disk, open } = computer(broken);
      const ctx = open();
      expect(await canvasAskedRound(ctx)).toBeNull();
      await saveCanvasAsked(ctx, 7).catch(() => undefined);
      expect(await canvasAskedRound(ctx)).toBe(7);
      expect(await disk.readTextFile(FILE)).toBe(broken);
      expect([...disk.snapshot(DIR).keys()].sort()).toEqual([
        FILE,
        `${DIR}/internals/timeline.json`,
      ]);
      expect(await canvasAskedRound(open())).toBeNull();
    },
  );

  it("is remembered until the project closes when the disk takes no more", async () => {
    const { disk, open, read } = computer();
    const ctx = open();
    vi.spyOn(disk, "writeTextFile").mockRejectedValue(new Error("the disk is full"));
    await saveCanvasAsked(ctx, 7).catch(() => undefined);
    expect(await canvasAskedRound(ctx)).toBe(7);
    expect(await read()).toEqual(SAVED);
  });
});
