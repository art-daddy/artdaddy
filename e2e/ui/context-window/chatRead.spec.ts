// read_file {path: "chat"} (art-daddy/backlog#229): the agent reads the earlier chat again, in pieces, including what
// a compaction summarized away. Since the integration commit 35bdc3b4 it reads through chatHistory, which keeps every
// message, reply, call, result and summary, and no longer the lines a ROUND ended with (a service error, a refusal, a
// Stop). R5 records what the agent can and cannot learn from it about a turn that failed or was stopped: a finding for
// the report, judged against what the agent needs, not a rule this test makes up.
import { errorResult, say, stream } from "../agent-and-models/lib/reply";
import { readsFile } from "./fixtures/replies/readFile";
import { expect, test } from "./lib/rig";

test("R5: read_file on 'chat' gives every message, call and result; what it says of a failed and a stopped turn is recorded", async ({
  qa,
}) => {
  await qa.openProject("sweep_qa_ctxw_chatread");
  // 1. A turn whose step ran, then whose next round failed (a service error).
  qa.server.script(
    stream("reads the timeline", {
      result: {
        kind: "tool_calls",
        pending_calls: [{ call_id: "call_qa_r5_1", name: "get_timeline", arguments: {} }],
        final_text: "",
        error: "",
        finish_reason: "tool_calls",
        usage: { input_tokens: 1200, output_tokens: 40, cost_usd: 0 },
        provider_snapshot: {},
      },
    }),
    stream("fails", { result: errorResult("The AI service had a problem.") }),
  );
  await qa.send("R5-FIRST make the opening punchier");
  await expect(qa.pane.getByRole("button", { name: /Try again/ })).toBeVisible();
  // 2. The person tries again in words; it works.
  qa.server.script(say("R5-SECOND-REPLY the opening is shorter now."));
  await qa.send("R5-SECOND try again with the warm b-roll");
  await expect(qa.reply(/R5-SECOND-REPLY/)).toBeVisible();
  await qa.idle();
  // 3. A turn the person stopped.
  qa.server.script(stream("hangs", { delta: "Adding " }, { hang: true }));
  await qa.send("R5-THIRD add a title card");
  await expect.poll(() => qa.server.modelRounds().at(-1)?.holding ?? false).toBe(true);
  await qa.stopButton.click();
  await qa.idle();
  // 4. The agent reads the chat.
  qa.server.script(readsFile("chat", {}, "Reading our chat."), say("R5-DONE read it."));
  await qa.send("R5-FOURTH what did we try so far?");
  await expect(qa.reply(/R5-DONE/)).toBeVisible();
  const rounds = qa.server.modelRounds();
  const body = rounds.at(-1)!.body as {
    round_input?: { tool_results?: Array<{ name: string; result: Record<string, unknown> }> };
  };
  const result = (body.round_input?.tool_results ?? []).find((r) => r.name === "read_file")?.result;
  expect(result, "read_file's result reached the model").toBeTruthy();
  const text = JSON.stringify(result);
  // What must be there: every message the person wrote, the call and its result, the reply.
  for (const m of [
    "R5-FIRST",
    "R5-SECOND try again",
    "R5-SECOND-REPLY",
    "R5-THIRD",
    "get_timeline",
  ])
    expect(text, `${m} in the chat read back`).toContain(m);
  // What is recorded, not judged here: whether the failed round's words and the Stop appear at all.
  const facts = {
    serviceErrorShown: /AI service had a problem|service ran into a problem/i.test(text),
    stopShown: /stopped|you stopped|was stopped/i.test(text),
    partialReplyShown: text.includes("Adding"),
  };
  test.info().annotations.push({ type: "observation", description: JSON.stringify(facts) });
  await test.info().attach("read_file-chat.json", {
    body: JSON.stringify(result, null, 2),
    contentType: "application/json",
  });
});
