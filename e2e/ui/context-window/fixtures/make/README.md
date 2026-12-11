# Document fixtures for the read_file QA

- Rebuild (Windows with Microsoft Edge): `python e2e/ui/context-window/fixtures/make/make_documents.py` writes every file in `../documents/` and `manifest.json`; `html/` holds the HTML that Edge printed.
- Verify: `python e2e/ui/context-window/fixtures/make/verify_documents.py` reads every fixture back with independent readers (one PASS/FAIL line each, exit 1 on a failure) and runs `../generate.mjs` once into `reports/qa/ctxw-fixtures-scratch/`.
- Tools: Python 3.11+ with pypdf (BSD-3-Clause), Pillow (HPND) and cryptography (Apache-2.0/BSD, for the AES encryption); Microsoft Edge headless `--print-to-pdf` (the PDFs' producer); Node 20+ for `generate.mjs` (no packages). Word files are hand-written OOXML; no LGPL/GPL tool is used.
- Edge stamps each PDF with its creation time, so a rebuild changes the PDFs' bytes and sha256: commit the rebuilt `manifest.json` with them and rerun the verifier.
- `documents/.gitattributes` (`* -text`) stops git from changing line endings or BOMs, which the manifest's sha256 and the CRLF/BOM fixtures depend on.
- All text is invented test writing about an imaginary café (Ember & Oak) and barista (Mira Sol).
