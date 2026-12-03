// The files of the real-app lane's rows for the SVG leftovers (art-daddy/artdaddy#118: art-daddy/backlog#346, #347,
// #348, #350), written out here by hand: nothing is downloaded. Used by ./svg.mjs (scenarios corners, seen, slow,
// leftbehind, reimport, gc).
//
// - corners (#350): what a file is, told from what is in it at every door: a DOCTYPE holding processing instructions and
//   a comment with `]>` in them, an example DOCTYPE written in a comment, 70 KiB of notes before the drawing (under an
//   SVG's name and under a PNG's), notes that run past 64 KiB into something that is not an SVG, a file named just
//   `.svg`, an Illustrator file, an outside DTD, and DOCTYPE tricks.
// - seen (#346): pictures with clear parts, as a model is shown them, each made here pixel by pixel (PNG written by
//   hand; WebP and GIF by the shipped ffmpeg), with what must show where.
// - slow (#347): files that would keep the web view drawing, and a big map.
// - reimport (the review's finding): a red drawing that turns blue at the same path.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';

/** The billion laughs: ten entities, each ten of the one before. */
export const LAUGHS = (() => {
  const lines = ['<!ENTITY lol "lol">'];
  for (let i = 1; i <= 9; i++)
    lines.push(`<!ENTITY lol${i} "${`&lol${i === 1 ? "" : i - 1};`.repeat(10)}">`);
  return lines.join("\n  ");
})();

/** The words of each refusal, as the import door says them (src/media/svgPicture.ts), for a file named `name`. */
export const SAYS = {
  notOne: "it is named as an SVG picture, but what is in it is not one",
  opensLikeOne: "it starts like an SVG picture, but what is in it is not one",
  grows: "it repeats its own text so many times that it would grow too large to draw",
  readsOutside: "it asks to read other files as it is opened, which ArtDaddy does not allow",
  damaged:
    "it is damaged or is not really an SVG picture. Use a complete copy, or save it again from the app that made it",
};

// ---------------------------------------------------------------------------------------------------------------
// #350: what a file is.

/** 70 KiB of notes: comments, and now and then a processing instruction, as an editor that keeps its history writes. */
export function notes70k() {
  let notes = '<?xml version="1.0" encoding="UTF-8"?>\n';
  for (let i = 0; i < 700; i++)
    notes += `<!-- note ${String(i).padStart(4, "0")}: ${"x".repeat(80)} -->\n${i % 50 === 0 ? `<?editor step="${i}"?>\n` : ""}`;
  return notes;
}

/** A valid SVG whose DOCTYPE's own declarations hold processing instructions and a comment with `]` and `>` in them
 *  (art-daddy/backlog#350, 3), and an entity it uses. Green, 400 x 200. */
export const PI_DOCTYPE = `<?xml version="1.0"?>
<!DOCTYPE svg [
  <?editor value ] > still-inside-pi?>
  <?editor2 a]>b?>
  <!-- a note: ]> -->
  <!ENTITY brand "ArtDaddy">
]>
<svg ${NS} width="400" height="200" viewBox="0 0 400 200"><rect width="400" height="200" fill="#20c040"/><text x="20" y="120" font-family="Arial" font-size="60" fill="#ffffff">&brand;</text></svg>
`;

/** A plain drawing after a comment that holds an example DOCTYPE with an entity bomb, and its use: a reader that took
 *  the comment for the DOCTYPE would refuse a harmless file. Purple, 300 x 300. */
export const COMMENT_EXAMPLE = `<?xml version="1.0"?>
<!-- An example of what not to do:
<!DOCTYPE svg [
  ${LAUGHS}
]>
<text>&lol9;</text>
-->
<svg ${NS} width="300" height="300" viewBox="0 0 300 300"><circle cx="150" cy="150" r="140" fill="#8000c0"/></svg>
`;

/** An entity bomb behind a harmless DOCTYPE written in a comment: a reader that took the comment for the DOCTYPE would
 *  let the bomb through. */
export const COMMENT_THEN_BOMB = `<?xml version="1.0"?>
<!-- <!DOCTYPE svg [ <!ENTITY ok "ok"> ]> -->
<!DOCTYPE svg [
  ${LAUGHS}
]>
<svg ${NS} width="200" height="100"><text x="0" y="50">&lol9;</text></svg>
`;

/** An entity that reads `url`, behind a harmless DOCTYPE written in a comment. */
export const commentThenOutside = (url) => `<?xml version="1.0"?>
<!-- <!DOCTYPE svg [ <!ENTITY ok "ok"> ]> -->
<!DOCTYPE svg [ <!ENTITY s SYSTEM "${url}"> ]>
<svg ${NS} width="200" height="100"><text x="0" y="50">&s;</text></svg>
`;

/** An entity bomb after a processing instruction that holds `]>`: a reader that ended the DOCTYPE there would miss it. */
export const PI_THEN_BOMB = `<?xml version="1.0"?>
<!DOCTYPE svg [
  <?pi ]> ?>
  ${LAUGHS}
]>
<svg ${NS} width="200" height="100"><text x="0" y="50">&lol9;</text></svg>
`;

/** Two DOCTYPEs: no XML's. */
export const TWO_DOCTYPES = `<?xml version="1.0"?>
<!DOCTYPE svg>
<!DOCTYPE svg [ <!ENTITY a "a"> ]>
<svg ${NS} width="200" height="100"><rect width="200" height="100" fill="red"/></svg>
`;

export const ILLUSTRATOR = `<?xml version="1.0" encoding="utf-8"?>
<!-- Generator: Adobe Illustrator 24.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [
	<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">
	<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">
	<!ENTITY ns_graphs "http://ns.adobe.com/Graphs/1.0/">
	<!ENTITY ns_vars "http://ns.adobe.com/Variables/1.0/">
	<!ENTITY ns_imrep "http://ns.adobe.com/ImageReplacement/1.0/">
	<!ENTITY ns_sfw "http://ns.adobe.com/SaveForWeb/1.0/">
	<!ENTITY ns_custom "http://ns.adobe.com/GenericCustomNamespace/1.0/">
	<!ENTITY ns_adobe_xpath "http://ns.adobe.com/XPath/1.0/">
]>
<svg version="1.1" id="Layer_1" xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" xmlns:graph="&ns_graphs;"
	 xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="0px" y="0px" width="600px" height="400px"
	 viewBox="0 0 600 400" style="enable-background:new 0 0 600 400;" xml:space="preserve">
<style type="text/css">
	.st0{fill:#E01B24;}
	.st1{fill:#1C71D8;}
</style>
<switch>
	<foreignObject requiredExtensions="&ns_ai;" x="0" y="0" width="1" height="1">
		<i:aipgfRef  xlink:href="#adobe_illustrator_pgf">
		</i:aipgfRef>
	</foreignObject>
	<g i:extraneous="self">
		<circle class="st0" cx="150" cy="200" r="120"/>
		<rect x="320" y="80" class="st1" width="240" height="240"/>
	</g>
</switch>
<i:pgf  id="adobe_illustrator_pgf">
	<![CDATA[
	eJzLSM3JyVcozy/KSQEAGgQEXQ==
	]]>
</i:pgf>
</svg>
`;

/** The corner cases of #350 and the DOCTYPE tricks, in `dir`. `port` is the lane's listener (an outside DTD names it:
 *  it must never be asked), `secret` a picture an entity names. Each says what must come of it. */
export function writeCorners(dir, { port, secret }) {
  mkdirSync(dir, { recursive: true });
  const out = {};
  const put = (rel, text, spec) => {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    out[spec.key] = { file, ...spec };
  };
  const fileUrl = `file:///${secret.replace(/\\/g, "/")}`;

  put("pi-doctype.svg", PI_DOCTYPE, {
    key: "piDoctype",
    what: "a DOCTYPE holding processing instructions and a comment with ]> in them",
    colours: ["green"],
  });
  put("comment-example.svg", COMMENT_EXAMPLE, {
    key: "commentExample",
    what: "a comment holding an example DOCTYPE with an entity bomb and its use, before a plain drawing",
    colours: ["purple"],
  });
  put("comment-then-bomb.svg", COMMENT_THEN_BOMB, {
    key: "commentThenBomb",
    what: "an entity bomb behind a harmless DOCTYPE written in a comment",
    refused: SAYS.grows,
  });
  put("comment-then-xxe.svg", commentThenOutside(fileUrl), {
    key: "commentThenXxe",
    what: "an entity that reads a file on this PC, behind a harmless DOCTYPE written in a comment",
    refused: SAYS.readsOutside,
  });
  put("pi-then-bomb.svg", PI_THEN_BOMB, {
    key: "piThenBomb",
    what: "an entity bomb after a processing instruction that holds ]>",
    refused: SAYS.grows,
  });
  put(
    "outside-dtd.svg",
    `<?xml version="1.0" standalone="no"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://127.0.0.1:${port}/svg11.dtd">
<svg ${NS} width="400" height="200" viewBox="0 0 400 200"><rect width="400" height="200" fill="#1c71d8"/></svg>
`,
    {
      key: "outsideDtd",
      what: "a DOCTYPE naming an outside DTD on a web server (as SVG 1.1 files name the W3C's)",
      colours: ["blue"],
    },
  );
  put("illustrator.svg", ILLUSTRATOR, {
    key: "illustrator",
    what: "an Illustrator file: a DOCTYPE with its own entities, a switch and private data",
    colours: ["red", "blue"],
  });
  const blue = `<svg ${NS} width="256" height="256"><rect width="256" height="256" fill="#1c71d8"/></svg>\n`;
  put("notes70k.svg", notes70k() + blue, {
    key: "notesSvg",
    what: "an SVG whose 70 KiB of notes run past the first 64 KiB read",
    colours: ["blue"],
  });
  put("as-png/notes70k-svg.png", notes70k() + blue.replace("#1c71d8", "#1c71d9"), {
    key: "notesSvgAsPng",
    what: "the same, named as a PNG (linked by path)",
    colours: ["blue"],
    copied: true,
  });
  const html = `<html><body><p>Not a picture.</p></body></html>\n`;
  put("not/notes70k-html.svg", notes70k() + html, {
    key: "notesHtmlSvg",
    what: "70 KiB of notes, then a web page, named .svg",
    refused: SAYS.notOne,
  });
  put("not/notes70k-html.png", notes70k() + html.replace("Not", "No"), {
    key: "notesHtmlPng",
    what: "70 KiB of notes, then a web page, named .png",
    refused: SAYS.opensLikeOne,
  });
  put(
    "dot/.svg",
    `<svg ${NS} width="400" height="200" viewBox="0 0 400 200"><rect width="400" height="200" fill="#ff8000"/></svg>\n`,
    { key: "dotSvg", what: "an SVG named just .svg", colours: ["orange"], copied: true },
  );
  return out;
}

/** 17 MB of notes that start like an SVG, under a PNG's name: refused before it is read whole (written apart: it is big,
 *  and removed after use). */
export function writeBigNotes(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  const unit = `<!-- ${"z".repeat(1000)} -->\n`;
  const head = '<?xml version="1.0"?>\n';
  const n = Math.ceil((17 * 1024 * 1024) / unit.length);
  writeFileSync(file, head + unit.repeat(n) + `<svg ${NS} width="10" height="10"/>\n`);
  return file;
}

// ---------------------------------------------------------------------------------------------------------------
// #346: pictures with clear parts, as a model is shown them.

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A PNG of `w` x `h`: colour type 6 (RGBA, `px(x, y)` -> [r, g, b, a]), 2 (RGB, alpha ignored) or 3 (a palette,
 *  `px` -> an index, with `palette` [[r, g, b, a], ...] whose alphas go in a tRNS chunk). */
export function png(w, h, px, { type = 6, palette = null } = {}) {
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 1;
  const raw = Buffer.alloc((w * bpp + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0;
    for (let x = 0; x < w; x++) {
      const v = px(x, y);
      if (type === 3) raw[o++] = v;
      else for (let i = 0; i < bpp; i++) raw[o++] = v[i];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = type;
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
  ];
  if (type === 3) {
    parts.push(chunk("PLTE", Buffer.from(palette.flatMap(([r, g, b]) => [r, g, b]))));
    parts.push(chunk("tRNS", Buffer.from(palette.map(([, , , a]) => a))));
  }
  parts.push(chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const SIDE = 512;
/** Inside the logo: a disc of radius 150 about the middle. */
const inDisc = (x, y) => (x - 255.5) ** 2 + (y - 255.5) ** 2 <= 150 ** 2;

/** The pictures with clear parts (and two without), each with the background a model must be shown it on (`on`), the
 *  colour of its logo as shown (`logo`, 0-255 grey), and, for the opaque ones, `opaque: true`: sent exactly as before. */
export function writeSeen(dir, { ffmpeg }) {
  mkdirSync(dir, { recursive: true });
  const out = {};
  const put = (name, bytes, spec) => {
    const file = path.join(dir, name);
    writeFileSync(file, bytes);
    out[name] = { file, ...spec };
  };
  put(
    "seen-dark.png",
    png(SIDE, SIDE, (x, y) => (inDisc(x, y) ? [0, 0, 0, 255] : [0, 0, 0, 0])),
    { what: "a black logo on nothing", on: "white", logo: 0 },
  );
  put(
    "seen-light.png",
    png(SIDE, SIDE, (x, y) => (inDisc(x, y) ? [255, 255, 255, 255] : [255, 255, 255, 0])),
    { what: "a white logo on nothing", on: "black", logo: 255 },
  );
  put(
    "seen-stored-red.png",
    png(SIDE, SIDE, (x, y) => (inDisc(x, y) ? [0, 0, 0, 255] : [255, 0, 0, 0])),
    {
      what: "a black logo on nothing, the clear part storing red",
      on: "white",
      logo: 0,
      noRed: true,
    },
  );
  put(
    "seen-half.png",
    png(SIDE, SIDE, (x, y) => (inDisc(x, y) ? [0, 0, 0, 128] : [0, 0, 0, 0])),
    { what: "a half-clear black logo on nothing", on: "white", logo: 127, tol: 30 },
  );
  put(
    "seen-palette.png",
    png(SIDE, SIDE, (x, y) => (inDisc(x, y) ? 1 : 0), {
      type: 3,
      palette: [
        [0, 0, 0, 0],
        [0, 0, 0, 255],
      ],
    }),
    { what: "a palette PNG whose clear colour is in a tRNS chunk", on: "white", logo: 0 },
  );
  put(
    "seen-opaque.png",
    png(SIDE, SIDE, (x, y) => (inDisc(x, y) ? [0, 0, 0] : [255, 255, 255]), { type: 2 }),
    { what: "an opaque PNG (no alpha at all)", opaque: true, logo: 0 },
  );
  put(
    "seen-opaque-rgba.png",
    png(SIDE, SIDE, (x, y) => (inDisc(x, y) ? [0, 0, 0, 255] : [255, 255, 255, 255])),
    { what: "an RGBA PNG none of which is clear", opaque: true, logo: 0 },
  );
  const dark = out["seen-dark.png"].file;
  const webp = path.join(dir, "seen-dark.webp");
  execFileSync(ffmpeg, [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    dark,
    "-c:v",
    "libwebp",
    "-lossless",
    "1",
    webp,
  ]);
  out["seen-dark.webp"] = { file: webp, what: "a WebP with alpha", on: "white", logo: 0 };
  const gif = path.join(dir, "seen-dark.gif");
  execFileSync(ffmpeg, [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    dark,
    "-filter_complex",
    "[0:v]split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=alpha_threshold=128",
    "-frames:v",
    "1",
    gif,
  ]);
  out["seen-dark.gif"] = { file: gif, what: "a GIF with a clear colour", on: "white", logo: 0 };
  const svg = (name, fill, spec) => {
    const file = path.join(dir, name);
    writeFileSync(
      file,
      `<svg ${NS} width="${SIDE}" height="${SIDE}" viewBox="0 0 ${SIDE} ${SIDE}"><circle cx="256" cy="256" r="150" fill="${fill}"/></svg>\n`,
    );
    out[name] = { file, ...spec };
  };
  svg("seen-dark.svg", "#000000", {
    what: "an SVG: a black logo on nothing",
    on: "white",
    logo: 0,
  });
  svg("seen-light.svg", "#ffffff", {
    what: "an SVG: a white logo on nothing",
    on: "black",
    logo: 255,
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// #347: files that would keep the web view drawing, and a big map.

const box = (n, body, defs = "") =>
  `<svg ${NS} ${XLINK} width="${n}" height="${n}" viewBox="0 0 ${n} ${n}">${defs}${body}</svg>`;
/** A small number generator, so every file is the same on every run. */
export function numbers(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Files made to keep the web view drawing, of kinds the builder's own set (e2e/ui/media-library/svgDraw.spec.ts) has
 *  not: name -> [what, text]. */
export const CRAFTED = {
  "css-blur-5000.svg": [
    "a blur written in CSS on each of five thousand large shapes",
    () => {
      const r = numbers(1);
      let body = "<style>rect { filter: blur(24px); }</style>";
      for (let i = 0; i < 5000; i++)
        body += `<rect x="${Math.floor(r() * 3500)}" y="${Math.floor(r() * 3500)}" width="600" height="600" fill="#08f"/>`;
      return box(4096, body);
    },
  ],
  "blurs-40x15.svg": [
    "forty filters of fifteen blurs each (under the cap of sixteen a filter), each over the whole picture",
    () => {
      let defs = "<defs>";
      let body = "";
      for (let f = 0; f < 40; f++) {
        defs += `<filter id="f${f}" x="0" y="0" width="100%" height="100%">${'<feGaussianBlur stdDeviation="4"/>'.repeat(15)}</filter>`;
        body += `<rect width="4096" height="4096" fill="#${(f * 6).toString(16).padStart(2, "0")}80c0" opacity="0.98" filter="url(#f${f})"/>`;
      }
      return box(4096, body, `${defs}</defs>`);
    },
  ],
  "patterns-6-deep.svg": [
    "patterns six deep, the deepest a tile of four pixels",
    () => {
      let defs = `<defs><pattern id="p0" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.5" fill="#f40"/></pattern>`;
      for (let i = 1; i < 6; i++) {
        const s = 4 * 3 ** i;
        defs += `<pattern id="p${i}" width="${s}" height="${s}" patternUnits="userSpaceOnUse"><rect width="${s}" height="${s}" fill="url(#p${i - 1})"/><circle cx="${s / 2}" cy="${s / 2}" r="${s / 3}" fill="url(#p${i - 1})" opacity=".6"/></pattern>`;
      }
      return box(4096, `<rect width="4096" height="4096" fill="url(#p5)"/>`, `${defs}</defs>`);
    },
  ],
  "use-cycle.svg": [
    "a cycle of references (a shape that shows a shape that shows the first)",
    () =>
      box(
        1024,
        `<rect width="1024" height="1024" fill="#0a0"/><use href="#a"/>`,
        `<defs><g id="a"><rect width="100" height="100" fill="red"/><use href="#b" x="50"/></g><g id="b"><use href="#a" y="50"/><use href="#a" y="60"/></g></defs>`,
      ),
  ],
  "dashes-millions.svg": [
    "a dash pattern of millions of dashes (a cost that does not shrink with the size)",
    () => {
      let d = "M0 0";
      for (let i = 0; i < 200; i++) d += ` L${i % 2 ? 4096 : 0} ${(i * 4096) / 200}`;
      return box(
        4096,
        `<path d="${d}" fill="none" stroke="#000" stroke-width="3" stroke-dasharray="0.02 0.02"/>`,
      );
    },
  ],
  "text-megabyte.svg": [
    "a megabyte of text in one element",
    () =>
      box(
        4096,
        `<text x="0" y="40" font-family="Arial" font-size="40" fill="#222">${"ArtDaddy draws text. ".repeat(50_000)}</text>`,
      ),
  ],
  "lighting-whole.svg": [
    "lighting worked out over the whole picture",
    () =>
      box(
        4096,
        `<rect width="4096" height="4096" filter="url(#l)"/>`,
        `<defs><filter id="l" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency=".02" numOctaves="8" result="t"/><feDiffuseLighting in="t" surfaceScale="40" lighting-color="#fff" result="d"><feDistantLight azimuth="45" elevation="30"/></feDiffuseLighting><feSpecularLighting in="t" surfaceScale="20" specularExponent="30" result="s"><fePointLight x="2000" y="2000" z="300"/></feSpecularLighting><feComposite in="d" in2="s" operator="arithmetic" k1="0" k2="1" k3="1" k4="0"/></filter></defs>`,
      ),
  ],
  "masks-30-blurred.svg": [
    "masks thirty deep, each drawing a blurred shape over the whole picture",
    () => {
      let defs = `<defs><filter id="b" x="0" y="0" width="100%" height="100%"><feGaussianBlur stdDeviation="30"/></filter><mask id="k0"><rect width="4096" height="4096" fill="white" filter="url(#b)"/></mask>`;
      for (let i = 1; i < 30; i++)
        defs += `<mask id="k${i}"><rect width="4096" height="4096" fill="white" filter="url(#b)" mask="url(#k${i - 1})"/></mask>`;
      return box(
        4096,
        `<rect width="4096" height="4096" fill="#c06" mask="url(#k29)"/>`,
        `${defs}</defs>`,
      );
    },
  ],
};

/** A big map: 20,000 shapes of six to twelve corners, each filled from one of forty gradients, a shadow under its
 *  title. About 3 MB, as a detailed map or illustration exported from a design tool is; drawn at its own size. */
export function bigMap() {
  const r = numbers(7);
  let defs = "<defs>";
  for (let g = 0; g < 40; g++)
    defs += `<linearGradient id="g${g}" x1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${g * 9} 70% 45%)"/><stop offset="1" stop-color="hsl(${g * 9 + 30} 70% 65%)"/></linearGradient>`;
  defs += `<filter id="sh" x="-5%" y="-20%" width="110%" height="140%"><feDropShadow dx="4" dy="6" stdDeviation="6" flood-opacity=".5"/></filter></defs>`;
  let body = "";
  for (let i = 0; i < 20_000; i++) {
    const cx = r() * 4000;
    const cy = r() * 2500;
    const n = 6 + Math.floor(r() * 7);
    const pts = [];
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      const rad = 8 + r() * 40;
      pts.push(`${(cx + Math.cos(a) * rad).toFixed(1)},${(cy + Math.sin(a) * rad).toFixed(1)}`);
    }
    body += `<polygon points="${pts.join(" ")}" fill="url(#g${i % 40})" stroke="#222" stroke-width=".5"/>`;
  }
  body += `<g filter="url(#sh)"><rect x="1400" y="60" width="1200" height="180" rx="30" fill="#fff"/><text x="2000" y="185" text-anchor="middle" font-family="Arial" font-size="110" fill="#123">Big map</text></g>`;
  return `<svg ${NS} width="4000" height="2500" viewBox="0 0 4000 2500">${defs}${body}</svg>`;
}

/** Write the slow files and the big map into `dir`: name -> { file, what }. */
export function writeSlow(dir) {
  mkdirSync(dir, { recursive: true });
  const out = {};
  for (const [name, [what, make]] of Object.entries(CRAFTED)) {
    const file = path.join(dir, name);
    writeFileSync(file, make());
    out[name] = { file, what };
  }
  const map = path.join(dir, "big-map-20k.svg");
  writeFileSync(map, bigMap());
  out["big-map-20k.svg"] = {
    file: map,
    what: "a big map of 20,000 shapes (about 3 MB)",
    legit: true,
    size: [4000, 2500],
  };
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The review's finding: a linked drawing that turns from red to blue where it lies.

/** The drawing at a re-import's path, in `colour` (red or blue), marked with `tag` so each file has its own bytes. */
export function swapSvg(colour, tag) {
  const fill = colour === "red" ? "#e01b24" : "#1c71d8";
  return `<svg ${NS} width="400" height="200" viewBox="0 0 400 200"><rect width="400" height="200" fill="${fill}"/><!-- ${colour} ${tag} --></svg>\n`;
}
