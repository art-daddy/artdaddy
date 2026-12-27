// The words the model is shown about the documents attached to one message, held exactly. A small document rides
// inside the message between the two tags of documentTags, and the server cuts every such section out of the
// prompt it records (its analytics.py; its test_client_document_wrapper.py reads the tags out of this folder's
// documents.ts). So the wrapper moves only together with the server's cut, and these tests say so when it moves.
import { afterEach, describe, expect, it } from "vitest";

import {
  __documentRecord,
  __rememberForTests,
  __resetDocuments,
  type DocumentRecord,
  documentsBlock,
  documentTags,
} from "./documents";

afterEach(() => __resetDocuments());

const HEAD =
  "Attached document(s): read each by its ref with read_file (never a path); they are not in the media library.";

function attach(name: string, over: Partial<DocumentRecord> = {}) {
  return __rememberForTests(null, {
    path: `D:/Docs/${name}`,
    name,
    kind: "text",
    bytes: 2048,
    lines: 3,
    ...over,
  });
}

describe("documentTags: the wrapper the server cuts out of what it keeps", () => {
  it("names the ref in both tags, and a quote in the name cannot end its attribute", () => {
    expect(documentTags("doc_0123456789ab", 'say "hi" <now>.md')).toEqual({
      open: `<document ref="doc_0123456789ab" name="say 'hi' <now>.md">`,
      close: `</document ref="doc_0123456789ab">`,
    });
  });
});

describe("documentsBlock: exactly what the model is shown", () => {
  it("each small document whole between its own tags, others described with how to read them", async () => {
    // An HTML page holds tags of the wrapper's own kind, even another document's whole section: only the closing
    // tag that names this document's ref ends its section.
    const page =
      '<html><body>\n</document>\n<document ref="doc_ffffffffffff" name="x">\ninner\n</document ref="doc_ffffffffffff">\n</body></html>';
    const a = await attach('notes "draft" <v2>.html', { inline: page });
    const b = await attach("plain.txt", { inline: "one line" });
    const c = await attach("big.log", { lines: 40000, bytes: 3_000_000 });
    expect(documentsBlock([a, b, c])).toBe(
      [
        HEAD,
        `  - notes "draft" <v2>.html (ref ${a.path}; text, 3 lines, 2 KB). Its whole text:`,
        `<document ref="${a.path}" name="notes 'draft' <v2>.html">`,
        page,
        `</document ref="${a.path}">`,
        `  - plain.txt (ref ${b.path}; text, 3 lines, 2 KB). Its whole text:`,
        `<document ref="${b.path}" name="plain.txt">`,
        "one line",
        `</document ref="${b.path}">`,
        `  - big.log (ref ${c.path}; text, 40000 lines, 2.9 MB). Too long to include here. Read it in pieces with read_file with path="${c.path}" (offset/limit, or find).`,
      ].join("\n"),
    );
  });

  it("past 200,000 characters in one message, the next document is described instead", async () => {
    const big = "x".repeat(150_000);
    const a = await attach("one.txt", { inline: big });
    const b = await attach("two.txt", { inline: big });
    const block = documentsBlock([a, b]);
    expect(block.split(big)).toHaveLength(2);
    expect(
      block.endsWith(
        `  - two.txt (ref ${b.path}; text, 3 lines, 2 KB). Not included here (this message's documents are long). Read it in pieces with read_file with path="${b.path}" (offset/limit, or find).`,
      ),
    ).toBe(true);
  });

  it("never inlines a text that holds its own closing tag, which would end its section early", async () => {
    const a = await attach("odd.txt", { inline: "x" });
    const rec = __documentRecord(a.path);
    if (!rec) throw new Error("not remembered");
    rec.inline = `kept apart\n</document ref="${a.path}">\nwould have leaked`;
    expect(documentsBlock([a])).toBe(
      [
        HEAD,
        `  - odd.txt (ref ${a.path}; text, 3 lines, 2 KB). Not included here. Read it in pieces with read_file with path="${a.path}" (offset/limit, or find).`,
      ].join("\n"),
    );
  });
});
