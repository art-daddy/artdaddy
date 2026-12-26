// Preloaded into the measuring kit by segmentKit.test.ts: the programs the kit starts are faked, the chip
// encodes, and the first test film fails to be made. The clock stands still, so two runs ask for the same names.
const cp = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { PassThrough } = require("node:stream");

const PC = { apps: 0, line: "Online", battery: "NoSystemBattery", processor: "fixture", windows: "fixture" };
const video = [{ name: "fixture NVIDIA", driver: "1" }];

function answer(program, args) {
  if (program === "git") return {};
  if (program === "powershell.exe")
    return args.some((arg) => arg.includes("Win32_OperatingSystem")) ? { out: JSON.stringify({ ...PC, video }) } : {};
  if (!program.endsWith("fake-ffmpeg.exe")) throw new Error(`unexpected program: ${program}`);
  if (args.includes("-h")) return { out: " -forced-idr <boolean>\n" };
  if (args.includes("-version")) return { out: "ffmpeg version fixture\n" };
  if (args.some((arg) => arg.startsWith("testsrc2="))) return {};
  if (args.some((arg) => arg.startsWith("mandelbrot="))) return { err: "fixture stop at the first test film", code: 1 };
  throw new Error(`unexpected ffmpeg command: ${args.join(" ")}`);
}

const spawn = cp.spawn;
cp.spawn = function (program, args, options) {
  // vite-node's own compiler.
  if (/[\\/]esbuild(\.exe)?$/.test(program)) return spawn.call(this, program, args, options);
  const { out = "", err = "", code = 0 } = answer(program, args);
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  setImmediate(() => {
    child.stdout.end(out);
    child.stderr.end(err);
    setImmediate(() => child.emit("close", code));
  });
  return child;
};
syncBuiltinESMExports();

// Free disk space is not what is tested.
fs.promises.statfs = async () => ({ bavail: 2 ** 30, bsize: 4096 });

const Clock = Date;
globalThis.Date = class extends Clock {
  constructor(...args) {
    super(...(args.length === 0 ? [Clock.UTC(2026, 0, 2, 3, 4, 5)] : args));
  }
};
