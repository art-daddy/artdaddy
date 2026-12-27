// The model answers, and the server says how full the chat's context window is now and what the round
// cost: the round's `context` block (the model's window and the room kept for the reply, from the
// server's model catalog, and what the round's LAST model call read) and `usage.credits`, as the server
// sends them since art-daddy/backlog#229.
import { say, type ContextAccount, type Reply } from "../../lib/reply";

/** The window, and the room in it kept for the reply, of every GPT chat model the app offers, as the
 *  server's catalog has them. */
const GPT_WINDOW = 272_000;
const GPT_REPLY_RESERVE = 32_768;

export interface Account {
  /** What the round's last model call read: what the window holds now. */
  inWindow: number;
  /** What all the round's model calls read together (`usage.input_tokens`): more than the window holds
   *  when the reply was cut at the reserve and carried on. The window's own count when left out. */
  readInAll?: number;
  /** How many times the reply was carried on. */
  continued?: number;
  /** The credits the round was charged. Left out, as the server leaves them out when it does not know
   *  the charge. */
  credits?: number;
  /** A window other than the GPT chat models' (a model with a smaller one). */
  window?: number;
  replyReserve?: number;
}

/** The round's `context` block, for the model the app starts on. */
function contextOf(account: Account): ContextAccount {
  return {
    model: "gpt-6-luna",
    window: account.window ?? GPT_WINDOW,
    reply_reserve: account.replyReserve ?? GPT_REPLY_RESERVE,
    input_tokens: account.inWindow,
    cached_tokens: 0,
    continued: account.continued ?? 0,
  };
}

/** The model answers in words; the round's result carries the account. */
export function answerWithAccount(text: string, account: Account): Reply {
  return say(text, {
    gapMs: 20,
    usage: {
      input_tokens: account.readInAll ?? account.inWindow,
      ...(account.credits === undefined ? {} : { credits: account.credits }),
    },
    context: contextOf(account),
  });
}

/** The same answer, its line held open after the first word until the test calls `server.release()`. */
export function heldAnswerWithAccount(text: string, account: Account): Reply {
  const reply = answerWithAccount(text, account);
  if (reply.kind !== "stream") return reply;
  const [first, ...rest] = reply.steps;
  return {
    ...reply,
    steps: [first, { hold: true }, ...rest],
    note: `${reply.note}, held after its first word`,
  };
}
