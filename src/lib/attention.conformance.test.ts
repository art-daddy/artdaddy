// Every place the app waits on the person asks for their attention through lib/attention.ts (art-daddy/backlog#333).
// This test is what keeps a new dialog from forgetting it. It reads the app's source as code (parsed, and its names
// resolved, so a comment, a string or a stand-in of the same name is never taken for the real thing) and walks all of
// it rather than a list, so a dialog added tomorrow is checked the day it is written:
//
// - a dialog of the app's own must be drawn by a component that itself asks: it calls useAskForAttention(open), the
//   one in components/useAttention.ts, or renders <WaitingOnPerson />. Each component answers for its own dialogs; one
//   that asks does not cover another in the same file. A dialog is what says it is modal (aria-modal,
//   role="alertdialog", <dialog>, showModal()) or what covers the whole window and paints over it, whatever the colour:
//   by its classes (followed through the file's own constants), its style, a stylesheet's class, or a backdrop inside
//   a bare layer. The shells do it for the dialogs built on them (Overlay in ui.tsx, ConfirmDialog), which carry no
//   mark of their own;
// - a box of the system's own (confirm, alert or prompt of the window, however it is reached: called, passed on,
//   destructured, kept under another name, looked up by name; the dialog plugin's ask, confirm or message, imported,
//   re-exported or invoked by its command) may be opened only in lib/confirm.ts, whose every function asks first
//   (confirm.attention.test.ts runs each of them);
// - a wait reported straight to lib/attention.ts (askForAttention: the approval bar, an export's question, the questions
//   an export asks while it runs) says when it ends: every call passes the wait's own end, so the call is taken back once
//   nothing waits on the person any more (art-daddy/backlog#359). The function passed on, kept under another name or
//   re-exported is refused, since its calls could not be read.
//
// Not caught here, so covered by their own tests: a wait that is a line in a larger screen rather than a dialog (the
// approval bar and Continue in store/chat.ts, the export question's card in store/exportQuestionHost.ts, the launch
// and sign-in screens), which ask where the wait begins. Nor what reading cannot see: classes computed at run time or
// imported from another file (so a look kept in a constant must stay in its file: an exported one is refused), or an
// end passed in a name that holds no signal when the call runs.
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
/** Names under which the page reaches its own window, when the file declares nothing of that name. */
const WINDOW_NAMES = new Set(["window", "globalThis", "self", "top", "parent", "frames"]);
/** Where the hook and <WaitingOnPerson /> come from: a function of the same name from anywhere else is not them. */
const HOOK_MODULE = /(^|\/)useAttention$/;
const SCRIM = "a scrim over the window";

function walk(dir: string, keep: (name: string) => boolean): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "__fixtures__") continue;
      files.push(...walk(full, keep));
    } else if (keep(entry.name)) {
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

const checkers = new WeakMap<ts.SourceFile, ts.TypeChecker>();
/** A checker over one file alone (no library, no imports followed), to ask what a name in it stands for: a declaration
 *  of the file's own, or none, which makes it a global such as the window. */
function checkerOf(source: ts.SourceFile): ts.TypeChecker {
  const known = checkers.get(source);
  if (known) return known;
  const host: ts.CompilerHost = {
    getSourceFile: () => source,
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === source.fileName,
    readFile: () => undefined,
  };
  const options = { noLib: true, noResolve: true, types: [] };
  const checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
  checkers.set(source, checker);
  return checker;
}

/** The declaration of the file's own that a name stands for, if it has one. */
function declarationOf(name: ts.Identifier): ts.Declaration | undefined {
  const source = name.getSourceFile();
  const checker = checkerOf(source);
  const symbol =
    ts.isShorthandPropertyAssignment(name.parent) && name.parent.name === name
      ? checker.getShorthandAssignmentValueSymbol(name.parent)
      : checker.getSymbolAtLocation(name);
  return symbol?.declarations?.find((declaration) => declaration.getSourceFile() === source);
}

/** Whether an identifier stands for a value where it is, rather than naming a property, a declaration or a type. */
function isReference(id: ts.Identifier): boolean {
  const parent = id.parent;
  if (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === id
  )
    return false;
  if (ts.isBindingElement(parent) && parent.propertyName === id) return false;
  if (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isJsxAttribute(parent) ||
    ts.isQualifiedName(parent) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakOrContinueStatement(parent)
  )
    return false;
  for (let at: ts.Node = parent; !ts.isSourceFile(at); at = at.parent)
    if (ts.isTypeNode(at)) return false;
  return true;
}

const lineOf = (node: ts.Node) =>
  node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

/** Every piece of literal text a node is made of: the class names of a className however they are assembled,
 *  following the file's own constants and helpers. */
function literalTexts(node: ts.Node): string[] {
  const texts: string[] = [];
  const followed = new Set<ts.Node>();
  const visit = (child: ts.Node) => {
    if (ts.isStringLiteralLike(child) || ts.isTemplateLiteralToken(child)) texts.push(child.text);
    else if (ts.isIdentifier(child) && isReference(child)) {
      const own = declarationOf(child);
      const value =
        own && ts.isVariableDeclaration(own)
          ? own.initializer
          : own && ts.isFunctionDeclaration(own)
            ? own.body
            : undefined;
      if (value && !followed.has(value)) {
        followed.add(value);
        visit(value);
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return texts;
}

/** What classes make of an element: its position, whether its edges are those of the window (or of what holds it),
 *  and whether it paints, whatever the colour. Variants (md:, data-[open]:) and the important mark are read through. */
function layer(classes: string): {
  position?: "fixed" | "absolute";
  whole: boolean;
  paints: boolean;
} {
  const names = new Set(
    classes
      .split(/\s+/)
      .filter(Boolean)
      .map((name) => name.replace(/^(?:[\w-]*(?:\[[^\]]*\])?:)*!?/, "")),
  );
  const has = (...all: string[]) => all.every((name) => names.has(name));
  const whole =
    has("inset-0") ||
    has("inset-x-0", "inset-y-0") ||
    has("top-0", "left-0", "right-0", "bottom-0") ||
    (has("top-0", "left-0") &&
      (names.has("w-screen") || names.has("w-full")) &&
      (names.has("h-screen") || names.has("h-full")));
  const position = names.has("fixed") ? "fixed" : names.has("absolute") ? "absolute" : undefined;
  const paints = [...names].some(
    (name) =>
      (name.startsWith("bg-") && name !== "bg-transparent" && name !== "bg-none") ||
      name.startsWith("backdrop-"),
  );
  return { position, whole, paints };
}

/** Whether classes cover the whole window and paint over it: a scrim. A click-catcher behind a menu covers the window
 *  but paints nothing, and is not one. */
function isScrim(classes: string, sheet: ReadonlySet<string>): boolean {
  if (classes.split(/\s+/).some((name) => sheet.has(name))) return true;
  const { position, whole, paints } = layer(classes);
  return position === "fixed" && whole && paints;
}

/** What CSS declarations (kebab-case names) make of an element: whether it covers the whole window, and whether it
 *  paints. */
function declared(decl: Map<string, string>): { covers: boolean; paints: boolean } {
  const zero = (name: string) => /^(0(px|%)?\s*)+$/.test(decl.get(name) ?? "");
  const whole = (name: string, unit: string) =>
    ["100%", `100${unit}`].includes(decl.get(name) ?? "");
  const covers =
    decl.get("position") === "fixed" &&
    (zero("inset") ||
      ["top", "left", "right", "bottom"].every(zero) ||
      (zero("top") && zero("left") && whole("width", "vw") && whole("height", "vh")));
  const paints = ["background", "background-color", "background-image", "backdrop-filter"].some(
    (name) => {
      const value = decl.get(name);
      return value !== undefined && value !== "transparent" && value !== "none";
    },
  );
  return { covers, paints };
}

/** The same in a style object: position fixed, the whole window, and a background of some kind. */
function isScrimStyle(style: ts.ObjectLiteralExpression): boolean {
  const decl = new Map<string, string>();
  for (const prop of style.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = prop.name.getText().replace(/^["']|["']$/g, "");
    const value = prop.initializer;
    decl.set(
      name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
      (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)
        ? value.text
        : value.getText()
      ).toLowerCase(),
    );
  }
  const { covers, paints } = declared(decl);
  return covers && paints;
}

/** The classes a stylesheet makes into a scrim: a rule that covers the whole window and paints over it, in CSS or
 *  through Tailwind's @apply. */
export function stylesheetScrims(css: string): string[] {
  const out = new Set<string>();
  for (const [, selector, body] of css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const decl = new Map<string, string>();
    for (const line of body.split(";")) {
      const colon = line.indexOf(":");
      if (colon > 0 && !line.trim().startsWith("@"))
        decl.set(
          line.slice(0, colon).trim().toLowerCase(),
          line
            .slice(colon + 1)
            .replace(/!important/, "")
            .trim()
            .toLowerCase(),
        );
    }
    const written = declared(decl);
    const applied = layer(/@apply\s+([^;]+)/.exec(body)?.[1] ?? "");
    const covers = written.covers || (applied.position === "fixed" && applied.whole);
    if (covers && (written.paints || applied.paints))
      for (const [, name] of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) out.add(name);
  }
  return [...out];
}

/** The classes the app's own stylesheets make into a scrim. */
const SHEET_SCRIMS: ReadonlySet<string> = new Set(
  walk(SRC, (name) => name.endsWith(".css")).flatMap((file) =>
    stylesheetScrims(readFileSync(file, "utf8")),
  ),
);

const isClassAttribute = (attr: ts.JsxAttributeLike): attr is ts.JsxAttribute =>
  ts.isJsxAttribute(attr) && /class(name)?$/i.test(attr.name.getText());
const classesOf = (element: ts.JsxOpeningLikeElement) =>
  element.attributes.properties
    .filter(isClassAttribute)
    .flatMap((attr) => literalTexts(attr))
    .join(" ");

/** A layer over the whole window that paints nothing itself but holds a backdrop that does: the other way to draw a
 *  scrim. */
function holdsBackdrop(element: ts.JsxElement, sheet: ReadonlySet<string>): boolean {
  const outer = layer(classesOf(element.openingElement));
  if (outer.position !== "fixed" || !outer.whole || outer.paints) return false;
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const classes = classesOf(node);
      const inner = layer(classes);
      if ((inner.position !== undefined && inner.whole && inner.paints) || isScrim(classes, sheet))
        found = true;
    }
    ts.forEachChild(node, visit);
  };
  element.children.forEach(visit);
  return found;
}

/** The value an attribute or a property is given, as text. */
function valueText(value: ts.Expression | undefined): string {
  if (value === undefined) return "true";
  return ts.isStringLiteralLike(value) ? value.text : value.getText();
}

interface Mark {
  what: string;
  node: ts.Node;
}

/** What makes a piece of the page a dialog the person must answer, each with where it is. */
function marksIn(source: ts.SourceFile, sheet: ReadonlySet<string>): Mark[] {
  const marks: Mark[] = [];
  const add = (what: string, node: ts.Node) => marks.push({ what, node });
  const says = (name: string, value: string, node: ts.Node) => {
    if (name === "aria-modal" && value !== "false") add("aria-modal", node);
    if (name === "role" && value === "alertdialog") add('role="alertdialog"', node);
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node)) {
      const init = node.initializer;
      const expression = init && ts.isJsxExpression(init) ? init.expression : undefined;
      says(
        node.name.getText(),
        init === undefined ? "true" : ts.isStringLiteral(init) ? init.text : valueText(expression),
        node,
      );
      if (isClassAttribute(node) && isScrim(literalTexts(node).join(" "), sheet)) add(SCRIM, node);
      if (
        node.name.getText() === "style" &&
        expression &&
        ts.isObjectLiteralExpression(expression) &&
        isScrimStyle(expression)
      )
        add(SCRIM, node);
    } else if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
    ) {
      // Props given as an object: createElement("div", { "aria-modal": true }), <div {...{ role: "alertdialog" }} />.
      says(node.name.text, valueText(node.initializer), node);
    } else if (ts.isStringLiteralLike(node) && isScrim(node.text, sheet)) {
      add(SCRIM, node);
    } else if (ts.isObjectLiteralExpression(node) && isScrimStyle(node)) {
      add(SCRIM, node);
    } else if (ts.isJsxElement(node) && holdsBackdrop(node, sheet)) {
      add(SCRIM, node.openingElement);
    } else if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText() === "dialog"
    ) {
      add("<dialog>", node);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const [first, second] = node.arguments;
      if (method === "showModal") add("showModal()", node);
      if (
        method === "createElement" &&
        first &&
        ts.isStringLiteralLike(first) &&
        first.text === "dialog"
      )
        add("<dialog>", node);
      if (method === "setAttribute" && first && ts.isStringLiteralLike(first))
        says(first.text, valueText(second), node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return marks;
}

/** What makes a piece of the page a dialog the person must answer, for the finder's own tests. */
export function modalMarks(
  file: string,
  text: string,
  sheet: ReadonlySet<string> = SHEET_SCRIMS,
): string[] {
  return [...new Set(marksIn(parse(file, text), sheet).map((mark) => mark.what))];
}

type Fn = ts.FunctionLikeDeclaration;
const isFn = (node: ts.Node): node is Fn =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node);

/** The function nearest around a node. */
function nearestFn(node: ts.Node): Fn | undefined {
  for (let at = node.parent; at; at = at.parent) if (isFn(at)) return at;
  return undefined;
}

/** The component that draws a node: the outermost function around it (whatever callbacks it holds inside). */
function componentOf(node: ts.Node): Fn | undefined {
  let outer: Fn | undefined;
  for (let at = node.parent; at; at = at.parent) if (isFn(at)) outer = at;
  return outer;
}

function nameOf(fn: Fn): string {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const holder = fn.parent;
  if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) return holder.name.text;
  if (
    ts.isCallExpression(holder) &&
    ts.isVariableDeclaration(holder.parent) &&
    ts.isIdentifier(holder.parent.name)
  )
    return holder.parent.name.text; // memo(function ...), forwardRef(...)
  return `the component at line ${lineOf(fn)}`;
}

function isExported(holder: ts.VariableDeclaration, source: ts.SourceFile): boolean {
  const statement = holder.parent.parent;
  if (
    ts.isVariableStatement(statement) &&
    statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  )
    return true;
  const name = holder.name.getText();
  return source.statements.some(
    (statement) =>
      (ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.some((el) => (el.propertyName ?? el.name).text === name)) ||
      (ts.isExportAssignment(statement) &&
        ts.isIdentifier(statement.expression) &&
        statement.expression.text === name),
  );
}

/** The module-level declaration a node sits in, outside any function. */
function moduleDeclarationOf(node: ts.Node): ts.VariableDeclaration | undefined {
  let at: ts.Node | undefined = node;
  while (at && !ts.isVariableDeclaration(at)) at = at.parent;
  return at && ts.isVariableDeclaration(at) && componentOf(at) === undefined ? at : undefined;
}

/** The components that draw what a module-level constant holds: those that use it, directly or through another such
 *  constant. Undefined if it leaves the file, where the files that use it are not checked. */
function usersOf(
  holder: ts.VariableDeclaration,
  source: ts.SourceFile,
  seen = new Set<ts.Node>(),
): Set<Fn> | undefined {
  if (isExported(holder, source)) return undefined;
  seen.add(holder);
  const users = new Set<Fn>();
  let leaves = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isIdentifier(node) &&
      node !== holder.name &&
      isReference(node) &&
      declarationOf(node) === holder
    ) {
      const fn = componentOf(node);
      const outer = fn ? undefined : moduleDeclarationOf(node);
      if (fn) users.add(fn);
      else if (outer && !seen.has(outer)) {
        const more = usersOf(outer, source, seen);
        if (more) for (const user of more) users.add(user);
        else leaves = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return leaves ? undefined : users;
}

/** The components a mark belongs to, or why it belongs to none. */
function ownersOf(mark: Mark, source: ts.SourceFile): Fn[] | string {
  const own = componentOf(mark.node);
  if (own) return [own];
  const holder = moduleDeclarationOf(mark.node);
  const users = holder && usersOf(holder, source);
  if (holder && users === undefined)
    return "is exported, so the files that use it are not checked; keep it in the component that draws it";
  if (!users || users.size === 0)
    return "is outside any component that draws it; draw it in the component";
  return [...users];
}

function moduleOf(node: ts.Node): string {
  let at: ts.Node = node;
  while (!ts.isImportDeclaration(at) && !ts.isSourceFile(at)) at = at.parent;
  return ts.isImportDeclaration(at) && ts.isStringLiteral(at.moduleSpecifier)
    ? at.moduleSpecifier.text
    : "";
}

/** Whether a name is the real one of components/useAttention.ts (imported from it, under any name, or reached through
 *  a namespace import of it), not a function or component of the same name from anywhere else. */
function isFromHookModule(node: ts.Node, exported: string): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text !== exported || !ts.isIdentifier(node.expression)) return false;
    const space = declarationOf(node.expression);
    return space !== undefined && ts.isNamespaceImport(space) && HOOK_MODULE.test(moduleOf(space));
  }
  if (!ts.isIdentifier(node)) return false;
  const own = declarationOf(node);
  return (
    own !== undefined &&
    ts.isImportSpecifier(own) &&
    (own.propertyName ?? own.name).text === exported &&
    HOOK_MODULE.test(moduleOf(own))
  );
}

/** An argument that is never true: the hook given it never asks. */
function never(arg: ts.Expression | undefined): boolean {
  if (arg === undefined) return false;
  const at = bare(arg);
  return (
    at.kind === ts.SyntaxKind.FalseKeyword ||
    at.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(at) && at.text === "undefined") ||
    (ts.isNumericLiteral(at) && Number(at.text) === 0) ||
    (ts.isStringLiteralLike(at) && at.text === "")
  );
}

/** Whether a component asks for the person's attention: a real call of the hook in its own body (not in a comment, a
 *  string, a callback inside it, nor a stand-in of the same name), given something that can be true, or
 *  <WaitingOnPerson /> among what it draws. */
function asks(fn: Fn): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      nearestFn(node) === fn &&
      isFromHookModule(node.expression, "useAskForAttention") &&
      !never(node.arguments[0])
    )
      found = true;
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      isFromHookModule(node.tagName, "WaitingOnPerson")
    )
      found = true;
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** The dialogs of a file that do not ask: one line for each component that draws one and does not itself ask, and
 *  one for each look that no component of the file can answer for. */
export function silentDialogs(
  file: string,
  text: string,
  sheet: ReadonlySet<string> = SHEET_SCRIMS,
): string[] {
  const source = parse(file, text);
  const owned = new Map<Fn, Set<string>>();
  const out: string[] = [];
  for (const mark of marksIn(source, sheet)) {
    const owners = ownersOf(mark, source);
    if (typeof owners === "string")
      out.push(`${file}: ${mark.what} (line ${lineOf(mark.node)}) ${owners}`);
    else
      for (const fn of owners) owned.set(fn, (owned.get(fn) ?? new Set<string>()).add(mark.what));
  }
  for (const [fn, what] of owned)
    if (!asks(fn))
      out.push(
        `${file}: ${nameOf(fn)} draws ${[...what].join(", ")}; call useAskForAttention(open) in it (components/useAttention.ts)`,
      );
  return out;
}

const isDialogPlugin = (node: ts.Node | undefined) =>
  node !== undefined && ts.isStringLiteralLike(node) && node.text === "@tauri-apps/plugin-dialog";

/** Strip what does not change a value: parentheses, `!`, `as`, `satisfies`. */
function bare(node: ts.Expression): ts.Expression {
  let at = node;
  while (
    ts.isParenthesizedExpression(at) ||
    ts.isNonNullExpression(at) ||
    ts.isAsExpression(at) ||
    ts.isSatisfiesExpression(at) ||
    ts.isTypeAssertionExpression(at)
  )
    at = at.expression;
  return at;
}

const LOGICAL = new Set([
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);
const windowish = new WeakMap<ts.Node, boolean>();
/** Whether a value is the page's window: the global itself, or a name of the file's that was given it. */
function isWindow(node: ts.Expression): boolean {
  const at = bare(node);
  if (ts.isIdentifier(at)) {
    const own = declarationOf(at);
    if (!own) return WINDOW_NAMES.has(at.text);
    if (!windowish.has(own)) {
      windowish.set(own, false);
      windowish.set(
        own,
        ts.isVariableDeclaration(own) && own.initializer !== undefined && isWindow(own.initializer),
      );
    }
    return windowish.get(own) === true;
  }
  if (ts.isPropertyAccessExpression(at))
    return WINDOW_NAMES.has(at.name.text) && isWindow(at.expression);
  if (ts.isConditionalExpression(at)) return isWindow(at.whenTrue) || isWindow(at.whenFalse);
  if (ts.isBinaryExpression(at) && LOGICAL.has(at.operatorToken.kind))
    return isWindow(at.left) || isWindow(at.right);
  return false;
}

/** The window's box a value is, if it is one: window.confirm, globalThis["alert"], w?.prompt. */
function boxOf(node: ts.Expression): string | undefined {
  const at = bare(node);
  if (
    ts.isPropertyAccessExpression(at) &&
    GLOBAL_BOXES.has(at.name.text) &&
    isWindow(at.expression)
  )
    return at.name.text;
  if (
    ts.isElementAccessExpression(at) &&
    ts.isStringLiteralLike(at.argumentExpression) &&
    GLOBAL_BOXES.has(at.argumentExpression.text) &&
    isWindow(at.expression)
  )
    return at.argumentExpression.text;
  return undefined;
}

/** Every box of the system's own that the file opens, or holds ready to open. */
export function nativeBoxes(file: string, text: string): string[] {
  const source = parse(file, text);
  const found = new Set<string>();
  const fromPlugin = (name: string) => {
    if (ASKING.has(name)) found.add(`${name}() of the dialog plugin`);
  };
  const visit = (node: ts.Node) => {
    // The plugin, imported or passed on.
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      isDialogPlugin(node.moduleSpecifier)
    ) {
      const named = ts.isImportDeclaration(node)
        ? node.importClause?.namedBindings
        : node.exportClause;
      const defaulted = ts.isImportDeclaration(node) && node.importClause?.name !== undefined;
      if (
        defaulted ||
        named === undefined ||
        ts.isNamespaceImport(named) ||
        ts.isNamespaceExport(named)
      )
        found.add("the whole dialog plugin");
      else for (const el of named.elements) fromPlugin((el.propertyName ?? el.name).text);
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
        found.add("the whole dialog plugin");
      }
    }
    // The plugin's command, invoked by name.
    if (ts.isStringLiteralLike(node)) {
      const command = /^plugin:dialog\|(\w+)$/.exec(node.text)?.[1];
      if (command && ASKING.has(command)) found.add(`plugin:dialog|${command}`);
    }
    // The window's boxes: reached at all (called, passed on, kept, bound), or looked up by name ...
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const box = boxOf(node);
      if (box) found.add(`${box}() of the window`);
    }
    // ... taken apart from the window ...
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isWindow(node.initializer)
    ) {
      for (const el of node.name.elements) {
        const name = (el.propertyName ?? el.name).getText();
        if (GLOBAL_BOXES.has(name)) found.add(`${name}() of the window`);
      }
    }
    // ... or named bare, where the code around declares nothing of that name.
    if (
      ts.isIdentifier(node) &&
      GLOBAL_BOXES.has(node.text) &&
      isReference(node) &&
      declarationOf(node) === undefined
    )
      found.add(`${node.text}() of the window`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found];
}

/** Text no mark can be in without one of these words, so the walk parses only the files that have one. */
const MIGHT_BE_A_DIALOG = /fixed|aria-modal|alertdialog|dialog|showModal/;
const MIGHT_OPEN_A_BOX = /alert|prompt|confirm|plugin-dialog|plugin:dialog/;
const mightBeADialog = (text: string) =>
  MIGHT_BE_A_DIALOG.test(text) || [...SHEET_SCRIMS].some((name) => text.includes(name));

/** The door every wait on the person is reported through, and its one function for it. */
const ATTENTION = "lib/attention";
const ASK = "askForAttention";

/** Whether a module specifier of `file` (named from src) is lib/attention.ts. */
function isAttention(file: string, spec: ts.Node | string | undefined): boolean {
  const text =
    typeof spec === "string" ? spec : spec && ts.isStringLiteralLike(spec) ? spec.text : "";
  if (!text.startsWith(".")) return false;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), text));
  return target.replace(/\.tsx?$/, "") === ATTENTION;
}

/** Whether an expression is `import("<lib/attention>")`, or that awaited. */
function isAttentionImport(file: string, node: ts.Expression): boolean {
  const at = bare(
    ts.isAwaitExpression(bare(node)) ? (bare(node) as ts.AwaitExpression).expression : node,
  );
  return (
    ts.isCallExpression(at) &&
    at.expression.kind === ts.SyntaxKind.ImportKeyword &&
    isAttention(file, at.arguments[0])
  );
}

/** The value a destructured name was taken from: the initializer of its declaration, or for a parameter the call it is a
 *  callback of (`import(...).then(({ askForAttention }) => ...)`). */
function destructuredFrom(element: ts.BindingElement): ts.Expression | undefined {
  let at: ts.Node = element.parent;
  while (ts.isObjectBindingPattern(at) || ts.isBindingElement(at)) at = at.parent;
  if (ts.isVariableDeclaration(at)) return at.initializer;
  if (ts.isParameter(at) && (ts.isArrowFunction(at.parent) || ts.isFunctionExpression(at.parent))) {
    const call = at.parent.parent;
    if (
      ts.isCallExpression(call) &&
      ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === "then"
    )
      return call.expression.expression;
  }
  return undefined;
}

/** Whether an expression is lib/attention's askForAttention: imported under any name, read off a namespace import or an
 *  import() of the module, or taken apart from one. A function of that name from anywhere else is not it. */
function isAskForAttention(file: string, node: ts.Expression): boolean {
  const at = bare(node);
  if (ts.isIdentifier(at)) {
    const own = declarationOf(at);
    if (!own) return false;
    if (ts.isImportSpecifier(own))
      return (own.propertyName ?? own.name).text === ASK && isAttention(file, moduleOf(own));
    if (ts.isBindingElement(own)) {
      const from = destructuredFrom(own);
      return (
        (own.propertyName ?? own.name).getText() === ASK &&
        from !== undefined &&
        isAttentionImport(file, from)
      );
    }
    return false;
  }
  if (ts.isPropertyAccessExpression(at) && at.name.text === ASK) {
    const base = bare(at.expression);
    if (ts.isIdentifier(base)) {
      const space = declarationOf(base);
      return (
        space !== undefined && ts.isNamespaceImport(space) && isAttention(file, moduleOf(space))
      );
    }
    return isAttentionImport(file, base);
  }
  return false;
}

/** An argument that is never a signal: the wait it reports cannot end before the person is back. */
const noEnd = (arg: ts.Expression | undefined): boolean => {
  if (arg === undefined) return true;
  const at = bare(arg);
  return (
    at.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(at) && at.text === "undefined") ||
    ts.isVoidExpression(at)
  );
};

/** Each reach of lib/attention's askForAttention in a file, as `line: what`, and whether it says when its wait ends. A
 *  call must pass its wait's own end (`until`): a wait reported without one is held until the person is next at the
 *  window, so the taskbar goes on calling them to something that is no longer there (art-daddy/backlog#359). The function
 *  passed on or kept under another name is refused too, since its calls could not be read; so is a re-export. */
export function attentionCalls(file: string, text: string): Array<{ at: string; ended: boolean }> {
  const source = parse(file, text);
  const out: Array<{ at: string; ended: boolean }> = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isExportDeclaration(node) &&
      isAttention(file, node.moduleSpecifier) &&
      (node.exportClause === undefined ||
        ts.isNamespaceExport(node.exportClause) ||
        node.exportClause.elements.some((el) => (el.propertyName ?? el.name).text === ASK))
    )
      out.push({ at: `${lineOf(node)}: re-exports ${ASK}`, ended: false });
    const reach =
      (ts.isIdentifier(node) && isReference(node)) ||
      (ts.isPropertyAccessExpression(node) && node.name.text === ASK);
    if (reach && isAskForAttention(file, node as ts.Expression)) {
      let callee: ts.Node = node;
      while (ts.isParenthesizedExpression(callee.parent) || ts.isNonNullExpression(callee.parent))
        callee = callee.parent;
      const call = ts.isCallExpression(callee.parent) && callee.parent.expression === callee;
      if (call) {
        const args = (callee.parent as ts.CallExpression).arguments;
        out.push({
          at: `${lineOf(node)}: ${ASK}(${args.map((a) => a.getText()).join(", ")})`,
          ended: !noEnd(args[0]),
        });
      } else out.push({ at: `${lineOf(node)}: ${ASK} passed on or kept`, ended: false });
    }
    if (!ts.isPropertyAccessExpression(node) || node.name.text !== ASK)
      ts.forEachChild(node, visit);
    else visit(node.expression);
  };
  visit(source);
  return out;
}
const MIGHT_REPORT_A_WAIT = new RegExp(ASK);

/** Each source file of the app with what it holds: its dialogs, those drawn by a component that does not ask, and
 *  the system boxes it opens. Each file is parsed once, and only when a word a mark needs is in it. */
const files = walk(
  SRC,
  (name) => /\.tsx?$/.test(name) && !/\.(test|e2e)\.|\.d\.ts$/.test(name),
).map((file) => {
  const name = relative(file);
  const text = readFileSync(file, "utf8");
  const dialog = mightBeADialog(text);
  return {
    name,
    dialogs: dialog ? modalMarks(name, text) : [],
    silent: dialog ? silentDialogs(name, text) : [],
    boxes: MIGHT_OPEN_A_BOX.test(text) ? nativeBoxes(name, text) : [],
    waits: MIGHT_REPORT_A_WAIT.test(text) ? attentionCalls(name, text) : [],
  };
});

describe("every place that waits on the person asks for their attention", () => {
  it("every dialog of the app's own is drawn by a component that asks as it opens", () => {
    expect(files.flatMap(({ silent }) => silent)).toEqual([]);
  });

  it("finds the app's dialogs, the shells among them (a walk that finds none would pass every file)", () => {
    const dialogs = files.filter(({ dialogs }) => dialogs.length > 0).map(({ name }) => name);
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
        "message() of the dialog plugin",
        "prompt() of the window",
        "alert() of the window",
        "confirm() of the window",
      ]),
    );
  });

  it("reports every wait to lib/attention.ts with its end, so the call is taken back when nothing waits any more", () => {
    const unended = files.flatMap(({ name, waits }) =>
      waits
        .filter(({ ended }) => !ended)
        .map(({ at }) => `${name}:${at}; pass the wait's end (askForAttention(until))`),
    );
    expect(unended).toEqual([]);
  });

  it("finds the places that report a wait (a walk that finds none would pass every file)", () => {
    const reporting = files.filter(({ waits }) => waits.length > 0).map(({ name }) => name);
    expect(reporting).toEqual(
      expect.arrayContaining([
        "components/useAttention.ts",
        "lib/confirm.ts",
        "store/chat.ts",
        "store/exportQuestionHost.ts",
        "timeline/exportQueue.ts",
      ]),
    );
  });
});

// The finders, both ways: what is a dialog, a dialog that does not ask, or a box must be found, and what is not must
// not be.
describe("what counts as a dialog the person must answer", () => {
  const marks = (jsx: string, sheet: ReadonlySet<string> = new Set()) =>
    modalMarks("probe.tsx", `export const X = () => (${jsx});`, sheet);

  it.each([
    ['<div className="fixed inset-0 z-[80] flex bg-black/60 p-6" />'],
    ['<div className={cn("fixed inset-0 z-50", "bg-black/40")} />'],
    ['<div className="fixed inset-0 z-50 bg-neutral-950/80" />'], // any colour
    ['<div className="fixed inset-x-0 inset-y-0 bg-zinc-900" />'],
    ['<div className="fixed top-0 left-0 right-0 bottom-0 backdrop-blur-sm" />'],
    ['<div className="fixed inset-0 data-[open]:bg-black/40 md:!bg-black/60" />'],
    ['<div style={{ position: "fixed", inset: 0, background: "rgba(0, 0, 0, 0.5)" }} />'],
    [
      '<div className="fixed inset-0 z-50"><div className="absolute inset-0 bg-black/50" /><p>Sure?</p></div>',
    ],
  ])("finds the scrim in %s", (jsx) => {
    expect(marks(jsx)).toContain(SCRIM);
  });

  it("finds a scrim whose classes are split between a constant of the file and the element", () => {
    const code = `const BASE = "fixed inset-0 z-50";
      export const X = () => <div className={cn(BASE, "bg-slate-900/70")} />;`;
    expect(modalMarks("probe.tsx", code, new Set())).toContain(SCRIM);
  });

  it("finds a scrim drawn by a class of a stylesheet", () => {
    const sheet = new Set(
      stylesheetScrims(
        `@layer components { .veil { position: fixed; inset: 0; background: rgb(0 0 0 / 0.5); } }`,
      ),
    );
    expect(marks('<div className="veil flex" />', sheet)).toContain(SCRIM);
  });

  it.each([
    ['<div role="dialog" aria-modal="true" />', "aria-modal"],
    ["<div aria-modal={open} />", "aria-modal"],
    ['<div {...{ "aria-modal": true }} />', "aria-modal"],
    ['<div role="alertdialog" />', 'role="alertdialog"'],
    ['<div role={"alertdialog"} />', 'role="alertdialog"'],
    ["<dialog open>Sure?</dialog>", "<dialog>"],
  ])("finds %s", (jsx, mark) => {
    expect(marks(jsx)).toContain(mark);
  });

  it.each([
    ['<div className="fixed inset-0 z-[90]" onClick={close} />'], // the click-catcher behind a menu
    ['<div className="fixed inset-0 z-[90] bg-transparent" onClick={close} />'],
    ['<div className="absolute inset-0 bg-black/40" />'], // a shade over one panel
    ['<div className="fixed bottom-4 right-4 bg-panel p-3">Saved</div>'], // a toast
    [
      '<div className="fixed inset-0 pointer-events-none"><div className="rounded bg-panel p-2">Saved</div></div>',
    ],
    ['<div style={{ position: "fixed", left: 0, top: 0, width: "160px", background: "#000" }} />'], // a small box
    ['<div role="dialog" aria-label="speech" className="absolute right-0 mt-1" />'], // a popover
    ['<div role="dialog" aria-modal="false" />'],
    ['<div role="alert">Could not save</div>'],
  ])("leaves %s alone", (jsx) => {
    expect(marks(jsx)).toEqual([]);
  });

  it("reads a stylesheet both ways: a rule that covers and paints is a scrim, one that does not is not", () => {
    expect(
      stylesheetScrims(`
        .veil { position: fixed; inset: 0; background-color: #000a; }
        .shade { @apply fixed inset-0 bg-black/50; }
        .catcher { position: fixed; inset: 0; }
        .ring::after { content: ""; position: absolute; inset: -1.5px; background: red; }
        body { @apply bg-bg text-ink antialiased; }`),
    ).toEqual(["veil", "shade"]);
  });
});

describe("a dialog that does not ask is named, whatever is written around it", () => {
  const silent = (code: string) => silentDialogs("probe.tsx", code, new Set());
  const IMPORT = `import { useAskForAttention } from "./useAttention";\n`;

  // The three ways round the first version of this guard, found by the cross-family review of #97: a hook named only
  // in a comment, a scrim of a colour it did not know, and (below, among the boxes) the window's confirm taken apart.
  it("a hook named only in a comment does not count", () => {
    expect(
      silent(`${IMPORT}// useAskForAttention(open)
        export default function Sneaky({ open }: { open: boolean }) {
          if (!open) return null;
          return <div className="fixed inset-0 bg-black/60" role="dialog" aria-modal="true">Sure?</div>;
        }`),
    ).toEqual([expect.stringContaining(`Sneaky draws ${SCRIM}, aria-modal`)]);
  });

  it("a scrim of another colour is a scrim", () => {
    expect(
      silent(`export function Neutral() {
          return <div className="fixed inset-0 z-50 bg-neutral-950/80">Pick one</div>;
        }`),
    ).toEqual([expect.stringContaining(`Neutral draws ${SCRIM}`)]);
  });

  it("each component answers for its own dialogs: one that asks does not cover another in the file", () => {
    expect(
      silent(`${IMPORT}export function Asks({ open }: { open: boolean }) {
          useAskForAttention(open);
          return <div className="fixed inset-0 bg-black/60" />;
        }
        export function Silent() {
          return <div role="dialog" aria-modal="true" />;
        }`),
    ).toEqual([expect.stringContaining("Silent draws aria-modal")]);
  });

  it.each([
    [
      "a hook called from a callback inside the component",
      `${IMPORT}export function Quiet({ open }: { open: boolean }) {
        const later = () => useAskForAttention(open);
        return <div aria-modal="true" onClick={later} />;
      }`,
    ],
    [
      "a stand-in of the same name",
      `const useAskForAttention = (_open: boolean) => undefined;
      export function Quiet({ open }: { open: boolean }) {
        useAskForAttention(open);
        return <div aria-modal="true" />;
      }`,
    ],
    [
      "the hook given what is never true",
      `${IMPORT}export function Quiet() {
        useAskForAttention(false);
        return <div aria-modal="true" />;
      }`,
    ],
    [
      "a look kept in a constant",
      `const SCRIM = "fixed inset-0 bg-slate-900/70";
      export function Quiet() { return <div className={SCRIM} />; }`,
    ],
    [
      "a backdrop inside a bare layer",
      `export function Quiet() {
        return <div className="fixed inset-0 z-50 grid place-items-center"><div className="absolute inset-0 bg-black/50" /></div>;
      }`,
    ],
  ])("does not count %s", (_what, code) => {
    expect(silent(code)).toEqual([expect.stringContaining("Quiet draws")]);
  });

  it("refuses a look that leaves its file, where the files that use it are not checked", () => {
    expect(
      silent(`export const SCRIM = "fixed inset-0 bg-black/60";
        export function Uses() { return <div className={SCRIM} />; }`),
    ).toEqual([
      expect.stringContaining("(line 1) is exported"),
      expect.stringContaining("Uses draws"),
    ]);
  });

  it.each([
    [
      "a component that calls the hook",
      `${IMPORT}export default function Asks({ open }: { open: boolean }) {
        useAskForAttention(open);
        if (!open) return null;
        return <div className="fixed inset-0 bg-black/60" role="dialog" aria-modal="true" />;
      }`,
    ],
    [
      "the hook imported under another name",
      `import { useAskForAttention as useAsk } from "../components/useAttention";
      export function Asks({ open }: { open: boolean }) {
        useAsk(open);
        return <div aria-modal="true" />;
      }`,
    ],
    [
      "a screen that renders <WaitingOnPerson />",
      `import { WaitingOnPerson } from "./useAttention";
      export function Gate({ explain }: { explain: boolean }) {
        return <div aria-modal="true">{explain ? <WaitingOnPerson /> : null}</div>;
      }`,
    ],
    [
      "a dialog drawn in a callback of a component that asks",
      `${IMPORT}export function List({ rows }: { rows: string[] }) {
        useAskForAttention(rows.length > 0);
        return <>{rows.map((r) => <div key={r} className="fixed inset-0 bg-black/50" />)}</>;
      }`,
    ],
    [
      "a look kept in constants of the file, used by a component that asks",
      `${IMPORT}const BASE = "fixed inset-0 bg-black/60";
      const SCRIM = cn(BASE, "z-50");
      export function Asks({ open }: { open: boolean }) {
        useAskForAttention(open);
        return <div className={SCRIM} />;
      }`,
    ],
  ])("passes %s", (_what, code) => {
    expect(silent(code)).toEqual([]);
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
    // The third way round the first version: the box taken apart from the window.
    ['const { confirm } = window; confirm("Delete?");', "confirm() of the window"],
    ['const { prompt: ask } = globalThis; ask("Rename");', "prompt() of the window"],
    ['function f({ confirm } = window) { return confirm("Delete?"); }', "confirm() of the window"],
    ['const ask = window.confirm; ask("Delete?");', "confirm() of the window"],
    ['window["confirm"]("Delete?");', "confirm() of the window"],
    ['window.alert.call(window, "Saved");', "alert() of the window"],
    ['globalThis.window.prompt("Rename");', "prompt() of the window"],
    ['alert("Saved")', "alert() of the window"],
    ["setTimeout(alert, 0);", "alert() of the window"],
    ["const ask = { confirm }; void ask;", "confirm() of the window"],
    [
      'function a(id: string) { const { confirm } = useChat.getState(); confirm(id); } function b() { return confirm("Delete?"); }',
      "confirm() of the window",
    ],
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
    ['export { confirm } from "@tauri-apps/plugin-dialog";', "confirm() of the dialog plugin"],
    [
      'async function f() { await (await import("@tauri-apps/plugin-dialog")).confirm("Sure?"); }',
      "confirm() of the dialog plugin",
    ],
    ['import * as dialog from "@tauri-apps/plugin-dialog";', "the whole dialog plugin"],
    ['invoke("plugin:dialog|message", { message: "Saved" });', "plugin:dialog|message"],
  ])("finds %s", (code, box) => {
    expect(boxes(code)).toContain(box);
  });

  it.each([
    ['const { open } = await import("@tauri-apps/plugin-dialog");'],
    ['import { open, save } from "@tauri-apps/plugin-dialog";'],
    ['invoke("plugin:dialog|open", { directory: true });'],
    ["const confirm = async () => true; void confirm();"],
    ["useChat.getState().confirm(id);"],
    ["const chat = useChat.getState(); chat.confirm(id);"],
    ["const { confirm } = useChat.getState(); confirm(id);"],
    ["function f(self: { confirm(id: string): void }) { self.confirm(id); }"],
    ["const parent = node.parent; parent.confirm(id);"],
    ["type Ask = typeof window.confirm;"],
    ["interface Chat { confirm(id: string): void; alert: string }"],
    ['// window.alert("not code")'],
    ['const help = "javascript:alert(1)";'],
  ])("leaves %s alone", (code) => {
    expect(boxes(code)).toEqual([]);
  });
});

describe("what counts as a wait reported without its end", () => {
  const FROM_STORE = "store/probe.ts";
  const IMPORT = `import { askForAttention } from "../lib/attention";\n`;
  const unended = (code: string, file = FROM_STORE) =>
    attentionCalls(file, code)
      .filter(({ ended }) => !ended)
      .map(({ at }) => at.replace(/^\d+: /, ""));

  it.each([
    ["the call with nothing", `${IMPORT}void askForAttention();`, "askForAttention()"],
    ["undefined", `${IMPORT}void askForAttention(undefined);`, "askForAttention(undefined)"],
    ["null", `${IMPORT}void askForAttention(null as never);`, "askForAttention(null as never)"],
    [
      "the function under another name",
      `import { askForAttention as call } from "../lib/attention";\nvoid call();`,
      "askForAttention(",
    ],
    [
      "a namespace import",
      `import * as attention from "../lib/attention";\nvoid attention.askForAttention();`,
      "askForAttention()",
    ],
    [
      "an import() taken apart",
      `async function f() { const { askForAttention: ask } = await import("../lib/attention"); await ask(); }`,
      "askForAttention()",
    ],
    [
      "an import() then",
      `void import("../lib/attention").then(({ askForAttention }) => askForAttention());`,
      "askForAttention()",
    ],
    [
      "an import() read off",
      `async function f() { await (await import("../lib/attention")).askForAttention(); }`,
      "askForAttention()",
    ],
    ["the function passed on", `${IMPORT}setTimeout(askForAttention, 0);`, "passed on or kept"],
    ["the function kept", `${IMPORT}const ask = askForAttention; void ask;`, "passed on or kept"],
    [
      "a re-export",
      `export { askForAttention } from "../lib/attention";`,
      "re-exports askForAttention",
    ],
  ])("finds %s", (_what, code, found) => {
    expect(unended(code).join(" | ")).toContain(found);
  });

  it.each([
    [
      "a call with its wait's end",
      `${IMPORT}const wait = new AbortController(); void askForAttention(wait.signal);`,
    ],
    [
      "a call from the module's own folder",
      `import { askForAttention } from "./attention";\nconst w = new AbortController(); void askForAttention(w.signal);`,
      "lib/probe.ts",
    ],
    [
      "a function of that name from elsewhere",
      `import { askForAttention } from "./other";\nvoid askForAttention();`,
    ],
    [
      "a function of that name of the file's own",
      `function askForAttention() {}\naskForAttention();`,
    ],
    ["the name in a comment or a string", `// askForAttention()\nconst s = "askForAttention()";`],
    [
      "the hook, which ends its own wait",
      `import { useAskForAttention } from "../components/useAttention";\nuseAskForAttention(true);`,
    ],
  ])("leaves %s alone", (_what, code, file = FROM_STORE) => {
    expect(unended(code, file)).toEqual([]);
  });

  it("names each call with its end as ended, so the walk can tell it found them", () => {
    expect(
      attentionCalls(
        FROM_STORE,
        `${IMPORT}const w = new AbortController(); void askForAttention(w.signal);`,
      ),
    ).toEqual([{ at: "2: askForAttention(w.signal)", ended: true }]);
  });
});
