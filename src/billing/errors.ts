// How a failed billing call reaches the screen: the server's code and status, and the sentence a
// person reads. Whatever failed, the request id of the purchase is kept by the caller (see
// ./intents), because an answer that did not arrive may still have created something at Dodo.
import { ArtDaddyError } from "../lib/errors";
import { billingMessage } from "./messages";

export class BillingError extends ArtDaddyError {
  /** The server's error code, or `network` / `timeout` when no answer came. */
  readonly code: string;
  /** The server decided and told the person: not a fault of the app to report. */
  readonly expected = true;
  readonly status: number;
  readonly reason: string;

  constructor(status: number, code: string, reason: string) {
    super(reason || code);
    this.name = "BillingError";
    this.status = status;
    this.code = code;
    this.reason = reason;
  }

  get userMessage(): string {
    return billingMessage(this.code, this.status);
  }

  /** No answer arrived, so what the call may have done is unknown (as opposed to refused). */
  get outcomeUnknown(): boolean {
    return this.status === 0 || this.status >= 500;
  }
}

/** Read the server's `{"detail": {"error", "reason"}}` envelope; anything else keeps its status. */
export async function errorFromResponse(res: Response): Promise<BillingError> {
  let code = `http_${res.status}`;
  let reason = res.statusText;
  try {
    const body: unknown = await res.json();
    const detail = (body as { detail?: unknown } | null)?.detail;
    if (typeof detail === "string") {
      reason = detail;
    } else if (typeof detail === "object" && detail !== null) {
      const d = detail as { error?: unknown; reason?: unknown };
      if (typeof d.error === "string" && d.error) code = d.error;
      if (typeof d.reason === "string") reason = d.reason;
    }
  } catch {
    /* an error page, or nothing: the status says enough */
  }
  return new BillingError(res.status, code, reason);
}
