// The stand-in ArtDaddy service for the real-app attachment lane (attachRefs.mjs, art-daddy/backlog#80): the
// context-window lane's stand-in (../context-window/standIn.mjs), its sign-in, token and paid-route rules kept as they
// are (every /auth/ route 503 and unread, any request carrying a token refused unread, every paid route refused), plus
// two things this lane must see whole:
//
//   - The body of every model round (POST /inference/stream), kept in this process and written to the run folder by
//     the lane: the request IS what the model's input is rebuilt from (round_input.user_text, the chat history in
//     transcript.requests), and the question of this lane is which words of it name a file. Every file the lane
//     attaches is a copy it made in its own run folder, so a body holds nothing but the lane's own test data.
//   - The body of a problem report (POST /telemetry/feedback), answered {"ok": true} as the server does when it
//     stored one. Every other /telemetry route stays 204 and unread.
import { CtxStandIn } from "../context-window/standIn.mjs";

export class AttachStandIn extends CtxStandIn {
  constructor(opts = {}) {
    super(opts);
    /** Every model round's request body, parsed, in order (index matches `rounds`). */
    this.bodies = [];
    /** Every problem report's body, parsed, in order. */
    this.feedback = [];
  }

  async readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", () => resolve(""));
    });
  }

  async answer(req, res) {
    const path = (req.url || "/").split("?")[0];
    const method = req.method || "GET";
    if (method === "POST" && path === "/telemetry/feedback" && !req.headers.authorization) {
      const raw = await this.readBody(req);
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = null;
      }
      this.feedback.push({ at: Date.now(), raw, body });
      this.note(method, path, this.json(req, res, 200, { ok: true }));
      return;
    }
    return super.answer(req, res);
  }

  async modelRound(req, res, body, raw) {
    this.bodies.push({ at: Date.now(), raw, body });
    return super.modelRound(req, res, body, raw);
  }
}
