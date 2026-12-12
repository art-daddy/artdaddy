# Counts with the server's own tokenizer, for the real-server rows (realServer.spec.ts). Run with a server worktree as the
# working directory and that server's Python:
#   python <this file> request   stdin: a Responses request (instructions, tools, input) as JSON
#   python <this file> text      stdin: plain text
# Prints JSON: "o200k" is what the request's text comes to in OpenAI's o200k_base tokenizer (the server's src/akaru/o200k.py),
# the stand-in for what the vendor would report it read; "guard" is the server's own window-guard count of the request when
# the server has one to call (null otherwise). Nothing is sent anywhere.
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path.cwd()))

from src.akaru import o200k  # noqa: E402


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


def guard(request):
    try:
        from src.akaru.context_window import request_count

        return request_count(request, None)
    except ImportError:
        pass
    try:
        from src.akaru.token_estimate import request_tokens

        return request_tokens(request.get("instructions"), request.get("tools"), request.get("input"))
    except ImportError:
        return None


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
    print(json.dumps({"o200k": sum(tokens(p) for p in parts) + framing, "guard": guard(request)}))


if __name__ == "__main__":
    main()
