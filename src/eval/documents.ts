// What read_file finds in a case. The app's own tool answers (tools/read/readFile.ts) over a disk held in memory: the
// page get_page saved, the files of the case's footage, the documents its person keeps on their computer (a PDF, a Word
// file, subtitles). So a folder is listed, a document is read, media is sent to the media tools, and a path with
// nothing at it is not found, each in the app's own shape and words.
//
// This computer's own disk answers in two places only: inside the run's project (a long reply kept in its cache, its
// chat), and for a long reply Copilot saved to a file, whose path its agent then asks for. Anywhere else a path holds
// what the case says, whatever this computer has there.
import { agentToolContext } from "../tools/agentStore";
import type { CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { readFileTool } from "../tools/read/readFile";
import type { ClientToolRegistry } from "../tools/registry";
import {
  isAbsolutePath,
  joinPath,
  ProjectStoreAccess,
  type DirEntry,
  type FsLike,
} from "../tools/store";

/** The documents a case's person keeps on their computer, by absolute path. */
export type CaseDocuments = Readonly<Record<string, () => Uint8Array | string>>;

/** Files by path, absolute or in the project: what each holds, or only its size for media, which read_file never opens. */
export type CaseFiles = Readonly<Record<string, (() => Uint8Array | string) | number>>;

interface CaseFile {
  path: string;
  size: number;
  bytes?: Uint8Array;
}

const slashes = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
const key = (p: string): string => slashes(p).toLowerCase();
const absent = (p: string): Error => new Error(`ENOENT ${p}`);

/** Copilot names such a file <ms>-copilot-tool-output-<32 hex>.txt or <ms>-copilot-tool-output-<pid>-<uuid>.txt. */
const COPILOT_SAVED = /\/\d+-copilot-tool-output-[0-9a-f-]+\.txt$/;

class CaseDisk implements FsLike {
  private readonly files = new Map<string, CaseFile>();
  constructor(
    private readonly base: FsLike | null,
    private readonly projectDir: string,
    files: CaseFiles,
  ) {
    for (const [name, held] of Object.entries(files)) {
      const path = slashes(isAbsolutePath(name) ? name : joinPath(projectDir, name));
      if (typeof held === "number") {
        this.files.set(key(path), { path, size: held });
        continue;
      }
      const made = held();
      const bytes = typeof made === "string" ? new TextEncoder().encode(made) : made;
      this.files.set(key(path), { path, size: bytes.length, bytes });
    }
  }
  /** This computer's disk, where it may answer for `p`. */
  private real(p: string): FsLike | null {
    const k = key(p);
    const dir = key(this.projectDir);
    return k === dir || k.startsWith(`${dir}/`) || COPILOT_SAVED.test(k) ? this.base : null;
  }
  /** What the case keeps directly in the folder `p`, spelled as the case spells it. */
  private entries(p: string): DirEntry[] {
    const inside = `${key(p)}/`;
    const depth = inside.split("/").length - 1;
    const found = new Map<string, DirEntry>();
    for (const [k, file] of this.files) {
      if (!k.startsWith(inside)) continue;
      const parts = file.path.split("/");
      const name = parts[depth];
      found.set(name.toLowerCase(), { name, isDirectory: parts.length > depth + 1 });
    }
    return [...found.values()];
  }
  async exists(p: string): Promise<boolean> {
    if (this.files.has(key(p)) || this.entries(p).length) return true;
    return (await this.real(p)?.exists(p)) ?? false;
  }
  async readTextFile(p: string): Promise<string> {
    const bytes = this.files.get(key(p))?.bytes;
    if (bytes) return new TextDecoder().decode(bytes);
    const disk = this.real(p);
    if (!disk) throw absent(p);
    return disk.readTextFile(p);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const bytes = this.files.get(key(p))?.bytes ?? (await this.real(p)?.readBytes?.(p));
    if (!bytes) throw absent(p);
    return bytes;
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    const file = this.files.get(key(p));
    if (file) return { isDirectory: false, size: file.size };
    if (this.entries(p).length) return { isDirectory: true, size: 0 };
    const found = await this.real(p)?.stat?.(p);
    if (!found) throw absent(p);
    return found;
  }
  async readDir(p: string): Promise<DirEntry[]> {
    const own = this.entries(p);
    return own.length ? own : ((await this.real(p)?.readDir?.(p)) ?? []);
  }
  async writeTextFile(p: string, contents: string): Promise<void> {
    await this.real(p)?.writeTextFile(p, contents);
  }
  async mkdir(p: string): Promise<void> {
    await this.real(p)?.mkdir(p);
  }
}

/** Where a stand-in that was given no project keeps its files. */
const NO_PROJECT = "/eval/project";
const NO_RUNNER: CommandRunner = {
  run: () => Promise.reject(new Error("read_file runs no command")),
};

/** The files each run's read_file was given so far, by its registry. */
const GIVEN = new WeakMap<object, CaseFiles>();

/** Answer read_file with the app's own tool over `files`, beside the ones this run was given before. `ctx` is the run's,
 *  for its project on disk; null from a stand-in that has none. */
export function useDocuments(
  registry: ClientToolRegistry,
  ctx: ClientToolContext | null,
  files: CaseFiles,
): void {
  const all = { ...GIVEN.get(registry), ...files };
  GIVEN.set(registry, all);
  const dir = ctx?.store.projectDir ?? NO_PROJECT;
  const store = new ProjectStoreAccess(
    dir,
    new CaseDisk(ctx?.store.fsForProjectRegistry() ?? null, dir, all),
  );
  registry.register("read_file", (args) =>
    readFileTool(
      args,
      agentToolContext({ runner: NO_RUNNER, ...ctx, store, surface: ctx?.surface ?? "app" }),
    ),
  );
}
