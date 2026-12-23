// A small evaluator of ffmpeg's expression language (libavutil/eval.c), for tests of the expressions the app hands
// ffmpeg's filters and encoders: the numbers, + - * / with ffmpeg's precedence, unary minus, parentheses, the variables
// given, and the functions a look's expressions and a segment's key frames (keyframeGrid.ts) use (not, between, gte, gt,
// lte, lt, eq, if, floor, mod, isnan, ld, st). `st`/`ld` keep their ten slots across evaluations of one parsed
// expression, as ffmpeg keeps them per filter. A bitstream filter's option arrives with its commas escaped (`\,`):
// `unescapeOption` reads it as ffmpeg's option parser does.

type Node =
  | { k: "num"; v: number }
  | { k: "var"; name: string }
  | { k: "neg"; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "call"; fn: string; args: Node[] };

export function unescapeOption(s: string): string {
  return s.replace(/\\(.)/g, "$1");
}

export interface AvExpr {
  eval(vars: Record<string, number>): number;
}

export function parseAvExpr(src: string): AvExpr {
  const s = src.replace(/\s+/g, "");
  let i = 0;
  const peek = (): string => s[i] ?? "";
  const expect = (c: string): void => {
    if (s[i] !== c) throw new Error(`expected ${c} at ${i} in ${s}`);
    i++;
  };
  const primary = (): Node => {
    if (peek() === "(") {
      i++;
      const n = sum();
      expect(")");
      return n;
    }
    if (peek() === "-") {
      i++;
      return { k: "neg", a: primary() };
    }
    if (peek() === "+") {
      i++;
      return primary();
    }
    const num = /^(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+)/i.exec(s.slice(i));
    if (num) {
      i += num[0].length;
      return { k: "num", v: Number(num[0]) };
    }
    const id = /^[a-z_][a-z0-9_]*/i.exec(s.slice(i));
    if (!id) throw new Error(`unexpected ${peek()} at ${i} in ${s}`);
    i += id[0].length;
    if (peek() === "(") {
      i++;
      const args: Node[] = [];
      if (peek() !== ")") {
        args.push(sum());
        while (peek() === ",") {
          i++;
          args.push(sum());
        }
      }
      expect(")");
      return { k: "call", fn: id[0], args };
    }
    return { k: "var", name: id[0] };
  };
  const product = (): Node => {
    let n = primary();
    while (peek() === "*" || peek() === "/") {
      const op = s[i++];
      n = { k: "bin", op, a: n, b: primary() };
    }
    return n;
  };
  const sum = (): Node => {
    let n = product();
    while (peek() === "+" || peek() === "-") {
      const op = s[i++];
      n = { k: "bin", op, a: n, b: product() };
    }
    return n;
  };
  const root = sum();
  if (i !== s.length) throw new Error(`trailing ${s.slice(i)} in ${s}`);
  const slots = new Array<number>(10).fill(0);
  const ev = (n: Node, vars: Record<string, number>): number => {
    switch (n.k) {
      case "num":
        return n.v;
      case "var":
        if (!(n.name in vars)) throw new Error(`unknown variable ${n.name}`);
        return vars[n.name];
      case "neg":
        return -ev(n.a, vars);
      case "bin": {
        const a = ev(n.a, vars);
        const b = ev(n.b, vars);
        return n.op === "+" ? a + b : n.op === "-" ? a - b : n.op === "*" ? a * b : a / b;
      }
      case "call": {
        const arg = (j: number): number => ev(n.args[j], vars);
        switch (n.fn) {
          case "not":
            return arg(0) === 0 ? 1 : 0;
          case "between": {
            const x = arg(0);
            return x >= arg(1) && x <= arg(2) ? 1 : 0;
          }
          case "gte":
            return arg(0) >= arg(1) ? 1 : 0;
          case "gt":
            return arg(0) > arg(1) ? 1 : 0;
          case "lte":
            return arg(0) <= arg(1) ? 1 : 0;
          case "lt":
            return arg(0) < arg(1) ? 1 : 0;
          case "eq":
            return arg(0) === arg(1) ? 1 : 0;
          case "isnan":
            return Number.isNaN(arg(0)) ? 1 : 0;
          case "floor":
            return Math.floor(arg(0));
          // eval.c: x - floor(x / y) * y, so the remainder takes the sign of y.
          case "mod": {
            const x = arg(0);
            const y = arg(1);
            return x - Math.floor(x / y) * y;
          }
          // Only the branch taken is evaluated, as in ffmpeg: a st() in the other one never runs.
          case "if":
            return arg(0) !== 0 ? arg(1) : n.args.length > 2 ? arg(2) : 0;
          case "ld":
            return slots[Math.trunc(arg(0))] ?? 0;
          case "st": {
            const v = arg(1);
            slots[Math.trunc(arg(0))] = v;
            return v;
          }
          default:
            throw new Error(`unknown function ${n.fn}`);
        }
      }
    }
  };
  return { eval: (vars) => ev(root, vars) };
}
