// An in-memory disk for reading documents through the real project store: bytes and folders, paths
// compared without case as Windows compares them, each file listed under the name it was put with.
import { joinPath, type DirEntry, type FsLike } from "../tools/store";

export class ReadDisk implements FsLike {
  private files = new Map<string, { path: string; bytes: Uint8Array }>();

  private key(p: string): string {
    return joinPath(p).toLowerCase();
  }

  put(p: string, contents: string | Uint8Array): void {
    const bytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
    this.files.set(this.key(p), { path: joinPath(p), bytes });
  }

  private under(dir: string): { path: string; bytes: Uint8Array }[] {
    const k = `${this.key(dir)}/`;
    return [...this.files].filter(([f]) => f.startsWith(k)).map(([, v]) => v);
  }

  async exists(p: string): Promise<boolean> {
    return this.files.has(this.key(p)) || this.under(p).length > 0;
  }

  async readBytes(p: string): Promise<Uint8Array> {
    const f = this.files.get(this.key(p));
    if (!f) throw new Error(`ENOENT ${p}`);
    return f.bytes;
  }

  async readTextFile(p: string): Promise<string> {
    return new TextDecoder().decode(await this.readBytes(p));
  }

  async writeTextFile(p: string, contents: string): Promise<void> {
    this.put(p, contents);
  }

  async rename(from: string, to: string): Promise<void> {
    const f = this.files.get(this.key(from));
    if (!f) throw new Error(`ENOENT ${from}`);
    this.files.delete(this.key(from));
    this.put(to, f.bytes);
  }

  async mkdir(): Promise<void> {}

  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    const f = this.files.get(this.key(p));
    if (f) return { isDirectory: false, size: f.bytes.length };
    if (this.under(p).length) return { isDirectory: true, size: 0 };
    throw new Error(`ENOENT ${p}`);
  }

  async readDir(p: string): Promise<DirEntry[]> {
    const base = joinPath(p).length + 1;
    const names = new Map<string, boolean>();
    for (const f of this.under(p)) {
      const rest = f.path.slice(base).split("/");
      names.set(rest[0], rest.length > 1 || names.get(rest[0]) === true);
    }
    return [...names].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
}
