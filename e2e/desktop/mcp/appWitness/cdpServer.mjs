// A stand-in for a WebView2 debugging port, for app.test.mjs: the page list (GET /json) and a WebSocket that answers
// CDP the way App and the export lane's Driver use it, recording every request (an HTTP request, a WebSocket opened or
// closed, each CDP message) as one JSON line in --log. Nothing here is the app: it plays either the app's own web view
// (--role own, started by the stand-in app, fakeApp.cjs) or another program that holds the port (--role foreign).
//
//   node cdpServer.mjs --port <port> --log <file> --role own|foreign [--menu true|false] [--ws-port <port>]
//     [--drop-menu <n>] [--menu-after <ms>] [--linger <ms>]
//
// --drop-menu: the first n menu questions close the connection instead of being answered, as the client's own 30 s limit
// does to a busy page. --menu-after: a menu question is answered only after this long. --linger: how long the own web view
// outlives its app (it ends when the pipe from the app does).
//
// --menu: whether the page answers that its File menu is there. --ws-port: the port the page list points its WebSocket at
// (another program's, to play a page list that points elsewhere). The own web view prints EXIT when File > Exit is
// clicked, so the stand-in app can end the way the app does.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import http from "node:http";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const PORT = Number(arg("port"));
const LOG = arg("log");
const ROLE = arg("role", "foreign");
const MENU = arg("menu", "true") === "true";
const WS_PORT = Number(arg("ws-port", PORT));
let drops = Number(arg("drop-menu", "0"));
const MENU_AFTER = Number(arg("menu-after", "0"));
if (ROLE === "own")
  process.stdin
    .on("end", () => setTimeout(() => process.exit(0), Number(arg("linger", "0"))))
    .resume();
const asksMenu = (e) => /querySelectorAll\('button'\)/.test(e) && /'File'/.test(e);
const log = (line) =>
  appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), role: ROLE, ...line })}\n`);

// Where the page draws File and Exit, as FIND_BY_TEXT answers them (e2e/desktop/export/cdp.mjs).
const AT = { File: { x: 10, y: 10 }, Exit: { x: 10, y: 40 } };

function answer(msg, conn) {
  const p = msg.params ?? {};
  const line = { kind: "cdp", conn, method: msg.method };
  if (msg.method === "Runtime.evaluate") line.expr = String(p.expression ?? "").slice(0, 80);
  if (String(msg.method).startsWith("Input."))
    Object.assign(line, { type: p.type, key: p.key, x: p.x, y: p.y });
  log(line);
  if (msg.method === "Runtime.evaluate") {
    const e = String(p.expression ?? "");
    if (asksMenu(e)) return { result: { type: "boolean", value: MENU } };
    for (const [text, at] of Object.entries(AT))
      if (e.includes(JSON.stringify(text)))
        return { result: { type: "object", value: { ...at, disabled: false } } };
    return { result: { type: "undefined" } };
  }
  if (
    ROLE === "own" &&
    msg.method === "Input.dispatchMouseEvent" &&
    p.type === "mouseReleased" &&
    p.x === AT.Exit.x &&
    p.y === AT.Exit.y
  )
    process.stdout.write("EXIT\n");
  return {};
}

/** One WebSocket frame from the front of `b` (a client's frames are masked), or null until it has arrived whole. */
function frameOf(b) {
  if (b.length < 2) return null;
  const opcode = b[0] & 0x0f;
  const masked = (b[1] & 0x80) !== 0;
  let length = b[1] & 0x7f;
  let at = 2;
  if (length === 126) {
    if (b.length < 4) return null;
    length = b.readUInt16BE(2);
    at = 4;
  } else if (length === 127) {
    if (b.length < 10) return null;
    length = Number(b.readBigUInt64BE(2));
    at = 10;
  }
  const mask = masked ? b.subarray(at, at + 4) : null;
  const start = at + (masked ? 4 : 0);
  if (b.length < start + length) return null;
  const payload = Buffer.from(b.subarray(start, start + length));
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  return { opcode, payload, size: start + length };
}

function frame(payload, opcode = 1) {
  const n = payload.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) head = Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, payload]);
}

const server = http.createServer((req, res) => {
  log({ kind: "http", method: req.method, path: req.url });
  if (req.url.startsWith("/json")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify([
        {
          type: "page",
          id: "page-1",
          title: "witness",
          url: "http://127.0.0.1/witness",
          webSocketDebuggerUrl: `ws://127.0.0.1:${WS_PORT}/devtools/page/page-1`,
        },
      ]),
    );
    return;
  }
  res.writeHead(404);
  res.end();
});

let connections = 0;
server.on("upgrade", (req, socket) => {
  const conn = ++connections;
  log({ kind: "ws-open", conn, path: req.url });
  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let pending = Buffer.alloc(0);
  let closed = false;
  const closing = () => {
    if (!closed) log({ kind: "ws-close", conn });
    closed = true;
  };
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (let f = frameOf(pending); f; f = frameOf(pending)) {
      pending = pending.subarray(f.size);
      if (f.opcode === 8) {
        closing();
        socket.end(frame(Buffer.alloc(0), 8));
        return;
      }
      if (f.opcode === 9) socket.write(frame(f.payload, 10));
      if (f.opcode !== 1) continue;
      const msg = JSON.parse(f.payload.toString("utf8"));
      const menu = asksMenu(String(msg.params?.expression ?? ""));
      if (drops > 0 && menu) {
        drops -= 1;
        socket.destroy();
        return;
      }
      const reply = frame(Buffer.from(JSON.stringify({ id: msg.id, result: answer(msg, conn) })));
      // At once otherwise: the app ends as soon as it is told of File > Exit, and its web view with it.
      if (menu && MENU_AFTER) setTimeout(() => socket.write(reply), MENU_AFTER);
      else socket.write(reply);
    }
  });
  socket.on("close", closing);
  socket.on("error", () => {});
});

server.listen(PORT, "127.0.0.1", () => process.stdout.write(`LISTENING ${PORT}\n`));
