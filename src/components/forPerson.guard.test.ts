// A sentence marked for the person is drawn in normal white letters, everywhere (the owner's rule of 19 Dec,
// backlog#922). The marker is the class for-person (src/index.css). This guard reads the source as code: every
// className in src that can contain the marker is evaluated into each class combination it can take (both sides of a
// condition, an optional class present or absent, a constant from the same file), and every combination is drawn
// inside a small grey parent with the app's real stylesheet. A size, colour or opacity utility beside the marker wins
// over it, so any combination that comes out small, grey, tinted or dimmed fails here, wherever it was written.
//
// Residual: a class passed in from another file through a prop is not seen here (it evaluates to nothing); the
// rendered test of each screen (forPerson.<screen>.test.tsx) reads those as drawn.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

import { applyAppStyles, isNormalWhite, lookOf } from "../test/renderedStyle";

const SRC = path.resolve(__dirname, "..");
const MARKER = "for-person";
/** Stands for a value the guard cannot read; a class token that contains it is dropped. */
const UNKNOWN = "\u0000";
/** At most this many combinations per expression, so a long cn(...) cannot explode. */
const CAP = 512;
/** Helpers that join class names, as cn() in ui.tsx does. */
const JOINERS = new Set(["cn", "clsx", "cx", "classNames"]);

type Alternatives = string[];

function union(...lists: Alternatives[]): Alternatives {
  return [...new Set(lists.flat())].slice(0, CAP);
}

function product(lists: Alternatives[], sep: string): Alternatives {
  let acc: Alternatives = [""];
  for (const list of lists) {
    const next = new Set<string>();
    for (const a of acc) {
      for (const b of list) {
        next.add(a === "" ? b : b === "" ? a : a + sep + b);
        if (next.size >= CAP) break;
      }
    }
    acc = [...next];
  }
  return acc;
}

/** Evaluates a class expression into every string it can produce. */
class ClassReader {
  private readonly consts = new Map<string, ts.Expression>();
  private readonly busy = new Set<string>();

  constructor(file: ts.SourceFile) {
    const index = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isVariableDeclarationList(node.parent) &&
        node.parent.flags & ts.NodeFlags.Const &&
        !this.consts.has(node.name.text)
      ) {
        this.consts.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, index);
    };
    index(file);
  }

  read(node: ts.Expression): Alternatives {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
    if (ts.isTemplateExpression(node)) {
      return product(
        [
          [node.head.text],
          ...node.templateSpans.flatMap((s) => [this.read(s.expression), [s.literal.text]]),
        ],
        "",
      );
    }
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      return this.read(node.expression);
    }
    if (ts.isConditionalExpression(node))
      return union(this.read(node.whenTrue), this.read(node.whenFalse));
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return union(this.read(node.right), [""]);
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        return union(this.read(node.left), this.read(node.right));
      }
      if (op === ts.SyntaxKind.PlusToken)
        return product([this.read(node.left), this.read(node.right)], "");
      return [UNKNOWN];
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && JOINERS.has(callee.text)) {
        return product(
          node.arguments.map((a) =>
            ts.isObjectLiteralExpression(a) ? this.readClsxObject(a) : this.read(a),
          ),
          " ",
        );
      }
      // [a, b && c].join(" ") and [a, b].filter(Boolean).join(" ")
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "join") {
        let list: ts.Expression = callee.expression;
        if (
          ts.isCallExpression(list) &&
          ts.isPropertyAccessExpression(list.expression) &&
          list.expression.name.text === "filter"
        ) {
          list = list.expression.expression;
        }
        if (ts.isArrayLiteralExpression(list)) {
          const sep =
            node.arguments[0] && ts.isStringLiteral(node.arguments[0])
              ? node.arguments[0].text
              : ",";
          return product(
            list.elements.map((e) => this.read(e)),
            sep,
          );
        }
      }
      return [UNKNOWN];
    }
    if (ts.isArrayLiteralExpression(node))
      return product(
        node.elements.map((e) => this.read(e)),
        " ",
      );
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
      return [""];
    if (node.kind === ts.SyntaxKind.NullKeyword) return [""];
    if (ts.isIdentifier(node)) {
      if (node.text === "undefined") return [""];
      const init = this.consts.get(node.text);
      if (!init || this.busy.has(node.text)) return [UNKNOWN];
      this.busy.add(node.text);
      try {
        return this.read(init);
      } finally {
        this.busy.delete(node.text);
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const object = this.objectOf(node.expression);
      if (!object) return [UNKNOWN];
      const key = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ts.isStringLiteral(node.argumentExpression)
          ? node.argumentExpression.text
          : null;
      const values: Alternatives[] = [];
      for (const prop of object.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const name =
          ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
        if (key === null || name === key) values.push(this.read(prop.initializer));
      }
      return values.length > 0 ? union(...values) : [UNKNOWN];
    }
    return [UNKNOWN];
  }

  private objectOf(node: ts.Expression): ts.ObjectLiteralExpression | null {
    if (ts.isObjectLiteralExpression(node)) return node;
    if (ts.isIdentifier(node)) {
      let init = this.consts.get(node.text);
      while (
        init &&
        (ts.isAsExpression(init) ||
          ts.isSatisfiesExpression(init) ||
          ts.isParenthesizedExpression(init))
      ) {
        init = init.expression;
      }
      if (init && ts.isObjectLiteralExpression(init)) return init;
    }
    return null;
  }

  /** clsx({ "a b": cond }) gives "a b" or nothing for each key. */
  private readClsxObject(node: ts.ObjectLiteralExpression): Alternatives {
    return product(
      node.properties.map((prop) =>
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ? [prop.name.text, ""]
          : [""],
      ),
      " ",
    );
  }
}

interface Use {
  where: string;
  classes: string;
}

/** Every class combination in a file's source that carries the marker, with where it was written. */
function usesIn(name: string, text: string): Use[] {
  const file = ts.createSourceFile(
    name,
    text,
    ts.ScriptTarget.Latest,
    true,
    name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const reader = new ClassReader(file);
  const uses: Use[] = [];
  const seen = new Set<string>();
  const add = (node: ts.Node, alternatives: Alternatives) => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    for (const alternative of alternatives) {
      const tokens = alternative.split(/\s+/).filter((t) => t !== "" && !t.includes(UNKNOWN));
      if (!tokens.includes(MARKER)) continue;
      const use = { where: `${name}:${line}`, classes: [...new Set(tokens)].join(" ") };
      if (seen.has(`${use.where} ${use.classes}`)) continue;
      seen.add(`${use.where} ${use.classes}`);
      uses.push(use);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && node.name.getText(file) === "className" && node.initializer) {
      const value = ts.isJsxExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      if (value) add(node, reader.read(value));
    } else if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)) &&
      node.getText(file).includes(MARKER)
    ) {
      add(node, reader.read(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return uses;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== path.join(SRC, "test")) out.push(...sourceFiles(full));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.(test|spec|e2e)\.tsx?$|\.d\.ts$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** Draws each combination inside a small grey parent and returns the ones that do not come out normal white. */
async function drawnWrong(uses: Use[]): Promise<string[]> {
  const byClasses = new Map<string, string[]>();
  for (const use of uses)
    byClasses.set(use.classes, [...(byClasses.get(use.classes) ?? []), use.where]);
  const combos = [...byClasses.keys()];
  document.body.innerHTML = combos
    .map(
      (classes, i) =>
        `<div class="text-[11px] text-neutral-500"><p data-combo="${i}" class="${escapeAttr(classes)}">A sentence for the person.</p></div>`,
    )
    .join("");
  await applyAppStyles();
  const wrong: string[] = [];
  combos.forEach((classes, i) => {
    const el = document.querySelector(`[data-combo="${i}"]`);
    if (!el) throw new Error(`combination ${i} was not drawn`);
    const look = lookOf(el);
    if (!isNormalWhite(look)) {
      wrong.push(
        `"${classes}" (${byClasses.get(classes)!.join(", ")}) is drawn at ${look.size}px rgb(${look.rgb.join(" ")}) alpha ${look.alpha.toFixed(2)}`,
      );
    }
  });
  return wrong;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("a sentence marked for the person is drawn in normal white letters", () => {
  it("every class combination in the app that carries the marker comes out normal white", async () => {
    const uses: Use[] = [];
    const unread: string[] = [];
    for (const full of sourceFiles(SRC)) {
      const text = readFileSync(full, "utf8");
      if (!text.includes(MARKER)) continue;
      const rel = path.relative(SRC, full).replace(/\\/g, "/");
      const found = usesIn(rel, text);
      // The marker written in quotes but no class read from the file means the guard cannot see how it is applied.
      if (found.length === 0 && /["'`\s]for-person["'`\s]/.test(text)) unread.push(rel);
      uses.push(...found);
    }
    expect(unread, "files that apply the marker in a way this guard cannot read").toEqual([]);
    expect(uses.length).toBeGreaterThan(0);
    expect(await drawnWrong(uses)).toEqual([]);
  });

  it("can fail: a size, colour or opacity beside the marker is caught, on either side of a condition", async () => {
    const source = `
      import { cn } from "./ui";
      const NOTE = "for-person mt-1";
      const TONE = { warn: "text-amber-300", info: "" };
      export const A = () => <p className="for-person text-xs">a</p>;
      export const B = ({ busy }: { busy: boolean }) => <p className={cn("for-person", busy && "opacity-50")}>b</p>;
      export const C = ({ x }: { x: boolean }) => <p className={cn(NOTE, x ? "text-neutral-400" : "font-medium")}>c</p>;
      export const D = ({ t }: { t: "warn" | "info" }) => <p className={\`for-person \${TONE[t]}\`}>d</p>;
      export const E = () => <p className={["for-person", "leading-snug", "border-l-2 border-red-400 pl-2"].join(" ")}>e</p>;
    `;
    const uses = usesIn("selftest.tsx", source);
    const wrong = await drawnWrong(uses);
    const caught = (classes: string) => wrong.some((w) => w.startsWith(`"${classes}"`));
    expect(caught("for-person text-xs")).toBe(true);
    expect(caught("for-person opacity-50")).toBe(true);
    expect(caught("for-person mt-1 text-neutral-400")).toBe(true);
    expect(caught("for-person text-amber-300")).toBe(true);
    // The combinations that only add weight, spacing or an edge are drawn white and pass.
    expect(caught("for-person")).toBe(false);
    expect(caught("for-person mt-1 font-medium")).toBe(false);
    expect(caught("for-person leading-snug border-l-2 border-red-400 pl-2")).toBe(false);
    expect(uses.map((u) => u.classes)).toEqual(
      expect.arrayContaining([
        "for-person",
        "for-person mt-1 font-medium",
        "for-person leading-snug border-l-2 border-red-400 pl-2",
      ]),
    );
  });
});
