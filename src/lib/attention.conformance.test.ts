// Every place the app waits on the person asks for their attention through lib/attention.ts (art-daddy/backlog#333).
// This test is what keeps a new dialog from forgetting it. It walks the app's source, not a list, so a dialog added
// tomorrow is checked the day it is written:
//
// - a dialog of the app's own (it says it is modal, it is a <dialog>, or it covers the whole window with a dark scrim)
//   must call useAskForAttention (or render <WaitingOnPerson />) in its own file. The shells do it for the dialogs
//   built on them (Overlay in ui.tsx, ConfirmDialog), which therefore carry no mark themselves;
// - a box of the system's own (window.confirm/alert/prompt, the dialog plugin's ask/confirm/message) may be opened
//   only in lib/confirm.ts, whose every function asks first (confirm.attention.test.ts runs each of them).
//
// Not caught here, so covered by their own tests: a wait that is a line in a larger screen rather than a dialog (the
// approval bar and Continue in store/chat.ts, the export question's card in store/exportQuestionHost.ts, the launch
// and sign-in screens), which ask where the wait begins.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "..");
const DOOR = "lib/confirm.ts";
/** The dialog plugin's functions that ask something. Its file pickers (open, save) open only from a click of the
 *  person's, in the window they are looking at, and are not questions. */
const ASKING = new Set(["ask", "confirm", "message"]);
const GLOBAL_BOXES = new Set(["alert", "confirm", "prompt"]);
const ASKS_FOR_ATTENTION = /\buseAskForAttention\s*\(|<WaitingOnPerson\b/;

function sourceFiles(dir = SRC): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "__fixtures__") continue;
      files.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|e2e)\.|\.d\.ts$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

const relative = (file: string) => path.relative(SRC, file).split(path.sep).join("/");

const parsed = new Map<string, { text: string; source: ts.SourceFile }>();
function parse(file: string, text: string): ts.SourceFile {
  const known = parsed.get(file);
  if (known?.text === text) return known.source;
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  parsed.set(file, { text, source });
  return source;
}

/** Text no mark can be in without these words, so the walk parses only the files that have one of them. */
const MIGHT_BE_A_DIALOG = /inset-0|aria-modal|alertdialog|<dialog|showModal/;
const MIGHT_OPEN_A_BOX = /alert|prompt|confirm|plugin-dialog/;

/** Every piece of literal text under a node: the class names of a className, however they are assembled. */
function literalTexts(node: ts.Node): string[] {
  const texts: string[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isStringLiteralLike(child) || ts.isTemplateLiteralToken(child)) texts.push(child.text);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return texts;
}

const isScrim = (classes: string) => {
  const names = classes.split(/\s+/);
  return (
    names.includes("fixed") &&
    names.includes("inset-0") &&
    names.some((n) => /^bg-black\/\d+$/.test(n))
  );
};

/** What makes a piece of the page a dialog the person must answer. */
export function modalMarks(file: string, text: string): string[] {
  const marks = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node)) {
      const name = node.name.getText();
      const init = node.initializer;
      const value =
        init === undefined
          ? "true"
          : ts.isStringLiteral(init)
            ? init.text
            : ts.isJsxExpression(init) && init.expression
              ? ts.isStringLiteralLike(init.expression)
                ? init.expression.text
                : init.expression.getText()
              : "";
      if (name === "aria-modal" && value !== "false") marks.add("aria-modal");
      if (name === "role" && value === "alertdialog") marks.add('role="alertdialog"');
      if (name === "className" && isScrim(literalTexts(node).join(" ")))
        marks.add("a scrim over the window");
    } else if (ts.isStringLiteralLike(node) && isScrim(node.text)) {
      marks.add("a scrim over the window");
    } else if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText() === "dialog"
    ) {
      marks.add("<dialog>");
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "showModal"
    ) {
      marks.add("showModal()");
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, text));
  return [...marks];
}

const isDialogPlugin = (node: ts.Node | undefined) =>
  node !== undefined && ts.isStringLiteralLike(node) && node.text === "@tauri-apps/plugin-dialog";

/** Every box of the system's own that the file opens. */
export function nativeBoxes(file: string, text: string): string[] {
  const source = parse(file, text);
  const bound = new Set<string>();
  /** Names that hold the window itself (`const w = typeof window !== "undefined" ? window : undefined`). */
  const windows = new Set(["window", "globalThis", "self"]);
  const collect = (node: ts.Node) => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node) ||
        ts.isImportSpecifier(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      bound.add(node.name.text);
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        /\b(window|globalThis|self)\b/.test(node.initializer.getText())
      )
        windows.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const found: string[] = [];
  const fromPlugin = (name: string) => {
    if (ASKING.has(name)) found.push(`${name}() of the dialog plugin`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isDialogPlugin(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      if (clause?.name || (named && ts.isNamespaceImport(named)))
        found.push("the whole dialog plugin");
      else if (named)
        for (const el of named.elements) fromPlugin((el.propertyName ?? el.name).text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      isDialogPlugin(node.arguments[0])
    ) {
      let user: ts.Node = node.parent;
      while (ts.isAwaitExpression(user) || ts.isParenthesizedExpression(user)) user = user.parent;
      if (ts.isVariableDeclaration(user) && ts.isObjectBindingPattern(user.name)) {
        for (const el of user.name.elements) fromPlugin((el.propertyName ?? el.name).getText());
      } else if (ts.isPropertyAccessExpression(user) && user.name.text !== "then") {
        fromPlugin(user.name.text);
      } else {
        found.push("the whole dialog plugin");
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        windows.has(callee.expression.text) &&
        GLOBAL_BOXES.has(callee.name.text)
      )
        found.push(`${callee.name.text}() of the window`);
      else if (ts.isIdentifier(callee) && GLOBAL_BOXES.has(callee.text) && !bound.has(callee.text))
        found.push(`${callee.text}()`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Each source file of the app with what it holds: its dialogs' marks and the system boxes it opens. Each file is
 *  parsed once, and only when a word a mark needs is in it. */
const files = sourceFiles().map((file) => {
  const name = relative(file);
  const text = readFileSync(file, "utf8");
  return {
    name,
    text,
    marks: MIGHT_BE_A_DIALOG.test(text) ? modalMarks(name, text) : [],
    boxes: MIGHT_OPEN_A_BOX.test(text) ? nativeBoxes(name, text) : [],
  };
});

describe("every place that waits on the person asks for their attention", () => {
  it("every dialog of the app's own asks as it opens", () => {
    const silent = files
      .filter(({ marks, text }) => marks.length > 0 && !ASKS_FOR_ATTENTION.test(text))
      .map(
        ({ name, marks }) =>
          `${name}: ${marks.join(", ")}; call useAskForAttention(open) (components/useAttention.ts)`,
      );
    expect(silent).toEqual([]);
  });

  it("finds the app's dialogs, the shells among them (a walk that finds none would pass every file)", () => {
    const dialogs = files.filter(({ marks }) => marks.length > 0).map(({ name }) => name);
    expect(dialogs).toEqual(
      expect.arrayContaining([
        "components/ui.tsx",
        "components/ConfirmDialog.tsx",
        "components/CloseFailedDialog.tsx",
      ]),
    );
  });

  it("opens a box of the system's own only through lib/confirm.ts, whose every function asks first", () => {
    const elsewhere = files
      .filter(({ name, boxes }) => name !== DOOR && boxes.length > 0)
      .map(({ name, boxes }) => `${name}: ${boxes.join(", ")}; ask through lib/confirm.ts`);
    expect(elsewhere).toEqual([]);
  });

  it("finds the boxes the door itself opens (a walk that finds none would pass every file)", () => {
    expect(files.find(({ name }) => name === DOOR)?.boxes).toEqual(
      expect.arrayContaining([
        "confirm() of the dialog plugin",
        "prompt() of the window",
        "alert() of the window",
      ]),
    );
  });
});

// The two finders, both ways: what is a dialog or a box must be found, and what is not must not be.
describe("what counts as a dialog the person must answer", () => {
  const marks = (jsx: string) => modalMarks("probe.tsx", `export const X = () => (${jsx});`);

  it.each([
    ['<div className="fixed inset-0 z-[80] flex bg-black/60 p-6" />', "a scrim over the window"],
    ['<div className={cn("fixed inset-0 z-50", "bg-black/40")} />', "a scrim over the window"],
    ['<div role="dialog" aria-modal="true" />', "aria-modal"],
    ["<div aria-modal={open} />", "aria-modal"],
    ['<div role="alertdialog" />', 'role="alertdialog"'],
    ["<dialog open>Sure?</dialog>", "<dialog>"],
  ])("finds %s", (jsx, mark) => {
    expect(marks(jsx)).toContain(mark);
  });

  it.each([
    ['<div className="fixed inset-0 z-[90]" onClick={close} />'], // the click-catcher behind a menu
    ['<div className="absolute inset-0 bg-black/40" />'], // a shade over one panel
    ['<div role="dialog" aria-label="speech" className="absolute right-0 mt-1" />'], // a popover
    ['<div role="dialog" aria-modal="false" />'],
    ['<div role="alert">Could not save</div>'],
  ])("leaves %s alone", (jsx) => {
    expect(marks(jsx)).toEqual([]);
  });
});

describe("what counts as a box of the system's own", () => {
  const boxes = (code: string) => nativeBoxes("probe.ts", code);

  it.each([
    ['window.alert("Saved")', "alert() of the window"],
    ['globalThis.prompt("Rename", "a")', "prompt() of the window"],
    ['self.confirm("Delete?")', "confirm() of the window"],
    [
      'const w = typeof window !== "undefined" ? window : undefined; w?.alert("Saved");',
      "alert() of the window",
    ],
    ['alert("Saved")', "alert()"],
    [
      'const { confirm } = await import("@tauri-apps/plugin-dialog");',
      "confirm() of the dialog plugin",
    ],
    [
      'const { ask: question } = await import("@tauri-apps/plugin-dialog");',
      "ask() of the dialog plugin",
    ],
    [
      'import { message as tell } from "@tauri-apps/plugin-dialog";',
      "message() of the dialog plugin",
    ],
    [
      'async function f() { await (await import("@tauri-apps/plugin-dialog")).confirm("Sure?"); }',
      "confirm() of the dialog plugin",
    ],
    ['import * as dialog from "@tauri-apps/plugin-dialog";', "the whole dialog plugin"],
  ])("finds %s", (code, box) => {
    expect(boxes(code)).toContain(box);
  });

  it.each([
    ['const { open } = await import("@tauri-apps/plugin-dialog");'],
    ['import { open, save } from "@tauri-apps/plugin-dialog";'],
    ["const confirm = async () => true; void confirm();"],
    ["useChat.getState().confirm(id);"],
    ["const chat = useChat.getState(); chat.confirm(id);"],
    ['// window.alert("not code")'],
    ['const help = "javascript:alert(1)";'],
  ])("leaves %s alone", (code) => {
    expect(boxes(code)).toEqual([]);
  });
});
