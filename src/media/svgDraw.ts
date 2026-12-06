// Drawing an SVG into the PNG every consumer reads (media/stillPicture.ts), in the web view.
//
// The browser is the sandbox. An SVG drawn as an IMAGE (an <img> of a blob URL) runs no script and fetches nothing,
// neither a file on the computer nor a web address: that is how every engine draws SVG in an <img>. Before it is
// drawn, what cannot be drawn safely or at all is taken out as well: scripts and the attributes that start them, HTML
// (a <foreignObject> taints the canvas, so the picture could not be read back), and every link to something outside
// the file, which an image would not fetch anyway but would draw as a broken-picture icon. The rules it is held to are
// media/svgPicture.ts.
//
// prepareSvg needs only DOMParser and XMLSerializer; the drawing needs a canvas, so it runs in the app (and, in tests,
// in a real browser: src/test/svgBrowser.ts), never in Node.
//
// A drawing cannot be stopped once the browser has started it: it runs on the web view's own thread, and a few
// kilobytes of SVG can ask for minutes of work (art-daddy/backlog#347). So how much drawing an SVG comes to is told
// before any of it is drawn: what its references draw out to, how much work its effects ask for, how deep its layers
// sit (prepareSvg); then how long it takes, from small trial drawings, which set the size it is drawn at, or say it
// cannot be drawn in time, on this computer as it draws right now (drawPrepared, media/svgPicture.ts planDrawing).
import {
  convolutionCells,
  drawnWork,
  filterInputs,
  filterRegionShare,
  layerDepth,
  linksDocument,
  noiseOctaves,
  planDrawing,
  SVG_DAMAGED,
  SVG_DECODE_LIMIT_MS,
  SVG_EFFECTS_TOO_LONG,
  SVG_MAX_BLURS,
  SVG_MAX_EFFECT_WORK,
  SVG_MAX_ELEMENTS,
  SVG_MAX_LAYER_DEPTH,
  SVG_MIN_EDGE,
  SVG_NESTED,
  SVG_TOO_DEEP,
  SVG_TOO_MUCH_WORK,
  SVG_TOO_SLOW,
  SVG_UNDRAWABLE,
  SVG_YARDSTICK,
  SVG_YARDSTICK_EDGE,
  svgDrawnSize,
  svgDrawSize,
  svgOwnSize,
  svgSizeProblem,
  svgTextProblem,
  svgTrialSize,
  svgViewBox,
  type DrawGraph,
  type DrawingEngine,
  type FilterStep,
  type Look,
  type SvgProblem,
} from "./svgPicture";

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
/** Where a browser puts the element that says the XML did not parse (Firefox has its own). */
const PARSE_ERROR_NS = new Set([XHTML_NS, "http://www.mozilla.org/newlayout/xml/parsererror.xml"]);

/** An SVG ready to draw: its markup, set to draw at `width` x `height` pixels. `kept` when its drawing goes through a
 *  filter, a mask, a pattern, or a clip of more than one plain shape: WebKit draws those at the size the picture first
 *  says it is and keeps them, so a smaller drawing of the same image costs what the full one does (drawsKeptWhole),
 *  and there a trial of one must be an image of its own at the trial's size. A clip of one plain shape, which most
 *  design files wrap their drawing in, costs what the size drawn says (measured alike), so such a file is read once,
 *  not once a trial. */
export interface PreparedSvg {
  markup: string;
  width: number;
  height: number;
  kept?: boolean;
}

/** The drawn picture: a PNG of `width` x `height` pixels, transparent where the drawing is. */
export interface DrawnSvg {
  png: Uint8Array;
  width: number;
  height: number;
}

function parse(text: string): Document | null {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  for (const el of Array.from(doc.getElementsByTagName("parsererror")))
    if (PARSE_ERROR_NS.has(el.namespaceURI ?? "")) return null;
  return doc;
}

function isSvgRoot(doc: Document | null): doc is Document {
  const root = doc?.documentElement;
  return !!root && root.localName === "svg" && root.namespaceURI === SVG_NS;
}

/** An SVG copied out of a web page often lacks the declarations a file of its own needs; add them to its root tag. */
function withDeclarations(text: string): string {
  const tag = /<svg(?=[\s/>])[^>]*>/.exec(text);
  if (!tag) return text;
  let add = "";
  if (!/\sxmlns\s*=/.test(tag[0])) add += ` xmlns="${SVG_NS}"`;
  if (/\bxlink:/.test(text) && !/\sxmlns:xlink\s*=/.test(tag[0]))
    add += ` xmlns:xlink="${XLINK_NS}"`;
  return add ? text.slice(0, tag.index + 4) + add + text.slice(tag.index + 4) : text;
}

function hrefOf(el: Element): string | null {
  return el.getAttribute("href") ?? el.getAttributeNS(XLINK_NS, "href");
}

/** Take out what cannot be drawn safely or at all (see the top of this file): scripts, and the attributes that would
 *  start one, HTML, and links outside the file. A link to another part of the same file (`#id`) stays, as does a
 *  picture written into the file itself (`data:`). Elements an editor keeps for itself, in its own namespace, draw
 *  nothing and stay. */
function stripOutside(root: Element): void {
  for (const el of [root, ...Array.from(root.getElementsByTagName("*"))]) {
    const svg = el.namespaceURI === SVG_NS;
    if (
      el !== root &&
      ((svg && (el.localName === "script" || el.localName === "foreignObject")) ||
        el.namespaceURI === XHTML_NS)
    ) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes))
      if (/^on/i.test(attr.localName)) el.removeAttributeNode(attr);
    const href = hrefOf(el)?.trim();
    if (href === undefined || href.startsWith("#")) continue;
    if (svg && (el.localName === "image" || el.localName === "feImage") && /^data:/i.test(href))
      continue;
    el.removeAttribute("href");
    el.removeAttributeNS(XLINK_NS, "href");
  }
}

/** Another SVG, XML document or style sheet written into this one, in an attribute or a style sheet, which the browser
 *  would load and draw without the checks here seeing into it (media/svgPicture.ts linksDocument). */
function hasNestedDocument(root: Element): boolean {
  for (const el of [root, ...Array.from(root.getElementsByTagName("*"))]) {
    for (const attr of Array.from(el.attributes)) if (linksDocument(attr.value)) return true;
    if (el.localName === "style" && linksDocument(el.textContent ?? "")) return true;
  }
  return false;
}

/** What drawing an element draws besides its children (media/svgPicture.ts DrawGraph): the element a <use> shows; the
 *  filter, mask, clip and patterns it is drawn through; the markers at its corners, once at each; a filter's last step
 *  and each step's inputs (svgPicture.ts filterInputs), and the element an feImage shows. Read from its attributes, its
 *  `style` and the file's style sheets, as a browser reads them, but on the safe side: every declaration that applies
 *  counts, whichever would win, and a rule whose selector is more than a name, a class or an id applies to everything. */
class DrawRefs {
  private readonly byId = new Map<string, Element>();
  private readonly sheet: { match: (el: Element) => boolean; decls: Map<string, string> }[] = [];
  private readonly own = new Map<Element, Map<string, string>>();
  private readonly inherited = new Map<Element, Map<string, string>>();
  private readonly steps = new Map<Element, StepNode[]>();
  private readonly shares = new Map<Element, number>();
  /** The most blurs a filter written in CSS's own words (`blur(2px) blur(2px)`) takes on any element read so far. */
  cssBlurs = 0;
  /** The picture's own space, which a filter region in `userSpaceOnUse` is measured against. */
  private readonly picture: { w: number; h: number };

  constructor(readonly root: Element) {
    this.picture =
      svgViewBox(root.getAttribute("viewBox")) ??
      svgOwnSize({ width: root.getAttribute("width"), height: root.getAttribute("height") });
    const all = [root, ...Array.from(root.getElementsByTagName("*"))];
    for (const el of all) {
      const id = el.getAttribute("id");
      if (id && !this.byId.has(id)) this.byId.set(id, el);
    }
    for (const el of all) if (el.localName === "style") this.readSheet(el.textContent ?? "");
    // Fill, stroke and markers are inherited: what each element gets from those it sits in, with its own. Walked
    // without recursion, however deep the file nests; an element that declares none of them shares its parent's.
    const stack: [Element, Map<string, string>][] = [[root, new Map()]];
    while (stack.length) {
      const [el, from] = stack.pop()!;
      let mine = from;
      for (const [p, id] of this.declared(el))
        if (INHERITED.has(p)) {
          if (mine === from) mine = new Map(from);
          mine.set(p, id);
        }
      this.inherited.set(el, mine);
      for (const kid of Array.from(el.children)) stack.push([kid, mine]);
    }
  }

  /** The `url(#id)` each property of an element names, and its opacity, blending and isolation, from every source
   *  that applies to it. */
  private declared(el: Element): Map<string, string> {
    let decls = this.own.get(el);
    if (decls) return decls;
    const found = new Map<string, string>();
    const add = (prop: string, value: string) => {
      const p = prop.trim().toLowerCase();
      if (LAYER_PROPS.has(p)) {
        found.set(p, value.trim());
        return;
      }
      if (p === "mask-image") {
        if (!NONE.test(value)) found.set("mask", "");
        return;
      }
      if (p !== "marker" && !REF_PROPS.has(p)) return;
      // A blur in CSS's own words is a step like any other, and is counted with them (blursOf).
      if (p === "filter")
        this.cssBlurs = Math.max(this.cssBlurs, value.match(BLUR_FUNCTION)?.length ?? 0);
      const id = /url\(\s*["']?#([^"')\s]+)["']?\s*\)/i.exec(value)?.[1];
      if (!id) {
        // A filter, a mask or a clip in CSS's own words (`blur(4px)`, `circle(50%)`) names nothing to draw, but sets
        // a layer aside all the same.
        if (LAYERED.has(p) && !NONE.test(value)) found.set(p, "");
        return;
      }
      if (p === "marker") for (const m of MARKERS) found.set(m, id);
      else found.set(p, id);
    };
    for (const attr of Array.from(el.attributes))
      if (attr.localName === "style") for (const [p, v] of declarations(attr.value)) add(p, v);
      else add(attr.localName, attr.value);
    for (const rule of this.sheet) if (rule.match(el)) for (const [p, v] of rule.decls) add(p, v);
    decls = found;
    this.own.set(el, decls);
    return decls;
  }

  private readSheet(css: string): void {
    const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of text.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      // Only what a count of the work reads: a link to another part of the file, or what sets a layer aside.
      const decls = new Map(
        [...declarations(m[2])].filter(
          ([p, v]) =>
            LAYER_PROPS.has(p) || LAYERED.has(p) || p === "mask-image" || /url\(/i.test(v),
        ),
      );
      if (!decls.size) continue;
      const selectors = m[1]
        .replace(/^[\s\S]*@[^{}]*$/, "*")
        .split(",")
        .map((s) => s.trim());
      this.sheet.push({ match: (el) => selectors.some((s) => selects(s, el)), decls });
    }
  }

  /** Whether anything is drawn through a filter, a mask, a pattern or a clip of more than one plain shape (PreparedSvg
   *  `kept`). */
  kept(): boolean {
    for (const el of [this.root, ...Array.from(this.root.getElementsByTagName("*"))]) {
      const own = this.declared(el);
      if (own.has("filter") || own.has("mask")) return true;
      const clip = own.get("clip-path");
      if (clip !== undefined && !this.plainClip(clip)) return true;
      const got = this.inherited.get(el) ?? own;
      for (const p of ["fill", "stroke"]) {
        const id = got.get(p);
        if (id && this.byId.get(id)?.localName === "pattern") return true;
      }
    }
    return false;
  }

  /** Whether the clip a `clip-path` names is one a browser clips by as a path, at the size it is drawing: CSS's own
   *  shapes, and a <clipPath> of one plain shape that is not itself clipped. */
  private plainClip(id: string): boolean {
    const clip = id ? this.byId.get(id) : undefined;
    if (!clip || clip.localName !== "clipPath") return true;
    const shapes = Array.from(clip.children);
    return (
      shapes.length <= 1 &&
      !this.declared(clip).has("clip-path") &&
      shapes.every((s) => PLAIN_CLIP.has(s.localName) && !this.declared(s).has("clip-path"))
    );
  }

  /** Whether drawing the element sets a layer aside first: see-through, blended, isolated, filtered, masked, clipped. */
  layer(el: Element): boolean {
    const d = this.declared(el);
    const opacity = d.get("opacity");
    return (
      d.has("filter") ||
      d.has("mask") ||
      d.has("clip-path") ||
      (opacity !== undefined && !(Number(opacity) >= 1)) ||
      (d.has("mix-blend-mode") && d.get("mix-blend-mode") !== "normal") ||
      d.get("isolation") === "isolate"
    );
  }

  kids(node: Element | StepNode): Element[] {
    if (node instanceof StepNode || node.localName === "filter") return [];
    return Array.from(node.children);
  }

  refs(node: Element | StepNode): [Element | StepNode, number][] {
    if (node instanceof StepNode) {
      const out: [Element | StepNode, number][] = node.reads.map((from) => [node.of[from], 1]);
      if (node.shows) out.push([node.shows, 1]);
      return out;
    }
    const target = (id: string | undefined): Element | null =>
      id ? (this.byId.get(id) ?? null) : null;
    const out: [Element | StepNode, number][] = [];
    if (node.localName === "filter") {
      const steps = this.stepsOf(node);
      if (steps.length) out.push([steps[steps.length - 1], 1]);
      return out;
    }
    const href = hrefOf(node)?.trim();
    const linked = href?.startsWith("#") ? target(href.slice(1)) : null;
    if (linked && (node.localName === "use" || node.localName === "pattern")) out.push([linked, 1]);
    const own = this.declared(node);
    for (const p of ["filter", "mask", "clip-path"]) {
      const el = target(own.get(p));
      if (el) out.push([el, 1]);
    }
    const got = this.inherited.get(node) ?? own;
    if (SHAPES.has(node.localName))
      for (const p of ["fill", "stroke"]) {
        const el = target(got.get(p));
        if (el?.localName === "pattern") out.push([el, 1]);
      }
    if (MARKED.has(node.localName)) {
      let corners = 0;
      for (const m of MARKERS) {
        const el = target(got.get(m));
        if (el?.localName !== "marker") continue;
        if (m === "marker-mid") corners ||= cornersOf(node);
        out.push([el, m === "marker-mid" ? corners : 1]);
      }
    }
    return out;
  }

  /** A filter's steps, in order, each with the steps it reads, the element it shows and how heavy it is. */
  stepsOf(filter: Element): StepNode[] {
    let nodes = this.steps.get(filter);
    if (nodes) return nodes;
    const steps: FilterStep[] = [];
    const shown: (Element | null)[] = [];
    const weights: number[] = [];
    const blurs: boolean[] = [];
    for (const el of Array.from(filter.children)) {
      if (el.namespaceURI !== SVG_NS || !el.localName.startsWith("fe")) continue;
      steps.push({ result: el.getAttribute("result") ?? undefined, reads: readsOf(el) });
      blurs.push(el.localName === "feGaussianBlur" || el.localName === "feDropShadow");
      const href = hrefOf(el)?.trim();
      shown.push(
        el.localName === "feImage" && href?.startsWith("#")
          ? (this.byId.get(href.slice(1)) ?? null)
          : null,
      );
      weights.push(
        el.localName === "feConvolveMatrix"
          ? convolutionCells(el.getAttribute("order"))
          : el.localName === "feTurbulence"
            ? noiseOctaves(el.getAttribute("numOctaves"))
            : 1,
      );
    }
    const inputs = filterInputs(steps);
    const made: StepNode[] = [];
    steps.forEach((step, at) =>
      made.push(new StepNode(step, made, inputs[at], shown[at], weights[at], blurs[at])),
    );
    nodes = made;
    this.steps.set(filter, nodes);
    return nodes;
  }

  /** How many blurs drawing through a filter once takes, each worked out anew wherever it is read; counted only until it
   *  passes SVG_MAX_BLURS. */
  blursOf(filter: Element): number {
    const steps = this.stepsOf(filter);
    if (!steps.length) return 0;
    const graph: DrawGraph<StepNode> = {
      kids: () => [],
      refs: (step) => step.reads.map((from) => [step.of[from], 1] as const),
    };
    return drawnWork(steps[steps.length - 1], graph, SVG_MAX_BLURS, (step) => (step.blur ? 1 : 0));
  }

  /** How many times over a filter is worked out for the shape it is drawn on (media/svgPicture.ts filterRegionShare),
   *  its region read from it or, where it gives none, from the filter it names in its `href`. */
  regionShare(filter: Element): number {
    let share = this.shares.get(filter);
    if (share !== undefined) return share;
    const read = (name: string): string | null => {
      let el: Element | undefined = filter;
      for (let hops = 0; el && hops < 16; hops++) {
        const value = el.getAttribute(name);
        if (value !== null) return value;
        const href: string | undefined = hrefOf(el)?.trim();
        const next: Element | undefined = href?.startsWith("#")
          ? this.byId.get(href.slice(1))
          : undefined;
        el = next?.localName === "filter" ? next : undefined;
      }
      return null;
    };
    share = filterRegionShare(
      { units: read("filterUnits"), width: read("width"), height: read("height") },
      this.picture,
    );
    this.shares.set(filter, share);
    return share;
  }
}

/** One step of a filter, as a node of the drawing: the steps of its filter, which of them it reads, the element it
 *  shows (an feImage of a part of the file), how heavy it is beside a plain step (media/svgPicture.ts
 *  SVG_MAX_EFFECT_WORK), and whether it blurs. */
class StepNode {
  constructor(
    readonly step: FilterStep,
    readonly of: StepNode[],
    readonly reads: readonly number[],
    readonly shows: Element | null,
    readonly weight: number,
    readonly blur: boolean,
  ) {}
}

const MARKERS = ["marker-start", "marker-mid", "marker-end"] as const;
/** Properties that name another part of the file to draw with. */
const REF_PROPS = new Set<string>(["filter", "mask", "clip-path", "fill", "stroke", ...MARKERS]);
/** Of those, the ones that set a layer aside, whether they name a part of the file or say it in CSS's own words. */
const LAYERED = new Set(["filter", "mask", "clip-path"]);
/** A blur in a filter written in CSS's own words. */
const BLUR_FUNCTION = /\b(?:blur|drop-shadow)\s*\(/gi;
/** A value that sets nothing. */
const NONE = /^\s*(?:none)?\s*$/i;
/** Properties that set a layer aside when they are anything but their default. */
const LAYER_PROPS = new Set(["opacity", "mix-blend-mode", "isolation"]);
const INHERITED = new Set<string>(["fill", "stroke", ...MARKERS]);
/** What a fill or a stroke is drawn on. */
const SHAPES = new Set([
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textPath",
]);
/** What a clip may hold and still be clipped by as a path. */
const PLAIN_CLIP = new Set(["rect", "circle", "ellipse", "line", "polyline", "polygon", "path"]);
/** What markers are drawn on. */
const MARKED = new Set(["path", "line", "polyline", "polygon"]);
/** Filter steps that make what they make of nothing they read. */
const MAKERS = new Set(["feFlood", "feImage", "feTurbulence"]);
/** Filter steps that read two inputs. */
const TWO_INPUTS = new Set(["feBlend", "feComposite", "feDisplacementMap"]);

/** What a filter step reads (media/svgPicture.ts FilterStep). */
function readsOf(el: Element): string[] {
  if (MAKERS.has(el.localName)) return [];
  if (el.localName === "feMerge")
    return Array.from(el.children)
      .filter((n) => n.localName === "feMergeNode")
      .map((n) => n.getAttribute("in") ?? "");
  const reads = [el.getAttribute("in") ?? ""];
  if (TWO_INPUTS.has(el.localName)) reads.push(el.getAttribute("in2") ?? "");
  return reads;
}

/** At most how many corners a line has, each of which a marker is drawn at: a number at least every corner needs, and
 *  each closing of a path. */
function cornersOf(el: Element): number {
  if (el.localName === "line") return 2;
  const text = el.getAttribute(el.localName === "path" ? "d" : "points") ?? "";
  const numbers = text.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g)?.length ?? 0;
  const closes = el.localName === "path" ? (text.match(/[zZ]/g)?.length ?? 0) : 0;
  return numbers + closes + 1;
}

/** The declarations of a `style` attribute or a rule, by property. */
function declarations(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of text.split(";")) {
    const colon = part.indexOf(":");
    if (colon > 0) out.set(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1));
  }
  return out;
}

/** Whether a selector picks `el`: a name, a class, an id, a name with a class, or `*`; anything else picks everything,
 *  which is the safe side for a count of work. */
function selects(selector: string, el: Element): boolean {
  if (selector === "*") return true;
  let m = /^([A-Za-z][\w-]*)$/.exec(selector);
  if (m) return el.localName === m[1];
  m = /^#([\w-]+)$/.exec(selector);
  if (m) return el.getAttribute("id") === m[1];
  m = /^([A-Za-z][\w-]*)?\.([\w-]+)$/.exec(selector);
  if (m)
    return (
      (!m[1] || el.localName === m[1]) &&
      (el.getAttribute("class") ?? "").split(/\s+/).includes(m[2])
    );
  return true;
}

/** Why the drawing would take too long however it is drawn, from what it comes to (media/svgPicture.ts): more
 *  elements drawn than SVG_MAX_ELEMENTS, effects of more work than SVG_MAX_EFFECT_WORK, a filter of more blurs than
 *  SVG_MAX_BLURS, or layers deeper than SVG_MAX_LAYER_DEPTH; else whether WebKit would draw any of it at the picture's
 *  own size (PreparedSvg `kept`). */
function work(root: Element): SvgProblem | { kept: boolean } {
  const refs = new DrawRefs(root);
  const known = new Map<Element | StepNode, [Element | StepNode, number][]>();
  const graph: DrawGraph<Element | StepNode> = {
    kids: (n) => refs.kids(n),
    refs: (n) => {
      let r = known.get(n);
      if (!r) known.set(n, (r = refs.refs(n)));
      return r;
    },
  };
  const isStep = (n: Element | StepNode): n is StepNode => n instanceof StepNode;
  if (
    drawnWork<Element | StepNode>(root, graph, SVG_MAX_ELEMENTS, (n) => (isStep(n) ? 0 : 1)) >
    SVG_MAX_ELEMENTS
  )
    return SVG_TOO_MUCH_WORK;
  // The same drawing, weighing only the steps of its effects, each drawing through a filter as many times over as its
  // region is larger than its shape.
  const effects: DrawGraph<Element | StepNode> = {
    kids: graph.kids,
    refs: (n) =>
      Array.from(graph.refs(n), ([to, times]) =>
        !isStep(to) && to.localName === "filter"
          ? ([to, times * refs.regionShare(to)] as const)
          : ([to, times] as const),
      ),
  };
  if (
    drawnWork<Element | StepNode>(root, effects, SVG_MAX_EFFECT_WORK, (n) =>
      isStep(n) ? n.weight : 0,
    ) > SVG_MAX_EFFECT_WORK
  )
    return SVG_EFFECTS_TOO_LONG;
  if (refs.cssBlurs > SVG_MAX_BLURS) return SVG_EFFECTS_TOO_LONG;
  // Each filter something is drawn through: every reference the walks above followed.
  const drawnFilters = new Set<Element>();
  for (const followed of known.values())
    for (const [to] of followed) if (!isStep(to) && to.localName === "filter") drawnFilters.add(to);
  for (const filter of drawnFilters)
    if (refs.blursOf(filter) > SVG_MAX_BLURS) return SVG_EFFECTS_TOO_LONG;
  const layer = (n: Element | StepNode) => !isStep(n) && refs.layer(n);
  if (layerDepth<Element | StepNode>(root, graph, layer, SVG_MAX_LAYER_DEPTH) > SVG_MAX_LAYER_DEPTH)
    return SVG_TOO_DEEP;
  return { kept: refs.kept() };
}

/** Read an SVG's text, hold it to the rules (media/svgPicture.ts), take out what is not drawn, and set it to draw at
 *  its own size scaled into the picture's bounds. Returns why not when it cannot be drawn. */
export function prepareSvg(text: string): PreparedSvg | SvgProblem {
  const early = svgTextProblem(text);
  if (early) return early;
  let doc = parse(text);
  if (!isSvgRoot(doc)) {
    const fixed = withDeclarations(text);
    if (fixed !== text) doc = parse(fixed);
  }
  if (!isSvgRoot(doc)) return SVG_DAMAGED;
  const root = doc.documentElement;
  stripOutside(root);
  if (hasNestedDocument(root)) return SVG_NESTED;
  const how = work(root);
  if ("why" in how) return how;
  const own = svgOwnSize({
    width: root.getAttribute("width"),
    height: root.getAttribute("height"),
    viewBox: root.getAttribute("viewBox"),
  });
  const giant = svgSizeProblem(own);
  if (giant) return giant;
  const { width, height } = svgDrawSize(own);
  // Without a viewBox the drawing would keep its own size inside the bigger picture: give it one, so it scales.
  if (!svgViewBox(root.getAttribute("viewBox")))
    root.setAttribute("viewBox", `0 0 ${own.w} ${own.h}`);
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  const markup = new XMLSerializer().serializeToString(root);
  return how.kept ? { markup, width, height, kept: true } : { markup, width, height };
}

/** The markup of a prepared SVG set to draw at `width` x `height` instead: its root's own size, which the serializer
 *  wrote with every `>` in a value escaped, so the root's tag ends at its first `>`. */
function markupAt(svg: PreparedSvg, width: number, height: number): string {
  return svg.markup.replace(/^<svg\b[^>]*>/, (tag) =>
    tag
      .replace(/(\s)width="[^"]*"/, `$1width="${width}"`)
      .replace(/(\s)height="[^"]*"/, `$1height="${height}"`),
  );
}

/** A turn of the web view's event loop, before a drawing that holds the web view until it ends: what waits to run (a click,
 *  a paint, a timer that is due) runs first, so a picture's trials and its drawing never hold the web view longer than
 *  one drawing at a time (art-daddy/artdaddy#131: Chromium drew the trials one after another, with nothing let run in
 *  between, for 31 s). A message posted to itself, not a timer: a hidden window's timers wait a second or more each. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/** Draw `img` onto a transparent canvas of `width` x `height` and encode it as a PNG, after a turn of the event loop. */
async function drawAt(img: HTMLImageElement, width: number, height: number): Promise<Uint8Array> {
  await nextTurn();
  const canvas = document.createElement("canvas");
  try {
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");
    if (!g) throw new Error("no 2D canvas");
    g.drawImage(img, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("the canvas made no PNG");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = 0; // let the 64 MB a 4096-pixel canvas holds go now, not at the next collection
  }
}

/** The browser's image of `markup`, read and ready to draw, and the URL it is read from (revoke it when done with the
 *  image); why not when reading it takes longer than SVG_DECODE_LIMIT_MS. */
async function decoded(
  markup: string,
): Promise<{ img: HTMLImageElement; url: string } | SvgProblem> {
  const url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml" }));
  const img = new Image();
  img.src = url;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), SVG_DECODE_LIMIT_MS);
  });
  try {
    const read = await Promise.race([img.decode().then(() => "read" as const), late]);
    if (read === "read") return { img, url };
    img.src = "";
    URL.revokeObjectURL(url);
    return SVG_TOO_SLOW;
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Draw prepared markup as an image onto a transparent canvas of its size and encode it as a PNG, however long that
 *  takes: the browser's own image sandbox, with none of drawSvg's checks of the time. Browser-only. */
export async function rasterizeSvg(svg: PreparedSvg): Promise<Uint8Array> {
  const url = URL.createObjectURL(new Blob([svg.markup], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return await drawAt(img, svg.width, svg.height);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** How long drawing `img` at `width` x `height` takes, drawn after a turn of the event loop onto a canvas made with
 *  `settings`. A drawing is done only once a pixel of it is read, so one is read before the time is taken. The PNG is not
 *  part of it: the browser makes one when it is idle, so the time a PNG takes to come back says how busy the page was, not
 *  how much work the drawing is.
 *
 *  Chromium keeps what a filter made of an image, for that image drawn just that way, and hands it back when the image is
 *  drawn so again: drawn again at the same size, a trial of half a second came back in a millisecond, so trials drawn again
 *  timed the kept picture, not the drawing (art-daddy/artdaddy#131). So a drawing the `again`-th of the image at this size
 *  is drawn from a part of it narrower by `again` parts in a million: the same size in the same place, the same work, and
 *  drawn a way it was never drawn before, which nothing kept is for. The first is drawn whole, as every drawing was. */
async function timeDrawing(
  img: HTMLImageElement,
  width: number,
  height: number,
  again = 0,
  settings?: CanvasRenderingContext2DSettings,
): Promise<number> {
  await nextTurn();
  const canvas = document.createElement("canvas");
  try {
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d", settings);
    if (!g) throw new Error("no 2D canvas");
    const started = performance.now();
    if (again > 0)
      g.drawImage(
        img,
        0,
        0,
        img.naturalWidth * (1 - again * 1e-6),
        img.naturalHeight,
        0,
        0,
        width,
        height,
      );
    else g.drawImage(img, 0, 0, width, height);
    g.getImageData(0, 0, 1, 1);
    return performance.now() - started;
  } finally {
    canvas.width = 0;
  }
}

/** timeDrawing, each drawing of an image at a size told how many of it at that size came before (its `again`), so no
 *  drawing of the second look (media/svgPicture.ts planDrawing) it times, nor of the yardstick, is one the browser kept.
 *  The first look's are drawn whole whatever came before them, its warm second drawing of the first trial included,
 *  exactly as they always were, and counted all the same: the second look's first drawing of a size the first look drew
 *  is drawn anew. */
function drawingTimer(): (
  img: HTMLImageElement,
  width: number,
  height: number,
  look: Look,
  settings?: CanvasRenderingContext2DSettings,
) => Promise<number> {
  const drawn = new Map<HTMLImageElement, Map<string, number>>();
  return (img, width, height, look, settings) => {
    const sizes = drawn.get(img) ?? new Map<string, number>();
    drawn.set(img, sizes);
    const size = `${width}x${height}`;
    const again = sizes.get(size) ?? 0;
    sizes.set(size, again + 1);
    return timeDrawing(img, width, height, look === "first" ? 0 : again, settings);
  };
}

/** The canvas the yardstick (media/svgPicture.ts SVG_YARDSTICK) is drawn on in each engine. In Chromium, one that reads
 *  back often, which it always draws with the CPU. The drawer's own canvas draws on the graphics chip when there is one
 *  and waits for it to give the pixel back: the yardstick took 1.55 to 3.24 ms there in WebView2 on the PC the times were
 *  set on, 1.38 to 1.50 ms on the CPU's canvas, and 1.32 to 1.41 ms on either without the chip (6 Dec 2026). So drawn on
 *  the drawer's canvas, it would tell computers apart by their graphics chips, and SVG_YARDSTICK_MS could fit only one
 *  kind; drawn by the CPU, it tells how fast and how busy the computer the web view runs on is, with a chip or without,
 *  which is what stops and slows a drawing. In WebKit as before. */
const YARDSTICK_CANVAS: Readonly<
  Record<DrawingEngine, CanvasRenderingContext2DSettings | undefined>
> = {
  chromium: { willReadFrequently: true },
  webkit: undefined,
};

/** The engine this web view draws with, told from the name it gives itself: every Chromium says Chrome, WebKit's web views
 *  never do, and any other browser is taken to draw as WebKit does. */
function drawingEngine(): DrawingEngine {
  return /Chrome\//.test(navigator.userAgent) ? "chromium" : "webkit";
}

/** Whether this web view draws a filter, a mask or a pattern of an SVG image at the image's own size whatever size it
 *  is drawn at, as WebKit does (measured: a filter over 20,000 shapes took 2.4 s drawn at 64 pixels from the full
 *  image, 0.17 s from an image of its own at that size); Chromium draws them at the size asked (0.05 s either way), so
 *  there a large design file is read once rather than once a trial. */
function drawsKeptWhole(): boolean {
  return drawingEngine() === "webkit";
}

/** Draw prepared markup at the largest size, up to its own, that small trial drawings predict draws in time, its long
 *  edge at least SVG_MIN_EDGE; why not when not even that would (media/svgPicture.ts planDrawing, which also says how
 *  much longer than SVG_DRAW_BUDGET_MS the smallest size may take on a computer drawing more slowly than the one the
 *  times were set on). A drawing cannot be stopped once it has started, so the time is told before, never after. A
 *  picture that draws within the time is drawn at its own size, exactly as it always was. In WebKit, a trial, and a
 *  drawing smaller than the picture's own size, of a drawing WebKit would draw parts of at the full size whatever size is
 *  asked (`kept`) is an image of its own at that size. Browser-only. */
export async function drawPrepared(svg: PreparedSvg): Promise<DrawnSvg | SvgProblem> {
  const opened: string[] = [];
  const ownImages = !!svg.kept && drawsKeptWhole();
  /** An image of the picture to draw at `size`: the full image, or one of its own at that size (`own`, to let go of
   *  once drawn when it is a trial's). */
  const imageAt = async (
    full: HTMLImageElement,
    size: { width: number; height: number },
  ): Promise<{ img: HTMLImageElement; own: string | null } | SvgProblem> => {
    if (!ownImages || (size.width === svg.width && size.height === svg.height))
      return { img: full, own: null };
    const own = await decoded(markupAt(svg, size.width, size.height));
    if ("why" in own) return own;
    return { img: own.img, own: own.url };
  };
  try {
    const full = await decoded(svg.markup);
    if ("why" in full) return full;
    opened.push(full.url);
    let yard: { img: HTMLImageElement; url: string } | null = null;
    const long = Math.max(svg.width, svg.height);
    const time = drawingTimer();
    const engine = drawingEngine();
    const scale = await planDrawing(
      {
        engine,
        trial: async (at, look) => {
          const size = svgTrialSize(svg, at);
          const img = await imageAt(full.img, size);
          if ("why" in img) return img;
          try {
            return await time(img.img, size.width, size.height, look);
          } finally {
            if (img.own) {
              img.img.src = "";
              URL.revokeObjectURL(img.own);
            }
          }
        },
        yardstick: async () => {
          if (!yard) {
            const read = await decoded(SVG_YARDSTICK);
            // A yardstick that cannot even be read says nothing of how fast this computer draws: no more time for it.
            if ("why" in read) return NaN;
            yard = read;
            opened.push(read.url);
          }
          return time(
            yard.img,
            SVG_YARDSTICK_EDGE,
            SVG_YARDSTICK_EDGE,
            "second",
            YARDSTICK_CANVAS[engine],
          );
        },
      },
      Math.min(1, SVG_MIN_EDGE / long),
    );
    if (typeof scale !== "number") return scale;
    const size = svgDrawnSize(svg, scale);
    const img = await imageAt(full.img, size);
    if ("why" in img) return img;
    if (img.own) opened.push(img.own);
    return { png: await drawAt(img.img, size.width, size.height), ...size };
  } finally {
    for (const url of opened) URL.revokeObjectURL(url);
  }
}

/** The PNG of an SVG's text, or why it cannot be drawn. Never throws. */
export async function drawSvg(text: string): Promise<DrawnSvg | SvgProblem> {
  try {
    const prepared = prepareSvg(text);
    if ("why" in prepared) return prepared;
    return await drawPrepared(prepared);
  } catch {
    return SVG_UNDRAWABLE;
  }
}
