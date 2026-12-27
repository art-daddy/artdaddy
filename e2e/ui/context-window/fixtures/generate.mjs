// Runtime fixtures for the read_file QA (art-daddy/backlog#229): the files that are too big, too many or
// too odd to commit. Node ESM, no dependencies. Every function writes into the folder the caller gives,
// returns the path(s) and the facts a test asserts, and writes the same bytes on every run. The committed
// fixtures are in ./documents (FIXTURES); their facts are in ./documents/manifest.json (manifest()).
import { Buffer } from "node:buffer";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The committed documents folder. */
export const FIXTURES = fileURLToPath(new URL("./documents", import.meta.url));

/** documents/manifest.json, parsed. */
export function manifest() {
  return JSON.parse(readFileSync(path.join(FIXTURES, "manifest.json"), "utf8"));
}

const pad = (n, width) => String(n).padStart(width, "0");

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

const WORDS = ["steam", "crema", "grinder", "oat", "toast", "snow", "window", "counter"];

/** n numbered lines ("line 00001 ...", LF, final newline) with needles at the given lines. */
export function textLines(dir, name = "lines.txt", n = 5000, { needles } = {}) {
  const list = needles ?? [
    { text: "NEEDLE-TXT-FIRST", line: 1 },
    ...(n >= 2001 ? [{ text: "NEEDLE-TXT-L2001", line: 2001 }] : []),
    { text: "NEEDLE-TXT-LAST", line: n },
  ];
  const at = new Map();
  for (const nd of list) {
    if (!(nd.line >= 1 && nd.line <= n))
      throw new RangeError(`needle line ${nd.line} is outside 1-${n}`);
    at.set(nd.line, [...(at.get(nd.line) ?? []), nd.text]);
  }
  const width = Math.max(5, String(n).length);
  const out = [];
  for (let i = 1; i <= n; i++) {
    let s = `line ${pad(i, width)} ${WORDS[i % WORDS.length]} ${WORDS[(i * 3) % WORDS.length]}`;
    if (at.has(i)) s += " " + at.get(i).join(" ");
    out.push(s);
  }
  const file = path.join(ensureDir(dir), name);
  const data = Buffer.from(out.join("\n") + "\n", "utf8");
  writeFileSync(file, data);
  return {
    path: file,
    lines: n,
    bytes: data.length,
    needles: list.map(({ text, line }) => ({ text, line })),
  };
}

/** A render log: exactly 500 WARN lines, 7 ERROR lines, NEEDLE-LOG-TAIL on the 3rd-last line. */
export function bigLog(dir, lines = 30000) {
  if (lines < 1000) throw new RangeError("bigLog needs at least 1000 lines");
  const every = Math.floor((lines - 3) / 500);
  const warn = new Set();
  for (let k = 1; k <= 500; k++) warn.add(k * every);
  const errors = [];
  for (const f of [0.01, 0.08, 0.26, 0.4, 0.67, 0.85, 0.97]) {
    let l = Math.max(2, Math.floor(lines * f));
    while (warn.has(l) || errors.includes(l)) l++;
    errors.push(l);
  }
  const errorSet = new Set(errors);
  const needleLine = lines - 2;
  const t0 = Date.UTC(2026, 11, 11, 6, 0, 0);
  const out = [];
  for (let i = 1; i <= lines; i++) {
    const ts = new Date(t0 + i * 37).toISOString();
    const frame = pad(i, 6);
    if (warn.has(i))
      out.push(`${ts} WARN  render: frame ${frame} took ${45 + (i % 40)} ms (budget 40 ms)`);
    else if (errorSet.has(i)) out.push(`${ts} ERROR render: frame ${frame} dropped, retrying`);
    else if (i === needleLine) out.push(`${ts} INFO  render: done NEEDLE-LOG-TAIL`);
    else if (i % 250 === 0) out.push(`${ts} INFO  mux: wrote segment ${i / 250}`);
    else out.push(`${ts} INFO  render: frame ${frame} encoded in ${10 + ((i * 7) % 23)} ms`);
  }
  const file = path.join(ensureDir(dir), "render.log");
  const data = Buffer.from(out.join("\n") + "\n", "utf8");
  writeFileSync(file, data);
  return {
    path: file,
    lines,
    bytes: data.length,
    warnLines: [...warn].sort((a, b) => a - b),
    errorLines: [...errors].sort((a, b) => a - b),
    needle: { text: "NEEDLE-LOG-TAIL", line: needleLine },
  };
}

function clip(ti, ci) {
  const dur = 15 + ((ci * 7 + ti * 3) % 40);
  const start = ci * 30;
  return {
    id: `clip-${ti + 1}-${pad(ci + 1, 5)}`,
    media_ref: `media-${pad((ci * 3 + ti) % 23, 4)}`,
    timeline_in: start,
    timeline_out: start + dur,
    source_in: (ci * 11) % 90,
    source_out: ((ci * 11) % 90) + dur,
    speed: 1,
    effects: [
      { type: "color", params: { temperature: (ci % 9) - 4, tint: (ci % 5) - 2 } },
      { type: "fade", params: { in: 0, out: ci % 4 === 0 ? 6 : 0 } },
    ],
    label: `shot ${ci + 1}`,
  };
}

/** One line of valid JSON, at least kb KiB, with NEEDLE-JSON-GEN-DEEP nested deep about 80% of the way in. */
export function minifiedJson(dir, kb = 300) {
  const target = kb * 1024;
  const perClip = JSON.stringify(clip(0, 0)).length + 1;
  const perTrack = Math.ceil(target / perClip / 4) + 1;
  const tracks = [0, 1, 2, 3].map((ti) => ({
    id: `trk-${ti + 1}`,
    kind: ti === 2 ? "audio" : "video",
    clips: Array.from({ length: perTrack }, (_, ci) => clip(ti, ci)),
  }));
  const obj = {
    schema: "artdaddy.fixture.timeline/1",
    project: { name: "Ember & Oak winter blend promo", fps: 30 },
    tracks,
  };
  const ci = Math.floor(perTrack * 0.2);
  tracks[3].clips[ci].effects[1].params.note = {
    deep: { deeper: ["x", { needle: "NEEDLE-JSON-GEN-DEEP" }] },
  };
  let text = JSON.stringify(obj);
  while (Buffer.byteLength(text) < target) {
    tracks[3].clips.push(clip(3, tracks[3].clips.length));
    text = JSON.stringify(obj);
  }
  const pretty = JSON.stringify(obj, null, 2).split("\n");
  const prettyLine = pretty.findIndex((l) => l.includes("NEEDLE-JSON-GEN-DEEP")) + 1;
  const file = path.join(ensureDir(dir), "big-min.json");
  const data = Buffer.from(text, "utf8");
  writeFileSync(file, data);
  return {
    path: file,
    bytes: data.length,
    prettyLines: pretty.length,
    needle: {
      text: "NEEDLE-JSON-GEN-DEEP",
      pointer: `/tracks/3/clips/${ci}/effects/1/params/note/deep/deeper/1/needle`,
      prettyLine,
    },
  };
}

/** A header and `rows` records (CRLF, UTF-8, no BOM); NEEDLE-BIGCSV-<row> in row min(rows, 4321). */
export function bigCsv(dir, rows = 5000) {
  const needleRow = Math.min(rows, 4321);
  const out = ["shot_id,scene,take,duration_s,notes"];
  for (let r = 1; r <= rows; r++) {
    let notes = r % 10 === 0 ? '"wide, slow"' : "ok";
    if (r === needleRow) notes = `NEEDLE-BIGCSV-${r}`;
    out.push(
      `S${pad(r, 5)},${1 + Math.floor((r - 1) / 50)},${1 + (r % 4)},${(1.5 + (r % 7) * 0.5).toFixed(1)},${notes}`,
    );
  }
  const file = path.join(ensureDir(dir), "big.csv");
  const data = Buffer.from(out.join("\r\n") + "\r\n", "utf8");
  writeFileSync(file, data);
  return {
    path: file,
    rows,
    lines: rows + 1,
    bytes: data.length,
    needle: { text: `NEEDLE-BIGCSV-${needleRow}`, row: needleRow, line: needleRow + 1 },
  };
}

/** mb MiB of 64-byte ASCII lines, written 1 MiB at a time (101 MiB is past the 100 MiB text cap). */
export function hugeText(dir, mb = 101) {
  const file = path.join(ensureDir(dir), "huge.txt");
  const perChunk = 16384;
  const fd = openSync(file, "w");
  try {
    for (let c = 0; c < mb; c++) {
      const parts = new Array(perChunk);
      for (let i = 0; i < perChunk; i++) {
        const head = `huge line ${pad(c * perChunk + i + 1, 9)} `;
        parts[i] = head + "winter blend render notes ".repeat(3).slice(0, 63 - head.length) + "\n";
      }
      writeSync(fd, Buffer.from(parts.join(""), "latin1"));
    }
  } finally {
    closeSync(fd);
  }
  return { path: file, bytes: mb * 1024 * 1024, lines: mb * perChunk };
}

/** A valid one-page PDF ("BIG-PDF", Helvetica) padded past 20 MiB by a stream nothing refers to. */
export function pdfOver20MB(dir) {
  const file = path.join(ensureDir(dir), "big-21mb.pdf");
  const fd = openSync(file, "w");
  let pos = 0;
  const offsets = [];
  const put = (buf) => {
    writeSync(fd, buf);
    pos += buf.length;
  };
  const str = (s) => put(Buffer.from(s, "latin1"));
  try {
    str("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n");
    const content = "BT /F1 36 Tf 72 700 Td (BIG-PDF) Tj ET\n";
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
      `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    ];
    objs.forEach((o, i) => {
      offsets.push(pos);
      str(`${i + 1} 0 obj\n${o}\nendobj\n`);
    });
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < chunk.length; i++) chunk[i] = 0x30 + (i % 10);
    const chunks = 21;
    offsets.push(pos);
    str(`6 0 obj\n<< /Length ${chunk.length * chunks} >>\nstream\n`);
    for (let k = 0; k < chunks; k++) put(chunk);
    str("\nendstream\nendobj\n");
    const xref = pos;
    str(
      "xref\n0 7\n0000000000 65535 f \n" + offsets.map((o) => `${pad(o, 10)} 00000 n \n`).join(""),
    );
    str(`trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  } finally {
    closeSync(fd);
  }
  return { path: file, bytes: pos, pages: 1, text: "BIG-PDF" };
}

function tiny(ext, i) {
  if (ext === "md") return `# Note ${i}\n`;
  if (ext === "csv") return `id,text\r\n${i},note ${i}\r\n`;
  if (ext === "srt") return `1\r\n00:00:01,000 --> 00:00:02,000\r\nnote ${i}\r\n`;
  return `note ${i}\n`;
}

/** <dir>/many-files: n tiny files note-001.<txt|md|csv|srt> and the folders dir-a, dir-b, dir-c. */
export function manyFiles(dir, n = 250) {
  const root = ensureDir(path.join(dir, "many-files"));
  const exts = ["txt", "md", "csv", "srt"];
  const width = Math.max(3, String(n).length);
  const files = [];
  for (let i = 1; i <= n; i++) {
    const ext = exts[(i - 1) % exts.length];
    const name = `note-${pad(i, width)}.${ext}`;
    writeFileSync(path.join(root, name), tiny(ext, i));
    files.push(name);
  }
  const folders = ["dir-a", "dir-b", "dir-c"];
  for (const f of folders) {
    ensureDir(path.join(root, f));
    writeFileSync(path.join(root, f, "inside.txt"), `inside ${f}\n`);
  }
  return { path: root, entries: [...folders, ...files].sort(), files, folders };
}

/** Copies sourceFile to <baseDir>/Mes notes – café/日本語 フォルダ/हिंदी नोट्स/Script final (v2) – é<ext>. */
export function unicodePath(baseDir, sourceFile) {
  const dir = path.join(
    baseDir,
    "Mes notes \u2013 caf\u00e9",
    "\u65e5\u672c\u8a9e \u30d5\u30a9\u30eb\u30c0",
    "\u0939\u093f\u0902\u0926\u0940 \u0928\u094b\u091f\u094d\u0938",
  );
  ensureDir(dir);
  const target = path.join(dir, `Script final (v2) \u2013 \u00e9${path.extname(sourceFile)}`);
  copyFileSync(sourceFile, target);
  return target;
}
