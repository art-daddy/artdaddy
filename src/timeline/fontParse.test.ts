// parseFont reads the numbers caption layout is sized by (the em, the line height the export uses, each
// character's advance) out of a font file's tables. The fonts the app ships are checked against the
// generated table in fontMetrics.test.ts, but that compares parseFont with itself. Here fonts are
// WRITTEN from a known model, by the OpenType layout (offset table, head, hhea, hmtx, OS/2, cmap
// formats 4 and 12, name), and every number read back must be the model's.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { parseFont } from "./fontParse";

interface Seg {
  start: number;
  end: number;
  delta: number;
  /** Glyph ids through idRangeOffset (one per code point), or none for the idDelta form. */
  glyphs?: number[];
}
interface Group {
  start: number;
  end: number;
  glyph: number;
}
interface NameRec {
  platform: number;
  language: number;
  id: number;
  text: string;
}
interface Model {
  upm: number;
  winAscent: number;
  winDescent: number;
  /** Advance per glyph id, for the first numberOfHMetrics glyphs. */
  hmetrics: number[];
  cmaps: Array<
    | { platform: number; encoding: number; format: 4; segs: Seg[] }
    | { platform: number; encoding: number; format: 12; groups: Group[] }
  >;
  names: NameRec[];
  /** Tables to leave out, to see the parser say which one is missing. */
  omit?: string[];
  /** A table to place at the very end of the file, so nothing follows its last byte. */
  last?: string;
}

function bytes(n: number): { b: Uint8Array; v: DataView } {
  const b = new Uint8Array(n);
  return { b, v: new DataView(b.buffer) };
}

function format4(segs: Seg[]): Uint8Array {
  const all = [...segs, { start: 0xffff, end: 0xffff, delta: 1 }];
  const n = all.length;
  const glyphArray: number[] = [];
  const firstIndex = all.map((s) => {
    if (!("glyphs" in s) || !s.glyphs) return -1;
    const k = glyphArray.length;
    glyphArray.push(...s.glyphs);
    return k;
  });
  const { b, v } = bytes(16 + 8 * n + 2 * glyphArray.length);
  v.setUint16(0, 4);
  v.setUint16(2, b.length);
  v.setUint16(6, 2 * n);
  const ends = 14;
  const starts = ends + 2 * n + 2;
  const deltas = starts + 2 * n;
  const ranges = deltas + 2 * n;
  const glyphs = ranges + 2 * n;
  all.forEach((s, i) => {
    v.setUint16(ends + 2 * i, s.end);
    v.setUint16(starts + 2 * i, s.start);
    v.setInt16(deltas + 2 * i, s.delta);
    v.setUint16(ranges + 2 * i, firstIndex[i] < 0 ? 0 : 2 * (n - i) + 2 * firstIndex[i]);
  });
  glyphArray.forEach((g, k) => v.setUint16(glyphs + 2 * k, g));
  return b;
}

function format12(groups: Group[]): Uint8Array {
  const { b, v } = bytes(16 + 12 * groups.length);
  v.setUint16(0, 12);
  v.setUint32(4, b.length);
  v.setUint32(12, groups.length);
  groups.forEach((g, i) => {
    v.setUint32(16 + 12 * i, g.start);
    v.setUint32(20 + 12 * i, g.end);
    v.setUint32(24 + 12 * i, g.glyph);
  });
  return b;
}

function cmapTable(m: Model): Uint8Array {
  const subs = m.cmaps.map((c) => (c.format === 4 ? format4(c.segs) : format12(c.groups)));
  let at = 4 + 8 * subs.length;
  const offsets = subs.map((s) => {
    const o = at;
    at += s.length;
    return o;
  });
  const { b, v } = bytes(at);
  v.setUint16(2, subs.length);
  m.cmaps.forEach((c, i) => {
    v.setUint16(4 + 8 * i, c.platform);
    v.setUint16(6 + 8 * i, c.encoding);
    v.setUint32(8 + 8 * i, offsets[i]);
    b.set(subs[i], offsets[i]);
  });
  return b;
}

function nameTable(names: NameRec[]): Uint8Array {
  const storage = 6 + 12 * names.length;
  const total = storage + names.reduce((n, r) => n + 2 * r.text.length, 0);
  const { b, v } = bytes(total);
  v.setUint16(2, names.length);
  v.setUint16(4, storage);
  let at = 0;
  names.forEach((r, i) => {
    const o = 6 + 12 * i;
    v.setUint16(o, r.platform);
    v.setUint16(o + 2, r.platform === 3 ? 1 : 0);
    v.setUint16(o + 4, r.language);
    v.setUint16(o + 6, r.id);
    v.setUint16(o + 8, 2 * r.text.length);
    v.setUint16(o + 10, at);
    for (let k = 0; k < r.text.length; k++) v.setUint16(storage + at + 2 * k, r.text.charCodeAt(k));
    at += 2 * r.text.length;
  });
  return b;
}

function writeFont(m: Model): Uint8Array {
  const head = bytes(54);
  head.v.setUint16(18, m.upm);
  const hhea = bytes(36);
  hhea.v.setUint16(34, m.hmetrics.length);
  const hmtx = bytes(4 * m.hmetrics.length);
  m.hmetrics.forEach((a, i) => {
    hmtx.v.setUint16(4 * i, a);
    hmtx.v.setInt16(4 * i + 2, -7); // a left side bearing, never an advance
  });
  const os2 = bytes(96);
  os2.v.setUint16(74, m.winAscent);
  os2.v.setUint16(76, m.winDescent);
  const tables: [string, Uint8Array][] = (
    [
      ["OS/2", os2.b],
      ["cmap", cmapTable(m)],
      ["head", head.b],
      ["hhea", hhea.b],
      ["hmtx", hmtx.b],
      ["name", nameTable(m.names)],
      ["post", new Uint8Array(32)],
    ] as [string, Uint8Array][]
  ).filter(([tag]) => !m.omit?.includes(tag));
  if (m.last) tables.sort((a, b) => Number(a[0] === m.last) - Number(b[0] === m.last));
  let at = 12 + 16 * tables.length;
  const placed = tables.map(([tag, data]) => {
    at = (at + 3) & ~3;
    const o = at;
    at += data.length;
    return { tag, data, o };
  });
  const { b, v } = bytes(at);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, tables.length);
  placed.forEach(({ tag, data, o }, i) => {
    for (let k = 0; k < 4; k++) v.setUint8(12 + 16 * i + k, tag.charCodeAt(k));
    v.setUint32(12 + 16 * i + 8, o);
    v.setUint32(12 + 16 * i + 12, data.length);
    b.set(data, o);
  });
  return b;
}

/** What a renderer reads from the model: the chosen cmap, then each mapped BMP character's advance. */
function expectedAdvances(m: Model): Map<number, number> {
  const unicode = m.cmaps.filter(
    (c) => c.platform === 0 || (c.platform === 3 && (c.encoding === 1 || c.encoding === 10)),
  );
  const chosen = unicode.find((c) => c.format === 12) ?? unicode.find((c) => c.format === 4);
  const gids = new Map<number, number>();
  if (chosen?.format === 12) {
    for (const g of chosen.groups)
      for (let cp = g.start; cp <= Math.min(g.end, 0xffff); cp++)
        gids.set(cp, g.glyph + cp - g.start);
  } else if (chosen?.format === 4) {
    for (const s of chosen.segs)
      for (let cp = s.start; cp <= s.end; cp++) {
        const raw = s.glyphs ? s.glyphs[cp - s.start] : cp;
        const gid = s.glyphs && raw === 0 ? 0 : (raw + s.delta) & 0xffff;
        if (gid) gids.set(cp, gid);
      }
  }
  const out = new Map<number, number>();
  for (const [cp, gid] of gids)
    if (gid !== 0) out.set(cp, m.hmetrics[Math.min(gid, m.hmetrics.length - 1)]);
  return out;
}

const win = (id: number, text: string): NameRec => ({ platform: 3, language: 0x409, id, text });

const base = (over: Partial<Model> = {}): Model => ({
  upm: 1000,
  winAscent: 1100,
  winDescent: 300,
  hmetrics: [500, 600, 610, 620, 630],
  cmaps: [
    { platform: 3, encoding: 1, format: 4, segs: [{ start: 0x41, end: 0x43, delta: 1 - 0x41 }] },
  ],
  names: [win(1, "Sample")],
  ...over,
});

describe("parseFont reads back the font it was given", () => {
  it("the em, the Windows ascent and descent, the family and every advance", () => {
    const f = parseFont(writeFont(base()));
    expect([f.family, f.upm, f.winAscent, f.winDescent]).toEqual(["Sample", 1000, 1100, 300]);
    expect(f.advances).toEqual(
      new Map([
        [0x41, 600],
        [0x42, 610],
        [0x43, 620],
      ]),
    );
  });

  it("for any font: whatever tables, cmap segments and glyph metrics it holds", () => {
    const seg = fc
      .record({
        start: fc.integer({ min: 1, max: 0xfff0 }),
        len: fc.integer({ min: 1, max: 12 }),
        delta: fc.integer({ min: -32768, max: 32767 }),
        viaArray: fc.boolean(),
        glyphs: fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 12, maxLength: 12 }),
      })
      .map((s): Seg => ({
        start: s.start,
        end: Math.min(0xfffe, s.start + s.len - 1),
        delta: s.delta,
        ...(s.viaArray
          ? { glyphs: s.glyphs.slice(0, Math.min(0xfffe, s.start + s.len - 1) - s.start + 1) }
          : {}),
      }));
    const segs = fc.array(seg, { maxLength: 6 }).map((list) => {
      // Sorted and apart, as a font's segments are.
      const sorted = [...list].sort((a, b) => a.start - b.start);
      const out: Seg[] = [];
      for (const s of sorted) if (!out.length || s.start > out[out.length - 1].end) out.push(s);
      return out;
    });
    const group = fc.record({
      start: fc.integer({ min: 1, max: 0x10ff00 }),
      len: fc.integer({ min: 1, max: 20 }),
      glyph: fc.integer({ min: 0, max: 60 }),
    });
    const groups = fc.array(group, { maxLength: 5 }).map((list) => {
      const sorted = [...list].sort((a, b) => a.start - b.start);
      const out: Group[] = [];
      for (const g of sorted) {
        const end = g.start + g.len - 1;
        if (!out.length || g.start > out[out.length - 1].end)
          out.push({ start: g.start, end, glyph: g.glyph });
      }
      return out;
    });
    fc.assert(
      fc.property(
        fc.integer({ min: 16, max: 16384 }),
        fc.integer({ min: 0, max: 0xffff }),
        fc.integer({ min: 0, max: 0xffff }),
        fc.array(fc.integer({ min: 0, max: 0xffff }), { minLength: 1, maxLength: 30 }),
        segs,
        fc.option(groups, { nil: undefined }),
        fc.boolean(),
        fc.string({ minLength: 1, maxLength: 12 }),
        (upm, winAscent, winDescent, hmetrics, s4, g12, twelveFirst, family) => {
          const cmaps: Model["cmaps"] = [{ platform: 3, encoding: 1, format: 4, segs: s4 }];
          if (g12) {
            const twelve = { platform: 3, encoding: 10, format: 12 as const, groups: g12 };
            if (twelveFirst) cmaps.unshift(twelve);
            else cmaps.push(twelve);
          }
          const m: Model = { upm, winAscent, winDescent, hmetrics, cmaps, names: [win(1, family)] };
          const f = parseFont(writeFont(m));
          expect([f.family, f.upm, f.winAscent, f.winDescent]).toEqual([
            family,
            upm,
            winAscent,
            winDescent,
          ]);
          expect(f.advances).toEqual(expectedAdvances(m));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("reads a font that sits part-way into a larger buffer", () => {
    const font = writeFont(base());
    const big = new Uint8Array(font.length + 37);
    big.set(font, 37);
    expect(parseFont(big.subarray(37))).toEqual(parseFont(font));
  });
});

describe("the characters a font maps", () => {
  it("prefers the full-repertoire table (format 12) to the BMP one (format 4), whichever is listed first", () => {
    const twelve = {
      platform: 3,
      encoding: 10,
      format: 12 as const,
      groups: [{ start: 0x61, end: 0x62, glyph: 3 }],
    };
    const four = {
      platform: 3,
      encoding: 1,
      format: 4 as const,
      segs: [{ start: 0x41, end: 0x41, delta: 1 - 0x41 }],
    };
    const want = new Map([
      [0x61, 620],
      [0x62, 630],
    ]);
    expect(parseFont(writeFont(base({ cmaps: [four, twelve] }))).advances).toEqual(want);
    expect(parseFont(writeFont(base({ cmaps: [twelve, four] }))).advances).toEqual(want);
  });

  it("takes the first BMP table when there are two", () => {
    const a = {
      platform: 3,
      encoding: 1,
      format: 4 as const,
      segs: [{ start: 0x41, end: 0x41, delta: 1 - 0x41 }],
    };
    const b = {
      platform: 0,
      encoding: 3,
      format: 4 as const,
      segs: [{ start: 0x5a, end: 0x5a, delta: 2 - 0x5a }],
    };
    expect([...parseFont(writeFont(base({ cmaps: [a, b] }))).advances.keys()]).toEqual([0x41]);
    expect([...parseFont(writeFont(base({ cmaps: [b, a] }))).advances.keys()]).toEqual([0x5a]);
  });

  it("reads only Unicode tables: Unicode platform, or Windows Unicode BMP / full", () => {
    const seg = [{ start: 0x41, end: 0x41, delta: 1 - 0x41 }];
    for (const [platform, encoding] of [
      [0, 0],
      [0, 4],
      [3, 1],
      [3, 10],
    ])
      expect(
        parseFont(writeFont(base({ cmaps: [{ platform, encoding, format: 4, segs: seg }] })))
          .advances.size,
        `${platform}/${encoding}`,
      ).toBe(1);
    for (const [platform, encoding] of [
      [1, 0],
      [1, 1],
      [2, 10],
      [3, 0],
      [3, 2],
    ])
      expect(
        () => parseFont(writeFont(base({ cmaps: [{ platform, encoding, format: 4, segs: seg }] }))),
        `${platform}/${encoding}`,
      ).toThrow("font has no Unicode cmap (format 4 or 12)");
  });

  it("takes the first full-repertoire table when there are two", () => {
    const a = {
      platform: 3,
      encoding: 10,
      format: 12 as const,
      groups: [{ start: 0x41, end: 0x41, glyph: 1 }],
    };
    const b = {
      platform: 0,
      encoding: 4,
      format: 12 as const,
      groups: [{ start: 0x5a, end: 0x5a, glyph: 2 }],
    };
    expect([...parseFont(writeFont(base({ cmaps: [a, b] }))).advances.keys()]).toEqual([0x41]);
    expect([...parseFont(writeFont(base({ cmaps: [b, a] }))).advances.keys()]).toEqual([0x5a]);
  });

  it("reads no further than the last group or segment, even at the very end of the file", () => {
    const twelve = parseFont(
      writeFont(
        base({
          last: "cmap",
          cmaps: [
            {
              platform: 3,
              encoding: 10,
              format: 12,
              groups: [{ start: 0x41, end: 0x42, glyph: 1 }],
            },
          ],
        }),
      ),
    );
    expect([...twelve.advances.keys()]).toEqual([0x41, 0x42]);
    const four = parseFont(
      writeFont(
        base({
          last: "cmap",
          cmaps: [
            {
              platform: 3,
              encoding: 1,
              format: 4,
              segs: [{ start: 0x41, end: 0x42, delta: 1 - 0x41 }],
            },
          ],
        }),
      ),
    );
    expect([...four.advances.keys()]).toEqual([0x41, 0x42]);
  });

  it("ignores a Unicode table of another format", () => {
    const cmaps: Model["cmaps"] = [
      { platform: 3, encoding: 1, format: 4, segs: [{ start: 0x41, end: 0x41, delta: 1 - 0x41 }] },
    ];
    const font = writeFont(base({ cmaps }));
    // Rewrite the subtable's format to 6, which the parser does not read.
    const dv = new DataView(font.buffer);
    const numTables = dv.getUint16(4);
    for (let i = 0; i < numTables; i++) {
      const o = 12 + 16 * i;
      if (String.fromCharCode(font[o], font[o + 1], font[o + 2], font[o + 3]) !== "cmap") continue;
      const cmap = dv.getUint32(o + 8);
      dv.setUint16(cmap + dv.getUint32(cmap + 8), 6);
    }
    expect(() => parseFont(font)).toThrow("font has no Unicode cmap (format 4 or 12)");
  });

  it("gives no advance to characters past the BMP, or to the missing-glyph glyph", () => {
    const f = parseFont(
      writeFont(
        base({
          cmaps: [
            {
              platform: 3,
              encoding: 10,
              format: 12,
              groups: [
                { start: 0xfffd, end: 0x10002, glyph: 1 },
                { start: 0x10100, end: 0x10101, glyph: 2 },
              ],
            },
          ],
        }),
      ),
    );
    expect(f.advances).toEqual(
      new Map([
        [0xfffd, 600],
        [0xfffe, 610],
        [0xffff, 620],
      ]),
    );
    const notdef = parseFont(
      writeFont(
        base({
          cmaps: [
            {
              platform: 3,
              encoding: 10,
              format: 12,
              groups: [{ start: 0x41, end: 0x42, glyph: 0 }],
            },
          ],
        }),
      ),
    );
    expect(notdef.advances).toEqual(new Map([[0x42, 600]]));
  });

  it("a glyph past the metrics list takes the last advance, as monospaced tails do", () => {
    const f = parseFont(
      writeFont(
        base({
          hmetrics: [500, 700],
          cmaps: [
            {
              platform: 3,
              encoding: 1,
              format: 4,
              segs: [{ start: 0x30, end: 0x33, delta: 1 - 0x30 }],
            },
          ],
        }),
      ),
    );
    expect(f.advances).toEqual(
      new Map([
        [0x30, 700],
        [0x31, 700],
        [0x32, 700],
        [0x33, 700],
      ]),
    );
  });

  it("maps through the glyph array with its delta, and a zero there is no glyph", () => {
    const f = parseFont(
      writeFont(
        base({
          cmaps: [
            {
              platform: 3,
              encoding: 1,
              format: 4,
              segs: [
                { start: 0x61, end: 0x64, delta: 1, glyphs: [1, 0, 2, 3] },
                { start: 0x70, end: 0x70, delta: -0x70 + 4 },
              ],
            },
          ],
        }),
      ),
    );
    expect(f.advances).toEqual(
      new Map([
        [0x61, 610],
        [0x63, 620],
        [0x64, 630],
        [0x70, 630],
      ]),
    );
  });
});

describe("the family name", () => {
  it("is the typographic family when there is one, else the family, Windows English only", () => {
    const fam = (names: NameRec[]) => parseFont(writeFont(base({ names }))).family;
    expect(fam([win(1, "Sample"), win(16, "Sample Pro")])).toBe("Sample Pro");
    expect(fam([win(16, "Sample Pro"), win(1, "Sample")])).toBe("Sample Pro");
    expect(
      fam([
        { platform: 1, language: 0, id: 16, text: "MacName" },
        { platform: 1, language: 0x409, id: 16, text: "Mac English" },
        { platform: 3, language: 0x407, id: 16, text: "Deutsch" },
        win(2, "Bold"),
        win(4, "Sample Bold"),
        win(1, "Sample"),
      ]),
    ).toBe("Sample");
  });

  it("is refused when the font has no Windows English family", () => {
    expect(() =>
      parseFont(
        writeFont(
          base({
            names: [
              { platform: 1, language: 0, id: 1, text: "Mac" },
              { platform: 3, language: 0x40c, id: 1, text: "Fr" },
              win(2, "Regular"),
            ],
          }),
        ),
      ),
    ).toThrow("font has no Windows English family name");
  });
});

describe("a font missing a table", () => {
  it.each(["head", "hhea", "hmtx", "OS/2", "cmap", "name"])(
    "without '%s' is refused by name",
    (tag) => {
      expect(() => parseFont(writeFont(base({ omit: [tag] })))).toThrow(
        `font has no '${tag}' table`,
      );
    },
  );
});
