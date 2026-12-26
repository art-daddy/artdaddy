// A required update takes the editor away (CompatibilityGate). What was done in it is written first, and the update
// screen never waits forever for a save that does not finish (art-daddy/backlog#224).
import { afterEach, describe, expect, it, vi } from "vitest";

import { AutosaveController } from "./AutosaveController";

const open = vi.hoisted(() => ({ documents: [] as { autosave: AutosaveController }[] }));
vi.mock("./documentRegistry", () => ({
  projectDocuments: { listOpen: () => open.documents },
}));

import { saveOpenProjects } from "./saveOpenProjects";

/** An open project with an edit whose write to disk is out until `written()`. */
function editedProject() {
  const autosave = new AutosaveController();
  let written!: () => void;
  autosave.schedule(() => new Promise<void>((resolve) => (written = resolve)));
  open.documents.push({ autosave });
  return { written: () => written() };
}

async function settles(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true));
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

afterEach(() => {
  open.documents = [];
  vi.useRealTimers();
});

describe("saveOpenProjects", () => {
  it("waits until every open project's last edits are written", async () => {
    vi.useFakeTimers();
    const first = editedProject();
    const second = editedProject();
    const saving = saveOpenProjects(10_000);
    expect(await settles(saving)).toBe(false);
    first.written();
    expect(await settles(saving)).toBe(false);
    second.written();
    expect(await settles(saving)).toBe(true);
  });

  it("stops waiting for a write that does not finish once its time is up", async () => {
    vi.useFakeTimers();
    editedProject();
    const saving = saveOpenProjects(10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(await settles(saving)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settles(saving)).toBe(true);
  });
});
