import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { fillArgs, graphArgs, restorePlaceholders } from "./ffmpegArgs";
import { GraphError, parseGraph, type ModelFilter } from "../test/ffmpegGraphModel";

// The rule (backlog #279): a path run_ffmpeg puts where the agent wrote {out} or {inN} reaches
// ffmpeg as exactly that path. In a filtergraph that means ffmpeg's own parser (modelled in
// src/test/ffmpegGraphModel.ts, which ffmpegArgs.smoke.e2e.ts holds to the shipped binary) reads
// the path back whole, wherever in the graph it stands, and reads the rest of the agent's graph
// as it would have read it with a path that needs no escaping at all.

const WIN_OUT =
  "C:/Users/user/AppData/Roaming/ArtDaddy/projects/p_1/internals/cache/ffmpeg/run-1/s.txt";

type Model = ModelFilter[][] | "error";
function model(graph: string): Model {
  try {
    return parseGraph(graph);
  } catch (e) {
    if (e instanceof GraphError) return "error";
    throw e;
  }
}
const optionsOf = (graph: string) => {
  const m = model(graph);
  return m === "error" ? m : m[0][0].options;
};
const put = (text: string, mark: string, path: string) => text.split(mark).join(path);

describe("graphArgs: which arguments ffmpeg reads as a filtergraph", () => {
  it("the value of every filtergraph option, and nothing else", () => {
    const table: Array<[string, boolean]> = [
      ["-vf", true],
      ["-af", true],
      ["-lavfi", true],
      ["-filter_complex", true],
      ["-filter", true],
      ["-filter:v", true],
      ["-filter:a:1", true],
      // These name a FILE that holds a graph: the argument is a path.
      ["-filter_script", false],
      ["-filter_complex_script", false],
      ["-/vf", false],
      ["-/filter_complex", false],
      ["-filter_threads", false],
      ["-metadata", false],
      ["-i", false],
      ["-map", false],
    ];
    for (const [option, graph] of table)
      expect(graphArgs([option, "x", "{out}"]), option).toEqual([false, graph, false]);
  });

  it("the input of a lavfi input, and only that input", () => {
    expect(graphArgs(["-f", "lavfi", "-i", "amovie={in0}", "-i", "{in1}", "{out}"])).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
      false,
    ]);
    // A format named for an earlier input, or for the output, makes nothing else a graph.
    expect(graphArgs(["-f", "wav", "-i", "{in0}", "-f", "lavfi", "{out}"])).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(graphArgs(["-f", "lavfi", "-t", "1", "-i", "color=c=red"])[5]).toBe(true);
  });

  it("never reads a graph's text as options of its own", () => {
    expect(graphArgs(["-vf", "-af", "-i", "x"])).toEqual([false, true, false, false]);
    expect(graphArgs(["-vf"])).toEqual([false]);
    // A value that merely ends like a filtergraph option is a value.
    expect(graphArgs(["-metadata", "title=intro-vf", "{out}"])).toEqual([false, false, false]);
  });
});

describe("fillArgs: the reported failure", () => {
  // The field call (Windows, -22): a filter writes its output to {out}.
  it("a Windows path in a filter's option is read back whole, drive colon and all", () => {
    const { args } = fillArgs(
      ["-i", "{in0}", "-vn", "-af", "silencedetect=n=-40dB:d=0.04,ametadata=mode=print:file={out}"],
      { in0: "C:/media/in.mp4", out: WIN_OUT },
    );
    const graph = model(args[4]) as ModelFilter[][];
    expect(graph).toHaveLength(1);
    expect(graph[0].map((f) => f.name)).toEqual(["silencedetect", "ametadata"]);
    expect(graph[0][1].options).toEqual([
      ["mode", "print"],
      ["file", WIN_OUT],
    ]);
    // A plain argument keeps the path exactly as it is.
    expect(args[1]).toBe("C:/media/in.mp4");
  });

  it("in a filter_complex chain that ends in a label, the label survives", () => {
    const { args } = fillArgs(
      ["-filter_complex", "[0:a]astats=metadata=1,ametadata=mode=print:key=k:file={out}[qc]"],
      { out: WIN_OUT },
    );
    const [[stats, meta]] = model(args[1]) as ModelFilter[][];
    expect(stats.inputs).toEqual(["0:a"]);
    expect(meta.options).toEqual([
      ["mode", "print"],
      ["key", "k"],
      ["file", WIN_OUT],
    ]);
    expect(meta.outputs).toEqual(["qc"]);
  });
});

// ---- where in a graph a path can stand ------------------------------------------------------

/** Every way a value can open around a placeholder `P`: plain; inside the graph level's quotes;
 *  after a graph-level escape; inside the option level's quotes; after an option-level escape;
 *  and each combination of the two levels. Then with text around it, and after a quote the option
 *  level reads as an escaped character rather than a quote. */
const VALUE_SPOTS = [
  "P",
  "'P'",
  "\\P",
  "\\'P\\'",
  "\\''P'\\'",
  "\\'\\P\\'",
  "\\\\P",
  "'\\P'",
  "\\\\\\P",
  "pre P post",
  "a\\,bP",
  "'pre P post'",
  "\\'pre P post\\'",
  "\\\\\\'P",
];

describe("fillArgs: a path is read back whole wherever it stands", () => {
  const nasty = [
    WIN_OUT,
    "D:\\Videos\\it's [final], cut; v=2\\take 1.wav",
    "/Users/user/My Movies/a:b'c\\d,e;f[g]h=i.mp4",
    " /home/user/lead and trail /x.txt ",
    "\\\\server\\share\\clips\\ü日本 😀.mov",
    "/tmp/tab\there/new\nline/\\",
  ];

  it("in an option's value, in every quoting the agent may have written around it", () => {
    for (const spot of VALUE_SPOTS)
      for (const path of nasty) {
        const template = `ametadata=mode=print:file=${spot.replace("P", "{out}")}`;
        const benign = optionsOf(fillArgs(["-af", template], { out: "/zq9" }).args[1]);
        const got = optionsOf(fillArgs(["-af", template], { out: path }).args[1]);
        expect(benign, spot).not.toBe("error");
        const want = (benign as Array<[string | null, string]>).map(([k, v]) => [
          k,
          put(v, "/zq9", path),
        ]);
        expect(got, `${spot} <- ${JSON.stringify(path)}`).toEqual(want);
      }
  });

  it("as an unnamed option, where a `=` in it would otherwise make it an option's name", () => {
    for (const path of [...nasty, "/a=b/c.wav", "/key/x=1:y=2"]) {
      const { args } = fillArgs(["-f", "lavfi", "-i", "amovie={in0}"], { in0: path });
      expect(optionsOf(args[3]), path).toEqual([[null, path]]);
    }
  });

  it("as a filter's name or a link label, it stays one token", () => {
    const { args } = fillArgs(["-filter_complex", "[{in0}]{in0},null[{in0}]"], {
      in0: "/a [x], b; c=d",
    });
    const [[f, g]] = model(args[1]) as ModelFilter[][];
    expect(f.inputs).toEqual(["/a [x], b; c=d"]);
    expect(f.name).toBe("/a [x], b; c=d");
    expect(g.name).toBe("null");
    expect(g.outputs).toEqual(["/a [x], b; c=d"]);
  });
});

// ---- properties over generated graphs and paths ----------------------------------------------

const segmentChar = fc.constantFrom(
  ..."aZ09 _-.'\",;[]:=\\%{}@#!&()~^`+$/".split(""),
  "é",
  "ü",
  "日",
  "本",
  "😀",
  "\t",
  "\n",
  "\r",
);
/** Absolute paths of every shape the store can hand over (Windows, UNC, POSIX), with every
 *  character either level reads as special somewhere in a name. */
const pathArb = fc
  .tuple(
    fc.constantFrom("C:/", "D:\\", "\\\\host\\share\\", "/Users/", "/home/", "/"),
    fc.array(fc.string({ unit: segmentChar, minLength: 1, maxLength: 8 }), {
      minLength: 1,
      maxLength: 4,
    }),
    fc.constantFrom("/", "\\"),
  )
  .map(([root, segments, sep]) => root + segments.join(sep));

/** A placeholder in one of the value spots, among options a real filter takes. */
const valueArb = fc
  .tuple(fc.constantFrom(...VALUE_SPOTS), fc.constantFrom("{out}", "{in0}"))
  .map(([spot, p]) => spot.replace("P", p));
const optionArb = fc.oneof(
  fc.constantFrom("mode=print", "d=0.04", "key=lavfi.astats.Overall.RMS_level", "c=stereo"),
  valueArb.map((v) => `file=${v}`),
  valueArb,
);
const filterArb = fc
  .tuple(
    fc.constantFrom("", "[0:a]", "[a0][a1]"),
    fc.constantFrom("ametadata", "movie", "metadata", "subtitles", "aeval"),
    fc.array(optionArb, { minLength: 1, maxLength: 3 }),
    fc.constantFrom("", "[qc]", " [v] "),
  )
  .map(([ins, name, opts, outs]) => `${ins}${name}=${opts.join(":")}${outs}`);
/** Graphs the way an agent writes them. */
const realisticGraph = fc
  .array(fc.array(filterArb, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 2 })
  .map((chains) => chains.map((c) => c.join(",")).join(";"));
/** And any text at all from the characters that matter, placeholders anywhere. */
const anyGraph = fc
  .array(
    fc.constantFrom("{out}", "{in0}", ..."a=:,;[]'\\ \t\n".split(""), "file", "x=1", "sws_flags="),
    { maxLength: 24 },
  )
  .map((parts) => parts.join(""));

function swap(value: unknown, marks: ReadonlyArray<[string, string]>): unknown {
  if (typeof value === "string")
    return marks.reduce((v, [mark, path]) => put(v, mark, path), value);
  if (Array.isArray(value)) return value.map((v) => swap(v, marks));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v, marks)]));
  return value;
}

/** A path that needs no escaping at either level, standing in for `path`: of the characters an
 *  option's NAME may hold when `path` is, and with one it may not (`~`) when `path` has one. Where the
 *  agent wrote a placeholder as part of an option's name (`{out}=1`), ffmpeg reads the name up to
 *  the first such character, so a stand-in must share it to be read the same way. */
const standIn = (path: string, tag: string) =>
  /^[A-Za-z0-9_./-]+$/.test(path) ? `/zq9mark${tag}` : `/zq9~mark${tag}`;

/** The graph read with the real paths, against the graph read with stand-ins that need no escaping. */
function checkTransparent(template: string, out: string, in0: string): void {
  const marks: Array<[string, string]> = [
    [standIn(out, "o"), out],
    [standIn(in0, "i"), in0],
  ];
  const benign = fillArgs(["-filter_complex", template], { out: marks[0][0], in0: marks[1][0] });
  const real = fillArgs(["-filter_complex", template], { out, in0 });
  expect(real.refused === null).toBe(benign.refused === null);
  if (benign.refused) return;
  const b = model(benign.args[1]);
  // A graph ffmpeg refuses with the stand-ins it refuses with the paths; one it reads it reads the
  // same, each path whole where its stand-in was, no chain, filter, label or option more or less.
  expect(model(real.args[1])).toEqual(b === "error" ? "error" : swap(b, marks));
}

describe("fillArgs: properties", () => {
  it("a path reads back whole and the agent's graph is unchanged around it (graphs as agents write them)", () => {
    fc.assert(
      fc.property(realisticGraph, pathArb, pathArb, (t, out, in0) => checkTransparent(t, out, in0)),
      { numRuns: 1500 },
    );
  });

  it("no path can add a chain, a filter, a label or an option, in any text at all", () => {
    fc.assert(
      fc.property(anyGraph, pathArb, pathArb, (t, out, in0) => checkTransparent(t, out, in0)),
      { numRuns: 3000 },
    );
  });

  it("a plain argument gets the path byte for byte", () => {
    const around = fc.string({ unit: fc.constantFrom(..."ab -:,'\\=[];".split("")), maxLength: 6 });
    fc.assert(
      fc.property(pathArb, around, (path, a) => {
        const { args } = fillArgs(["-i", `${a}{in0}${a}`, "-metadata", "c={in0}", "{out}"], {
          in0: path,
          out: path,
        });
        expect(args).toEqual(["-i", `${a}${path}${a}`, "-metadata", `c=${path}`, path]);
      }),
      { numRuns: 300 },
    );
  });

  it("what ffmpeg prints with a path in it names the agent's placeholder instead, and means what the agent wrote", () => {
    fc.assert(
      fc.property(realisticGraph, pathArb, pathArb, (t, outPath, inPath) => {
        // Two files whose paths share nothing, so each printed path has one owner.
        const out = `C:/OUT9/${outPath}`;
        const in0 = `/IN9/${inPath}`;
        const filled = fillArgs(["-i", "{in0}", "-filter_complex", t, "{out}"], { out, in0 });
        // ffmpeg echoes a graph it cannot parse, and opens inputs and outputs by their paths.
        const printed = [
          `Error parsing filterchain '${filled.args[3]}' around:`,
          `Input #0, mov, from '${in0}':`,
          `Output #0, mp4, to '${out}':`,
        ].join("\n");
        const restored = restorePlaceholders(printed, filled.shown);
        for (const form of filled.shown.keys()) expect(restored).not.toContain(form);
        const [echo, input, output] = restored.split("\n");
        expect(input).toBe("Input #0, mov, from '{in0}':");
        expect(output).toBe("Output #0, mp4, to '{out}':");
        // The echo may lose an escape or a pair of quotes the agent put right at a placeholder,
        // never what the graph means.
        const graph = /^Error parsing filterchain '(.*)' around:$/.exec(echo)![1];
        expect(model(graph)).toEqual(model(t));
      }),
      { numRuns: 500 },
    );
    // The agent's usual spelling comes back exactly; inside its own quotes, the quotes the path
    // was put between show as an empty pair each side, and the graph means the same.
    const plain = fillArgs(["-af", "ametadata=mode=print:file={out}"], { out: WIN_OUT });
    expect(restorePlaceholders(plain.args[1], plain.shown)).toBe("ametadata=mode=print:file={out}");
    const quoted = fillArgs(["-vf", "subtitles='{in0}':force_style=x"], { in0: "D:/a b/it's.srt" });
    const back = restorePlaceholders(quoted.args[1], quoted.shown);
    expect(back).toBe("subtitles=''{in0}'':force_style=x");
    expect(model(back)).toEqual(model("subtitles='{in0}':force_style=x"));
    // A path with nothing special goes between the agent's quotes as it is, and comes back exactly.
    const bare = fillArgs(["-vf", "subtitles='{in0}':force_style=x"], { in0: "/v/talk.srt" });
    expect(bare.args[1]).toBe("subtitles='/v/talk.srt':force_style=x");
    expect(restorePlaceholders(bare.args[1], bare.shown)).toBe("subtitles='{in0}':force_style=x");
  });
});

describe("fillArgs: what it refuses and what it reports", () => {
  it("reports each placeholder with no file once, sorted, in plain and graph arguments alike, and leaves its text", () => {
    const r = fillArgs(["-i", "{zz}", "-vf", "movie={in3}:x={zz},null", "{out}"], {
      out: "/o.mp4",
    });
    expect(r.unknown).toEqual(["in3", "zz"]);
    expect(r.args).toEqual(["-i", "{zz}", "-vf", "movie={in3}:x={zz},null", "/o.mp4"]);
  });

  it("a name the files object only inherits is not a file", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"])
      expect(fillArgs(["-vf", `movie={${name}}`, `{${name}}`], {}).unknown, name).toEqual([name]);
  });

  it("refuses a path in sws_flags, which ffmpeg cuts at its first ';' before reading any escape", () => {
    for (const graph of [
      "sws_flags=bicubic+{in0};scale=2:2",
      " sws_flags={in0}",
      `sws_flags={in0};${"scale=2:2,".repeat(20)}null`,
    ]) {
      const { refused } = fillArgs(["-vf", graph], { in0: "/a;b" });
      // The agent is told what it cannot do and what to do instead, briefly.
      expect(refused, graph).toMatch(/sws_flags \(.+\): name the file in a filter's option\.$/);
      expect(refused!.length, graph).toBeLessThan(150);
    }
    // After the flags' ';' a path is a value like any other, whatever the flags hold; a later
    // `sws_flags=` is no prefix; flags with no path are left alone.
    for (const graph of ["sws_flags=bicubic;movie={in0}", "sws_flags=a';movie={in0}"]) {
      const ok = fillArgs(["-vf", graph], { in0: "/a;b c" });
      expect(ok.refused, graph).toBeNull();
      expect(optionsOf(ok.args[1]), graph).toEqual([[null, "/a;b c"]]);
    }
    const later = fillArgs(["-vf", "movie={in0},sws_flags=1;null"], { in0: "/a;b c" });
    expect(later.refused).toBeNull();
    expect(optionsOf(later.args[1])).toEqual([[null, "/a;b c"]]);
    expect(fillArgs(["-vf", "sws_flags=bicubic"], {}).args[1]).toBe("sws_flags=bicubic");
  });

  it("gives back the longest text first, whichever placeholder went in first", () => {
    // One file's path holds another's: each printed path goes back to its own placeholder.
    const files = { in0: "C:/v/clip", out: "C:/v/clip/notes.txt" };
    const printed = "from 'C:/v/clip': to 'C:/v/clip/notes.txt'";
    for (const args of [
      ["-i", "{in0}", "{out}"],
      ["{out}", "-i", "{in0}"],
    ])
      expect(restorePlaceholders(printed, fillArgs(args, files).shown), args.join(" ")).toBe(
        "from '{in0}': to '{out}'",
      );
  });

  it("an empty text in `shown` never rewrites what ffmpeg printed", () => {
    expect(restorePlaceholders("abc", new Map([["", "{out}"]]))).toBe("abc");
  });
});
