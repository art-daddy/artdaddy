// What the drawer does to an SVG before the browser draws it (art-daddy/backlog#338): the size it is set to draw at,
// what is taken out (scripts, HTML, every link to something outside the file), and what it refuses, in words. The
// drawing itself needs a real browser and is checked there (src/media/svgPicture.smoke.e2e.ts); DOMParser is enough here.
import { describe, expect, it } from "vitest";

import { drawSvg, prepareSvg, type PreparedSvg } from "./svgDraw";
import {
  SVG_DAMAGED,
  SVG_NESTED,
  SVG_TOO_MUCH_WORK,
  SVG_UNDRAWABLE,
  type SvgProblem,
} from "./svgPicture";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function prepared(text: string): PreparedSvg {
  const p = prepareSvg(text);
  if ("why" in p) throw new Error(`refused: ${p.why}`);
  return p;
}

/** The prepared markup, read back: its root, and every element in it. */
function readBack(p: PreparedSvg): { root: Element; all: Element[] } {
  const doc = new DOMParser().parseFromString(p.markup, "image/svg+xml");
  return { root: doc.documentElement, all: Array.from(doc.getElementsByTagName("*")) };
}

describe("the size an SVG is set to draw at", () => {
  it("is its own size scaled into 1024..4096, and a drawing with no viewBox gets one so it scales with it", () => {
    const p = prepared(`<svg ${NS} width="100" height="50"><rect width="50" height="50"/></svg>`);
    expect([p.width, p.height]).toEqual([1024, 512]);
    const { root } = readBack(p);
    expect(root.getAttribute("width")).toBe("1024");
    expect(root.getAttribute("height")).toBe("512");
    expect(root.getAttribute("viewBox")).toBe("0 0 100 50");
  });

  it("keeps the viewBox and fit the file chose", () => {
    const p = prepared(
      `<svg ${NS} viewBox="10 10 300 200" preserveAspectRatio="xMinYMin slice"><rect/></svg>`,
    );
    expect([p.width, p.height]).toEqual([1024, 683]);
    const { root } = readBack(p);
    expect(root.getAttribute("viewBox")).toBe("10 10 300 200");
    expect(root.getAttribute("preserveAspectRatio")).toBe("xMinYMin slice");
  });

  it("draws a page larger than 4096 pixels at 4096, and refuses one no picture could be, in words", () => {
    expect(prepared(`<svg ${NS} width="20000" height="5000"/>`)).toMatchObject({
      width: 4096,
      height: 1024,
    });
    const giant = prepareSvg(`<svg ${NS} width="5000000" height="10"/>`) as SvgProblem;
    expect(giant.tooBig).toBe(true);
    expect(giant.why).toContain("5,000,000 x 10 pixels");
  });
});

describe("what is taken out before it is drawn", () => {
  const LOADED =
    `<svg ${NS} ${XLINK} width="200" height="100" onload="fetch('http://127.0.0.1:9/onload')">` +
    `<script>fetch("http://127.0.0.1:9/script")</script>` +
    `<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"><img src="http://127.0.0.1:9/fo.png"/></div></foreignObject>` +
    `<image href="http://127.0.0.1:9/web.png" width="10" height="10"/>` +
    `<image xlink:href="file:///C:/Windows/win.ini" width="10" height="10"/>` +
    `<image href="photo.jpg" width="10" height="10"/>` +
    `<use href="other.svg#a"/>` +
    `<filter id="f"><feImage href="http://127.0.0.1:9/fe.png"/><feImage href="#shape"/></filter>` +
    `<rect id="shape" width="5" height="5"/>` +
    `<use href="#shape" x="20"/>` +
    `<image href="${PIXEL}" width="1" height="1"/>` +
    `</svg>`;

  it("takes out scripts, HTML and every link to a file or an address outside the SVG", () => {
    const p = prepared(LOADED);
    const { all } = readBack(p);
    const names = all.map((el) => el.localName);
    expect(names).not.toContain("script");
    expect(names).not.toContain("foreignObject");
    expect(names).not.toContain("div");
    expect(p.markup).not.toMatch(/127\.0\.0\.1|file:|photo\.jpg|other\.svg/);
  });

  it("keeps a link to another part of the same SVG, and a picture written into it", () => {
    const { all } = readBack(prepared(LOADED));
    const hrefs = all.map(
      (el) => el.getAttribute("href") ?? el.getAttributeNS("http://www.w3.org/1999/xlink", "href"),
    );
    expect(hrefs.filter((h) => h === "#shape")).toHaveLength(2); // the <use> and the <feImage>
    expect(hrefs).toContain(PIXEL);
  });

  it("keeps what an editor writes for itself, which draws nothing", () => {
    const inkscape =
      `<svg ${NS} xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" width="10" height="10">` +
      `<sodipodi:namedview pagecolor="#ffffff"/><rect width="10" height="10"/></svg>`;
    expect(readBack(prepared(inkscape)).all.map((el) => el.localName)).toContain("namedview");
  });
});

describe("what it refuses, and the words it uses", () => {
  it("refuses a damaged file, or one that is not an SVG at all, as damaged", () => {
    for (const text of [
      `<svg ${NS}><g></svg>`, // a tag that never closes
      `<svg ${NS} width="10"`, // a download cut short
      "",
      "hello",
      "<html><body>404 Not Found</body></html>", // an error page saved under the picture's name
      `<root ${NS}/>`,
    ])
      expect(prepareSvg(text), JSON.stringify(text)).toBe(SVG_DAMAGED);
    expect(SVG_DAMAGED.why).toBe(
      "it is damaged or is not really an SVG picture. Use a complete copy, or save it again from the app that made it",
    );
  });

  it("takes an SVG copied out of a web page, which has none of the declarations a file of its own needs", () => {
    const inline =
      `<svg width="20" height="10"><defs><rect id="r" width="5" height="5"/></defs>` +
      `<use xlink:href="#r"/></svg>`;
    const p = prepared(inline);
    expect([p.width, p.height]).toEqual([1024, 512]);
    expect(readBack(p).root.namespaceURI).toBe("http://www.w3.org/2000/svg");
  });

  it("refuses a few kilobytes of <use>s that ask for billions of shapes, and takes a drawing that repeats a shape", () => {
    // Each level holds ten copies of the level below it: ten levels come to ten billion shapes.
    let levels = `<g id="l0"><rect width="1" height="1"/></g>`;
    for (let i = 1; i < 10; i++)
      levels += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
    const bomb = `<svg ${NS} width="10" height="10"><defs>${levels}</defs><use href="#l9"/></svg>`;
    expect(bomb.length).toBeLessThan(2000);
    expect(prepareSvg(bomb)).toBe(SVG_TOO_MUCH_WORK);
    const repeats = `<svg ${NS} width="10" height="10"><defs><circle id="dot" r="1"/></defs>${'<use href="#dot"/>'.repeat(500)}</svg>`;
    expect("why" in prepareSvg(repeats)).toBe(false);
  });

  it("refuses another SVG written inside this one, which it could not check", () => {
    const inner = `data:image/svg+xml;base64,${btoa(`<svg ${NS}/>`)}`;
    expect(prepareSvg(`<svg ${NS}><image href="${inner}" width="1" height="1"/></svg>`)).toBe(
      SVG_NESTED,
    );
    expect(
      prepareSvg(
        `<svg ${NS}><style>rect { fill: url("data:image/svg+xml,%3Csvg%3E") }</style><rect/></svg>`,
      ),
    ).toBe(SVG_NESTED);
  });

  it("refuses another SVG, an XML document or a style sheet however it is written in, in the forms measured drawing in Chromium and WebKit", () => {
    const sheet = btoa(`rect { mask-image: url("data:image/svg+xml,%3Csvg/%3E") }`);
    for (const inner of [
      // WebKit drops the line break and draws the SVG inside; both engines drop a space around its kind.
      `<image href="data:image/s&#10;vg+xml,%3Csvg/%3E" width="1" height="1"/>`,
      `<image href="data: image/svg+xml ,%3Csvg/%3E" width="1" height="1"/>`,
      // Chromium reads CSS escapes, in a style sheet and a style attribute alike, and draws the SVG as a mask...
      `<style>rect { mask-image: url("data:image\\2f svg\\2b xml,%3Csvg/%3E") }</style><rect/>`,
      `<rect style="mask-image: url(&quot;data:image\\/svg\\+xml,%3Csvg/%3E&quot;)"/>`,
      // ...a style sheet written into the file, whose rules are out of sight...
      `<style>@import url("data:text/css;base64,${sheet}");</style><rect/>`,
      // ...and a filter or a fill from an XML document that never says it is an SVG.
      `<rect filter="url(data:application/xml,%3Csvg/%3E#f)"/>`,
      `<rect style="fill: url('data:text/xml,%3Csvg/%3E#g')"/>`,
    ])
      expect(prepareSvg(`<svg ${NS}>${inner}</svg>`), inner).toBe(SVG_NESTED);
  });

  it("takes pictures and fonts written into the file, and CSS escapes that are only text", () => {
    for (const inner of [
      `<image href="data:image/png;base64,iVBORw0KGgo&#10;AAAANSUhEUg" width="1" height="1"/>`, // base64, wrapped
      `<style>@font-face { font-family: f; src: url(data:font/woff2;base64,d09GMgABAAAA) }</style><text>x</text>`,
      `<style>text { font-family: "\\5FAE\\8F6F\\96C5\\9ED1" }</style><text>x</text>`, // Microsoft YaHei, by Illustrator
      `<g xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" data-name="Layer 1" inkscape:label="metadata:text/css"><rect/></g>`,
    ])
      expect("why" in prepareSvg(`<svg ${NS}>${inner}</svg>`), inner).toBe(false);
  });

  it("says it could not draw it, and never throws, where there is no canvas to draw on", async () => {
    // happy-dom has no 2D canvas: the drawer's last step fails, as it would in any web view that cannot draw.
    expect(await drawSvg(`<svg ${NS} width="10" height="10"/>`)).toEqual(SVG_UNDRAWABLE);
    expect(await drawSvg("not an svg")).toBe(SVG_DAMAGED);
  });
});
