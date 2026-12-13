// The Export dialog's graphics-chip line (art-daddy/backlog#608) in the browser lane: a stand-in PC for the QA shell (which graphics
// chips Windows reports, the processor's name, the chip tests the app asks to run), what the app keeps on this PC put in place before
// it starts, and the parts of the dialog a person looks at. The facts are stated, never this PC's: the chips are the ones each test
// names, and no ffmpeg runs (the app finds a job supervisor, whose shell refuses the chip test's job, which the app takes as "busy"
// and does not remember).
import { readFileSync } from "node:fs";

import { expect, type Locator, type Page } from "@playwright/test";

import type { QaShell } from "../../agent-and-models/lib/qaShell";

export const PREF_ITEM = "artdaddy.chipPref.v1";
export const MEMORY_ITEM = "artdaddy.chipTest.v1";
export const FLAGS_ITEM = "artdaddy.exportFlags.v1";

/** What the chip test's memory is keyed by besides the chip: the release and the test's revision, read from the checkout so a
 *  change to either fails here loudly instead of leaving every remembered answer unread. */
const RELEASE = `artdaddy@${(JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version}`;
const REVISION = (() => {
  const m = /export const CHIP_TEST_REVISION = (\d+);/.exec(
    readFileSync("src/timeline/chipTest.ts", "utf8"),
  );
  if (!m) throw new Error("src/timeline/chipTest.ts no longer says CHIP_TEST_REVISION");
  return Number(m[1]);
})();
/** The job supervisor's protocol the app accepts. The QA shell answers an older one, so without this the app finds no supervisor
 *  and the chip's test ends before it asks for its first job. */
const JOB_PROTOCOL = (() => {
  const m = /export const EXPORT_PROTOCOL_VERSION = (\d+);/.exec(
    readFileSync("src/tools/jobSupervisor.ts", "utf8"),
  );
  if (!m) throw new Error("src/tools/jobSupervisor.ts no longer says EXPORT_PROTOCOL_VERSION");
  return Number(m[1]);
})();

export interface Adapter {
  maker: "amd" | "nvidia" | "intel";
  device: string;
  driver: string;
}

/** The lab PC's own chip (AMD Radeon 780M). */
export const AMD: Adapter = { maker: "amd", device: "15bf", driver: "32.0.22024.4008" };
/** An NVIDIA card on driver 560.94, under the 610 the pinned encoder needs. */
export const NVIDIA_OLD: Adapter = { maker: "nvidia", device: "2504", driver: "32.0.15.6094" };
/** The same card on driver 610.12. */
export const NVIDIA_NEW: Adapter = { maker: "nvidia", device: "2504", driver: "32.0.16.1012" };

export const INTEL_LAPTOP_CPU = "Intel(R) Core(TM) i7-8550U CPU @ 1.80GHz";

export type SizeClass = "hd" | "uhd" | "uhd60";

const DAY_MS = 86_400_000;

/** One remembered chip-test answer, `ageMs` old (a minute when not said). */
export interface Remembered {
  adapter: Adapter;
  sizeClass: SizeClass;
  result:
    | "passed"
    | "encode_failed"
    | "driver_too_old"
    | "garbled"
    | "below_x264"
    | "wrong_frames"
    | "timed_out";
  ageMs?: number;
}

/** The chip test's memory (`artdaddy.chipTest.v1`) holding `entries`, and chips set aside for `forMs` from now. */
export function chipMemory(
  entries: Remembered[],
  aside: Array<{ adapter: Adapter; forMs: number }> = [],
): string {
  const now = Date.now();
  const results: Record<string, unknown> = {};
  for (const e of entries) {
    const key = [
      e.adapter.maker,
      e.adapter.device,
      e.adapter.driver,
      e.sizeClass,
      RELEASE,
      REVISION,
    ];
    results[key.join("|")] = {
      ok: e.result === "passed",
      result: e.result,
      ssimMilli: e.result === "passed" ? 985 : 0,
      at: now - (e.ageMs ?? 60_000),
    };
  }
  const suspect: Record<string, number> = {};
  for (const a of aside)
    suspect[[a.adapter.maker, a.adapter.device, a.adapter.driver].join("|")] = now + a.forMs;
  return JSON.stringify({ results, suspect });
}

/** A pass remembered from 31 days ago: past the 30 days a pass is believed for. */
export const EXPIRED_PASS_MS = 31 * DAY_MS;

/** Put `items` in the app's storage before its first line runs, once: a restart (a new page load in the same profile) finds what
 *  the app itself left there, not these again. */
export async function seedBeforeStart(page: Page, items: Record<string, string>): Promise<void> {
  await page.addInitScript((entries) => {
    try {
      if (localStorage.getItem("qa608.seeded") === "1") return;
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
      localStorage.setItem("qa608.seeded", "1");
    } catch {
      /* no storage: the test that needs it fails on what it reads */
    }
  }, items);
}

/** From the next page load on, writing the chip switch fails as a full or locked storage fails (every other key is written). */
export async function failPrefWrites(page: Page): Promise<void> {
  await page.addInitScript((key) => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, name: string, value: string): void {
      if (name === key)
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      real.call(this, name, value);
    };
  }, PREF_ITEM);
}

export async function storedPref(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), PREF_ITEM);
}

/** One job the app asked the desktop to run. */
export interface Submitted {
  program: string;
  args: string[];
  kind: string | null;
}

/** The PC the QA shell stands in for, as the Export dialog asks about it. Until `adapters` is set it is the shell's own answer (the PC
 *  could not be asked: no chip). */
export class StandInPc {
  adapters: Adapter[] | null = null;
  processor = "QA shell CPU";
  /** How many times the app asked for the PC's resources (the chip row's first look asks). */
  resourcesAsked = 0;
  readonly submits: Submitted[] = [];
  private held: Promise<void> | null = null;
  private letGo: (() => void) | null = null;

  constructor(shell: QaShell) {
    const base = shell.handle.bind(shell);
    shell.handle = async (cmd: string, json: string): Promise<string> => {
      if (cmd === "jobs_export_resources") {
        this.resourcesAsked++;
        if (this.held) await this.held;
        if (this.adapters === null) return base(cmd, json);
        return JSON.stringify({
          ok: true,
          value: {
            total_memory_bytes: 16 * 1024 ** 3,
            available_memory_bytes: 8 * 1024 ** 3,
            adapters: this.adapters,
          },
        });
      }
      if (cmd === "processor_name") return JSON.stringify({ ok: true, value: this.processor });
      if (cmd === "jobs_export_protocol") return JSON.stringify({ ok: true, value: JOB_PROTOCOL });
      if (cmd === "jobs_submit") {
        const spec = ((JSON.parse(json) ?? {}) as { spec?: Record<string, unknown> }).spec ?? {};
        const meta = (spec.meta ?? {}) as { kind?: unknown };
        this.submits.push({
          program: String(spec.program ?? ""),
          args: Array.isArray(spec.args) ? spec.args.map(String) : [],
          kind: typeof meta.kind === "string" ? meta.kind : null,
        });
      }
      return base(cmd, json);
    };
  }

  /** Hold every answer about the PC's resources until `release()`: the chip row has not answered yet. */
  hold(): void {
    this.held = new Promise<void>((resolve) => {
      this.letGo = resolve;
    });
  }

  release(): void {
    this.letGo?.();
    this.held = null;
    this.letGo = null;
  }

  /** The chip tests asked for (their first step, the chip's own encode). */
  chipTests(): Submitted[] {
    return this.submits.filter((s) => s.kind === "chip-test-encode");
  }
}

// The dialog --------------------------------------------------------------------------------------------------------------

export function exportDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: "export video" });
}

/** The menu bar's Export button, as a person opens the dialog. */
export async function openExportDialog(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Export video", exact: true }).click();
  const dialog = exportDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function closeExportDialog(page: Page): Promise<void> {
  const dialog = exportDialog(page);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/** The "Advanced settings" door. */
export function door(dialog: Locator): Locator {
  return dialog.locator('button[aria-controls="export-advanced"]');
}

/** Open or close the door with a click, as a person does. */
export async function setDoor(dialog: Locator, open: boolean): Promise<void> {
  const d = door(dialog);
  if ((await d.getAttribute("aria-expanded")) !== String(open)) await d.click();
  await expect(d).toHaveAttribute("aria-expanded", String(open));
}

/** The line under the closed door. */
export function notice(dialog: Locator): Locator {
  return dialog.getByTestId("chip-notice");
}

export function turnOnButton(dialog: Locator): Locator {
  return notice(dialog).getByRole("button", { name: "Turn it back on", exact: true });
}

export function chipRow(dialog: Locator): Locator {
  return dialog.getByTestId("chip-row");
}

export function radio(dialog: Locator, name: "Auto" | "Off"): Locator {
  return chipRow(dialog).getByRole("radio", { name, exact: true });
}

export function rowNote(dialog: Locator): Locator {
  return dialog.getByTestId("chip-row-note");
}

export function slowerMark(dialog: Locator): Locator {
  return dialog.getByTestId("chip-row-off-slower");
}

export function rowHint(dialog: Locator): Locator {
  return dialog.getByTestId("chip-row-hint");
}

/** Make the project's canvas `width` x `height` (setup through the dev build's test seam; the dialog is what is under test). */
export async function setCanvas(
  page: Page,
  width: number,
  height: number,
  fps = 30,
): Promise<void> {
  await page.evaluate(
    async ({ width, height, fps }) => {
      const t = (
        window as unknown as {
          __artdaddyTest?: { editor: { getState(): { setCanvas(p: object): Promise<void> } } };
        }
      ).__artdaddyTest;
      if (!t) throw new Error("the dev build's test seam is not there");
      await t.editor.getState().setCanvas({ width, height, fps });
    },
    { width, height, fps },
  );
  await expect
    .poll(() =>
      page.evaluate(() => {
        const t = (
          window as unknown as {
            __artdaddyTest: {
              editor: {
                getState(): { timeline?: { canvas?: { width: number; height: number } } };
              };
            };
          }
        ).__artdaddyTest;
        const c = t.editor.getState().timeline?.canvas;
        return c ? `${c.width}x${c.height}` : null;
      }),
    )
    .toBe(`${width}x${height}`);
}

/** The chip the app's export would use right now at `sizeClass`, or null for the processor: the export asks exactly this
 *  (`findChip` with no test run, timeline/render.ts). */
export async function chipForExport(
  page: Page,
  sizeClass: SizeClass = "hd",
): Promise<string | null> {
  return page.evaluate(async (cls) => {
    const m = await import("/src/timeline/chipTest.ts");
    return (await m.findChip(cls, { allowRun: false })).chip?.maker ?? null;
  }, sizeClass);
}
