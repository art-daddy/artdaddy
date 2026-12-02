// An export finished by a later launch of the app (a crash or a quit interrupted it) can find a file at its destination.
// A recovery replaces nothing, so the app process keeps that file and saves the export beside it, under the next free
// name (src-tauri jobs.rs `recovered_publication_target`). The page takes the name the export was saved as: the row, the
// card's note, the assistant's row and wake, and the library entry and its tile all name it, and say why. The native
// publication is played here by the delivery port, as the app process answers it.
import { expect, it, vi } from "vitest";

import { listProjectFiles } from "../lib/files";
import { pendingJobNotes } from "../store/jobNotes";
import { DIR, startRun, steady, useKit } from "../test/exportRunKit";
import { __resetFacts3c } from "./exportFacts3c";
import { listExportRecords, manageExportsTool } from "./exportQueue";
import { savedBesideNote } from "./exportWords";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const THERE = new Uint8Array([9, 9, 9]);

it("takes the name the export was saved as beside a file already there, everywhere, and says why", async () => {
  const run = await startRun();
  const port = run.jobs.delivery!;
  port.publish = async (id) => {
    const admitted = (await port.list()).find((intent) => intent.id === id)!;
    // A file at the destination when the app reopened: the app process leaves it and saves the export beside it.
    await run.store.writeBytes(admitted.dest_path, THERE);
    const beside = admitted.dest_path.replace(/final\.mp4$/, "final 2.mp4");
    await run.store.rename(admitted.stage_path, beside);
    return { ...admitted, dest_path: beside, state: "published" };
  };
  await run.to(30, steady(30));
  await run.end("finish");

  const said = savedBesideNote("final.mp4", "final 2.mp4");
  // Written out, so a change to the words is a change this file sees.
  expect(said).toBe(
    "A file was already at “final.mp4” when ArtDaddy reopened, so this export was saved beside it as “final 2.mp4”. That file was not touched.",
  );
  const [record] = listExportRecords();
  expect(record).toMatchObject({ state: "done", filename: "final 2.mp4", note: said });
  expect(record.destPath).toMatch(/[\\/]final 2\.mp4$/);
  expect(await run.store.readBytes(record.destPath.replace(/final 2\.mp4$/, "final.mp4"))).toEqual(
    THERE,
  );

  const row = ((await manageExportsTool({ action: "list" })) as { exports: Any[] }).exports[0];
  expect(row).toMatchObject({ state: "done", filename: "final 2.mp4" });
  expect(row.warnings).toContain(said);
  expect(row.media_ref).toEqual(expect.any(String));
  const entry = (await run.store.listClips()).find((clip) => clip.id === row.media_ref);
  expect(entry?.path).toMatch(/[\\/]final 2\.mp4$/);
  // The library says it too: to the assistant in the entry's notes, to the person on its tile.
  expect(entry?.notes).toBe(said);
  const tiles = await listProjectFiles("p", run.store);
  expect(tiles.find((tile) => tile.path === row.media_ref)).toMatchObject({
    name: "final 2.mp4",
    note: said,
  });

  const wake = pendingJobNotes(DIR).at(-1) as Any;
  expect(wake).toMatchObject({ status: "done", label: "the export final 2.mp4" });
  expect(wake.detail).toBe(`saved as final 2.mp4 (1 warning: ${said})`);
});
