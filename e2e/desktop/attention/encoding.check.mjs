// A check of the attention lane's two Windows helpers (window.ps1 and box.ps1): a window title or a button name with a
// character outside ASCII (VS Code's title has a bullet and a dot, a person's project can have an accent or a
// Japanese word) must reach the lane as the same text, whatever code page the console that carries the line uses.
// art-daddy/backlog#462: window.ps1 printed titles in the console's OEM code page, where the bullet arrives as 0x07
// and the lane died at set-up with "Bad control character in string literal".
//
//   node e2e/desktop/attention/encoding.check.mjs
//
// It starts nothing of the app: window.ps1 (the lane's own test window), a few minimised windows with the titles under
// test (they take no focus; closed at the end), and box.ps1 -Kind echo. Each helper runs in a console
// of its own set to the OEM code page 437 (the one that turned the bullet into 0x07), so the check means the same on a
// PC whose console is UTF-8. Exit code 1 when a title did not come back as it went in.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "attention", `encoding-${stamp}`);
mkdirSync(runDir, { recursive: true });

const TITLES = [
  "\u25cf Backlog \u2022 Untitled-4 - Untitled (Workspace) - Visual Studio Code",
  "caf\u00e9 \u2019quoted\u2019 \u2014 \u65e5\u672c\u8a9e \u{1f600}",
  "plain ASCII",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const fromB64 = (s) => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(s)}'))`;
const OEM_437 = "[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437)";

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${JSON.stringify(detail)}` : ""}`);
}

/** A PowerShell with a console of its own (hidden, which is what windowsHide gives a child), so setting its code page
 *  cannot reach the console that runs this. A child that shows a window of its own cannot be hidden this way. */
function powershell(command, { hidden = true } = {}) {
  return spawn(
    "powershell",
    ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", command],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: hidden,
    },
  );
}

/** Every line a child prints, decoded as the lane decodes it (UTF-8). */
function lines(child) {
  const out = { all: [], waiters: [] };
  let partial = "";
  child.stdout.on("data", (d) => {
    partial += d.toString();
    const parts = partial.split(/\r?\n/);
    partial = parts.pop() ?? "";
    for (const line of parts) {
      out.all.push(line);
      for (const w of [...out.waiters]) w(line);
    }
  });
  return out;
}

/** The first line the child prints after `since` lines that is a JSON event of this name. */
function nextEvent(out, event, ms = 20_000) {
  return new Promise((resolve, reject) => {
    const take = (line) => {
      if (!line.trim().startsWith("{")) return false;
      const parsed = JSON.parse(line);
      if (parsed.event !== event) return false;
      resolve(parsed);
      return true;
    };
    const wait = (line) => {
      try {
        if (take(line)) out.waiters.splice(out.waiters.indexOf(wait), 1);
      } catch (e) {
        reject(e);
      }
    };
    out.waiters.push(wait);
    setTimeout(() => reject(new Error(`no "${event}" line in ${ms} ms`)), ms);
  });
}

/** A minimised window with this title (it takes no focus and shows nothing), until its process is stopped. */
function titledWindow(title) {
  return powershell(
    `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.Form; $f.Text = ${fromB64(title)}; ` +
      "$f.WindowState = 'Minimized'; $t = New-Object Windows.Forms.Timer; $t.Interval = 120000; " +
      "$t.Add_Tick({ $f.Close() }); $t.Start(); [Windows.Forms.Application]::Run($f)",
    { hidden: false },
  );
}

function stop(child) {
  if (child.pid)
    spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
}

async function windowHelper() {
  const log = path.join(runDir, "shell.jsonl").replace(/'/g, "''");
  const script = path.join(here, "window.ps1").replace(/'/g, "''");
  const win = powershell(`${OEM_437}; & '${script}' -Log '${log}'`);
  const winLines = lines(win);
  const windows = TITLES.map((t) => ({ title: t, child: titledWindow(t) }));
  try {
    await nextEvent(winLines, "ready", 60_000);
    for (const { title, child } of windows) {
      // The small window takes a moment to be on the screen: ask until it is listed.
      let found = null;
      for (let i = 0; i < 40 && !found; i++) {
        const next = nextEvent(winLines, "found", 5_000);
        win.stdin.write(`find ${child.pid}\n`);
        const event = await next;
        found = event.windows.find((w) => w.title === title) ?? null;
        if (!found) await sleep(500);
      }
      check(`window.ps1 prints the title ${JSON.stringify(title)} as it is`, !!found);
    }
    const bad = winLines.all
      .filter((l) => l.trim().startsWith("{"))
      .filter((l) => {
        try {
          JSON.parse(l);
          return false;
        } catch {
          return true;
        }
      });
    check("every line window.ps1 printed parses as JSON", bad.length === 0, {
      unparsed: bad.slice(0, 2),
    });
  } finally {
    win.stdin.write("quit\n");
    for (const { child } of windows) stop(child);
    await sleep(500);
    stop(win);
  }
}

async function boxHelper() {
  const script = path.join(here, "box.ps1").replace(/'/g, "''");
  for (const title of TITLES) {
    const child = powershell(`${OEM_437}; & '${script}' -Kind echo -Name (${fromB64(title)})`);
    const out = lines(child);
    const done = new Promise((resolve) => child.on("exit", resolve));
    await Promise.race([done, sleep(60_000)]);
    let echoed = null;
    let reason = null;
    try {
      echoed = JSON.parse(out.all.find((l) => l.trim().startsWith("{")) ?? "null")?.name ?? null;
    } catch (e) {
      reason = String(e.message);
    }
    check(
      `box.ps1 prints the text ${JSON.stringify(title)} as it is`,
      echoed === title,
      reason ? { reason } : undefined,
    );
    stop(child);
  }
}

try {
  await windowHelper();
  await boxHelper();
} catch (e) {
  failed++;
  console.log(`FAIL the check itself: ${e.message}`);
}
process.exit(failed ? 1 : 0);
