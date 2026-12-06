// What the two top-level MCP lanes (mcpAllTools, mcpBehaviour) share: asking the app's page a question, and a run's
// account of what it made, so that it removes that and nothing else.
//
// The dev app keeps its projects in the owner's own projects folder (the qa skill, rule 6: never open, change or delete
// another project). So a run removes only the projects the app's replies said it created for this run and that were in
// neither the project list nor the projects folder before the run, whatever any other project is called. After the
// clean-up it checks, in every mode, that each of them is gone from the folder and from the project list, and the lane
// fails when one is not. It never writes the project list (projects.json) and never opens a project: which project the
// owner's app opens next is his decision (art-daddy/backlog#465), so a run reports the active project before and after,
// and warns when it changed.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { root, sleep, waitFor } from "./webdriver.mjs";

/** Run an async function body in the app's page (WebDriver's sync execute cannot wait) and return its value.
 *  The body sees `args`. */
export async function inPage(s, body, args = [], timeout = 60_000) {
  const key = `__mcpLane${Math.random().toString(36).slice(2)}`;
  await s.exec(
    `const args = arguments[0];
     window[${JSON.stringify(key)}] = { pending: true };
     (async () => { ${body} })().then(
       (value) => { window[${JSON.stringify(key)}] = { value }; },
       (error) => { window[${JSON.stringify(key)}] = { error: String(error) }; },
     );
     return true;`,
    [args],
  );
  let answer;
  await waitFor(
    async () => {
      answer = await s.exec(`return window[${JSON.stringify(key)}] ?? null;`);
      return answer && !answer.pending;
    },
    { timeout, label: "the page's answer" },
  );
  if (answer.error) throw new Error(answer.error);
  return answer.value;
}

const MENU_BAR =
  "return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'File');";

/** Whether the app holds a signed-in session, asked of the page: only with one does the MCP bridge fetch the shared
 *  system prompt (src/mcp/instructions.ts). `{ ok: true, value }` only for a boolean the page gave; a probe that failed,
 *  or an answer that is not a boolean, is `{ ok: false, error }`, never a guess. */
export async function probeSession(s) {
  try {
    const value = await inPage(s, "return (await import('/src/api/auth.ts')).hasSession();");
    if (typeof value === "boolean") return { ok: true, value };
    return {
      ok: false,
      error: `the page answered ${JSON.stringify(value) ?? "nothing"}, not true or false`,
    };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

/** How the shared system prompt (the in-app agent's) opens. */
const SHARED_PROMPT = "You are ArtDaddy";

/** The instructions checks that apply, chosen only from what is known. Driving the app over WebDriver, the page has to
 *  answer whether the app holds a session: a probe that failed is a failed check and selects neither branch, and only a
 *  verified `false` selects the checks for a session-less app. Attached to an app the lane did not start there is no
 *  page to ask, so the shared prompt is required. Returns `{ checks: [{ label, pass, detail }], note }`. */
export function instructionsChecks({ webdriver, probe, instructions }) {
  const shared = instructions.includes(SHARED_PROMPT);
  const carried = `${instructions.length} chars, ${shared ? "with" : "without"} the shared prompt`;
  const carriesShared = {
    label: "instructions carry the shared system prompt, not a local summary",
    pass: shared && instructions.length > 2000,
    detail: carried,
  };
  if (!webdriver)
    return {
      checks: [
        {
          ...carriesShared,
          detail: `${carried}; attached, so there is no page to ask whether the app holds a session`,
        },
      ],
    };
  const asked = "the page answers whether the app holds a session";
  if (!probe?.ok)
    return {
      checks: [
        {
          label: asked,
          pass: false,
          detail: `${probe?.error ?? "no answer"} (the instructions are ${carried}: without that answer neither is known to be right)`,
        },
      ],
    };
  const answered = { label: asked, pass: true, detail: probe.value ? "it does" : "it does not" };
  if (probe.value) return { checks: [answered, carriesShared] };
  return {
    note: "skip the shared system prompt: this app holds no signed-in session, so its instructions are its own sections only",
    checks: [
      answered,
      {
        label: "a session-less app sends its own sections, not a piece of the shared prompt",
        pass: !shared && instructions.startsWith("# Projects"),
        detail: `${instructions.length} chars: ${instructions.slice(0, 60)}`,
      },
    ],
  };
}

/** Remove projects through the app's own removal, which takes the folder and the project-list entry together. The app
 *  never removes the project it has open, so the page goes to the start screen first (that opens nothing). Each id is
 *  removed on its own, so one that fails does not keep the others: the answer says, per id, what the app threw. */
export async function removeThroughApp(s, ids) {
  await s.exec("location.assign('/'); return true;");
  await sleep(2500);
  await waitFor(() => s.exec(MENU_BAR), { label: "the start screen" });
  return inPage(
    s,
    `const { useProjects } = await import('/src/store/projects.ts');
     const answers = [];
     for (const id of args[0]) {
       try {
         await useProjects.getState().removePermanently(id);
         answers.push({ id });
       } catch (e) {
         answers.push({ id, error: String((e && e.message) || e) });
       }
     }
     return answers;`,
    [ids],
  );
}

/** What the app's project ids are made of (src/tools/dataRoot.ts isSafeProjectId): never a path. */
const PROJECT_ID = /^[a-z0-9_]{1,64}$/;
const RUN_ID = /^[a-z0-9]{4,16}$/;

/** A run id no other run has: the time in base 36 and two random bytes. ARTDADDY_MCP_LANE_RUN sets it instead, for a
 *  test that has to know the run's project names before it starts; nothing the clean-up does relies on it being unique. */
export function newRunId(env = process.env) {
  const fixed = env.ARTDADDY_MCP_LANE_RUN;
  if (fixed === undefined || fixed === "")
    return `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
  if (!RUN_ID.test(fixed))
    throw new Error(
      `ARTDADDY_MCP_LANE_RUN must be 4 to 16 lowercase letters or digits, not ${JSON.stringify(fixed)}`,
    );
  return fixed;
}

/** How the app starts the id of a project of this name (src/tools/project.ts slugify; the id adds `_` and six hex
 *  digits). */
export const idStemOf = (name) =>
  (
    String(name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "project"
  ).slice(0, 32);

/** The project list beside the projects folder (src/tools/dataRoot.ts registryPath). */
export const projectListFile = (projectsRoot) =>
  path.join(path.dirname(projectsRoot), "projects.json");

/** The project list (its active project, and the ids it lists with any folder it recorded for them) and the names in
 *  the projects folder, read only. The app replaces the list whole, so a list that will not parse is read again a few
 *  times before this gives up; a list that does not exist yet is an empty one. */
export async function readProjects(projectsRoot) {
  const file = projectListFile(projectsRoot);
  let list = null;
  let error = "";
  for (let i = 0; i < 5 && !list; i++) {
    if (i) await sleep(200);
    try {
      list = existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : { activeProjectId: null, projects: [] };
    } catch (e) {
      error = String(e?.message ?? e);
    }
  }
  if (!list || typeof list !== "object")
    throw new Error(`the project list ${file} cannot be read: ${error || "not an object"}`);
  const entries = (Array.isArray(list.projects) ? list.projects : []).filter(
    (e) => typeof e?.id === "string",
  );
  return {
    file,
    activeProjectId: typeof list.activeProjectId === "string" ? list.activeProjectId : null,
    ids: new Set(entries.map((e) => e.id)),
    paths: new Map(
      entries.filter((e) => typeof e.path === "string" && e.path).map((e) => [e.id, e.path]),
    ),
    folders: new Set(existsSync(projectsRoot) ? readdirSync(projectsRoot) : []),
  };
}

const shown = (id) => id ?? "none";

/** One lane run's account of what it made. */
export class LaneRun {
  /** Read the project list and the projects folder before the run makes anything, and name the run. */
  static async start({ lane, projectsRoot, runId = newRunId(), reportDir, log = console.log }) {
    const before = await readProjects(projectsRoot);
    const run = new LaneRun({ lane, projectsRoot, runId, before, reportDir, log });
    log(
      `run ${run.runId}: its projects are named ${run.name}...; before it, the project list holds ${before.ids.size} entries and its active project is ${shown(before.activeProjectId)} (read only; art-daddy/backlog#465)`,
    );
    return run;
  }

  constructor({ lane, projectsRoot, runId, before, reportDir, log = console.log }) {
    if (!RUN_ID.test(runId))
      throw new Error(
        `a run id is 4 to 16 lowercase letters or digits, not ${JSON.stringify(runId)}`,
      );
    this.lane = lane;
    this.runId = runId;
    this.name = `sweep_${lane}_${runId}`;
    this.stem = idStemOf(this.name);
    this.projectsRoot = projectsRoot;
    this.before = before;
    this.started = new Date().toISOString();
    this.reportDir =
      reportDir ??
      path.join(root, "reports", "qa", "mcp", `${lane}-${this.started.replace(/[:.]/g, "-")}`);
    this.log = log;
    /** The projects the app's replies said it created for this run: `{ id, via }`. */
    this.created = [];
    /** Files and folders this run made outside the projects folder: `{ file, via }`. */
    this.files = [];
    /** Where the project list said each of this run's projects lives, read before they were removed. */
    this.homes = new Map();
    /** What a removal through the app answered when it failed: `{ attempt, id?, error }`. */
    this.removalErrors = [];
    /** Whatever keeps the run from vouching for its clean-up. */
    this.problems = [];
    this.removedThroughApp = false;
  }

  /** Record a project that the app's reply says it created for this run, and return its id. Only such an id is ever
   *  removed. One that was in the project list or the projects folder before the run is not this run's, whoever's it is:
   *  it stays, the run says so, and null is returned. No id (the call failed) records nothing: its own check says so. */
  noteCreated(id, via) {
    if (id === undefined || id === null || id === "") return null;
    if (typeof id !== "string" || !PROJECT_ID.test(id)) {
      this.problems.push(
        `${via} answered ${JSON.stringify(id)}, which is no project id: nothing is removed for it`,
      );
      return null;
    }
    if (this.before.ids.has(id) || this.before.folders.has(id)) {
      this.problems.push(
        `${via} answered ${id}, which was there before this run: it is not this run's, so it stays`,
      );
      return null;
    }
    if (!this.created.some((c) => c.id === id)) this.created.push({ id, via });
    return id;
  }

  /** Record a file or folder this run made outside the projects folder; it is removed at the end. One that was there
   *  before (`existedBefore`) is not this run's: it stays, and the run says so. One that is not there records nothing. */
  noteFile(file, via, existedBefore) {
    if (existedBefore) {
      this.problems.push(`${via} wrote ${file}, which was there before this run: it stays`);
      return;
    }
    if (existsSync(file) && !this.files.some((f) => f.file === file))
      this.files.push({ file, via });
  }

  get ids() {
    return this.created.map((c) => c.id);
  }

  /** What is left of project `id`: a folder (where the app puts it, or where the list recorded it) or a list entry. */
  remains(id, list) {
    const dirs = [path.join(this.projectsRoot, id), this.homes.get(id), list.paths.get(id)];
    return { id, folder: dirs.some((d) => d && existsSync(d)), entry: list.ids.has(id) };
  }

  /** Remove this run's projects through the app; `remove(ids)` answers per id (`{ id, error? }`). What is still there
   *  after the first try gets one more a few seconds later (a file the app was still writing); a page that failed as a
   *  whole is not tried again, since a second try through it fails the same way. */
  async removeProjects(remove) {
    if (!this.ids.length) return;
    this.removedThroughApp = true;
    try {
      const list = await readProjects(this.projectsRoot);
      for (const id of this.ids) if (list.paths.has(id)) this.homes.set(id, list.paths.get(id));
    } catch {
      /* the check at the end reads the list again, and fails the run if it still cannot */
    }
    let todo = this.ids;
    for (let attempt = 1; attempt <= 2 && todo.length; attempt++) {
      if (attempt > 1) await sleep(3000);
      try {
        for (const answer of (await remove(todo)) ?? [])
          if (answer?.error)
            this.removalErrors.push({ attempt, id: answer.id, error: answer.error });
      } catch (e) {
        this.removalErrors.push({ attempt, error: String(e?.message ?? e) });
        return;
      }
      const list = await readProjects(this.projectsRoot).catch(() => null);
      if (!list) return;
      todo = todo.filter((id) => {
        const r = this.remains(id, list);
        return r.folder || r.entry;
      });
    }
  }

  /** At the end, once the app has quit: remove the files this run made, check that every project and file it made is
   *  gone (a project from the projects folder AND the project list), report the active project before and after, and
   *  write the report. `ok` is false when anything this run made is still there, when a project appeared under this
   *  run's name with no reply naming it, or when a reply named something that was there before. A changed active
   *  project is reported and warned about, never a failure (art-daddy/backlog#465). */
  async finish({ mode, extra = {} } = {}) {
    for (const f of this.files) {
      try {
        rmSync(f.file, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (e) {
        f.error = String(e?.message ?? e);
      }
    }
    let after = null;
    try {
      after = await readProjects(this.projectsRoot);
    } catch (e) {
      this.problems.push(`after the run, ${e.message}: what this run made cannot be checked`);
    }
    const left = after
      ? this.ids.map((id) => this.remains(id, after)).filter((r) => r.folder || r.entry)
      : [];
    const filesLeft = this.files.filter((f) => existsSync(f.file));
    const appeared = after
      ? [...new Set([...after.ids, ...after.folders])].filter(
          (id) =>
            id.startsWith(this.stem) &&
            !this.before.ids.has(id) &&
            !this.before.folders.has(id) &&
            !this.ids.includes(id),
        )
      : [];
    const ok = !left.length && !filesLeft.length && !appeared.length && !this.problems.length;
    const activeBefore = this.before.activeProjectId;
    const activeAfter = after ? after.activeProjectId : null;
    const changed = !!after && activeAfter !== activeBefore;

    const log = this.log;
    log(`\n--- clean-up of run ${this.runId} ---`);
    if (!this.created.length && !this.files.length)
      log("  this run made no project and no file to remove");
    for (const c of this.created) {
      const l = left.find((x) => x.id === c.id);
      if (!l) {
        if (after)
          log(`  ok   ${c.id} (${c.via}) is gone from the projects folder and the project list`);
        continue;
      }
      const still = [l.folder && "its folder", l.entry && "its project-list entry"]
        .filter(Boolean)
        .join(" and ");
      const said = this.removalErrors
        .filter((e) => !e.id || e.id === c.id)
        .map((e) => e.error)
        .join("; ");
      const why =
        mode === "attach"
          ? "; attached to an app this lane did not start, it cannot remove its projects: remove it in the app"
          : said
            ? `; the app said: ${said}`
            : this.removedThroughApp
              ? ""
              : "; it was never removed through the app";
      log(
        `  FAIL ${c.id} (${c.via}): ${still} ${l.folder && l.entry ? "are" : "is"} still there${why}`,
      );
    }
    for (const f of this.files)
      log(
        filesLeft.includes(f)
          ? `  FAIL ${f.file} (${f.via}) is still there${f.error ? `: ${f.error}` : ""}`
          : `  ok   ${f.file} (${f.via}) is gone`,
      );
    for (const id of appeared)
      log(
        `  FAIL ${id} appeared under this run's name, but no reply named it: it is not removed, so a person has to look`,
      );
    for (const p of this.problems) log(`  FAIL ${p}`);
    log(
      `  active project (projects.json activeProjectId, read only): before ${shown(activeBefore)}, after ${after ? shown(activeAfter) : "unreadable"}`,
    );
    if (changed)
      log(
        `  WARNING art-daddy/backlog#465: the active project changed from ${shown(activeBefore)} to ${shown(activeAfter)}, so the owner's app opens ${shown(activeAfter)} next. This lane does not write projects.json or open another project to put it back: the owner decides that on #465. It is not a failure of the lane.`,
      );

    const report = {
      lane: this.lane,
      run: this.runId,
      name: this.name,
      mode,
      started: this.started,
      ended: new Date().toISOString(),
      projectsRoot: this.projectsRoot,
      projectList: this.before.file,
      activeProjectId: {
        before: activeBefore,
        after: after ? activeAfter : "unreadable",
        changed,
        ...(changed ? { warning: "art-daddy/backlog#465" } : {}),
      },
      projectListEntries: { before: this.before.ids.size, after: after ? after.ids.size : null },
      created: this.created,
      removedThroughApp: this.removedThroughApp,
      removalErrors: this.removalErrors,
      left,
      files: this.files.map((f) => ({ ...f, left: filesLeft.includes(f) })),
      appeared,
      problems: this.problems,
      cleanupOk: ok,
      ...extra,
    };
    try {
      mkdirSync(this.reportDir, { recursive: true });
      const file = path.join(this.reportDir, "report.json");
      writeFileSync(file, JSON.stringify(report, null, 2));
      log(`  report: ${file}`);
    } catch (e) {
      log(`  the report could not be written: ${e.message}`);
    }
    return { ok, report };
  }
}
