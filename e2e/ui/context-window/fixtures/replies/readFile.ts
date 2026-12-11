// Pre-written model rounds that call read_file (art-daddy/backlog#229, decision 7 and the read-file design of
// 11 Dec). The argument names follow the builder's request shape (src/tools/read/types.ts on work/ctxw-readfile:
// offset, limit, find, pages, section) plus the path; `PATH_ARG` is the one place to change if the contract
// lands with another name. The contract is authored in src/contract/catalog.json: read its `read_file` entry on
// the integration branch and keep this file in step.
import { callTools, type Reply } from "../../../agent-and-models/lib/reply";
import { callToolsAt, type WindowOpts } from "./context";

/** The argument that names the file, folder, output_ref or the earlier chat. */
export const PATH_ARG = "path";

export interface ReadArgs {
  offset?: number;
  limit?: number;
  find?: string;
  pages?: string;
  section?: string;
}

export function readArgs(target: string, args: ReadArgs = {}): Record<string, unknown> {
  return { [PATH_ARG]: target, ...args };
}

/** The model reads `target` (a typed path, an attached file's path, an output_ref or the earlier chat). */
export function readsFile(target: string, args: ReadArgs = {}, prose = "I'll read it."): Reply {
  return callTools([{ name: "read_file", arguments: readArgs(target, args) }], prose);
}

/** The same, with the round's window account (for a read that should move the ring). */
export function readsFileAt(target: string, args: ReadArgs, o: WindowOpts): Reply {
  return callToolsAt([{ name: "read_file", arguments: readArgs(target, args) }], o, "Reading it.");
}

/** The model reads the same file twice in one round (two calls): the owner's ruling of 11 Dec 15:41 keeps both
 *  results as they were (no "[outdated]" stub for the first). */
export function readsTwice(target: string, a: ReadArgs, b: ReadArgs): Reply {
  return callTools(
    [
      { name: "read_file", arguments: readArgs(target, a) },
      { name: "read_file", arguments: readArgs(target, b) },
    ],
    "Reading two parts.",
  );
}
