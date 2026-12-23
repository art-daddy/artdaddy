#!/usr/bin/env python3
"""BENCH ONLY (b609): the path of the app crate's lib test program from `cargo test --no-run --message-format=json...` output."""
import json
import sys

found = ""
for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
    try:
        m = json.loads(line)
    except ValueError:
        continue
    if m.get("reason") != "compiler-artifact" or not m.get("executable"):
        continue
    if m.get("profile", {}).get("test") and "artdaddy" in m.get("target", {}).get("name", ""):
        found = m["executable"]
print(found)
