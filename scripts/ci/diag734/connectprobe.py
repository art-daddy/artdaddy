"""Connect-level probe for art-daddy/backlog#734 (Chromium issue 572515601): implicit binds, the path Chrome uses.

Connects N TCP sockets to a loopback listener with and without SO_RANDOMIZE_PORT (0x3005) set before connect()
(no explicit bind, so the kernel picks the local port at connect time, as it does for Chrome's sockets), and counts
the connects that fail, by Windows error code (10055 = WSAENOBUFS = Chrome's net::ERR_NO_BUFFER_SPACE). Every socket
is closed with SO_LINGER {1, 0} (a reset), on both sides, so nothing enters TIME_WAIT and the probe cannot use up the
port space itself. Also records the highest local port handed out and how often each of the top ports was used.

    python connectprobe.py [N per arm, default 100000]
"""

import collections
import json
import platform
import socket
import struct
import sys
import threading
import time

SO_RANDOMIZE_PORT = 0x3005
N = int(sys.argv[1]) if len(sys.argv) > 1 else 100_000
LINGER0 = struct.pack("hh", 1, 0)

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(("127.0.0.1", 0))
srv.listen(512)
PORT = srv.getsockname()[1]
stop = False


def acceptor():
    while not stop:
        try:
            c, _ = srv.accept()
        except OSError:
            return
        c.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, LINGER0)
        c.close()


threading.Thread(target=acceptor, daemon=True).start()


def arm(randomize):
    fails = collections.Counter()
    top = collections.Counter()
    hi = 0
    t0 = time.perf_counter()
    for _ in range(N):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if randomize:
                s.setsockopt(socket.SOL_SOCKET, SO_RANDOMIZE_PORT, 1)
            s.connect(("127.0.0.1", PORT))
            p = s.getsockname()[1]
            hi = max(hi, p)
            if p >= 65530:
                top[p] += 1
        except OSError as e:
            fails[getattr(e, "winerror", None) or e.errno] += 1
        finally:
            try:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, LINGER0)
            except OSError:
                pass
            s.close()
    return {
        "randomize": randomize,
        "connects": N,
        "failed": dict(fails),
        "highest_port": hi,
        "top_ports": dict(sorted(top.items())),
        "seconds": round(time.perf_counter() - t0, 1),
    }


out = {"os": platform.platform(), "version": platform.version(), "arms": [arm(True), arm(False)]}
stop = True
srv.close()
print(json.dumps(out))
