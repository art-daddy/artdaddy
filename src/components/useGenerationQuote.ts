import { useEffect, useMemo, useState } from "react";

import { quoteHold, type GenerationQuote } from "../api/quote";
import type { Work } from "../api/sessionGate";
import { useEditor } from "../store/editor";
import { holdInputs, type HoldInputs, priceIsCeiling } from "../tools/holdInputs";

/** The price of a call that has one: `estimate` when the call can cost more than it, and the `quote`, which is undefined until
 *  the server has answered and null when it cannot say. */
export interface CallPrice {
  estimate: boolean;
  quote: GenerationQuote | null | undefined;
}

/** The price the server quotes for a generation tool call, asked for whoever the call is for (`work`). Null when none is asked
 *  for (the tool holds nothing, or would refuse the call). Its `quote` is never an answer to an older question.
 *
 *  Keyed by what the price depends on, not by the arguments object: a new object with the same inputs is the same question,
 *  so a changed prompt does not ask again. The question is withdrawn when the bar goes away or the inputs change. The open
 *  project's shape is one of those inputs: an image call that names no aspect ratio is sent with the one nearest it. */
export function useGenerationQuote(
  tool: string,
  args: Record<string, unknown>,
  work: Work | undefined,
): CallPrice | null {
  const width = useEditor((s) => s.timeline?.canvas?.width);
  const height = useEditor((s) => s.timeline?.canvas?.height);
  const key = JSON.stringify(holdInputs(tool, args, width && height ? { width, height } : null));
  const inputs = useMemo(() => JSON.parse(key) as HoldInputs | null, [key]);
  const [answer, setAnswer] = useState<{ key: string; quote: GenerationQuote | null } | null>(null);

  useEffect(() => {
    if (!inputs) return;
    const controller = new AbortController();
    const answered = (quote: GenerationQuote | null) => {
      if (!controller.signal.aborted) setAnswer({ key, quote });
    };
    quoteHold(inputs, work, controller.signal).then(answered, () => answered(null));
    return () => controller.abort();
  }, [inputs, key, work]);

  return (
    inputs && {
      estimate: !priceIsCeiling(inputs),
      quote: answer?.key === key ? answer.quote : undefined,
    }
  );
}
