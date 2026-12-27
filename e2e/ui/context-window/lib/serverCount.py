# Counts with the vendor's tokenizer as the server ships it, for the real-server rows (realServer.spec.ts). Run with a
# server worktree as the working directory:
#   python <this file> request   stdin: a Responses request (instructions, tools, input) as JSON
#   python <this file> text      stdin: plain text
# Prints {"o200k": N}: what the text comes to in OpenAI's o200k_base tokenizer, the stand-in for what the vendor would
# report it read. Only the tokenizer's own file is loaded (src/akaru/o200k.py and its data file, standard library only),
# never the server's package: nothing here reads the server's settings or keys, and nothing is sent anywhere.
import importlib.util
import json
import sys
from pathlib import Path

_FILE = Path.cwd() / "src" / "akaru" / "o200k.py"
_SPEC = importlib.util.spec_from_file_location("qa_o200k", _FILE)
if _SPEC is None or _SPEC.loader is None:
    sys.exit(f"no tokenizer at {_FILE}")
o200k = importlib.util.module_from_spec(_SPEC)
# Registered before it runs: its dataclasses look their module up by name.
sys.modules["qa_o200k"] = o200k
_SPEC.loader.exec_module(o200k)


def tokens(text: str) -> int:
    n = o200k.count(text)
    return n if n is not None else len(text.encode("utf-8"))


def texts(value, out):
    """Every string a request's input carries, its own words (not the type, role or id fields around them)."""
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, list):
        for item in value:
            texts(item, out)
    elif isinstance(value, dict):
        for key, item in value.items():
            if key not in ("type", "role", "id", "status", "call_id", "encrypted_content"):
                texts(item, out)


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else "request"
    raw = sys.stdin.buffer.read().decode("utf-8")
    if mode == "text":
        print(json.dumps({"o200k": tokens(raw)}))
        return
    request = json.loads(raw)
    items = request.get("input") or []
    parts = [request.get("instructions") or "", json.dumps(request.get("tools") or [])]
    texts(items, parts)
    # About four tokens of framing for each message, as the vendor's chat format adds them.
    framing = 4 * (len(items) if isinstance(items, list) else 1) + 3
    print(json.dumps({"o200k": sum(tokens(p) for p in parts) + framing}))


if __name__ == "__main__":
    main()
