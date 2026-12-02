// How run_ffmpeg puts a project file's path into the agent's ffmpeg arguments.
//
// The agent writes `{out}` and `{in0}`, `{in1}`, ... where a file goes, and run_ffmpeg puts the file's
// absolute path there. In a plain argument (`-i {in0}`, the output) the path goes in as it is. In an
// argument ffmpeg reads as a FILTERGRAPH it does not: ffmpeg parses that text twice. The graph level
// splits filters at `,` `;` `[` `]` (and a filter's name from its options at `=`); the option level
// splits a filter's options at `:` and an option's name from its value at `=`. Both read `\` as an
// escape and `'...'` as a quote, and both drop unescaped whitespace at the ends of what they read. A
// Windows path's drive colon ended the option there: `file=C:/Users/you/...` was read as `file=C` and
// an option named `/Users/you/...`, so every such command failed with -22 on Windows (backlog #279), and a
// file named `a,b.mp4` could add a filter on any system.
//
// So a path in a filtergraph is escaped for both levels, for the place it stands: each character
// either level treats as special gets a `\`, and inside quotes (the agent may write `file='{out}'`)
// a path holding any is put outside them, the quote closed before it and opened again after it.
// The text after the path parses exactly as it would have without it.
//
// Escaping was chosen over running ffmpeg in the output's folder and writing a bare name there: an
// input on another drive has no relative path at all, and an output's own name may hold `,` or `'`.

/** A placeholder the agent writes where a file goes: `{out}`, `{in0}`, ... */
const PLACEHOLDER = /\{(\w+)\}/g;
/** The same, matched only where it starts. */
const PLACEHOLDER_AT = /\{(\w+)\}/y;

/** An option whose value ffmpeg reads as a filtergraph: `-vf`, `-af`, `-lavfi`, `-filter_complex`, and
 *  `-filter` with any stream specifier. `-filter_script`, `-filter_complex_script` and the `-/vf`
 *  spellings name a FILE, so their value is a plain argument. */
const GRAPH_OPTION = /^-(?:vf|af|lavfi|filter_complex|filter(?::\S*)?)$/;

/** ffmpeg's whitespace (libavutil's WHITESPACES): what both levels drop from the ends of a value. */
const WHITESPACE = " \n\t\r";
/** What the graph level treats as special in any token: its escape and quote, every token's end
 *  (a label's `]`, a name's `=,;[`, the options' `[],;`), and whitespace. */
const GRAPH_SPECIAL = /[\\'[\],;= \n\t\r]/g;
/** What the option level treats as special: its escape and quote, the `:` between options, the `=`
 *  after an option's name (a value with none given is read as a name when it is followed by `=`), and
 *  whitespace. */
const OPTION_SPECIAL = /[\\':= \n\t\r]/g;

/** Which of `args` ffmpeg reads as a filtergraph: the value of a filtergraph option, and the `-i` of
 *  an input whose format is `lavfi` (that input IS a filtergraph). */
export function graphArgs(args: readonly string[]): boolean[] {
  const graph = args.map(() => false);
  let format: string | null = null;
  for (let i = 0; i < args.length - 1; i++) {
    const arg = args[i];
    if (GRAPH_OPTION.test(arg)) graph[++i] = true;
    else if (arg === "-f") format = args[++i];
    else if (arg === "-i") {
      graph[++i] = format === "lavfi";
      format = null;
    }
  }
  return graph;
}

/** Where a placeholder stands in a filtergraph, as ffmpeg's two levels will read it. */
interface Spot {
  /** In a filter's options (after `name=`), which the option level reads a second time. */
  options: boolean;
  graphQuoted: boolean;
  /** The graph level has just read a `\` that escapes the next character. */
  graphEscaped: boolean;
  optionQuoted: boolean;
  optionEscaped: boolean;
}

/** `text` as one level must be given it to read back `text`: each special character escaped with
 *  `\`. Inside quotes a text with nothing special stays as it is; any other closes the quote first
 *  and opens it again after, so its escapes count (and a quote the agent never closes cannot drop a
 *  space it ends with). A `\` the template left just before the placeholder escapes our first
 *  character, so it stands in for ours. */
function escapeLevel(text: string, quoted: boolean, escaped: boolean, special: RegExp): string {
  const out = text.replace(special, "\\$&");
  if (quoted) return out === text ? text : `'${out}'`;
  return escaped && out.startsWith("\\") ? out.slice(1) : out;
}

/** `path` written into a filtergraph at `spot`: what the option level is handed, and what the
 *  graph text holds. */
function escapeAt(path: string, spot: Spot): { option: string; graph: string } {
  const option = spot.options
    ? escapeLevel(path, spot.optionQuoted, spot.optionEscaped, OPTION_SPECIAL)
    : path;
  return {
    option,
    graph: escapeLevel(option, spot.graphQuoted, spot.graphEscaped, GRAPH_SPECIAL),
  };
}

type Token = "label" | "name" | "options";
/** The characters that end each token at the graph level (libavfilter graphparser.c). */
const TOKEN_ENDS: Record<Token, string> = { label: "]", name: "=,;[", options: "[],;" };

/** The token the parser starts at a character found between tokens: a label after `[`, a filter's
 *  options after `=`, nothing at a separator or whitespace, and otherwise a filter's name, of which
 *  the character is the first. */
function opens(c: string): Token | null {
  if (c === "[") return "label";
  if (c === "=") return "options";
  if (c === "," || c === ";" || WHITESPACE.includes(c)) return null;
  return "name";
}

/** `graph` with every placeholder filled by `fill`, which is told where each one stands. Follows
 *  libavfilter's parser: link labels `[...]`, a filter's name, `=` and its options, then `,` or `;`;
 *  inside each token `\` escapes and `'...'` quotes, and inside options the option level reads the
 *  graph level's output the same way. `null` when a placeholder stands where no escape protects it. */
function fillGraph(graph: string, fill: (name: string, spot: Spot) => string): string | null {
  let at = 0;
  while (at < graph.length && WHITESPACE.includes(graph[at])) at++;
  // A graph opening with `sws_flags=` is cut at its first `;` before any escape is read, so a path
  // in that part could end it early.
  if (graph.startsWith("sws_flags=", at)) {
    const end = graph.indexOf(";", at);
    const first = /\{\w+\}/.exec(graph);
    if (first !== null && (end < 0 || first.index < end)) return null;
    if (end < 0) return graph;
    at = end + 1;
  }
  let out = graph.slice(0, at);
  let token: Token | null = null;
  let graphQuoted = false;
  let graphEscaped = false;
  // How the option level will read the text the graph level hands it, in a filter's options.
  const option = { quoted: false, escaped: false };
  const pass = (c: string) => {
    if (token !== "options") return;
    if (option.escaped) option.escaped = false;
    else if (option.quoted) option.quoted = c !== "'";
    else if (c === "\\") option.escaped = true;
    else if (c === "'") option.quoted = true;
  };

  while (at < graph.length) {
    PLACEHOLDER_AT.lastIndex = at;
    const m = PLACEHOLDER_AT.exec(graph);
    if (m) {
      token ??= "name";
      out += fill(m[1], {
        options: token === "options",
        graphQuoted,
        graphEscaped,
        optionQuoted: option.quoted,
        optionEscaped: option.escaped,
      });
      graphEscaped = option.escaped = false;
      at += m[0].length;
      continue;
    }
    const c = graph[at++];
    out += c;
    if (token === null) {
      token = opens(c);
      option.quoted = option.escaped = false;
      if (token !== "name") continue;
    }
    if (graphEscaped) {
      graphEscaped = false;
      pass(c);
    } else if (graphQuoted) {
      if (c === "'") graphQuoted = false;
      else pass(c);
    } else if (c === "\\") graphEscaped = true;
    else if (c === "'") graphQuoted = true;
    else if (TOKEN_ENDS[token].includes(c)) {
      // The token ends at `c`; a label's `]` closes it, anything else is read as between tokens.
      token = token === "label" ? null : opens(c);
      option.quoted = option.escaped = false;
    } else pass(c);
  }
  return out;
}

export interface Filled {
  /** The arguments with every known placeholder filled. */
  args: string[];
  /** Placeholders with no file, sorted, each once. */
  unknown: string[];
  /** Why a placeholder cannot be filled where it stands, or null. */
  refused: string | null;
  /** Each text a path went in as (the path, and in a filtergraph its escaped forms), with the
   *  placeholder it filled: what `restorePlaceholders` turns back. */
  shown: ReadonlyMap<string, string>;
}

/** The agent's `template` with each `{name}` filled by `files[name]`: as it is in a plain argument,
 *  escaped for the place it stands in a filtergraph. */
export function fillArgs(
  template: readonly string[],
  files: Readonly<Record<string, string>>,
): Filled {
  const unknown = new Set<string>();
  const shown = new Map<string, string>();
  let refused: string | null = null;
  const isGraph = graphArgs(template);
  const known = (name: string) => Object.prototype.hasOwnProperty.call(files, name);
  const args = template.map((arg, i) => {
    if (!isGraph[i])
      return arg.replace(PLACEHOLDER, (m, name: string) => {
        if (!known(name)) {
          unknown.add(name);
          return m;
        }
        shown.set(files[name], `{${name}}`);
        return files[name];
      });
    const filled = fillGraph(arg, (name, spot) => {
      if (!known(name)) {
        unknown.add(name);
        return `{${name}}`;
      }
      const { option, graph } = escapeAt(files[name], spot);
      for (const text of [files[name], option, graph]) shown.set(text, `{${name}}`);
      return graph;
    });
    if (filled !== null) return filled;
    refused ??=
      `a placeholder cannot stand in a filtergraph's sws_flags (${arg.slice(0, 40)}...): ` +
      `name the file in a filter's option.`;
    return arg;
  });
  return { args, unknown: [...unknown].sort(), refused, shown };
}

/** `text` (what ffmpeg printed) with each path `fillArgs` put in, in any of the forms it went in as,
 *  written back as its placeholder: the agent reads its own command, and no folder of the person's. */
export function restorePlaceholders(text: string, shown: ReadonlyMap<string, string>): string {
  let out = text;
  const longestFirst = [...shown].sort((a, b) => b[0].length - a[0].length);
  for (const [path, placeholder] of longestFirst) if (path) out = out.split(path).join(placeholder);
  return out;
}
