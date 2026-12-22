// The attention lane and its test window (window.ps1) agreeing on which answer is whose (art-daddy/backlog#863): the
// lane once waited 15 s for an answer it already had, because the window's clock (a 15.6 ms grain) stamped the answer
// before the lane's own mark. A lane fails for what the app did, never for its own race.
// No app is needed, and the window is never shown: the JS cases play the window's side of the pipe, and the last case
// compiles window.ps1's own C# and gives it commands that read or fail without moving any window.
//
//   node --test e2e/desktop/attention/windowFeed.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { heardBetween, windowFeed } from "./windowFeed.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const windowsOnly = { skip: process.platform !== "win32" && "the test window is PowerShell" };

mkdirSync(path.join(root, "reports", "unit"), { recursive: true });
const scratch = mkdtempSync(path.join(root, "reports", "unit", "window-feed-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** window.ps1's answer to `text` (a command line the lane wrote), stamped `t` by the window's clock: the command's
 *  first word as the event, the command's number when it carries one, then `extra`. */
function answerTo(text, t, extra = {}) {
  const [, word, id] = /^(\S+).*?(?: #(\d+))?\n$/.exec(text);
  return `${JSON.stringify({ t, event: word, ...(id ? { id: Number(id) } : {}), ...extra })}\r\n`;
}

test("an answer the window stamped up to a tick before the lane's mark is still its command's answer", async () => {
  // 0.32.0, the attention lane's first try: `fg`, `selfflash` and the flash all stamped in one tick, and the lane
  // waited 15 s for the `selfflash` answer it already had.
  for (const early of [1, 2, 15]) {
    const mark = 1_797_551_817_157;
    const feed = windowFeed({ now: () => mark });
    const write = (text) =>
      setImmediate(() => feed.push(answerTo(text, mark - early, { foreground: { hwnd: 7 } })));
    const answer = await feed.command(write, "selfflash", "selfflash", 500);
    assert.equal(answer.foreground.hwnd, 7, `stamped ${early} ms before the mark`);
  }
});

test("a late answer to a command the lane gave up on is never taken for its next command of the kind", async () => {
  let clock = 5_000;
  const feed = windowFeed({ now: () => clock });
  const written = [];
  const write = (text) => written.push(text);
  await assert.rejects(feed.command(write, "closebox 42", "closebox", 30), /did not answer/);
  clock = 5_100;
  const second = feed.command(write, "closebox 42", "closebox", 1_000);
  // The first answer arrives only now, after the lane's mark for the second; the second's own follows it.
  feed.push(answerTo(written[0], 5_101, { windows: [] }));
  setTimeout(() => feed.push(answerTo(written[1], 5_110, { windows: [{ hwnd: 9 }] })), 20);
  assert.deepEqual((await second).windows, [{ hwnd: 9 }]);
});

test("a command the window could not carry out fails at once, with the window's message", async () => {
  const feed = windowFeed({ now: () => 0 });
  const write = (text) =>
    setImmediate(() =>
      feed.push(answerTo(text, 0, { event: "error", command: text.trim(), message: "bad hwnd" })),
    );
  const started = Date.now();
  await assert.rejects(
    feed.command(write, "give abc", "give", 3_000),
    /could not do "give abc" \(#1\): bad hwnd/,
  );
  assert.ok(Date.now() - started < 1_000, "it did not wait out its time");
});

test("a command with no answer fails after its time, naming the command and its number", async () => {
  const feed = windowFeed({ now: () => 0 });
  const written = [];
  await feed.command((t) => written.push(t), "fg", "fg", 200).catch(() => {});
  await assert.rejects(
    feed.command((t) => written.push(t), "find 4242", "found", 40),
    /did not answer "find 4242" \(#2\) within 0\.04 s/,
  );
  assert.deepEqual(written, ["fg #1\n", "find 4242 #2\n"]);
});

test("flashes and activations are counted by when the lane heard them, on its own clock", () => {
  let clock = 9_999;
  const feed = windowFeed({ now: () => clock });
  feed.push('{"t":9985,"event":"flash","hwnd":5}\n'); // heard before the mark
  clock = 10_000;
  feed.push('{"t":9990,"event":"flash","hwnd":5}\n'); // stamped a tick early, heard at the mark
  clock = 10_200;
  feed.push('{"t":10187,"event":"flash","hwnd":5}\r\n{"t":10187,"event":"activated","hwnd":5}\n');
  feed.push('{"t":10187,"event":"flash","hwnd":6}\n'); // another window's
  clock = 10_400;
  feed.push('{"t":10390,"event":"fla'); // one line in two pieces is one flash, heard when whole
  clock = 10_401;
  feed.push('sh","hwnd":5}\n');
  assert.equal(heardBetween(feed.events, "flash", 5, 10_000), 3);
  assert.equal(heardBetween(feed.events, "flash", 5, 10_000, 10_200), 1, "`to` is not counted");
  assert.equal(heardBetween(feed.events, "flash", 5, 10_201), 1);
  assert.equal(heardBetween(feed.events, "activated", 5, 10_000), 1);
  assert.equal(feed.events.at(-1).at, 10_401);
});

// window.ps1's C#, compiled as the lane compiles it; the form is made but never shown, and the commands only read
// (`fg`, `find`) or fail before they act (`give` without a handle), so no window moves.
const COMMANDS_PS1 = [
  String.raw`param([string]$Source, [string]$Log)`,
  String.raw`$ErrorActionPreference = 'Stop'`,
  String.raw`$m = [regex]::Match([IO.File]::ReadAllText($Source), '(?s)\$source = @''\r?\n(.*?)\r?\n''@')`,
  String.raw`if (-not $m.Success) { throw "no C# source in $Source" }`,
  String.raw`Add-Type -TypeDefinition $m.Groups[1].Value -ReferencedAssemblies System.Windows.Forms, System.Drawing`,
  String.raw`$w = New-Object AttentionWatch -ArgumentList $Log`,
  String.raw`foreach ($c in @('fg #5', 'find 4 #6', 'give notanumber #7', 'fg', 'quit #9')) { $w.Command($c) }`,
  String.raw`$id = $null`,
  String.raw`try { $words = [AttentionWatch]::Bare('quit #3', [ref]$id) } catch { $words = @('failed:', $_.Exception.Message) }`,
  String.raw`[Console]::Out.WriteLine('BARE ' + ($words -join ',') + ' ' + $id)`,
].join("\r\n");

test(
  "window.ps1 answers a command with its number, and one without a number as before",
  windowsOnly,
  () => {
    const dir = mkdtempSync(path.join(scratch, "window-"));
    const script = path.join(dir, "commands.ps1");
    const log = path.join(dir, "shell.jsonl");
    writeFileSync(script, COMMANDS_PS1);
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "-Source",
        path.join(here, "window.ps1"),
        "-Log",
        log,
      ],
      { encoding: "utf8", windowsHide: true, timeout: 120_000 },
    );
    const lines = readFileSync(log, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map((e) => [e.event, e.id]),
      [
        ["fg", 5],
        ["found", 6],
        ["error", 7],
        ["fg", undefined],
        ["quit", 9],
      ],
    );
    assert.ok(!("id" in lines[3]), "a command without a number is answered without one");
    assert.ok(lines.every((e) => typeof e.t === "number"));
    assert.ok(Array.isArray(lines[1].windows));
    assert.equal(lines[2].command, "give notanumber #7");
    assert.ok(typeof lines[2].message === "string" && lines[2].message.length > 0);
    // The reader thread ends on `quit` whether or not it carries a number.
    assert.match(out, /^BARE quit ,"id":3\r?$/m);
  },
);
