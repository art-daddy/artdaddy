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
import {
  drawnElementCount,
  linksDocument,
  SVG_DAMAGED,
  SVG_MAX_ELEMENTS,
  SVG_NESTED,
  SVG_TOO_MUCH_WORK,
  SVG_UNDRAWABLE,
  svgDrawSize,
  svgOwnSize,
  svgSizeProblem,
  svgTextProblem,
  svgViewBox,
  type SvgProblem,
} from "./svgPicture";

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
/** Where a browser puts the element that says the XML did not parse (Firefox has its own). */
const PARSE_ERROR_NS = new Set([XHTML_NS, "http://www.mozilla.org/newlayout/xml/parsererror.xml"]);

/** An SVG ready to draw: its markup, set to draw at `width` x `height` pixels. */
export interface PreparedSvg {
  markup: string;
  width: number;
  height: number;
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

/** How many elements the drawing comes to with every <use> copied out (media/svgPicture.ts drawnElementCount). */
function drawnElements(root: Element): number {
  const byId = new Map<string, Element>();
  for (const el of Array.from(root.getElementsByTagName("*"))) {
    const id = el.getAttribute("id");
    if (id && !byId.has(id)) byId.set(id, el);
  }
  const target = (el: Element): Element | null => {
    if (el.localName !== "use") return null;
    const href = hrefOf(el)?.trim();
    return href?.startsWith("#") ? (byId.get(href.slice(1)) ?? null) : null;
  };
  return drawnElementCount(root, (el) => Array.from(el.children), target, SVG_MAX_ELEMENTS);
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
  if (drawnElements(root) > SVG_MAX_ELEMENTS) return SVG_TOO_MUCH_WORK;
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
  return { markup: new XMLSerializer().serializeToString(root), width, height };
}

/** Draw prepared markup as an image onto a transparent canvas of its size and encode it as a PNG. Browser-only. */
export async function rasterizeSvg(svg: PreparedSvg): Promise<Uint8Array> {
  const url = URL.createObjectURL(new Blob([svg.markup], { type: "image/svg+xml" }));
  const canvas = document.createElement("canvas");
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    canvas.width = svg.width;
    canvas.height = svg.height;
    const g = canvas.getContext("2d");
    if (!g) throw new Error("no 2D canvas");
    g.drawImage(img, 0, 0, svg.width, svg.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("the canvas made no PNG");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = 0; // let the 64 MB a 4096-pixel canvas holds go now, not at the next collection
  }
}

/** The PNG of an SVG's text, or why it cannot be drawn. Never throws. */
export async function drawSvg(text: string): Promise<DrawnSvg | SvgProblem> {
  try {
    const prepared = prepareSvg(text);
    if ("why" in prepared) return prepared;
    return { png: await rasterizeSvg(prepared), width: prepared.width, height: prepared.height };
  } catch {
    return SVG_UNDRAWABLE;
  }
}
