// The sweep's record of the projects it makes, for whoever removes them afterwards (the launcher,
// e2e/desktop/uisweep/run.mjs).
//
// The projects folder and the project list are the test builds' (art-daddy/backlog#465), shared by every test build, so a
// clean-up may remove only what this run made, and it must know that by the id the app gave, never by a name prefix or
// by which folders are new: those also match other runs' projects and a person's own dev projects
// (art-daddy/artdaddy#136, review finding 1). So the run writes one JSON line per event, synchronously, the moment it
// happens:
//
//   {"run":"<the launcher's nonce>","event":"creating","name":"<the exact name>","at":"..."}   before Create is pressed
//   {"run":"...","event":"created","name":"...","id":"<the app's id>","at":"..."}             as soon as the app opens it
//
// The id is the app's own reply: the route it opens the new project at. A "creating" with no "created" is a project
// the run may have made without learning its id: it is reported, never guessed at.
import { appendFileSync } from "node:fs";

/** The file the launcher names for this run's record; with none (a run by hand), nothing is recorded. */
export const LEDGER_ENV = "ARTDADDY_UISWEEP_LEDGER";
/** The launcher's nonce for this run: a line with another run's nonce is not this run's. */
export const RUN_ENV = "ARTDADDY_UISWEEP_RUN";

export function ledgerLine(run, event, fields) {
  return `${JSON.stringify({ run, event, ...fields, at: new Date().toISOString() })}\n`;
}

/** This process's writer. A failed write throws: a run that cannot record what it makes must not make it. */
export function ledgerFromEnv(env = process.env) {
  const file = env[LEDGER_ENV] || null;
  const run = env[RUN_ENV] ?? "";
  const write = (event, fields) => {
    if (file) appendFileSync(file, ledgerLine(run, event, fields));
  };
  return {
    file,
    creating: (name) => write("creating", { name }),
    created: (name, id) => write("created", { name, id }),
  };
}

/** What a record says run `run` made: the ids (in order, once each), and the names it began to create but never
 *  recorded an id for. Lines of another run, unreadable lines (a write cut short) and unknown events are only counted. */
export function parseLedger(text, run) {
  const created = [];
  const creating = [];
  let ignored = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e = null;
    try {
      e = JSON.parse(line);
    } catch {
      /* counted below */
    }
    if (!e || typeof e !== "object" || e.run !== run) ignored += 1;
    else if (e.event === "creating" && typeof e.name === "string") creating.push(e.name);
    else if (e.event === "created" && typeof e.id === "string" && e.id)
      created.push({ id: e.id, name: e.name });
    else ignored += 1;
  }
  return {
    ids: [...new Set(created.map((c) => c.id))],
    created,
    unresolved: creating.filter((name) => !created.some((c) => c.name === name)),
    ignored,
  };
}
