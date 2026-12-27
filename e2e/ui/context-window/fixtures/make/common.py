"""Paths and small helpers shared by the fixture makers (not used by the verifier)."""
import hashlib
import unicodedata
from pathlib import Path

MAKE = Path(__file__).resolve().parent
FIXTURES = MAKE.parent
DOCS = FIXTURES / "documents"
HTML = MAKE / "html"
REPO = FIXTURES.parents[3]  # .../akaru-client
SCRATCH = REPO / "reports" / "qa" / "ctxw-fixtures-scratch"
EDGE = Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")


def nfc(s: str) -> str:
    return unicodedata.normalize("NFC", s)


def write(name: str, data: bytes) -> Path:
    p = DOCS / name
    p.write_bytes(data)
    return p


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def ms_to_srt(ms: int) -> str:
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def ms_to_vtt(ms: int, hours: bool) -> str:
    h, rest = divmod(ms, 3_600_000)
    m, rest = divmod(rest, 60_000)
    s, rest = divmod(rest, 1000)
    if hours:
        return f"{h:02d}:{m:02d}:{s:02d}.{rest:03d}"
    return f"{m + 60 * h:02d}:{s:02d}.{rest:03d}"
