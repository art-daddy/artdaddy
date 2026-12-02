// A stand-in for the ArtDaddy service, for real-app QA runs that must not reach a real server.
//
// The desktop app will not open its editor until the service has checked the build (POST /client/compatibility,
// src/update/compatibility.ts). With no service it stops on "Verifying ArtDaddy", so a lane that points the app at a
// closed port can never get past the start screen. This answers that one check, "supported", for whatever catalog the
// app presents, and refuses every other request with 503: nothing here can reach a model or spend money. Each request
// is logged (method, path, status) so a run can show which routes the app tried.
//
// Never answer an /auth/ route with 401 and never log a body. Every build of the app, whatever its identifier, keeps its
// saved sign-in under the installed app's keychain entry (KEYCHAIN_SERVICE in src-tauri/src/lib.rs), so on a PC where
// the owner is signed in the app sends HIS refresh token to POST /auth/desktop/refresh here, and a 401 makes it clear
// that entry: his installed app would be signed out. 503 leaves it alone (the app goes offline and carries on).
//
//   node scripts/qa/standInServer.mjs [--port 8790] [--log <file>] [--flags <file>]
//
// With --flags, GET /client/export-flags answers 200 with that file's JSON (`{"v":1,"flags":{...}}`, the server's
// shape), read again at every request so a run can turn a switch off and on by rewriting the file. Without it, that
// route is refused like the others and the app keeps its compiled defaults (src/api/exportFlags.ts).
//
// Then serve the app's page with VITE_API_BASE_URL=http://127.0.0.1:<port> (scripts/qa/nightlyTiming.ps1 and the
// desktop-e2e job in .github/workflows/ci.yml do both).
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
};
const port = Number(arg("port", "8790"));
const logFile = arg("log", "");
const flagsFile = arg("flags", "");

function cors(req, res) {
  // The dev app's page (served by vite) calls this from another origin, with its own headers.
  res.setHeader("access-control-allow-origin", req.headers.origin || "*");
  res.setHeader("access-control-allow-credentials", "true");
  res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader(
    "access-control-allow-headers",
    req.headers["access-control-request-headers"] || "content-type, authorization",
  );
  res.setHeader("vary", "origin");
}

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    cors(req, res);
    const path = (req.url || "/").split("?")[0];
    let status = 503;
    if (req.method === "OPTIONS") {
      status = 204;
      res.writeHead(204);
      res.end();
    } else if (req.method === "POST" && path === "/client/compatibility") {
      let catalog = null;
      try {
        catalog = JSON.parse(body).catalog_id ?? null;
      } catch {
        /* answered below as a bad request */
      }
      status = typeof catalog === "string" && catalog ? 200 : 400;
      if (status === 200)
        reply(res, 200, { catalog_id: catalog, supported: true, required_update: false });
      else reply(res, 400, { detail: "catalog_id is required" });
    } else if (req.method === "GET" && path === "/client/export-flags" && flagsFile) {
      let answer = null;
      try {
        answer = JSON.parse(readFileSync(flagsFile, "utf8"));
      } catch {
        /* refused below, as with no file */
      }
      status = answer ? 200 : 503;
      reply(res, status, answer ?? { detail: "QA stand-in: the flags file cannot be read" });
    } else {
      reply(res, 503, { detail: "QA stand-in: no service here" });
    }
    const line = `${new Date().toISOString()} ${req.method} ${path} ${status}`;
    console.log(line);
    if (logFile) appendFileSync(logFile, `${line}\n`);
  });
});

server.listen(port, "127.0.0.1", () =>
  console.log(`QA stand-in service on http://127.0.0.1:${port}`),
);
