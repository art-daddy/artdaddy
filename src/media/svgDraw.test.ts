// What the drawer does to an SVG before the browser draws it (art-daddy/backlog#338): the size it is set to draw at,
// what is taken out (scripts, HTML, every link to something outside the file), and what it refuses, in words. The
// drawing itself needs a real browser and is checked there (src/media/svgPicture.smoke.e2e.ts); DOMParser is enough here.
import { describe, expect, it } from "vitest";

import { DESIGN_EFFECTS } from "../test/svgSamples";
import { drawSvg, prepareSvg, type PreparedSvg } from "./svgDraw";
import {
  SVG_DAMAGED,
  SVG_EFFECTS_TOO_LONG,
  SVG_NESTED,
  SVG_TOO_DEEP,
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

// What a few kilobytes of SVG can ask a browser to draw, told before any of it is drawn (art-daddy/backlog#347): each
// file here is, or is written like, one measured holding the web view in Chromium or WebKit for 10 s to minutes; each
// limit sits past what design tools write, and the drawings they write, with their effects, markers, patterns, masks and
// style sheets, are taken as before. How long a drawing takes is judged in a real browser
// (src/media/svgPicture.smoke.e2e.ts, e2e/ui/media-library/svgDraw.spec.ts).
describe("what it refuses as too much drawing, before a stroke of it is drawn", () => {
  const box = (n: number, body: string) =>
    `<svg ${NS} ${XLINK} width="${n}" height="${n}" viewBox="0 0 ${n} ${n}">${body}</svg>`;
  const nest = (n: number, open: string, close: string, inner: string) => {
    let g = inner;
    for (let i = 0; i < n; i++) g = `${open}${g}${close}`;
    return g;
  };
  const corners = (n: number) =>
    Array.from({ length: n }, (_, i) => `${(i * 7) % 4096},${(i * 13) % 4096}`).join(" ");
  const MARKER = `<marker id="m" markerWidth="200" markerHeight="200">${'<circle r="50" opacity=".5"/>'.repeat(100)}</marker>`;

  it("refuses a marker drawn at every corner of a long line, however the line is given it", () => {
    for (const shape of [
      `<polyline points="${corners(50_000)}" marker-mid="url(#m)"/>`,
      `<polyline points="${corners(50_000)}" style="marker: url(#m)"/>`,
      `<g marker-mid="url(#m)"><polyline points="${corners(50_000)}"/></g>`, // markers are inherited
      `<style>* { marker-mid: url(#m) }</style><polyline points="${corners(50_000)}"/>`,
      `<style>polyline:not(.x) { marker-mid: url(#m) }</style><polyline points="${corners(50_000)}"/>`,
      `<path d="M0 0${" h1 v1".repeat(25_000)}" marker-mid="url(#m)"/>`,
    ])
      expect(prepareSvg(box(4096, `<defs>${MARKER}</defs>${shape}`)), shape.slice(0, 60)).toBe(
        SVG_TOO_MUCH_WORK,
      );
  });

  it("refuses an effect that shows one drawn through another, twice over, twenty times", () => {
    let defs = `<g id="e20"><rect width="100" height="100"/></g>`;
    for (let i = 19; i >= 0; i--)
      defs +=
        `<filter id="f${i}"><feImage href="#e${i + 1}" result="a"/><feImage xlink:href="#e${i + 1}" result="b"/>` +
        `<feMerge><feMergeNode in="a"/><feMergeNode in="b"/></feMerge></filter>` +
        `<g id="e${i}"><rect width="4096" height="4096" filter="url(#f${i})"/></g>`;
    expect(prepareSvg(box(4096, `<defs>${defs}</defs><use href="#e0"/>`))).toBe(SVG_TOO_MUCH_WORK);
  });

  it("refuses a pattern of thousands of shapes painted on hundreds", () => {
    const pattern = `<pattern id="p" width="8" height="8">${'<circle r="3"/>'.repeat(2000)}</pattern>`;
    for (const painted of [
      `<g fill="url(#p)">${'<rect width="4096" height="4096"/>'.repeat(200)}</g>`, // a fill is inherited
      `<style>.t { stroke: url(#p) }</style>${'<rect class="t" width="9" height="9"/>'.repeat(200)}`,
    ])
      expect(prepareSvg(box(4096, `<defs>${pattern}</defs>${painted}`))).toBe(SVG_TOO_MUCH_WORK);
  });

  it("refuses effects that ask for more work than may be drawn, before a stroke of them is drawn", () => {
    const fan = Array.from(
      { length: 32 },
      (_, i) =>
        `<feMerge result="r${i + 1}"><feMergeNode in="r${i}"/><feMergeNode in="r${i}"/></feMerge>`,
    ).join("");
    const filtered = (steps: string, region = "") =>
      box(
        4096,
        `<filter id="f"${region}>${steps}</filter><rect width="4096" height="4096" filter="url(#f)"/>`,
      );
    const noise64 = `<feTurbulence baseFrequency="0.01" numOctaves="64"/>`;
    for (const [what, svg] of [
      ["steps that each read the one before twice", filtered(`<feFlood result="r0"/>${fan}`)],
      [
        "a kernel of 300 x 300",
        filtered(
          `<feTurbulence result="t"/><feConvolveMatrix in="t" order="300" kernelMatrix="${"1 ".repeat(90_000)}"/>`,
        ),
      ],
      ["a noise of 100,000 octaves", filtered(`<feTurbulence numOctaves="100000"/>`)],
      [
        "a region 64 times the shape",
        filtered(noise64, ` x="-3150%" y="-3150%" width="6400%" height="6400%"`),
      ],
      [
        "a region 64 times the picture",
        filtered(noise64, ` filterUnits="userSpaceOnUse" width="262144" height="262144"`),
      ],
      [
        "a region taken from the filter it names",
        box(
          4096,
          `<filter id="big" width="6400%" height="6400%"/><filter id="f" href="#big">${noise64}</filter>` +
            `<rect width="4096" height="4096" filter="url(#f)"/>`,
        ),
      ],
      [
        "five thousand shapes blurred over twenty times their size",
        box(
          4096,
          `<filter id="b" x="-1000%" y="-1000%" width="2100%" height="2100%"><feGaussianBlur stdDeviation="50"/></filter>` +
            '<rect width="400" height="400" filter="url(#b)"/>'.repeat(5000),
        ),
      ],
    ])
      expect(prepareSvg(svg), what).toBe(SVG_EFFECTS_TOO_LONG);
  });

  it("refuses a filter of more blurs than may be drawn at once, however they are written, and takes as many as may", () => {
    const blurs = (n: number) => '<feGaussianBlur stdDeviation="3"/>'.repeat(n);
    const on = (filter: string) =>
      box(
        1024,
        `<filter id="f">${filter}</filter><rect width="1024" height="1024" filter="url(#f)"/>`,
      );
    for (const [what, svg] of [
      ["17 blurs in a row", on(`<feTurbulence/>${blurs(17)}`)],
      [
        "17 shadows in a row",
        on(`<feTurbulence/>${'<feDropShadow stdDeviation="3"/>'.repeat(17)}`),
      ],
      [
        "one blur read 17 times",
        on(
          `<feGaussianBlur stdDeviation="3" result="b"/><feMerge>${'<feMergeNode in="b"/>'.repeat(17)}</feMerge>`,
        ),
      ],
      [
        "17 blurs in CSS's own words",
        box(1024, `<rect width="1024" height="1024" style="filter: ${"blur(1px) ".repeat(17)}"/>`),
      ],
      [
        "17 blurs in a style sheet",
        box(
          1024,
          `<style>.b { filter: ${"blur(1px) ".repeat(17)} }</style><rect class="b" width="1024" height="1024"/>`,
        ),
      ],
    ])
      expect(prepareSvg(svg), what).toBe(SVG_EFFECTS_TOO_LONG);
    for (const [what, svg] of [
      ["16 blurs in a row", on(`<feTurbulence/>${blurs(16)}`)],
      [
        "16 blurs in CSS's own words",
        box(1024, `<rect width="1024" height="1024" style="filter: ${"blur(1px) ".repeat(16)}"/>`),
      ],
      // A filter nothing is drawn through is never drawn.
      [
        "17 blurs in a filter no shape uses",
        box(
          1024,
          `<filter id="f"><feTurbulence/>${blurs(17)}</filter><rect width="9" height="9"/>`,
        ),
      ],
    ]) {
      const p = prepareSvg(svg);
      expect("why" in p ? p.why : "", what).toBe("");
    }
  });

  it("refuses see-through, masked or filtered layers stacked thousands deep, through groups or masks", () => {
    const rect = `<rect width="512" height="512"/>`;
    expect(prepareSvg(box(512, nest(3000, `<g opacity=".999">`, "</g>", rect)))).toBe(SVG_TOO_DEEP);
    expect(
      prepareSvg(box(512, nest(100, `<g style="mix-blend-mode: multiply">`, "</g>", rect))),
    ).toBe(SVG_TOO_DEEP);
    // A filter or a clip in CSS's own words sets a layer aside as well, though it names nothing in the file.
    expect(prepareSvg(box(512, nest(100, `<g style="filter: blur(0.1px)">`, "</g>", rect)))).toBe(
      SVG_TOO_DEEP,
    );
    expect(
      prepareSvg(
        box(512, `<style>g { clip-path: circle(50%) }</style>${nest(100, "<g>", "</g>", rect)}`),
      ),
    ).toBe(SVG_TOO_DEEP);
    let masks = `<mask id="k0">${rect}</mask>`;
    for (let i = 1; i < 200; i++)
      masks += `<mask id="k${i}"><rect width="512" height="512" mask="url(#k${i - 1})"/></mask>`;
    expect(
      prepareSvg(box(512, `<defs>${masks}</defs><rect width="9" height="9" mask="url(#k199)"/>`)),
    ).toBe(SVG_TOO_DEEP);
    // Groups alone set nothing aside, however deep, nor does a filter of none.
    expect("why" in prepareSvg(box(512, nest(1000, "<g>", "</g>", rect)))).toBe(false);
    expect(
      "why" in prepareSvg(box(512, nest(1000, `<g style="filter: none">`, "</g>", rect))),
    ).toBe(false);
  });

  // What design tools write: classes and gradients in a style sheet, a drop shadow on every card, arrowheads on lines,
  // a pattern, masks and clips a few deep, see-through groups inside one another.
  it("takes the drawings design tools write, effects, markers, patterns and masks included, as before", () => {
    const sheet =
      `<style>.cls-1{fill:url(#grad);}.cls-2{fill:#fff;opacity:.8}.card{filter:url(#shadow)}` +
      `g.arrows line{marker-end:url(#arrow)}</style>`;
    const defs =
      `<defs><linearGradient id="grad"><stop offset="0" stop-color="#09f"/><stop offset="1" stop-color="#f90"/>` +
      `</linearGradient><filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">` +
      `<feGaussianBlur in="SourceAlpha" stdDeviation="6"/><feOffset dx="2" dy="4" result="o"/>` +
      `<feComponentTransfer><feFuncA type="linear" slope=".4"/></feComponentTransfer>` +
      `<feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>` +
      `<marker id="arrow" markerWidth="10" markerHeight="10" refX="5" refY="5" orient="auto"><path d="M0 0L10 5L0 10z"/></marker>` +
      `<pattern id="dots" width="10" height="10" patternUnits="userSpaceOnUse"><circle cx="5" cy="5" r="2"/></pattern>` +
      `<clipPath id="clip"><rect width="900" height="600" rx="24"/></clipPath>` +
      `<mask id="fade"><rect width="900" height="600" fill="url(#grad)"/></mask></defs>`;
    const cards = Array.from(
      { length: 300 },
      (_, i) =>
        `<rect class="card cls-1" x="${(i % 20) * 45}" y="${Math.floor(i / 20) * 40}" width="40" height="30" rx="4"/>`,
    ).join("");
    const arrows = `<g class="arrows">${Array.from({ length: 200 }, (_, i) => `<line x1="${i}" y1="0" x2="${i}" y2="50" stroke="#000"/>`).join("")}</g>`;
    const map = `<path fill="url(#dots)" d="M0 0${Array.from({ length: 5000 }, (_, i) => ` L${i % 900} ${(i * 7) % 600}`).join("")}z"/>`;
    const layered = nest(
      8,
      `<g opacity=".9">`,
      "</g>",
      `<g clip-path="url(#clip)" mask="url(#fade)">${cards}</g>`,
    );
    const p = prepareSvg(
      `<svg ${NS} width="900" height="600">${sheet}${defs}${layered}${arrows}${map}</svg>`,
    );
    expect("why" in p ? p.why : "").toBe("");
    // It goes through effects WebKit keeps at the size it is first drawn at, so its trials are drawn as images of
    // their own.
    expect((p as PreparedSvg).kept).toBe(true);
    expect(
      prepared(`<svg ${NS} width="10" height="10"><rect width="5" height="5"/></svg>`).kept,
    ).toBeUndefined();
  });

  it("reads a design file wrapped in one plain clip once, and draws trials of its own only of what WebKit keeps", () => {
    const art = '<rect width="90" height="90"/>'.repeat(50);
    const clipped = (clip: string, use = 'clip-path="url(#c)"') =>
      prepared(
        `<svg ${NS} width="100" height="100"><clipPath id="c">${clip}</clipPath><g ${use}>${art}</g></svg>`,
      );
    // WebKit clips by a path at the size it draws: measured, a clip costs what the size drawn says.
    expect(clipped('<rect width="100" height="100" rx="8"/>').kept).toBeUndefined();
    expect(
      clipped('<path d="M0 0h100v100z"/>', 'style="clip-path: circle(40%)"').kept,
    ).toBeUndefined();
    // Two shapes, text or a clip of its own: drawn aside, as a mask is.
    expect(
      clipped('<rect width="50" height="50"/><rect x="50" width="50" height="50"/>').kept,
    ).toBe(true);
    expect(clipped("<text>Logo</text>").kept).toBe(true);
    expect(clipped('<rect width="9" height="9" clip-path="url(#c)"/>').kept).toBe(true);
    for (const [what, defs, on] of [
      [
        "a filter",
        `<filter id="x"><feGaussianBlur stdDeviation="2"/></filter>`,
        'filter="url(#x)"',
      ],
      [
        "a mask",
        `<mask id="x"><rect width="100" height="100" fill="#fff"/></mask>`,
        'mask="url(#x)"',
      ],
      [
        "a pattern",
        `<pattern id="x" width="4" height="4"><rect width="2" height="2"/></pattern>`,
        'fill="url(#x)"',
      ],
    ])
      expect(
        prepared(
          `<svg ${NS} width="100" height="100"><defs>${defs}</defs><g ${on}>${art}</g></svg>`,
        ).kept,
        what,
      ).toBe(true);
  });

  it("takes the effects design tools write: five shadows on a card, ten, a shadow under a thin line, a glow", () => {
    for (const [what, svg] of DESIGN_EFFECTS) {
      const p = prepareSvg(svg);
      expect("why" in p ? p.why : "", what).toBe("");
    }
  });
});
