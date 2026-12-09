# The macOS App Nap probe's summary (art-daddy/backlog#474, b474-speed-extras): per phase of NapProbe (shown, hidden,
# hidden with a user-initiated activity, hidden again), what the app relayed, what its children did and the priorities the
# kernel gave the app's task and theirs. The first 15 s of each phase are left out, so App Nap has had time to set in.
#   python3 summarize.py <dir>
import json
import os
import statistics
import sys

d = sys.argv[1]


def load(name):
    path = os.path.join(d, name)
    if not os.path.exists(path):
        return []
    out = []
    for line in open(path):
        line = line.strip()
        if line:
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


app = [r for r in load("app.jsonl") if "phase" in r]
if not app:
    print("no app records: the probe did not run")
    sys.exit(1)
starts = {}
for r in app:
    starts.setdefault(r["phase"], r["t"])


def phase_at(t):
    current = None
    for r in app:
        if r["t"] <= t:
            current = r["phase"]
    return current


def settled(phase, t):
    return phase is not None and t - starts.get(phase, t) >= 15


rows = []
for phase in ["shown", "hidden", "hidden+activity", "hidden again"]:
    a = [r for r in app if r["phase"] == phase and settled(phase, r["t"])]
    row = {"phase": phase, "seconds": len(a)}
    if a:
        row["app relayed MB/s"] = round(statistics.mean(r["relayed"] for r in a) / 1e6, 1)
        row["app timer max gap s"] = round(max(r["maxGap"] for r in a), 2)
        row["app task priority"] = sorted({r["pri"] for r in a})
        row["app active / hidden"] = sorted({(r["active"], r["hidden"]) for r in a})
    for mode, unit in [("produce", "bytes"), ("consume", "bytes"), ("count", "loops")]:
        c = [r for r in load(f"{mode}.jsonl") if phase_at(r["t"]) == phase and settled(phase, r["t"])]
        if c:
            scale = 1e6 if unit == "bytes" else 1
            row[f"{mode} {'MB' if unit == 'bytes' else 'loops'}/s"] = round(statistics.mean(r[unit] for r in c) / scale, 1)
            row[f"{mode} priority"] = sorted({r["pri"] for r in c})
    rows.append(row)
for row in rows:
    print(json.dumps(row))
print(json.dumps({"the app's export activity held": [r["held"] for r in load("app.jsonl") if r.get("event") == "activity"]}))
