// The stand-in app for app.test.mjs: node itself, under the name the test's scratch config gives the app
// (qa-witness-app.exe, never artdaddy.exe), loaded with NODE_OPTIONS=--require <this file>. App.launch starts it the way it
// starts the app, with the debugging port in WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS. With QA_WITNESS_WEBVIEW=1 it starts its
// own web view, a child process serving that port (cdpServer.mjs --role own, with QA_WITNESS_MENU and QA_WITNESS_WS_PORT);
// otherwise none, and another program may hold the port. It ends when its web view says File > Exit was clicked, or when
// it is ended.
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
    ],
    { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  view.stdout.on("data", (chunk) => {
    if (String(chunk).includes("EXIT")) {
      view.kill();
      process.exit(0);
    }
  });
}
