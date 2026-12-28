// A registry of tools this client can execute locally. Handlers take the tool's
// JSON args and return a JSON-serialisable result (the same shape a server-side
// tool returns). Populated per platform (empty on web; Tauri/Node fills it in).
import { clampArgs, dropStrictNulls, numbersFromText } from "../contract/clamp";
import { unknownParams, unknownParamsError } from "../contract/params";
import { toolDefinition, type RawTool } from "../contract";
import { assertCompatibleClient } from "../update/compatibility";
import { argumentsHelp } from "./projectRef";
import {
  agentEventContext,
  createToolTrace,
  type AgentEventContext,
  type ToolTrace,
} from "../api/agentEvents";

export type ToolResult = unknown;
export type ToolHandler = (args: Record<string, unknown>) => ToolResult | Promise<ToolResult>;

/** Why a call that carries an argument its tool does not declare is refused, or null. `alsoTaken` names what a caller takes
 *  besides (the MCP door's `id`). One sentence for the app, the MCP door and the evals' stand-in. */
export function unknownParamsRefusal(
  name: string,
  args: Record<string, unknown>,
  alsoTaken: readonly string[] = [],
): string | null {
  const unknown = unknownParams(name, args).filter((k) => !alsoTaken.includes(k));
  if (!unknown.length) return null;
  return `${unknownParamsError(name, unknown)}${argumentsHelp(name)}`;
}

export class ClientToolRegistry {
  private handlers = new Map<string, { definition: RawTool; handler: ToolHandler }>();

  register(name: string, handler: ToolHandler): this {
    const definition = toolDefinition(name);
    if (!definition) throw new Error(`no client catalog definition: ${name}`);
    this.handlers.set(name, { definition, handler });
    return this;
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  names(): string[] {
    return [...this.handlers.keys()];
  }

  get size(): number {
    return this.handlers.size;
  }

  async run(
    name: string,
    rawArgs: Record<string, unknown>,
    labels: AgentEventContext = agentEventContext(),
    callTrace: ToolTrace = createToolTrace(name, rawArgs, labels),
  ): Promise<ToolResult> {
    assertCompatibleClient();
    // Recorded HERE rather than in the agent loop because this is the only point every tool
    // call passes through -- the loop never sees the three rejections below, and they are the
    // ones that mean the model is calling the tool wrong.
    const trace = (result: ToolResult): ToolResult => {
      callTrace.result(result);
      return result;
    };
    const handler = this.handlers.get(name)?.handler;
    if (!handler) {
      const error = new Error(`no client tool registered: ${name}`);
      callTrace.error(error);
      throw error;
    }
    // Tool-call arguments are always a JSON object; anything else (null, array,
    // primitive) is malformed input -> reject gracefully instead of letting a
    // handler dereference it and crash. Each refusal of the arguments ends with the
    // tool's way to get them right, where it has one (argumentsHelp).
    if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      return trace({
        ok: false,
        error: `${name}: arguments must be an object.${argumentsHelp(name)}`,
      });
    }
    // Strict mode forces the model to emit EVERY declared property, so "I'm not
    // setting this" arrives as an explicit null. Normalise that back to absent
    // before anything reads the args (see dropStrictNulls). Then read a number the
    // model wrote as text ("1920" for an integer) as the number (see numbersFromText).
    const args = numbersFromText(name, dropStrictNulls(name, rawArgs));
    // Reject any top-level arg the served schema does not declare, so a mis-named
    // or hallucinated param fails LOUDLY instead of being silently ignored (our
    // server-declares / client-executes split can't catch that at compile time).
    // Underscore-prefixed keys are client-internal (e.g. _model_id) and allowed. A param the
    // tool no longer takes is refused the same way, and the refusal says where it went.
    const refusal = unknownParamsRefusal(name, args);
    if (refusal) return trace({ ok: false, error: refusal });
    // Deliberately NOT symmetrical: there is no required-param gate here. The schema already
    // declares them, and each handler's own message is more specific than a generic "missing
    // required param" could be ("text must be a non-empty string" beats "missing text").
    // Adding one replaced ~30 better messages with a worse one.
    // The dispatch boundary is crash-proof: a handler that throws (or rejects) on
    // malformed args becomes a graceful { ok:false } so the agent loop can recover
    // instead of the whole turn dying. Clamp numeric args to contract min/max first.
    try {
      return trace(await handler(clampArgs(name, args)));
    } catch (e) {
      return trace({ ok: false, error: `${name}: ${(e as Error)?.message ?? String(e)}` });
    }
  }
}
