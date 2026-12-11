// Documents a case's person keeps on their computer, outside the project (a PDF, a Word file,
// subtitles): read_file reads them by the absolute path the case's prompt names. The real tool
// answers, over a disk that holds these files beside the run's own project, so a reply has the real
// tool's shape and words. Nothing is written anywhere: the files live only in this run's memory.
import { agentToolContext } from "../tools/agentStore";
import type { ClientToolContext } from "../tools/context";
import { readFileTool } from "../tools/read/readFile";
import type { ClientToolRegistry } from "../tools/registry";
import { ProjectStoreAccess, type DirEntry, type FsLike } from "../tools/store";

export type CaseDocuments = Readonly<Record<string, () => Uint8Array | string>>;

const key = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** The project's own disk, with the case's documents laid over it. */
class DocumentsDisk implements FsLike {
  private readonly files = new Map<string, Uint8Array>();
  constructor(
    private readonly base: FsLike,
    documents: CaseDocuments,
  ) {
    for (const [path, make] of Object.entries(documents)) {
      const made = make();
      this.files.set(key(path), typeof made === "string" ? new TextEncoder().encode(made) : made);
    }
  }
  private file(p: string): Uint8Array | undefined {
    return this.files.get(key(p));
  }
  private isFolder(p: string): boolean {
    const k = `${key(p)}/`;
    return [...this.files.keys()].some((f) => f.startsWith(k));
  }
  async exists(p: string): Promise<boolean> {
    return this.file(p) !== undefined || this.isFolder(p) || this.base.exists(p);
  }
  async readTextFile(p: string): Promise<string> {
    const f = this.file(p);
    return f ? new TextDecoder().decode(f) : this.base.readTextFile(p);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const f = this.file(p);
    if (f) return f;
    if (!this.base.readBytes) throw new Error(`ENOENT ${p}`);
    return this.base.readBytes(p);
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    const f = this.file(p);
    if (f) return { isDirectory: false, size: f.length };
    if (this.isFolder(p)) return { isDirectory: true, size: 0 };
    if (!this.base.stat) throw new Error(`ENOENT ${p}`);
    return this.base.stat(p);
  }
  async readDir(p: string): Promise<DirEntry[]> {
    if (!this.isFolder(p)) return this.base.readDir ? this.base.readDir(p) : [];
    const k = `${key(p)}/`;
    const names = new Map<string, boolean>();
    for (const f of this.files.keys()) {
      if (!f.startsWith(k)) continue;
      const rest = f.slice(k.length).split("/");
      names.set(rest[0], rest.length > 1 || names.get(rest[0]) === true);
    }
    return [...names].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
  writeTextFile(p: string, c: string): Promise<void> {
    return this.base.writeTextFile(p, c);
  }
  mkdir(p: string): Promise<void> {
    return this.base.mkdir(p);
  }
}

/** Answer read_file with the real tool, over the project's disk and the case's documents. */
export function useDocuments(
  registry: ClientToolRegistry,
  ctx: ClientToolContext,
  documents: CaseDocuments,
): void {
  const disk = new DocumentsDisk(ctx.store.fsForProjectRegistry(), documents);
  const store = new ProjectStoreAccess(ctx.store.projectDir, disk);
  registry.register("read_file", (args) =>
    readFileTool(args, agentToolContext({ ...ctx, store, surface: "app" })),
  );
}
