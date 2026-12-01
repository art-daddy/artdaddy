// A project whose library file was damaged, the way a person meets it (art-daddy/backlog#26 and #95): its
// `internals/library.json` was cut short (a crash or a full disk while it was written). Opening the project says so and
// names the copy kept aside, on every open while that copy is there; closing it deletes none of its media; once the
// person puts the catalog back and removes the copy, the next close cleans up as it does for any project. Judged on the
// screen (the notice) and on the project's folder on disk (the QA shell keeps it in a real folder).
//
// The real app's lane goes further (a healthy twin, the opens and closes timed against it, a damaged put-away chat, the
// library deletes over MCP, Quit and a project switch): e2e/desktop/media-library/cleanup.mjs.
//
//   npm run e2e:ui -- e2e/ui/media-library/damagedCatalog.spec.ts
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import {
  fileMenu,
  fixture,
  notice,
  onDisk,
  openProject,
  ownedFiles,
  savedRows,
  sidecarsDone,
} from "./lib/media";

const PROJECT = "sweep_qa_damaged_catalog";

/** The id the app gives a file: media_ and the first 12 hex digits of its SHA-256. */
const idOf = (file: string): string =>
  `media_${createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12)}`;

/** Every file under the project's `internals/cache`, relative to it. */
function cacheFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    if (!existsSync(abs)) return;
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(abs, e.name), r);
      else out.push(r);
    }
  };
  walk(path.join(dir, "internals", "cache"), "");
  return out.sort();
}

async function closeProject(qa: AgentRig): Promise<void> {
  await fileMenu(qa, /^Close Project$/);
  await qa.page.waitForURL((u) => !u.pathname.startsWith("/p/"), { timeout: 20_000 });
}

interface Report {
  name: string;
  message: string;
  extra: Record<string, unknown> | null;
}

/** The dev build sends no report (src/observability/sentry.ts turns itself off under Vite). So the page gets its own
 *  sentry.ts with one change: `captureError` first writes what it is given (the error's name and message, and the
 *  context after the module's own scrub) to `window.__qaSentry`, then does what it always does. */
async function recordReports(qa: AgentRig): Promise<void> {
  await qa.page.route(/\/src\/observability\/sentry\.ts(\?|$)/, async (route) => {
    const response = await route.fetch();
    const src = await response.text();
    const body = `${src.replace(/export function captureError\(/, "function __qaCaptureError(")}
export function captureError(err, context, ownerId) {
  try {
    (window.__qaSentry ??= []).push({
      name: err && err.name ? String(err.name) : typeof err,
      message: err instanceof Error ? err.message : String(err),
      extra: context ? scrub(context) : null,
    });
  } catch {}
  return __qaCaptureError(err, context, ownerId);
}
`;
    await route.fulfill({ response, body });
  });
}

/** What the cleanup reported since the page loaded (its `project.gc.*` scopes). */
const cleanupReports = (qa: AgentRig): Promise<Report[]> =>
  qa.page.evaluate(() =>
    ((window as unknown as { __qaSentry?: Report[] }).__qaSentry ?? []).filter((r) =>
      /^project\.gc\./.test(String(r.extra?.scope ?? "")),
    ),
  );

/** Close a project whose cleanup must keep everything, and wait until both of its sweeps have said so. */
async function closeKeepingAll(qa: AgentRig): Promise<Report[]> {
  const before = (await cleanupReports(qa)).length;
  await closeProject(qa);
  await expect
    .poll(async () => (await cleanupReports(qa)).slice(before).map((r) => r.extra?.scope), {
      timeout: 30_000,
      message: "the close-time cleanup said why it kept everything",
    })
    .toEqual(["project.gc.sweep", "project.gc.cache"]);
  await sidecarsDone(qa);
  return (await cleanupReports(qa)).slice(before);
}

test.describe("a damaged library file", () => {
  test.setTimeout(240_000);

  test("is named on every open while its copy is kept, its close deletes no media, and once the copy is gone the close cleans up again", async ({
    qa,
  }) => {
    await recordReports(qa);
    const id = await openProject(qa, PROJECT);
    const dir = qa.shell.projectDir(id);
    const files = await onDisk(qa, { "wide.mp4": "rgb_3s.mp4", "room tone.wav": "tone_2s.wav" });
    qa.shell.pickFiles(files);
    await fileMenu(qa, /^Import Media \(copy into project\)…$/);
    await expect(qa.page.getByText("Copied 2/2 file(s) into the project")).toBeVisible({
      timeout: 30_000,
    });
    await expect.poll(async () => (await savedRows(qa, id)).length).toBe(2);
    // The library makes the video's picture in the background: wait for it, so the damaged close has one to keep.
    await expect
      .poll(() => cacheFiles(dir).filter((f) => f.startsWith("posters/")).length, {
        timeout: 60_000,
        message: "the library made the video's picture",
      })
      .toBeGreaterThan(0);
    await sidecarsDone(qa);
    const owned = (await ownedFiles(qa, id)).sort();
    expect(owned).toHaveLength(2);
    await closeProject(qa);
    await sidecarsDone(qa);

    // Bytes an earlier session left behind, which nothing names: a healthy close removes them.
    const leftover = `${idOf(fixture("orange.png"))}.png`;
    copyFileSync(fixture("orange.png"), path.join(dir, "library", leftover));
    // The catalog cut short; the person's own copy of it is what they restore later.
    const catalog = path.join(dir, "internals", "library.json");
    const good = readFileSync(catalog);
    truncateSync(catalog, Math.floor(good.length / 2));
    const cache = cacheFiles(dir);
    expect(cache.length, "the library made its pictures before the damage").toBeGreaterThan(0);

    // Open: the person is told, and told where the damaged file is.
    await qa.reopen(PROJECT);
    await expect(notice(qa.page)).toContainText(
      "This project's library file was damaged, so media it listed may be missing from the library.",
      { timeout: 20_000 },
    );
    const said = await notice(qa.page).innerText();
    const kept = /The damaged file is kept as internals\/(library\.json\.corrupt-\d+)/.exec(
      said,
    )?.[1];
    expect(kept, said).toBeTruthy();
    expect(existsSync(path.join(dir, "internals", kept!)), `${kept} on disk`).toBe(true);
    await expect(notice(qa.page)).toContainText("your media files stay on disk");
    await notice(qa.page).getByRole("button", { name: "Dismiss" }).click();
    await expect(notice(qa.page)).toHaveCount(0);

    // Close: nothing the project holds is deleted, the leftover included. The reports say why by the project's id and
    // the damaged file's name, never where the project is.
    const reports = await closeKeepingAll(qa);
    expect((await ownedFiles(qa, id)).sort()).toEqual([...owned, leftover].sort());
    expect(cacheFiles(dir)).toEqual(expect.arrayContaining(cache));
    for (const r of reports) {
      expect(r.extra?.projectId, JSON.stringify(r)).toBe(id);
      expect(r.extra, JSON.stringify(r)).not.toHaveProperty("projectDir");
      expect(r.message).toBe(`library.json was damaged and is kept aside as ${kept}`);
      expect(JSON.stringify(r)).not.toContain(qa.shell.virtual(""));
    }

    // Open again: said again, about the same copy; and its close deletes nothing either.
    await qa.reopen(PROJECT);
    await expect(notice(qa.page)).toContainText(`kept as internals/${kept}`, { timeout: 20_000 });
    await closeKeepingAll(qa);
    expect((await ownedFiles(qa, id)).sort()).toEqual([...owned, leftover].sort());

    // The person puts the catalog back and deletes the damaged copy: no notice, and the close removes what a healthy
    // project's would, the leftover, and nothing the catalog names.
    writeFileSync(catalog, good);
    rmSync(path.join(dir, "internals", kept!));
    await qa.reopen(PROJECT);
    await expect(qa.page.locator("[data-track-id]").first()).toBeVisible({ timeout: 30_000 });
    await qa.page.waitForTimeout(3000);
    await expect(notice(qa.page)).toHaveCount(0);
    await closeProject(qa);
    await expect
      .poll(async () => (await ownedFiles(qa, id)).sort(), { timeout: 30_000 })
      .toEqual(owned);
    expect(await cleanupReports(qa)).toEqual([]);
  });
});
