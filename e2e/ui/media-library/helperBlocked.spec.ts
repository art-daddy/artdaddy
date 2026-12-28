// When Windows will not let ArtDaddy's own helpers run (art-daddy/backlog#757): Smart App Control or another app control
// policy refuses to start the app's ffprobe or ffmpeg (os error 4551, "An Application Control policy has blocked this
// file"). The person must be told, once, that Windows blocked ArtDaddy's video helper on this PC and that it is not their
// file; the agent must be told the same in a few words and not to retry or ask for another copy; we must be told once per
// kind per session, with no path and no file name. A damaged file, a Cancel and a helper that starts must stay as they
// were. Judged on the screen (the notice), on the saved project (internals/library.json), on what the agent was handed
// (the round's tool results) and on what the app sent the server (/telemetry/app).
//
// The QA shell refuses the start as the app's `sidecar_run` does when Windows refuses it: the command rejects with the
// system's words (qaShell.ts `refuseStart`). The real refusal by a Windows policy is the desktop lane's
// (e2e/desktop/media-library/helperBlocked.mjs, on the QA machine).
//
//   npm run e2e:ui -- e2e/ui/media-library/helperBlocked.spec.ts
import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import { startTimer } from "../../lib/timing";
import {
  importWithPlus,
  libraryItem,
  notice,
  onDisk,
  openProject,
  savedRows,
  sidecarsDone,
} from "./lib/media";

const PROJECT = "sweep_qa-214 helper blocked";
/** What Windows says when its app control policy refuses a program, as the app's start of it reports it. */
const WINDOWS_WORDS = "An Application Control policy has blocked this file. (os error 4551)";
const NOTICE =
  /Windows blocked ArtDaddy's video helper on this PC \(Smart App Control or another app control policy\), not your file\. Media cannot be read or exported while Windows blocks it\./;
const AGENT_WORDS =
  "Windows blocked ArtDaddy's own video helper on this PC (os error 4551), not the file: do not retry, and do not ask for another copy of it.";

/** The app_error reasons the app sent the server, in order. */
function appErrors(qa: AgentRig): string[] {
  return qa.server
    .requests("/telemetry/app")
    .map((s) => s.body as { event?: string; reason?: string })
    .filter((b) => b?.event === "app_error")
    .map((b) => String(b.reason ?? ""));
}

/** Every reason the app sent the server about media (app errors and failed imports). */
function telemetryReasons(qa: AgentRig): string[] {
  return qa.server
    .requests("/telemetry/app")
    .map((s) => String((s.body as { reason?: string } | null)?.reason ?? ""))
    .filter(Boolean);
}

test.describe("Windows blocks ArtDaddy's own video helper", () => {
  test("importing with the + button while Windows blocks ffprobe: told it is the app's helper, not the file, and reported once", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [take, second] = await onDisk(qa, {
      "camera take.mp4": "rgb_3s.mp4",
      "second take.mp4": "rgb_3s.hevc.mp4",
    });
    qa.shell.refuseStart("ffprobe", WINDOWS_WORDS);

    const told = startTimer("helper blocked: import with + until the notice says why");
    await importWithPlus(qa, [take]);
    await expect(notice(qa.page)).toContainText(NOTICE, { timeout: 20_000 });
    told.stop();
    const shown = await notice(qa.page).innerText();
    expect(shown).not.toContain("Application Control policy has blocked");
    expect(shown).not.toMatch(/try again/i);
    await qa.page.screenshot({ path: test.info().outputPath("blocked-import.png") });
    // The library links a file without reading it, as it did before: it is listed, and the notice says why nothing
    // can read it.
    await expect(libraryItem(qa.page, "camera take.mp4")).toBeVisible();
    expect(qa.shell.sidecarRuns.some((r) => r.program.endsWith("ffprobe"))).toBe(true);

    // Dismissed, then a second file: told again (it is still blocked), reported no second time.
    // The first import's reads go on after the notice (one can start seconds later), and each refused one raises it
    // again: dismiss once no helper has started for a while.
    let runs = -1;
    await expect
      .poll(
        () => {
          const quiet = qa.shell.sidecarRuns.length === runs;
          runs = qa.shell.sidecarRuns.length;
          return quiet;
        },
        { intervals: [3_000], timeout: 60_000 },
      )
      .toBe(true);
    await notice(qa.page).getByRole("button", { name: "Dismiss" }).click();
    await expect(notice(qa.page)).toHaveCount(0);
    await importWithPlus(qa, [second]);
    await expect(notice(qa.page)).toContainText(NOTICE, { timeout: 20_000 });
    await expect(libraryItem(qa.page, "second take.mp4")).toBeVisible();
    await expect
      .poll(async () => (await savedRows(qa, id)).map((r) => r.filename).sort(), { timeout: 10_000 })
      .toEqual(["camera take.mp4", "second take.mp4"]);

    await expect
      .poll(() => appErrors(qa).filter((r) => r.startsWith("helper_blocked:")), { timeout: 15_000 })
      .toEqual(["helper_blocked: ffprobe (start refused, os error 4551)"]);
    // Give a late duplicate the time to arrive, then judge every reason sent: no path, no file name, no Windows words.
    await qa.page.waitForTimeout(1500);
    expect(appErrors(qa).filter((r) => r.startsWith("helper_blocked:"))).toHaveLength(1);
    for (const reason of telemetryReasons(qa)) {
      expect(reason).not.toMatch(/camera take|second take|qa-home|\.mp4|[A-Za-z]:[\\/]/);
      expect(reason).not.toContain("Application Control policy has blocked");
    }
  });

  test("the agent's import_media, inspect_media and download_video while Windows blocks ffprobe, ffmpeg and yt-dlp: a few words, no retry, one report per kind", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [take, later] = await onDisk(qa, {
      "camera take.mp4": "rgb_3s.mp4",
      "later take.mp4": "rgb_3s.hevc.mp4",
    });
    // In before Windows blocked anything: the library has the file, so inspect_media has a media_ref to read.
    await importWithPlus(qa, [take]);
    await expect(libraryItem(qa.page, "camera take.mp4")).toBeVisible({ timeout: 20_000 });
    const [row] = await savedRows(qa, id);
    expect(row?.id).toMatch(/^media_/);

    await sidecarsDone(qa);
    const before = qa.shell.sidecarRuns.length;
    qa.shell.refuseStart("ffprobe", WINDOWS_WORDS);
    qa.shell.refuseStart("ffmpeg", WINDOWS_WORDS);
    qa.shell.refuseStart("yt-dlp", WINDOWS_WORDS);
    let results: Round["toolResults"] = [];
    let again: Round["toolResults"] = [];
    qa.server.script(
      callTools(
        [
          { name: "import_media", arguments: { source: { path: later } } },
          { name: "inspect_media", arguments: { media_ref: row.id, max_frames: 2 } },
          {
            name: "download_video",
            arguments: { url: "https://example.com/watch?v=qa214", output_name: "web take.mp4" },
          },
        ],
        "Looking at them.",
      ),
      (round: Round) => {
        results = round.toolResults;
        return callTools([{ name: "inspect_media", arguments: { media_ref: row.id, max_frames: 2 } }]);
      },
      (round: Round) => {
        again = round.toolResults;
        return plainText("Windows is blocking the app's video helper.");
      },
    );
    const answered = startTimer("helper blocked: agent import, inspect and download until it answers");
    await qa.send("Bring in the later take and look at the first one");
    const allow = qa.page.getByRole("region", { name: "Assistant" }).getByRole("button", { name: "Allow" });
    await expect(allow).toBeVisible({ timeout: 30_000 });
    await allow.click();
    await expect(qa.reply("Windows is blocking the app's video helper.")).toBeVisible({
      timeout: 60_000,
    });
    answered.stop();
    await qa.idle();

    // The import links the file without reading it (as before #757); the reads say the helper is blocked.
    expect(results.map((r) => r.name)).toEqual(["import_media", "inspect_media", "download_video"]);
    for (const r of [results[1], ...again]) expect(r.result).toEqual({ ok: false, error: AGENT_WORDS });
    expect(results[2].result).toEqual({
      ok: false,
      error: AGENT_WORDS.replace("video helper", "download helper"),
    });
    for (const r of [...results, ...again])
      expect(JSON.stringify(r.result)).not.toContain("Application Control policy has blocked");
    await expect(notice(qa.page)).toContainText(
      /Windows blocked ArtDaddy's (video|download) helper on this PC \(Smart App Control or another app control policy\), not your file\./,
    );

    // Each helper the tools tried to start is reported, once, however many of its starts were refused.
    const tried = ["ffmpeg", "ffprobe", "yt-dlp"].filter((p) =>
      qa.shell.sidecarRuns
        .slice(before)
        .some((run) => run.program.replace(/^artdaddy-/, "") === p),
    );
    expect(tried).toEqual(expect.arrayContaining(["ffprobe", "yt-dlp"]));
    await expect
      .poll(() => appErrors(qa).filter((r) => r.startsWith("helper_blocked:")).sort(), {
        timeout: 15_000,
      })
      .toEqual(tried.map((p) => `helper_blocked: ${p} (start refused, os error 4551)`));
    await qa.page.waitForTimeout(1500);
    const lines = appErrors(qa).filter((r) => r.startsWith("helper_blocked:"));
    expect(new Set(lines).size).toBe(lines.length);
    for (const reason of telemetryReasons(qa))
      expect(reason).not.toMatch(/camera take|later take|qa-home|\.mp4|media_[0-9a-f]/);
  });

  test("allowed again: a file comes in as before, a damaged file is still the file's fault, and Cancel does nothing", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    const [take, broken] = await onDisk(qa, {
      "camera take.mp4": "rgb_3s.mp4",
      "broken take.mp4": "no_index.mp4",
    });
    // Cancel while blocked: nothing starts, nothing is said.
    qa.shell.refuseStart("ffprobe", WINDOWS_WORDS);
    await importWithPlus(qa, null);
    await qa.page.waitForTimeout(1000);
    await expect(notice(qa.page)).toHaveCount(0);
    expect(qa.shell.sidecarRuns.filter((r) => r.program.endsWith("ffprobe"))).toEqual([]);

    // Windows allows it again (the policy is lifted): the file comes in, and nothing about Windows is said.
    qa.shell.refuseStart("ffprobe", null);
    const imported = startTimer("helper blocked: import once allowed again");
    await importWithPlus(qa, [take]);
    await expect(libraryItem(qa.page, "camera take.mp4")).toBeVisible({ timeout: 20_000 });
    imported.stop();
    expect((await savedRows(qa, id)).map((r) => r.filename)).toEqual(["camera take.mp4"]);

    // A file the helper started on and could not read is the file's, as before.
    await importWithPlus(qa, [broken]);
    await expect(notice(qa.page)).toContainText(
      /Couldn't import broken take\.mp4: .*it has no index/,
      { timeout: 20_000 },
    );
    await expect(notice(qa.page)).not.toContainText("Windows blocked");
    expect(appErrors(qa).filter((r) => r.startsWith("helper_blocked:"))).toEqual([]);
  });
});
