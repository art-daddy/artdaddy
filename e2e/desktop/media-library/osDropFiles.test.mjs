// osDropFiles.ps1 keeping the app's window and the drop point where a person's cursor can go (art-daddy/backlog#862):
// it once sized the window 1600x1100 on a 1024x768 desktop, the chat box lay past the screen's edge, the real drag
// let go somewhere else and the lane failed for its own race. A lane fails for what the app did, never for its own race.
// Nothing here moves the mouse or shows a window: the first case compiles the script's own C# and asks it where a
// window would go and whether a point is on a screen; the second runs the script on a point off every screen, which it
// must refuse before any drag.
//
//   node --test e2e/desktop/media-library/osDropFiles.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const script = path.join(here, "osDropFiles.ps1");
const windowsOnly = {
  skip: process.platform !== "win32" && "the drag helper is Windows PowerShell",
};

mkdirSync(path.join(root, "reports", "unit"), { recursive: true });
const scratch = mkdtempSync(path.join(root, "reports", "unit", "os-drop-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** Work areas (left, top, right, bottom) and the window's least size, a seeded spread of desktops: 640x480 to 4K, the
 *  taskbar on any side, no least size or the app's (900x600 inside its frame), some smaller than that. */
function desktops(n) {
  let seed = 862;
  // mulberry32: the same spread on every run.
  const rnd = (lo, hi) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return lo + (((t ^ (t >>> 14)) >>> 0) % (hi - lo + 1));
  };
  const named = [
    [0, 0, 1024, 728, 916, 639], // the 0.32.0 QA PC: 1024x768, 40 px taskbar, least size
    [0, 0, 1920, 1040, 0, 0],
    [0, 0, 2560, 1400, 0, 0],
    [48, 0, 1366, 768, 916, 639], // the taskbar on the left
    [0, 0, 800, 560, 916, 639], // smaller than the app can be
  ];
  const out = [...named];
  while (out.length < n) {
    const [w, h] = [rnd(640, 3840), rnd(480, 2160)];
    const bar = rnd(0, 100);
    const side = rnd(0, 3);
    const [minW, minH] = [
      [0, 0],
      [916, 639],
      [rnd(200, 1200), rnd(150, 900)],
    ][rnd(0, 2)];
    out.push([
      side === 0 ? bar : 0,
      side === 1 ? bar : 0,
      side === 2 ? w - bar : w,
      side === 3 ? h - bar : h,
      minW,
      minH,
    ]);
  }
  return out;
}

const FIT_PS1 = [
  String.raw`param([string]$Source, [string]$Cases)`,
  String.raw`$ErrorActionPreference = 'Stop'`,
  String.raw`Add-Type -AssemblyName System.Windows.Forms, System.Drawing`,
  String.raw`$m = [regex]::Match([IO.File]::ReadAllText($Source), '(?s)\$src = @"\r?\n(.*?)\r?\n"@')`,
  String.raw`if (-not $m.Success) { throw "no C# source in $Source" }`,
  String.raw`Add-Type -TypeDefinition $m.Groups[1].Value -ReferencedAssemblies System.Windows.Forms, System.Drawing -Language CSharp`,
  String.raw`foreach ($line in [IO.File]::ReadAllLines($Cases)) {`,
  String.raw`  $c = @($line.Split(',') | ForEach-Object { [int]$_ })`,
  String.raw`  [Console]::Out.WriteLine('FIT ' + ([QaShellDrag]::Fit($c[0], $c[1], $c[2], $c[3], $c[4], $c[5]) -join ','))`,
  String.raw`}`,
  String.raw`$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds`,
  String.raw`$screens = $null`,
  String.raw`foreach ($p in @(@(($b.Left + [int]($b.Width / 2)), ($b.Top + [int]($b.Height / 2))), @($b.Left, $b.Top), @(60000, 60000))) {`,
  String.raw`  $on = [QaShellDrag]::OnScreen($p[0], $p[1], [ref]$screens)`,
  String.raw`  [Console]::Out.WriteLine('ON ' + $p[0] + ',' + $p[1] + ' ' + $on + ' ' + $screens)`,
  String.raw`}`,
].join("\r\n");

test(
  "the window goes wholly inside the work area, at least its least size, and the drop point must be on a screen",
  windowsOnly,
  () => {
    const cases = desktops(300);
    const dir = mkdtempSync(path.join(scratch, "fit-"));
    writeFileSync(path.join(dir, "fit.ps1"), FIT_PS1);
    writeFileSync(path.join(dir, "cases.txt"), cases.map((c) => c.join(",")).join("\r\n"));
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(dir, "fit.ps1"),
        "-Source",
        script,
        "-Cases",
        path.join(dir, "cases.txt"),
      ],
      { encoding: "utf8", windowsHide: true, timeout: 120_000 },
    );
    const fits = [...out.matchAll(/^FIT (-?\d+),(-?\d+),(-?\d+),(-?\d+)\r?$/gm)].map((m) =>
      m.slice(1).map(Number),
    );
    assert.equal(fits.length, cases.length, out);
    cases.forEach(([left, top, right, bottom, minW, minH], i) => {
      const [x, y, w, h] = fits[i];
      const at = `work area ${left},${top}-${right},${bottom}, least ${minW}x${minH}: ${x},${y} ${w}x${h}`;
      assert.ok(
        x >= left && y >= top && x + w <= right && y + h <= bottom,
        `off the work area: ${at}`,
      );
      assert.ok(
        w >= Math.min(minW, right - left) && h >= Math.min(minH, bottom - top),
        `under its least size: ${at}`,
      );
      assert.ok(
        w >= Math.min(1600, right - 260, right - left) &&
          h >= Math.min(1100, bottom - 40, bottom - top),
        `smaller than the room right of and below the drag source: ${at}`,
      );
      assert.ok(w <= Math.max(1600, minW) && h <= Math.max(1100, minH), `over 1600x1100: ${at}`);
      // The drag source sits at 4,4 (200x120): where the window fits right of it, it is clear of it.
      if (right - 260 >= w) assert.ok(x >= 204, `over the drag source: ${at}`);
    });
    // A desktop with room for it keeps the window every osdrop lane had: 1600x1100 at 260,40.
    assert.deepEqual(fits[2], [260, 40, 1600, 1100]);

    const on = [...out.matchAll(/^ON (-?\d+),(-?\d+) (True|False) (.*?)\r?$/gm)].map((m) => ({
      point: `${m[1]},${m[2]}`,
      on: m[3] === "True",
      screens: m[4],
    }));
    assert.equal(on.length, 3, out);
    assert.deepEqual(
      on.map((p) => p.on),
      [true, true, false],
      "the primary screen's centre and corner are on a screen; 60000,60000 is not",
    );
    assert.match(on[2].screens, /^-?\d+,-?\d+ \d+x\d+(; -?\d+,-?\d+ \d+x\d+)*$/);
  },
);

test(
  "a drop point on no screen is refused before any drag, naming the point and the screens",
  windowsOnly,
  () => {
    // The script's own test file stands for the dropped file; this process owns no window, so nothing could take it.
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "-ProcessId",
        String(process.pid),
        "-Files",
        fileURLToPath(import.meta.url),
        "-X",
        "60000",
        "-Y",
        "60000",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 60_000 },
    );
    assert.match(
      out.trim(),
      /^ABORT: the drop point 60000,60000 is off screen \(screens: -?\d+,-?\d+ \d+x\d+(; -?\d+,-?\d+ \d+x\d+)*\)$/,
    );
  },
);
