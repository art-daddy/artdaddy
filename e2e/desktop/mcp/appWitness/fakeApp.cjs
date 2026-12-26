// The stand-in app for app.test.mjs, here and in the export lane: node itself, here under the name the test's scratch
// config gives the app (qa-witness-app.exe, never artdaddy.exe), loaded with NODE_OPTIONS=--require <this file>.
// App.launch starts it the way it starts the app, with the debugging port in WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS. With
// QA_WITNESS_WEBVIEW=1 it starts its own web view, a child process serving that port (cdpServer.mjs --role own, with
// QA_WITNESS_MENU, QA_WITNESS_WS_PORT and the further arguments in QA_WITNESS_ARGS, a JSON list); otherwise none, and
// another program may hold the port. It ends when its web view says File > Exit was clicked, or when it is ended; its web
// view then ends too, told by the pipe between them.
"use strict";
const { spawn } = require("node:child_process");
const path = require("node:path");

const port = /--remote-debugging-port=(\d+)/.exec(
  process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS || "",
)?.[1];
setInterval(() => {}, 1 << 30);

if (process.env.QA_WITNESS_WEBVIEW === "1" && port) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const view = spawn(
    process.execPath,
    [
      path.join(__dirname, "cdpServer.mjs"),
      "--port",
      port,
      "--log",
      process.env.QA_WITNESS_LOG,
      "--role",
      "own",
      "--menu",
      process.env.QA_WITNESS_MENU || "true",
      ...(process.env.QA_WITNESS_WS_PORT ? ["--ws-port", process.env.QA_WITNESS_WS_PORT] : []),
      ...JSON.parse(process.env.QA_WITNESS_ARGS || "[]"),
    ],
    // detached: Node on Windows ends every other child with itself, and a web view outlives a crashed app for a moment.
    { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, detached: true },
  );
  view.stdout.on("data", (chunk) => {
    if (String(chunk).includes("EXIT")) {
      view.kill();
      process.exit(0);
    }
  });
}
