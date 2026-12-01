// The close-time sweeps report why they kept everything, and a report never carries a path: a
// project folder holds the person's name, and a filesystem error or the JSON parser can quote a path
// (a catalog holds the absolute paths of linked media). The report names the project by its id.
import { describe, expect, it, vi } from "vitest";

const reports = vi.hoisted(() => [] as Array<[unknown, Record<string, unknown> | undefined]>);
vi.mock("../observability/sentry", () => ({
  captureError: (error: unknown, context?: Record<string, unknown>) => {
    reports.push([error, context]);
  },
}));

import { ProjectDisk } from "../test/projectDisk";
import { sweepArtifactCache, sweepOwnedMedia } from "./mediaGc";
import { INTERNAL_DIR, joinPath, ProjectStoreAccess, setAsidePath } from "./store";

const HOME = "D:/Private Folder/ArtDaddy";
const ID = "demo_project";
const P = `${HOME}/projects/${ID}`;
const CATALOG = joinPath(P, INTERNAL_DIR, "library.json");
const SESSIONS = joinPath(P, INTERNAL_DIR, "chat", "sessions");
const PUT_AWAY = joinPath(SESSIONS, "c0ffee01.json");
/** A catalog cut short that holds a linked file's absolute path. */
const DAMAGED = `{"version":1,"clips":[{"id":"media_00000000dddd","path":"${HOME}/footage/take.mp4","external":true}`;

const WAYS: Array<[string, (d: ProjectDisk) => void]> = [
  [
    "library.json cannot be read",
    (d) => {
      d.put(CATALOG, "{}");
      const read = d.readTextFile.bind(d);
      d.readTextFile = async (p: string) => {
        if (joinPath(p) === CATALOG) throw new Error(`EACCES: permission denied, open '${p}'`);
        return read(p);
      };
    },
  ],
  ["library.json is damaged", (d) => d.put(CATALOG, DAMAGED)],
  [
    "a damaged copy of library.json is kept aside",
    (d) => d.put(setAsidePath(CATALOG, 1700000000000), DAMAGED),
  ],
  ["a chat put away is damaged", (d) => d.put(PUT_AWAY, DAMAGED)],
  [
    "the chats folder cannot be listed",
    (d) => {
      d.put(PUT_AWAY, "{}");
      const list = d.readDir.bind(d);
      d.readDir = async (p: string) => {
        if (joinPath(p) === SESSIONS)
          throw new Error(`EPERM: operation not permitted, scandir '${p}'`);
        return list(p);
      };
    },
  ],
];

describe.each([
  ["media", sweepOwnedMedia],
  ["cache", sweepArtifactCache],
] as const)("the close-time %s sweep", (_name, sweep) => {
  it.each(WAYS)(
    "when %s, keeps everything and reports it by the project's id, with no path",
    async (_way, damage) => {
      reports.length = 0;
      const d = new ProjectDisk();
      d.put(joinPath(P, "library", "media_00000000eeee.mp4"), "bytes");
      d.put(joinPath(P, INTERNAL_DIR, "cache", "inspect", "mf_00000000eeee.jpg"), "a frame");
      damage(d);
      expect((await sweep(new ProjectStoreAccess(P, d))).removed).toEqual([]);
      expect(reports).toHaveLength(1);
      const [error, context] = reports[0];
      const said = `${(error as Error).name}: ${(error as Error).message} ${JSON.stringify(context)}`;
      expect(said).not.toMatch(/[A-Za-z]:[\\/]/);
      expect(said).not.toContain("Private Folder");
      expect(context?.projectId).toBe(ID);
    },
  );
});
