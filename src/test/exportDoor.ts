// What the `export` tool's door (exportItems.ts `exportToolCall`) hands the exporter for a call the menu bar made: the menu bar's tests read the call it really made through the door's own reader,
// so a table of the exporter's arguments (the size, the rate and the quality behind the window's names) still says what runs, and a call the door would refuse fails the test.
import { expect } from "vitest";

import { exportFlag } from "../api/exportFlags";
import type { ExportRouteSlot } from "../tools/context";
import { readExportCall } from "../timeline/exportToolArgs";

/** The keys a call of the window may carry: its Quality | Fast choice, its Advanced settings and the destination the Save As box gave. */
const WINDOW_KEYS = ["mode", "advanced", "output_path"];

/** The exporter's arguments for `call`, read with the slot the menu bar ran it with (`options.exportRoute`) and the switch that offers Fast as the door reads them. The window's slot is never
 *  changed at the door: Quality comes with none and Fast with its own. */
export function behindDoor(
  call: Record<string, unknown>,
  options: { exportRoute?: unknown },
): Record<string, unknown> {
  expect(Object.keys(call).filter((key) => !WINDOW_KEYS.includes(key))).toEqual([]);
  const read = readExportCall(
    call,
    options.exportRoute as ExportRouteSlot | undefined,
    exportFlag("quick_route") === true,
  );
  if (!read.ok) throw new Error(read.error);
  expect(read.route).toEqual({ kind: "keep" });
  return read.args;
}
