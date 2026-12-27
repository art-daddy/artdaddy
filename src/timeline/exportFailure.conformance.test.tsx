// Every way an export can fail that the app can name has one reason, one sentence and one set of buttons, and the assistant is told
// the same (art-daddy/backlog#85, art-daddy/backlog#792). Two walks hold that.
//
// The first ends a real export with every reason there is (FAILURE_REASONS: a new one fails here until test/failureTexts.ts has a
// text for it) and compares what the card offers with what the assistant is told, when it asks and when it is woken.
//
// The second reads every text the app itself can end an export with, out of the app process's Rust and the page's TypeScript. Each
// one whose words name a cause stands below under the reason it means, or under why the cause is nothing the person can do anything
// about, and the rule (api/exportReason.ts) must read it as that. So it fails for a text that would reach the person as "Something
// went wrong while exporting.", and for one that would reach them as the wrong cause.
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
import { FAILURE_TEXTS, lostOnAMac, REASONS_WITHOUT_TEXT } from "../test/failureTexts";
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
const ABOUT_THE_PLACE: readonly ExportReasonCode[] = [
  "storage_unavailable",
  "storage_full",
  "not_at_destination",
  "destination_unread",
];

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

/** Texts that name a cause the person is told, each under the reason it MEANS. The lists are written from what a text says and where
 *  the app says it, never from what the rule makes of it. `{...}` stands where a value goes. */
const MEANS: Readonly<Partial<Record<ExportReasonCode, readonly string[]>>> = {
  source_unavailable: [
    "a source file could not be read",
    "copy export source is unavailable",
    "copy source unavailable",
    "export dependency is unavailable at admission",
    "media offline: clip {} uses '{}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.",
    "still generating — {} is not ready yet. Export once it finishes.",
    "{} is not in the library. media_refs take library ids (media_...); import a file first.",
    "{} is offline: its file was moved or deleted. Relink it in the library, then export again.",
    "{} media files are offline ({}). Relink them in the library, then export again.",
  ],
  source_changed: [
    "copied artifact differs from the admitted library source",
    "copy source changed before execution",
    "copy source changed; recovery refused",
    "export dependency changed during rendering",
    "export source changed; recovery refused",
  ],
  storage_unavailable: [
    "could not make the folder ",
    "export destination is already reserved",
    "file is leased by an active export through another path",
    "native output flush failed",
    "native output write failed",
    "path is leased by an active export",
    "scratch is leased by an active export",
    "the destination file could not be opened",
    "the finished file could not be saved",
    "the folder for the finished file could not be used",
  ],
  not_at_destination: ["the finished file is not at its destination"],
  destination_unread: ["the destination could not be read"],
  size_limit: [
    "export has no temporary capacity for its pending output",
    "export scratch budget already exceeded",
    "export scratch budget exceeded before write",
    "export scratch entry budget exceeded",
    "export workspace allocation budget exceeded before write",
    "export workspace allocation budget exceeded by retained scratch",
    "export workspace already exceeds its allocation budget",
    "export workspace already exceeds its temporary budget",
    "export workspace budget exceeded before write",
    "export workspace budget exceeded by retained scratch",
    "export workspace directory budget exceeded",
    "export workspace entry budget exceeded before infrastructure creation",
    "export workspace entry budget exceeded before write",
    "export workspace entry budget exceeded by retained infrastructure",
    "export workspace entry budget exceeded by retained scratch",
    "native output capacity exceeded: offset={offset}, bytes={}, cap={}",
    "pending output exceeds its allocation budget",
    "render staged text budget exceeded",
    "render staging entry budget exceeded",
    "streaming partition count exceeds its native handle budget",
  ],
  time_limit: [
    "export stopped: it had not started making progress after {} min (stalled)",
    "export stopped: it made no new picture for {} min although the PC stayed busy (stalled)",
    "export stopped: it made no picture in {} min although the PC stayed busy (stalled)",
    "export stopped: it made no progress for {} min (stalled)",
    "render execution deadline expired before worker start",
    "render execution deadline expired; worker group stopped",
    "render execution deadline has already expired",
  ],
  too_many_clips: [
    "continuous audio mix exceeds the native command budget; active-source audio scheduling is required",
    "export dependency count exceeds admission budget",
    "export dependency count exceeds journal budget",
    "render command exceeds the safe process command-line limit",
    "this timeline has too many clips to render in one pass on this computer ({} inputs). Render a shorter section, or combine clips first.\n{}",
    "too many simultaneous source inputs at project frame {} for the safe render command/native reader budget",
  ],
  picture_unreadable: [
    "render aborted: '{}' could not be decoded into a picture. It may be damaged or not fully downloaded; replace it, or convert it to JPEG or PNG and import that.",
    "render aborted: '{}' could not be drawn into a picture. It may have been changed or damaged since it was imported; replace it.",
    "render aborted: '{}' {}.",
  ],
  verification_failed: [
    "export artifact changed while hashing",
    "export artifact identity changed",
    "export artifact identity differs",
    "export artifact identity differs at publication",
    "export artifact identity differs from the verified one",
    "export artifact is empty or not a file",
    "export artifact path changed during publication verification",
    "export artifact was not played through since the app was opened",
    "ffprobe returned malformed artifact metadata",
    "finished-file verification failed:",
    "finished-file verification failed: the finished file does not play as planned ({why})",
    "finished-file verification failed: the finished file is damaged",
    "rendered artifact has no supported output contract; export again with the current client",
    "rendered audio could not be validated: {}",
    "rendered audio failed validation ({})",
    "rendered video could not be validated: {}",
    "rendered video failed validation ({})",
    "streaming artifact identity is unavailable",
    "the finished file could not be checked",
  ],
  interrupted: [
    "export was interrupted before initial entry ownership was confirmed; existing entries are retained without adoption or deletion",
    "export was interrupted before its render plan was retained; export again",
    "export was interrupted before anybody was told that it failed; export again",
  ],
};

/** Texts whose words name a cause that is not the person's: "Something went wrong while exporting." and Try again are the truth about
 *  them. */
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
    "private export infrastructure namespace changed; restart is required",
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
    "native job has a malformed execution deadline",
    "native output data peer capacity exceeded",
    "native output sink is unavailable",
    "native render work root is unavailable",
    "render execution deadline overflow",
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
  "why the app did not start a failed export again: the card keeps that export's own failure": [
    "restart sources changed: a file this export reads is not what its first attempt read",
    "the branding this export would carry changed after it began, so it was not started again by itself",
    "the file at the chosen name changed after this export began, so it was not started again by itself",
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

  it("has the reason its words name, and no other", () => {
    /** The reasons a text may be read as: the one it means, or the two that name nothing. */
    const due = new Map<string, readonly ExportReasonCode[]>();
    for (const texts of Object.values(NOT_THE_PERSONS))
      for (const text of texts) due.set(text, NAMES_NOTHING);
    for (const [reason, texts] of Object.entries(MEANS))
      for (const text of texts) {
        expect(due.has(text), `listed twice: ${text}`).toBe(false);
        due.set(text, [reason as ExportReasonCode]);
      }

    const naming = said
      .map((one) => ({ ...one, read: reasonOfError(one.text) }))
      .filter(({ text, read }) => NAMES_A_CAUSE.test(text) || !NAMES_NOTHING.includes(read));
    const line = ({ where, text, read }: (typeof naming)[number]) => `${where}: ${text} (${read})`;
    expect(
      naming.filter(({ text }) => !due.has(text)).map(line),
      "says a cause and stands in neither list: put it under what it means",
    ).toEqual([]);
    expect(
      naming.filter(({ text, read }) => !due.get(text)?.includes(read)).map(line),
      "read as another cause than the one it stands under: teach api/exportReason.ts",
    ).toEqual([]);
    const found = new Set(naming.map(({ text }) => text));
    expect(
      [...due.keys()].filter((text) => !found.has(text)),
      "listed, but no longer said",
    ).toEqual([]);
  });

  // The person can name a file anything, and a Mac lets a name hold a colon, so also the very words the app process opens its account
  // of a failure with. A name says nothing of what happened.
  it("is no reason where it is the name of a file the export did not find", () => {
    const named = Object.values(MEANS)
      .flat()
      .map((text) => text.split("\n", 1)[0].replaceAll("/", " "));
    const texts = ["no space left on device", ...named]
      .flatMap((name) =>
        ["", "native render failed: ", "native streaming render failed: "].map(
          (opening) => opening + name,
        ),
      )
      .map((name) => lostOnAMac(`${name}.mp4`));
    expect(texts).toContain(lostOnAMac("native render failed: no space left on device.mp4"));
    expect(texts.filter((text) => reasonOfError(text) !== "source_unavailable")).toEqual([]);
    expect(texts.filter((text) => limitThatFired(text, {}) !== undefined)).toEqual([]);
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
