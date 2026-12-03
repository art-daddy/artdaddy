// A web server on this machine for the links the agent imports with `import_media` (art-daddy/backlog#238). Each path
// answers with the status, the declared type (or none) and the body a test sets, and every request is noted with how
// much of the body went out and how it ended, so a test can tell a body the app read to its end from one it hung up on
// after the headers. Nothing here reaches the internet: it listens on 127.0.0.1, on a port the system picks.
//
// The app fetches a link from inside its own window, so each answer allows any origin (CORS), as a host that lets
// browsers download its files does; a server that does not is refused before the app sees a status.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

/** How one path answers. */
export interface Answer {
  /** 200 by default; a `location` makes it 302. */
  status?: number;
  /** The Content-Type header; null sends none at all. */
  type?: string | null;
  /** The whole body. */
  body?: Buffer | string;
  /** Or the body made as it is sent, a piece at a time (a big file, never held whole). */
  pieces?: () => Iterable<Buffer>;
  /** The Content-Length to declare; the body's own length when it is known. */
  length?: number;
  /** Redirect here (302). */
  location?: string;
  /** Send this many bytes of the body, then wait: until the app hangs up, the test calls `release(path)` (the rest
   *  goes out) or `cut(path)` (the connection drops, as a network that died does), or `holdMs` passes (the rest goes
   *  out). */
  holdAfter?: number;
  holdMs?: number;
}

/** One request, as the server saw it. */
export interface Served {
  path: string;
  status: number;
  /** Bytes of the body handed to the connection. */
  sent: number;
  /** The whole body went out and the answer finished. */
  complete: boolean;
  /** The app closed the connection before the body was sent whole. */
  hungUp: boolean;
  /** The server dropped the connection itself (`cut`). */
  cut: boolean;
  /** The answer is over, one way or another. */
  over: boolean;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Content-Length, Content-Type",
};

type Held = { release: () => void; cut: () => void };

export class LinkServer {
  /** Every request, in arrival order. */
  readonly seen: Served[] = [];
  private readonly answers = new Map<string, Answer>();
  private readonly held = new Map<string, Held>();
  private readonly sockets = new Set<Socket>();

  private constructor(
    private readonly server: Server,
    readonly origin: string,
  ) {
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    server.on("request", (req, res) => void this.answer(req, res));
  }

  static async start(): Promise<LinkServer> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    return new LinkServer(server, `http://127.0.0.1:${port}`);
  }

  /** Make `path` answer like this; returns its link. */
  set(path: string, answer: Answer): string {
    this.answers.set(path, answer);
    return this.url(path);
  }

  url(path: string): string {
    return `${this.origin}${path}`;
  }

  /** The requests for one path, in order. */
  served(path: string): Served[] {
    return this.seen.filter((s) => s.path === path);
  }

  /** Let a held answer on `path` send the rest of its body. */
  release(path: string): void {
    this.held.get(path)?.release();
  }

  /** Drop the connection of a held answer on `path`, partway through its body. */
  cut(path: string): void {
    this.held.get(path)?.cut();
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", this.origin).pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...CORS, "Access-Control-Allow-Methods": "GET, OPTIONS" });
      res.end();
      return;
    }
    const a = this.answers.get(path) ?? { status: 404, type: "text/plain", body: "not found" };
    const status = a.location ? (a.status ?? 302) : (a.status ?? 200);
    const note: Served = {
      path,
      status,
      sent: 0,
      complete: false,
      hungUp: false,
      cut: false,
      over: false,
    };
    this.seen.push(note);
    let closed = false;
    const closedNow = new Promise<void>((resolve) =>
      res.on("close", () => {
        closed = true;
        note.hungUp = !res.writableFinished && !note.cut;
        note.over = true;
        resolve();
      }),
    );

    const whole = a.body === undefined ? null : Buffer.from(a.body);
    const headers: Record<string, string> = { ...CORS };
    if (a.type) headers["Content-Type"] = a.type;
    if (a.location) headers["Location"] = a.location;
    const length = a.length ?? whole?.length;
    if (length !== undefined) headers["Content-Length"] = String(length);
    res.writeHead(status, headers);

    const pieces: Iterable<Buffer> = whole ? [whole] : a.pieces ? a.pieces() : [];
    let holding = a.holdAfter !== undefined;
    for (const piece of pieces) {
      let rest = piece;
      while (rest.length && !closed) {
        // Stop exactly at the hold, wherever it falls inside a piece.
        const take = holding ? Math.min(rest.length, a.holdAfter! - note.sent) : rest.length;
        const out = rest.subarray(0, take);
        rest = rest.subarray(take);
        const flowing = res.write(out);
        note.sent += out.length;
        if (!flowing && !closed)
          await Promise.race([new Promise((r) => res.once("drain", r)), closedNow]);
        if (closed || !holding || note.sent < a.holdAfter!) continue;
        holding = false;
        const cut = await Promise.race([
          new Promise<boolean>((r) =>
            this.held.set(path, { release: () => r(false), cut: () => r(true) }),
          ),
          closedNow.then(() => false),
          ...(a.holdMs === undefined
            ? []
            : [new Promise<boolean>((r) => setTimeout(() => r(false), a.holdMs))]),
        ]);
        this.held.delete(path);
        if (cut && !closed) {
          note.cut = true;
          req.socket.destroy();
          await closedNow;
          return;
        }
      }
      if (closed) break;
    }
    if (closed) return;
    res.end(() => {
      note.complete = true;
    });
    await closedNow;
  }
}

/** A box an MP4 may carry at its top level and every reader skips ("free"): `size` bytes in all, of which this is the
 *  8-byte header. */
export function freeBox(size: number): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(size, 0);
  head.write("free", 4, "ascii");
  return head;
}

/** A real, playable MP4 grown to `total` bytes by a `free` box after it, sent 1 MiB at a time: a big file whose bytes
 *  need never be held whole. */
export function bigMp4(clip: Buffer, total: number): () => Iterable<Buffer> {
  const pad = total - clip.length;
  if (pad < 8) throw new Error("too small to grow");
  return function* () {
    yield clip;
    yield freeBox(pad);
    const zeros = Buffer.alloc(1 << 20);
    for (let left = pad - 8; left > 0; left -= zeros.length)
      yield left >= zeros.length ? zeros : zeros.subarray(0, left);
  };
}
