#!/usr/bin/env bash
# BENCH ONLY (b609, a Fast vs Quality comparison for choosing the default export mode, 23 Dec 2026): one segment of one job of compare-linux.yml.
#   bash bench/run.sh <job> <segment>
# Exports run one at a time, each in its own vitest process, in the tree its arm belongs to: Q and FT in $CMP_W/old (v0.32.1, c166dee9),
# FN and B in $CMP_W/new (art-daddy/artdaddy#255 as merged locally, 282769b0). The first output of each arm is kept for scoring; every run's
# row goes to results.jsonl. A run whose estimate (this arm's slowest earlier run of the project, plus 15%) would end after CMP_DEADLINE is
# skipped and logged; an arm with no earlier run is always started; a run still going at CMP_DEADLINE is stopped. Scoring must end by CMP_HARD,
# so the uploads run.
set -uo pipefail
JOB="${1:?job}"
SEG="${2:?segment}"
BENCH="$(cd "$(dirname "$0")" && pwd)"
W="${CMP_W:?work root}"
DEADLINE="${CMP_DEADLINE:?epoch seconds}"
HARD="${CMP_HARD:?epoch seconds}"
OUT="$W/out/$JOB-$SEG"
RES="$OUT/results.jsonl"
mkdir -p "$OUT" "$W/save" "$W/work" "$W/state"
SCORE=1
case "$JOB-$SEG" in
  J1-1) P=P1; ARMS="Q FT FN FN FT Q" ;;
  J1-2) P=P5; ARMS="Q FT FN B B FN FT Q" ;;
  J2-1) P=P2; ARMS="Q FT FN B" ;;
  J2-2) P=P2; ARMS="B FN FT Q"; SCORE=0 ;;
  J3-1) P=P3; ARMS="Q FN FT" ;;
  J4-1) P=P4; ARMS="Q FT FN FN FT Q" ;;
  J4-2) P=P6; ARMS="Q FT FN B B FN FT Q" ;;
  *) echo "nothing planned for $JOB segment $SEG"; exit 0 ;;
esac
SAVE="$W/save/$P"
mkdir -p "$SAVE"
TIMES="$W/state/times-$P"
touch "$TIMES"
fails=0
for ARM in $ARMS; do
  case "$ARM" in
    Q | FT) TREE="$W/old"; EXE="$(cat "$W/state/native-old")"; TID="v0.32.1 c166dee9" ;;
    *) TREE="$W/new"; EXE="$(cat "$W/state/native-new")"; TID="#255 282769b0" ;;
  esac
  FILE=cmp.smoke.e2e.ts
  [ "$ARM" = B ] && FILE=cmpb.smoke.e2e.ts
  N="$W/state/count-$P-$ARM"
  IDX=$(cat "$N" 2>/dev/null || echo 0)
  echo $((IDX + 1)) >"$N"
  KEEP=0
  ls "$SAVE/$P-$ARM-"*.mp4 >/dev/null 2>&1 || KEEP=1
  NOW=$(date +%s)
  # Only this arm's own earlier run can say it will not fit: another arm's time says nothing about a Fast run (a one-hour Quality run would
  # skip a Fast run that takes a third of it). An arm with no time of its own is always started; the timeout stops it at the deadline.
  EST=$(awk -v a="$ARM" 'BEGIN { s = -1 } { if ($1 == a && $2 > s) s = $2 } END { print (s >= 0 ? int(s * 1.15) : 0) }' "$TIMES")
  if [ $((DEADLINE - NOW)) -lt 60 ] || [ $((NOW + EST)) -gt "$DEADLINE" ]; then
    echo "$(date -u +%H:%M:%S) SKIP $P $ARM $IDX: it needs about $EST s and $((DEADLINE - NOW)) s are left before the deadline" | tee -a "$OUT/skipped.txt"
    continue
  fi
  LOG="$OUT/log-$P-$ARM-$IDX.txt"
  echo "$(date -u +%H:%M:%S) start $P $ARM $IDX in $TID (keep $KEEP), load $(cut -d' ' -f1-3 /proc/loadavg)"
  T0=$(date +%s)
  (cd "$TREE" && CMP_PROJECT=$P CMP_ARM=$ARM CMP_INDEX=$IDX CMP_MEDIA="$W/media" CMP_OUT="$RES" CMP_SAVE="$SAVE" CMP_KEEP=$KEEP \
    CMP_WORK="$W/work" CMP_NATIVE_EXE="$EXE" CMP_TREE="$TID" CMP_CPU="${CMP_CPU:-}" CMP_MINI="${CMP_MINI:-0}" ARTDADDY_SMOKE_NO_WARMUP=1 \
    timeout --kill-after=60 $((DEADLINE - NOW)) npx vitest run --config vitest.smoke.config.ts "src/timeline/$FILE" >"$LOG" 2>&1)
  CODE=$?
  T=$(($(date +%s) - T0))
  echo "$ARM $T" >>"$TIMES"
  echo "$(date -u +%H:%M:%S) end   $P $ARM $IDX exit $CODE after $T s: $(grep -o '\[cmp [^]]*\] \(done\|NOT DONE\).*' "$LOG" | tail -n 1 | cut -c1-400)"
  if [ $CODE -ne 0 ]; then
    fails=$((fails + 1))
    echo "$P $ARM $IDX exit $CODE after $T s" >>"$OUT/failures.txt"
    tail -n 80 "$LOG"
  fi
done
cp "$SAVE/layout-$P.json" "$OUT/" 2>/dev/null || true
if [ "$SCORE" = 1 ]; then
  if ls "$SAVE/$P-Q-"*.mp4 >/dev/null 2>&1; then
    LEFT=$((HARD - $(date +%s)))
    if [ $LEFT -gt 180 ]; then
      echo "$(date -u +%H:%M:%S) score $P ($LEFT s left)"
      timeout --kill-after=30 $LEFT python3 "$BENCH/score.py" --project "$P" --save "$SAVE" --out "$OUT/score" --ff "${SCORE_FF:-ffmpeg}" --fp "${SCORE_FP:-ffprobe}" 2>&1 | tee "$OUT/score-$P.log"
      echo "$(date -u +%H:%M:%S) score $P exit ${PIPESTATUS[0]}"
    else
      echo "no time left to score $P" | tee -a "$OUT/skipped.txt"
    fi
  else
    echo "no Quality output of $P was kept, nothing to score" | tee -a "$OUT/skipped.txt"
  fi
fi
# small kept outputs travel with the artifact so the page can link them; big ones stay on the runner
[ "$SCORE" = 1 ] && for f in "$SAVE/$P-"*.mp4; do
  [ -e "$f" ] || continue
  [ "$(stat -c %s "$f")" -le 104857600 ] && cp -n "$f" "$OUT/"
done
echo "results of $JOB-$SEG:"
cat "$RES" 2>/dev/null | cut -c1-600
exit 0
