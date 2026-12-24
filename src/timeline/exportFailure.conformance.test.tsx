// Every way an export can fail that the app can name has one reason, one sentence and one set of buttons, and the assistant is told
// the same (art-daddy/backlog#85, art-daddy/backlog#792). Two walks hold that.
//
// The first ends a real export with every reason there is (FAILURE_REASONS: a new one fails here until test/failureTexts.ts has a
// text for it) and compares what the card offers with what the assistant is told, when it asks and when it is woken.
//
// The second reads every text the app itself can end an export with, out of the app process's Rust and the page's TypeScript. It
// fails when one whose words name a cause would reach the person as "Something went wrong while exporting.": then either the rule
// (api/exportReason.ts) learns it, or it is said below why the cause is nothing the person can do anything about.
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAILURE_REASONS, reasonOfError, type ExportReasonCode } from "../api/exportReason";
import type { ExportLimit } from "../api/exportVocabulary";
import ExportCard from "../components/ExportCard";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import type { SettledJob } from "../store/jobNotes";
import { FAILURE_TEXTS, REASONS_WITHOUT_TEXT } from "../test/failureTexts";
import { production, rustFiles, SHELL, strings } from "../test/rustSource";
import { ExportMemFs } from "../test/timelineKit";
import { ProjectStoreAccess } from "../tools/store";
import {
  __resetExportQueue,
  manageExportsTool,
  offerExportRetry,
  submitExport,
  whenExportsSettle,
} from "./exportQueue";
import { plainFailure } from "./exportWords";
import { limitThatFired } from "./nativeDiagnostics";

const woken = vi.hoisted(() => [] as SettledJob[]);
vi.mock("../tools/genJobs", () => ({
  openProjectJobs: async () => ({ begin: async () => "job-1", settle: async () => undefined }),
}));
vi.mock("../store/jobNotes", () => ({
  notifyJobSettled: (_project: string, job: SettledJob) => woken.push(job),
}));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

/** The two reasons that name nothing: the only ones the person may be told "Something went wrong" for. */
const NAMES_NOTHING: readonly ExportReasonCode[] = ["render_failed", "unknown"];
/** The reasons that are about the place the file was going, which another folder helps. */
const ABOUT_THE_PLACE: readonly ExportReasonCode[] = ["storage_unavailable", "storage_full"];

describe("a failed export, whatever its reason", () => {
  beforeEach(() => {
    __resetExportQueue();
    woken.length = 0;
    useExportJob.getState().reset();
    useExportJob.setState({ live: null, finishing: {} });
  });
  afterEach(async () => {
    cleanup();
    await whenExportsSettle();
    __resetExportQueue();
    useEditor.setState({ projectId: null, store: null });
  });

  /** An export asked for in the chat that ends with `text`, and that Try again can start again. */
  async function fail(text: string | undefined): Promise<void> {
    const store = new ProjectStoreAccess("/proj", new ExportMemFs());
    useEditor.setState({ projectId: "p", store });
    const { job_id } = await submitExport({
      store,
      dependencies: [],
      destPath: "/out/film.mp4",
      stagePath: "/out/film.mp4.partial",
      filename: "film.mp4",
      origin: { chatSessionId: "t1", branchId: 0, executionId: 1 },
      run: async () => {
        throw new Error(text);
      },
    });
    offerExportRetry(job_id, async () => ({ ok: true }));
    await whenExportsSettle();
  }

  it.each(FAILURE_REASONS.filter((reason) => !REASONS_WITHOUT_TEXT.includes(reason)))(
    "%s: one sentence, the buttons that fit it, and the same for the assistant",
    async (reason) => {
      await fail(FAILURE_TEXTS[reason]);
      render(<ExportCard />);

      const sentence = screen.getByTestId("export-card-failure").textContent ?? "";
      expect(sentence).not.toBe("");
      expect(/something went wrong/i.test(sentence)).toBe(NAMES_NOTHING.includes(reason));

      const offered = (name: string) => screen.queryByRole("button", { name }) !== null;
      expect(offered("try again film.mp4")).toBe(!/trying again will not help/i.test(sentence));
      expect(offered("save film.mp4 somewhere else")).toBe(ABOUT_THE_PLACE.includes(reason));

      const { exports } = (await manageExportsTool({ action: "list" })) as {
        exports: Array<Record<string, string>>;
      };
      expect(exports).toHaveLength(1);
      expect(exports[0].failure_code).toBe(reason);
      expect(exports[0].failure.startsWith(sentence)).toBe(true);
      expect(woken).toHaveLength(1);
      expect(woken[0]).toMatchObject({ failure_code: reason, failure: exports[0].failure });
    },
  );

  it("says something of its own for every reason that names a cause", () => {
    const named = FAILURE_REASONS.filter((reason) => !NAMES_NOTHING.includes(reason));
    expect(new Set(named.map(plainFailure)).size).toBe(named.length);
  });
});

/** Words that name a cause: no room, too much of something, the memory, the clock, a refusal, a file that is not there, or one that
 *  changed or is damaged. */
const NAMES_A_CAUSE =
  /\b(?:space|disk|capacity|budget|exceeds?|exceeded|too (?:many|much|large|long|big)|memory|deadline|expired|stalled|timed out|denied|permission|read-only|blocked|leased|reserved|missing|gone|offline|not found|unavailable|changed|damaged|corrupt)\b/i;

/** Texts whose words name a cause that is not the person's: "Something went wrong while exporting." and Try again are the truth about
 *  them. One that is reworded, or that the rule learns, leaves the list (the walk says which). */
const NOT_THE_PERSONS: Readonly<Record<string, readonly string[]>> = {
  "the app's own records of its exports": [
    "automatic copy recovery budget exhausted",
    "automatic recovery attempt budget exhausted",
    "copy delivery owner is missing",
    "copy intent changed while this copy was starting; start it again",
    "copy intent is unavailable",
    "copy intent missing",
    "damaged export journal {}: {error}",
    "export delivery owner is missing",
    "export infrastructure allocation budget exceeded",
    "export infrastructure allocation budget exceeded before creation",
    "export infrastructure allocation is unavailable: {error}",
    "export intent changed before dependency binding; retry refused",
    "export journal I/O owner is unavailable",
    "export journal exceeds the bounded loading budget",
    "export journal grew beyond its aggregate recovery budget",
    "export queued duration exceeds its lifetime",
    "export receipt exceeds its eight-MiB recovery budget",
    "export receipt grew beyond its recovery budget",
    "export receipt size changed after admission",
    "export recovery journal exceeds its aggregate admission budget; finish pending follow-ups before exporting",
    "export recovery journal exceeds its native inventory entry budget",
    "export recovery journal exceeds its temporary cleanup entry budget",
    "export recovery-intent budget is full; finish pending follow-ups before exporting",
    "export worker identity changed; recovery refused",
    "initial export entry parent is unavailable for cleanup",
    "legacy staging ownership cannot be upgraded from an unavailable regular file",
    "missing export intent",
    "native execution metadata is reserved",
    "native export journal is unavailable",
    "output capacity has no admitted delivery",
    "output intent is no longer eligible while waiting for temporary capacity",
    "output intent vanished while waiting for temporary capacity",
    "output was cancelled or superseded while waiting for temporary capacity",
    "retained export command identity changed; recovery refused",
  ],
  "what the app could not measure, or was not told": [
    "cgroup identity changed during resource measurement",
    "cgroup memory.max is malformed",
    "cgroup memory.max is outside the supported range",
    "export allocated-size measurement is unavailable on this platform",
    "export allocation-unit measurement is unavailable on this platform",
    "export scratch entry '{}' went missing while it was measured: {error}",
    "file stamps are unavailable on this platform",
    "native output write limit is missing",
    "native output write limit is missing at settlement",
    "native output write limits are unavailable on this platform",
    "native scratch capture byte count missing",
    "native scratch capture limit missing",
    "native scratch capture path missing",
    "owned render worker {pid} has no memory sample",
    "resident memory accounting is unavailable on this platform",
    "resident memory accounting overflow",
    "standard unified cgroup mount is unavailable",
    "unified cgroup membership is unavailable",
  ],
  "the app's own programs, files and switches": [
    "Native output command capacity exceeded",
    "Unknown virtual file or missing data channel",
    "bundled font changed while staging",
    "bundled render font root is unavailable",
    "could not open the shared memory control of the steps: {error}",
    "native output data peer capacity exceeded",
    "native output sink is unavailable",
    "native render work root is unavailable",
    "render scratch cleanup parent is unavailable",
    "render staged input changed before worker admission",
    "render staging request changed or its previous write did not complete",
    "render work root is unavailable for cleanup",
    "steps that run at once need their shared memory control",
    "streaming export transport is unavailable",
    "the render was not started: how the app runs this export changed as it was about to start, and nothing ran. Try again starts it the new way.",
  ],
  "said beside an export that goes on, or before one begins": [
    "brand asset unavailable after backend recovery ({}) — exported unbranded",
    "native render budget: configured_commit={limit}, reported_peak={peak}; peak is accounting, not an exact physical ceiling\\n",
    "on the memory-light route",
    "the export was moved to another folder too many times; choose a folder and export again",
  ],
};

interface Said {
  readonly where: string;
  readonly text: string;
}

/** What the app process says in the code that runs an export, outside its tests and its log; `{...}` stands where a value goes. */
const inRust = (): Said[] =>
  [path.join(SHELL, "jobs.rs"), ...rustFiles(path.join(SHELL, "jobs"))].flatMap((file) =>
    production(file)
      .filter((line) => !/\blog::\w+!/.test(line))
      .flatMap((line) =>
        strings(line).map((text) => ({ where: path.relative(SHELL, file), text })),
      ),
  );

const isSum = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** What the page says in the code that runs an export: every text, whole where it is put together with `+`; `{}` stands where a
 *  value goes. */
const inThePage = (): Said[] =>
  ["render.ts", "exportQueue.ts", "exportItems.ts"].flatMap((where) => {
    const file = path.join(__dirname, where);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.ES2022,
      true,
    );
    const said: Said[] = [];
    const visit = (node: ts.Node): void => {
      const text = ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isSum(node);
      if (text && !isSum(node.parent)) said.push({ where, text: words(node) });
      ts.forEachChild(node, visit);
    };
    visit(source);
    return said;
  });

function words(node: ts.Expression): string {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node))
    return (
      node.head.text +
      node.templateSpans.map((span) => words(span.expression) + span.literal.text).join("")
    );
  if (isSum(node)) return words(node.left) + words(node.right);
  if (ts.isParenthesizedExpression(node)) return words(node.expression);
  return ts.isConditionalExpression(node) ? words(node.whenTrue) : "{}";
}

describe("every text the app itself ends an export with", () => {
  /** Of three words or more: a shorter one is a name, a key or a unit. */
  const said = [...inRust(), ...inThePage()].filter(
    ({ text }) => text.trim().split(/\s+/).length >= 3,
  );

  it("is found, so a walk that sees nothing is not a pass", () => {
    const texts = said.map(({ text }) => text);
    expect(texts).toContain("export workspace budget exceeded before write");
    expect(texts).toContain("export destination is already reserved");
    expect(texts).toContain("render command exceeds the safe process command-line limit");
    expect(texts).toContain("export stopped: it made no progress for {} min (stalled)");
  });

  it("is read as the cause its words name, or is listed as none of the person's", () => {
    const unnamed = said.filter(
      ({ text }) => NAMES_A_CAUSE.test(text) && NAMES_NOTHING.includes(reasonOfError(text)),
    );
    const listed = new Set(Object.values(NOT_THE_PERSONS).flat());
    expect(
      unnamed.filter(({ text }) => !listed.has(text)).map(({ where, text }) => `${where}: ${text}`),
      "teach api/exportReason.ts these, or list them with the reason they are not the person's",
    ).toEqual([]);
    const found = new Set(unnamed.map(({ text }) => text));
    expect(
      [...listed].filter((text) => !found.has(text)),
      "listed, but no longer said or no longer unnamed",
    ).toEqual([]);
  });

  it("tells the person the same limit as the report files", () => {
    const TOLD: Readonly<Partial<Record<ExportLimit, ExportReasonCode>>> = {
      scratch: "size_limit",
      clock: "time_limit",
      os: "memory_limit",
    };
    const apart = said.filter(({ text }) => {
      const limit = limitThatFired(text, {});
      return limit !== undefined && TOLD[limit] !== reasonOfError(text);
    });
    expect(apart.map(({ where, text }) => `${where}: ${text}`)).toEqual([]);
  });
});
