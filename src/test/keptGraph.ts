/** A command, plan or graph without what art-daddy/backlog#1100 added to it: `-reinit_filter:v 0` before a probed, upright video input and
 *  `eval=frame` on its pad. The command guards pinned before that fix take these two out, so that their hashes still hold the rest byte for byte. */
export function withoutKeptGraph<T>(value: T): T {
  if (typeof value === "string")
    return value.replaceAll(":color=black@0:eval=frame", ":color=black@0") as T;
  if (Array.isArray(value))
    return value
      .filter(
        (item, at) =>
          !(item === "-reinit_filter:v" && value[at + 1] === "0") &&
          !(item === "0" && value[at - 1] === "-reinit_filter:v"),
      )
      .map(withoutKeptGraph) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withoutKeptGraph(item)]),
    ) as T;
  return value;
}
