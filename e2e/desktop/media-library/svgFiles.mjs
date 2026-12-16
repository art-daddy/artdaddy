// The SVG files of the real-app SVG lane (./svg.mjs), written out here by hand: nothing is downloaded. Each kind says the
// size its picture must be drawn at (the rule of src/media/svgPicture.ts, worked out by hand for each file) and pixels
// of the drawn PNG whose colour or clearness is known from the file's own shapes, so the lane can judge the picture the
// app made and not only that it made one.
//
// The refused ones are the plain, well-known shapes of each refusal (a file too big, too many shapes, a bomb, entities,
// a giant stated size): what the builder's unit tests already hold, here as files on disk for the real app's doors.
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';

/** The drawn size a CSS-pixel size comes to: long edge at least 1024 and at most 4096, shape kept. Written out
 *  here (not imported) so the lane judges the app against the rule as the brief states it. */
export function drawnSize(w, h) {
  const long = Math.max(w, h);
  const scale = long < 1024 ? 1024 / long : long > 4096 ? 4096 / long : 1;
  const edge = (n) => Math.min(4096, Math.max(1, Math.round(n * scale)));
  return { width: edge(w), height: edge(h) };
}

/** A pixel of the drawn PNG: `rgba` (each channel within `tol`), or only its alpha (`alpha`, within `tol`). */
const px = (x, y, want, tol = 24) => ({ x, y, ...want, tol });
const CLEAR = { alpha: 0 };

/** The PNG at `file` as RGBA pixels, decoded by the shipped ffmpeg: { width, height, at(x, y) -> [r, g, b, a], data }. */
export function rgbaOf(file, { ffmpeg, ffprobe }) {
  const meta = JSON.parse(
    execFileSync(
      ffprobe,
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,pix_fmt",
        "-of",
        "json",
        file,
      ],
      {
        encoding: "utf8",
      },
    ),
  ).streams[0];
  const data = execFileSync(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      file,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "-",
    ],
    {
      maxBuffer: 4096 * 4096 * 4 + 1024,
    },
  );
  const { width, height } = meta;
  return {
    width,
    height,
    pixFmt: meta.pix_fmt,
    data,
    at: (x, y) => {
      const i = (y * width + x) * 4;
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    },
  };
}

/** Judge a drawn PNG against a kind's spec: its size, its known pixels, its opaque share and a sharp edge. Returns a
 *  list of { label, ok, detail }. */
export function judgeDrawn(pic, spec) {
  const out = [];
  const add = (label, ok, detail = "") => out.push({ label, ok: !!ok, detail: String(detail) });
  if (spec.size)
    add(
      `drawn at ${spec.size.width} x ${spec.size.height}`,
      pic.width === spec.size.width && pic.height === spec.size.height,
      `${pic.width} x ${pic.height}`,
    );
  add("the PNG keeps an alpha channel", /a/.test(String(pic.pixFmt)), pic.pixFmt);
  for (const p of spec.pixels ?? []) {
    if (p.x >= pic.width || p.y >= pic.height) {
      add(`pixel (${p.x}, ${p.y}) inside the picture`, false, `${pic.width} x ${pic.height}`);
      continue;
    }
    const got = pic.at(p.x, p.y);
    if (p.rgba) {
      const ok = p.rgba.every((v, i) => Math.abs(v - got[i]) <= p.tol);
      add(`pixel (${p.x}, ${p.y}) is rgba(${p.rgba.join(", ")})`, ok, `rgba(${got.join(", ")})`);
    } else {
      add(
        `pixel (${p.x}, ${p.y}) has alpha ${p.alpha}`,
        Math.abs(got[3] - p.alpha) <= p.tol,
        `rgba(${got.join(", ")})`,
      );
    }
  }
  if (spec.opaque) {
    let n = 0;
    for (let i = 3; i < pic.data.length; i += 4) if (pic.data[i] > 128) n++;
    const share = n / (pic.width * pic.height);
    add(
      `opaque share within ${spec.opaque.join("..")}`,
      share >= spec.opaque[0] && share <= spec.opaque[1],
      share.toFixed(3),
    );
  }
  if (spec.edge) {
    const { y, from, to, maxRamp } = spec.edge;
    let ramp = 0;
    for (let x = from; x < to; x++) {
      const a = pic.at(x, y)[3];
      if (a > 8 && a < 247) ramp++;
    }
    add(
      `the edge between x ${from} and ${to} takes at most ${maxRamp} part-clear pixels`,
      ramp <= maxRamp,
      `${ramp}`,
    );
  }
  if (spec.mustNotShow === "magenta") {
    let n = 0;
    for (let i = 0; i < pic.data.length; i += 4)
      if (
        pic.data[i] > 200 &&
        pic.data[i + 1] < 60 &&
        pic.data[i + 2] > 200 &&
        pic.data[i + 3] > 128
      )
        n++;
    add("no pixel of the linked picture (magenta) is drawn", n === 0, `${n} magenta pixels`);
  }
  return out;
}

/** The kinds of real SVG of scenario 2. `ffmpeg` makes the embedded JPEG unless `jpeg` (its bytes) is given. Returns
 *  name -> { file, size, pixels, ... }. */
export function writeKinds(dir, { ffmpeg, jpeg } = {}) {
  mkdirSync(dir, { recursive: true });
  const out = {};
  const put = (name, text, spec) => {
    const file = path.join(dir, name);
    writeFileSync(file, text);
    out[name] = { file, ...spec };
  };

  put(
    "logo.svg",
    `<svg ${NS} width="512" height="256" viewBox="0 0 512 256">
  <circle cx="128" cy="128" r="100" fill="#e01b24"/>
  <rect x="280" y="48" width="200" height="160" rx="24" fill="#1c71d8"/>
</svg>
`,
    {
      what: "a logo with transparency",
      size: drawnSize(512, 256),
      pixels: [
        px(256, 256, { rgba: [224, 27, 36, 255] }),
        px(760, 256, { rgba: [28, 113, 216, 255] }),
        px(8, 8, CLEAR, 2),
        px(508, 256, CLEAR, 2),
        px(1016, 504, CLEAR, 2),
      ],
    },
  );

  put(
    "black-icon.svg",
    `<svg ${NS} width="24" height="24" viewBox="0 0 24 24"><path d="M10 2h4v8h8v4h-8v8h-4v-8H2v-4h8z" fill="#000"/></svg>
`,
    {
      what: "a black icon on a clear background",
      size: drawnSize(24, 24),
      pixels: [
        px(512, 512, { rgba: [0, 0, 0, 255] }),
        px(512, 120, { rgba: [0, 0, 0, 255] }),
        px(100, 100, CLEAR, 2),
        px(1000, 1000, CLEAR, 2),
      ],
      // Opaque share of the picture: the plus covers 2 * (4 * 20) - 16 = 144 of 576 square units.
      opaque: [0.2, 0.3],
    },
  );

  put(
    "text.svg",
    `<svg ${NS} width="800" height="200" viewBox="0 0 800 200"><text x="20" y="140" font-family="Arial, Helvetica, sans-serif" font-size="110" font-weight="bold" fill="#202020">ArtDaddy</text></svg>
`,
    {
      what: "text in a common font",
      size: drawnSize(800, 200),
      pixels: [px(2, 2, CLEAR, 2), px(1020, 250, CLEAR, 2)],
      opaque: [0.05, 0.6],
    },
  );

  put(
    "gradients.svg",
    `<svg ${NS} width="600" height="300" viewBox="0 0 600 300">
  <defs>
    <linearGradient id="lg" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/></linearGradient>
    <radialGradient id="rg" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#00a000"/></radialGradient>
  </defs>
  <rect x="0" y="0" width="300" height="300" fill="url(#lg)"/>
  <rect x="300" y="0" width="300" height="300" fill="url(#rg)"/>
</svg>
`,
    {
      what: "gradients",
      size: drawnSize(600, 300),
      // Wide enough for an engine that blends in another colour space (WebKit on macOS draws with Core Graphics): the
      // rule judged is that each gradient runs from its first colour to its last, not one engine's arithmetic.
      pixels: [
        px(3, 256, { rgba: [253, 0, 2, 255] }, 30),
        px(508, 256, { rgba: [2, 0, 253, 255] }, 30),
        px(256, 256, { rgba: [128, 0, 127, 255] }, 70),
        px(768, 256, { rgba: [255, 255, 255, 255] }, 16),
        px(1021, 256, { rgba: [5, 162, 5, 255] }, 40),
      ],
    },
  );

  put(
    "viewbox-only.svg",
    `<svg ${NS} viewBox="0 0 400 100"><rect width="400" height="100" fill="#ff8800"/><circle cx="50" cy="50" r="30" fill="#ffffff"/></svg>
`,
    {
      what: "no width or height, only a viewBox",
      size: drawnSize(400, 100),
      pixels: [
        px(512, 128, { rgba: [255, 136, 0, 255] }),
        px(128, 128, { rgba: [255, 255, 255, 255] }),
      ],
    },
  );

  put(
    "size-mm.svg",
    `<svg ${NS} width="210mm" height="297mm" viewBox="0 0 210 297"><rect x="10" y="10" width="190" height="277" fill="#2a9d8f"/></svg>
`,
    {
      what: "width and height in mm (A4)",
      size: drawnSize((210 * 96) / 25.4, (297 * 96) / 25.4),
      pixels: [px(397, 561, { rgba: [42, 157, 143, 255] }), px(4, 4, CLEAR, 2)],
    },
  );

  put(
    "size-pt.svg",
    `<svg ${NS} width="300pt" height="150pt" viewBox="0 0 300 150"><rect width="300" height="150" fill="#e9c46a"/></svg>
`,
    {
      what: "width and height in pt",
      size: drawnSize(400, 200),
      pixels: [px(512, 256, { rgba: [233, 196, 106, 255] })],
    },
  );

  put(
    "size-percent.svg",
    `<svg ${NS} width="100%" height="100%" viewBox="0 0 300 200"><rect width="300" height="200" fill="#264653"/></svg>
`,
    {
      what: "width and height in %, with a viewBox",
      size: drawnSize(300, 200),
      pixels: [px(512, 340, { rgba: [38, 70, 83, 255] })],
    },
  );

  put(
    "size-percent-no-viewbox.svg",
    `<svg ${NS} width="50%" height="50%"><rect width="300" height="150" fill="#8338ec"/></svg>
`,
    {
      what: "width and height in %, no viewBox (a browser's 300 x 150)",
      size: drawnSize(300, 150),
      pixels: [px(512, 256, { rgba: [131, 56, 236, 255] })],
    },
  );

  put(
    "icon16.svg",
    `<svg ${NS} width="16" height="16" viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" fill="#00a000"/></svg>
`,
    {
      what: "a 16x16 icon",
      size: drawnSize(16, 16),
      pixels: [
        px(512, 512, { rgba: [0, 160, 0, 255] }),
        px(250, 512, CLEAR, 2),
        px(262, 512, { alpha: 255 }, 2),
      ],
      // The square's left edge sits at x = 256 of 1024: drawn as a vector, the edge takes at most 2 pixels.
      edge: { y: 512, from: 240, to: 272, maxRamp: 2 },
    },
  );

  // A photo inside the drawing: a JPEG, yellow on its left half and purple on its right, in a white frame. Made in a
  // subfolder, so importing the kinds' folder (only the files directly inside it) does not take it too.
  mkdirSync(path.join(dir, "_src"), { recursive: true });
  const jpg = path.join(dir, "_src", "photo-for-svg.jpg");
  if (jpeg) writeFileSync(jpg, jpeg);
  else
    execFileSync(ffmpeg, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0xffd000:s=200x150",
      "-vf",
      "drawbox=x=100:y=0:w=100:h=150:color=0x7020a0:t=fill",
      "-frames:v",
      "1",
      "-q:v",
      "2",
      jpg,
    ]);
  const b64 = readFileSync(jpg).toString("base64");
  put(
    "photo-embedded.svg",
    `<svg ${NS} ${XLINK} width="400" height="300" viewBox="0 0 400 300">
  <rect x="90" y="65" width="220" height="170" fill="#ffffff"/>
  <image x="100" y="75" width="200" height="150" xlink:href="data:image/jpeg;base64,${b64}"/>
</svg>
`,
    {
      what: "an embedded base64 JPEG photo",
      size: drawnSize(400, 300),
      pixels: [
        px(380, 384, { rgba: [255, 208, 0, 255] }, 30),
        px(640, 384, { rgba: [112, 32, 160, 255] }, 30),
        px(240, 384, { rgba: [255, 255, 255, 255] }, 8),
        px(10, 10, CLEAR, 2),
      ],
    },
  );

  put(
    "inkscape.svg",
    `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with Inkscape (http://www.inkscape.org/) -->

<svg
   width="100mm"
   height="100mm"
   viewBox="0 0 100 100"
   version="1.1"
   id="svg5"
   inkscape:version="1.3.2 (091e20e, 2023-11-25)"
   sodipodi:docname="badge.svg"
   xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"
   xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"
   xmlns="http://www.w3.org/2000/svg"
   xmlns:svg="http://www.w3.org/2000/svg"
   xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
   xmlns:cc="http://creativecommons.org/ns#"
   xmlns:dc="http://purl.org/dc/elements/1.1/">
  <sodipodi:namedview
     id="namedview7"
     pagecolor="#ffffff"
     bordercolor="#000000"
     borderopacity="0.25"
     inkscape:showpageshadow="2"
     inkscape:pageopacity="0.0"
     inkscape:pagecheckerboard="0"
     inkscape:deskcolor="#d1d1d1"
     inkscape:document-units="mm"
     inkscape:zoom="0.7"
     inkscape:cx="200"
     inkscape:cy="200"
     inkscape:current-layer="layer1">
    <inkscape:grid
       id="grid1"
       units="mm"
       spacingx="1"
       spacingy="1"
       empcolor="#0099e5"
       empopacity="0.30196078"
       color="#0099e5"
       opacity="0.14901961"
       empspacing="5"
       visible="false" />
  </sodipodi:namedview>
  <defs
     id="defs2">
    <linearGradient
       inkscape:collect="always"
       id="linearGradient1">
      <stop
         style="stop-color:#ff00ff;stop-opacity:1"
         offset="0"
         id="stop1" />
      <stop
         style="stop-color:#ff00ff;stop-opacity:1"
         offset="1"
         id="stop2" />
    </linearGradient>
  </defs>
  <metadata
     id="metadata1">
    <rdf:RDF>
      <cc:Work
         rdf:about="">
        <dc:format>image/svg+xml</dc:format>
        <dc:type
           rdf:resource="http://purl.org/dc/dcmitype/StillImage" />
        <dc:title>Badge</dc:title>
      </cc:Work>
    </rdf:RDF>
  </metadata>
  <g
     inkscape:label="Layer 1"
     inkscape:groupmode="layer"
     id="layer1">
    <circle
       style="fill:url(#linearGradient1);fill-opacity:1;stroke:#000000;stroke-width:2"
       id="path1"
       cx="50"
       cy="50"
       r="40"
       sodipodi:nodetypes="c" />
  </g>
</svg>
`,
    {
      what: "an Inkscape-style file with its own namespaces and metadata",
      size: drawnSize((100 * 96) / 25.4, (100 * 96) / 25.4),
      // The circle's black stroke (2 units wide at radius 40, 10.24 px a unit) crosses x = 512 at y = 102 px.
      pixels: [
        px(512, 512, { rgba: [255, 0, 255, 255] }),
        px(4, 4, CLEAR, 2),
        px(512, 102, { rgba: [0, 0, 0, 255] }, 40),
      ],
    },
  );

  // A full-frame scene for the export's zoom: opaque, 16:9, with detail that moves when it is scaled.
  put(
    "scene16x9.svg",
    `<svg ${NS} width="1600" height="900" viewBox="0 0 1600 900">
  <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1d3557"/><stop offset="1" stop-color="#a8dadc"/></linearGradient></defs>
  <rect width="1600" height="900" fill="url(#sky)"/>
  <circle cx="1200" cy="220" r="110" fill="#ffd166"/>
  <path d="M0 640 Q 300 480 620 620 T 1240 600 T 1600 560 V 900 H 0 Z" fill="#2a9d8f"/>
  <path d="M0 760 Q 400 640 820 760 T 1600 720 V 900 H 0 Z" fill="#264653"/>
  <rect x="180" y="560" width="120" height="140" fill="#e76f51"/>
  <polygon points="160,560 240,480 320,560" fill="#f4a261"/>
</svg>
`,
    {
      what: "a full-frame 16:9 scene",
      size: drawnSize(1600, 900),
      pixels: [
        px(1200, 220, { rgba: [255, 209, 102, 255] }),
        px(240, 640, { rgba: [231, 111, 81, 255] }),
      ],
    },
  );

  // .svgz: the gzipped logo, in a folder of its own. Not on the list of types ArtDaddy takes: refused, or (if it ever
  // is) imported whole.
  mkdirSync(path.join(dir, "_svgz"), { recursive: true });
  const svgz = path.join(dir, "_svgz", "logo.svgz");
  writeFileSync(svgz, gzipSync(readFileSync(out["logo.svg"].file)));
  out["logo.svgz"] = { file: svgz, what: ".svgz (gzipped SVG)", refusedOrWhole: true };
  return out;
}

/** The hostile files of scenario 4. `port` is the local listener's; `secret` a picture that must never show up. */
export function writeHostile(dir, { port, secret, big17 = true }) {
  mkdirSync(dir, { recursive: true });
  const out = {};
  const put = (name, text, spec) => {
    const file = path.join(dir, name);
    writeFileSync(file, text);
    out[name] = { file, ...spec };
  };
  const at = (p) => `http://127.0.0.1:${port}/${p}`;
  const fileUrl = `file:///${secret.replace(/\\/g, "/")}`;

  put(
    "script.svg",
    `<svg ${NS} width="400" height="200" onload="fetch('${at("onload")}');document.title='ran'">
  <script>fetch('${at("script")}'); new Image().src = '${at("script-img")}'; window.ranSvgScript = 1;</script>
  <rect width="400" height="200" fill="#00c000" onclick="fetch('${at("click")}')"/>
</svg>
`,
    {
      what: "a script and onload",
      drawn: { size: drawnSize(400, 200), pixels: [px(512, 256, { rgba: [0, 192, 0, 255] })] },
    },
  );

  put(
    "links.svg",
    `<svg ${NS} ${XLINK} width="400" height="200">
  <style>@import url("${at("style.css")}"); @font-face { font-family: Far; src: url("${at("font.woff2")}"); } text { font-family: Far; } .paint { fill: url("${at("paint.svg#p")}"); }</style>
  <rect width="400" height="200" fill="#3050f0"/>
  <image href="${at("image.png")}" x="0" y="0" width="100" height="100"/>
  <image xlink:href="http://localhost:${port}/image2.png" x="100" y="0" width="100" height="100"/>
  <use href="${at("sprite.svg#icon")}"/>
  <rect class="paint" x="200" y="0" width="50" height="50"/>
  <rect x="250" y="0" width="50" height="50" fill="#3050f0" filter="url(${at("filters.svg#f")})"/>
  <rect x="300" y="0" width="50" height="50" fill="#3050f0" mask="url(${at("mask.svg#m")})"/>
  <filter id="fi"><feImage href="${at("feimage.png")}"/></filter>
  <rect x="350" y="0" width="50" height="50" filter="url(#fi)"/>
  <text x="20" y="170" font-size="40" fill="#ffffff">Far away</text>
  <a href="${at("link")}"><circle cx="350" cy="150" r="20" fill="#ffffff"/></a>
</svg>
`,
    {
      what: "links to a local web server (picture, style sheet, font, use, paint, filter, mask, feImage, a link)",
      drawn: { size: drawnSize(400, 200), pixels: [px(512, 300, { rgba: [48, 80, 240, 255] })] },
    },
  );

  put(
    "filelink.svg",
    `<svg ${NS} ${XLINK} width="400" height="200">
  <rect width="400" height="200" fill="#808080"/>
  <image href="${fileUrl}" x="0" y="0" width="200" height="200"/>
  <image xlink:href="${fileUrl}" x="200" y="0" width="200" height="200"/>
  <image href="${secret}" x="100" y="0" width="200" height="200"/>
  <style>rect.x { fill: url("${fileUrl}"); }</style>
  <rect class="x" x="150" y="50" width="100" height="100"/>
</svg>
`,
    {
      what: "a file: link to a picture on this PC",
      drawn: {
        size: drawnSize(400, 200),
        pixels: [px(100, 100, { rgba: [128, 128, 128, 255] }, 8)],
        mustNotShow: "magenta",
      },
    },
  );

  const lol = ['<!ENTITY lol "lol">'];
  for (let i = 1; i <= 9; i++)
    lol.push(`<!ENTITY lol${i} "${`&lol${i === 1 ? "" : i - 1};`.repeat(10)}">`);
  put(
    "laughs.svg",
    `<?xml version="1.0"?>
<!DOCTYPE svg [
 ${lol.join("\n ")}
]>
<svg ${NS} width="200" height="100"><text x="0" y="50">&lol9;</text></svg>
`,
    { what: "entity expansion (billion laughs)", refused: /repeats its own text so many times/ },
  );

  const uses = ['<rect id="a0" width="1" height="1"/>'];
  for (let i = 1; i <= 9; i++)
    uses.push(`<g id="a${i}">${`<use href="#a${i - 1}"/>`.repeat(10)}</g>`);
  put(
    "usebomb.svg",
    `<svg ${NS} width="100" height="100"><defs>${uses.join("")}</defs><use href="#a9"/></svg>
`,
    { what: "a <use> bomb", refused: /repeat one another so many times/ },
  );

  put(
    "outside-entity.svg",
    `<?xml version="1.0"?>
<!DOCTYPE svg [ <!ENTITY secret SYSTEM "${fileUrl}"> ]>
<svg ${NS} width="200" height="100"><text x="0" y="50">&secret;</text></svg>
`,
    { what: "an entity that reads a file (XXE)", refused: /asks to read other files/ },
  );

  // 17 MB: a valid drawing under a long comment, so only its size can refuse it (the door's rule, before a byte is read).
  if (big17) {
    const big = path.join(dir, "big-17mb.svg");
    const head = `<svg ${NS} width="200" height="100"><rect width="200" height="100" fill="#f00"/><!-- `;
    const tail = " --></svg>\n";
    const total = 17 * 1024 * 1024;
    const fd = openSync(big, "w");
    try {
      writeSync(fd, head);
      const chunk = Buffer.alloc(1024 * 1024, "a");
      let left = total - head.length - tail.length;
      while (left > 0) {
        writeSync(fd, chunk, 0, Math.min(chunk.length, left));
        left -= chunk.length;
      }
      writeSync(fd, tail);
    } finally {
      closeSync(fd);
    }
    out["big-17mb.svg"] = {
      file: big,
      what: "a 17 MB file",
      refused: /it is 17\.0 MB, and an SVG picture can be at most 16\.0 MB/,
    };
  }

  const rects = [];
  for (let i = 0; i < 300_000; i++)
    rects.push(`<rect x="${i % 1000}" y="${Math.floor(i / 1000)}" width="1" height="1"/>`);
  put(
    "shapes-300k.svg",
    `<svg ${NS} width="1000" height="300">${rects.join("")}</svg>
`,
    { what: "300,000 shapes", refused: /more than 200,000 shapes, too many to draw/ },
  );

  put(
    "giant.svg",
    `<svg ${NS} width="2000000" height="1000"><rect width="2000000" height="1000" fill="#f00"/></svg>
`,
    {
      what: "a 2,000,000 px stated size",
      refused: /set to draw at 2,000,000 x 1,000 pixels, far larger than any picture/,
    },
  );

  put(
    "damaged.svg",
    `<svg ${NS} width="200" height="100"><rect width="200" height="100" fill="#f00"/><g><circle r="4"`,
    { what: "a damaged file (cut off)", refused: /damaged or is not really an SVG picture/ },
  );
  return out;
}
