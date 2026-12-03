// A model of how ffmpeg reads a filtergraph, for tests: libavfilter's graphparser.c
// (avfilter_graph_segment_parse, chain_parse, filter_parse, linklabels_parse, parse_link_name),
// libavfilter's ff_filter_opt_parse and libavutil's av_get_token and av_opt_get_key_value, as the
// shipped ffmpeg (8.x, N-127021) runs them. Written from ffmpeg's source and on its own, NOT from
// src/tools/ffmpegArgs.ts, so it can check that file. src/tools/ffmpegArgs.smoke.e2e.ts checks this
// model against the shipped binary.
//
// What it leaves out: which filters exist and how many options each takes unnamed. A filter here
// takes any number of unnamed options before its first named one (ffmpeg stops at the filter's own
// count); a graph naming no real filter still parses.

const WHITESPACE = " \n\t\r";

export class GraphError extends Error {}

export interface ModelFilter {
  inputs: string[];
  name: string;
  /** `[name or null when unnamed, value]` per option; null when the filter has no `=`. */
  options: Array<[string | null, string]> | null;
  outputs: string[];
}

function skipWhitespace(s: string, at: number): number {
  while (at < s.length && WHITESPACE.includes(s[at])) at++;
  return at;
}

/** av_get_token: the text up to the first character of `term` that is neither escaped (`\`) nor
 *  quoted (`'...'`), without the escapes and quotes, and without whitespace at its start or any
 *  unescaped, unquoted whitespace at its end. */
export function avGetToken(s: string, at: number, term: string): { token: string; at: number } {
  let i = skipWhitespace(s, at);
  let out = "";
  let end = 0;
  while (i < s.length && !term.includes(s[i])) {
    const c = s[i++];
    if (c === "\\" && i < s.length) {
      out += s[i++];
      end = out.length;
    } else if (c === "'") {
      while (i < s.length && s[i] !== "'") out += s[i++];
      if (i < s.length) {
        i++;
        end = out.length;
      }
    } else out += c;
  }
  let n = out.length;
  while (n > end && WHITESPACE.includes(out[n - 1])) n--;
  return { token: out.slice(0, n), at: i };
}

/** libavutil opt.c is_key_char. */
function isKeyChar(c: string): boolean {
  return /^[A-Za-z0-9_./-]$/.test(c);
}

/** libavutil opt.c get_key: `name =`, or null. */
function getKey(s: string, at: number): { key: string; at: number } | null {
  let i = skipWhitespace(s, at);
  const start = i;
  while (i < s.length && isKeyChar(s[i])) i++;
  const keyEnd = i;
  i = skipWhitespace(s, i);
  if (i >= s.length || s[i] !== "=") return null;
  return { key: s.slice(start, keyEnd), at: i + 1 };
}

/** ff_filter_opt_parse over one filter's options text. */
export function parseOptions(opts: string): Array<[string | null, string]> {
  const pairs: Array<[string | null, string]> = [];
  let unnamedAllowed = true;
  let i = 0;
  while (i < opts.length) {
    const key = getKey(opts, i);
    if (!key && !unnamedAllowed) throw new GraphError(`No option name near '${opts.slice(i)}'`);
    const value = avGetToken(opts, key ? key.at : i, ":");
    pairs.push([key ? key.key : null, value.token]);
    if (key) unnamedAllowed = false;
    i = value.at;
    if (i < opts.length) i++;
  }
  return pairs;
}

function parseLabels(s: string, at: number): { labels: string[]; at: number } {
  const labels: string[] = [];
  let i = at;
  while (s[i] === "[") {
    const t = avGetToken(s, i + 1, "]");
    if (!t.token) throw new GraphError("Bad (empty?) label");
    if (s[t.at] !== "]") throw new GraphError("Mismatched '['");
    labels.push(t.token);
    i = skipWhitespace(s, t.at + 1);
  }
  return { labels, at: i };
}

function parseFilter(s: string, at: number): { filter: ModelFilter; at: number } {
  const inputs = parseLabels(s, at);
  const name = avGetToken(s, inputs.at, "=,;[");
  let i = name.at;
  let options: Array<[string | null, string]> | null = null;
  if (s[i] === "=") {
    const opts = avGetToken(s, i + 1, "[],;");
    options = parseOptions(opts.token);
    i = opts.at;
  }
  const outputs = parseLabels(s, i);
  return {
    filter: { inputs: inputs.labels, name: name.token, options, outputs: outputs.labels },
    at: skipWhitespace(s, outputs.at),
  };
}

/** The chains of filters ffmpeg reads from `graph`; throws GraphError where ffmpeg refuses it. */
export function parseGraph(graph: string): ModelFilter[][] {
  let i = skipWhitespace(graph, 0);
  if (graph.startsWith("sws_flags=", i)) {
    const end = graph.indexOf(";", i);
    if (end < 0) throw new GraphError("sws_flags not terminated with ';'");
    i = end + 1;
  }
  i = skipWhitespace(graph, i);
  const chains: ModelFilter[][] = [];
  while (i < graph.length) {
    const chain: ModelFilter[] = [];
    while (i < graph.length) {
      const f = parseFilter(graph, i);
      chain.push(f.filter);
      i = f.at;
      const c = graph[i];
      if (i < graph.length && c !== "," && c !== ";")
        throw new GraphError(`Trailing garbage after a filter: ${graph.slice(i)}`);
      if (i < graph.length) {
        i = skipWhitespace(graph, i + 1);
        if (c === ";") break;
      }
    }
    chains.push(chain);
    i = skipWhitespace(graph, i);
  }
  if (!chains.length) throw new GraphError("No filters specified in the graph description");
  return chains;
}
