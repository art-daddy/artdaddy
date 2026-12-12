#!/usr/bin/env bash
# Export speed bench (12 Dec 2026, temporary branch bench/gh-export-1212): one job of the matrix, named by its argument, on GitHub's
# standard Linux or Windows runner (4 vCPU, 16 GB), one export at a time. 0.31.0 is arm C (../arm-c); the "pairs" job also has 0.30.1,
# arm A (../arm-a), in the same job:
#   pairs    0.30.1 against 0.31.0 on E1, E4, K8, L10, each an A, C, C, A set
#   quality  the Export quality, default against High, each a default, High, High, default set on E1, E4, K8; then K4L10 and K4L10H
#   H60 | K6L10 | K8L5   one long export each (K8L5 after K8L)
# While each export runs, the summed memory of the ffmpeg the app ships and its native render program, and the machine's free memory,
# are sampled every 2 s.
set -uo pipefail
JOB="${1:?job name}"
OS="$(uname -s)"
# Node on Windows needs a Windows path: Git Bash's `pwd -W` gives one (D:/a/...); elsewhere `pwd` (and `pwd -W` fails).
ROOT="$(pwd -W 2>/dev/null || pwd)"
OUT="$ROOT/bench-out"
RES="$OUT/results.jsonl"
MEDIA="$ROOT/bench-media"
mkdir -p "$OUT" "$MEDIA"

sample() { # out-file stop-file: "time rssKB freeKB" every 2 s
  case "$OS" in
    MINGW*|MSYS*|CYGWIN*)
      powershell -NoProfile -ExecutionPolicy Bypass -File bench/sampler.ps1 -Out "$1" -Stop "$2" ;;
    Linux)
      while [ ! -f "$2" ]; do
        rss=$(ps -eo rss=,comm= | awk '/ffmpeg|artdaddy/ {s+=$1} END {print s+0}')
        free=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
        echo "$(date -u +%H:%M:%S) $rss $free" >>"$1"
        sleep 2
      done ;;
    *)
      while [ ! -f "$2" ]; do
        rss=$(ps -axo rss=,comm= | awk '/ffmpeg|artdaddy/ {s+=$1} END {print s+0}')
        free=$(vm_stat | awk '/Pages free/ {gsub("\\.","",$3); print ($3+0)*16}')
        echo "$(date -u +%H:%M:%S) $rss $free" >>"$1"
        sleep 2
      done ;;
  esac
}

load() {
  case "$OS" in
    MINGW*|MSYS*|CYGWIN*) powershell -NoProfile -Command "Get-CimInstance Win32_Processor | Select-Object Name, LoadPercentage | Format-List; Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize, FreePhysicalMemory | Format-List; Get-Process | Sort-Object CPU -Descending | Select-Object -First 8 Name, CPU, WorkingSet64 | Format-Table -AutoSize" ;;
    Linux) uptime; top -bn1 | head -n 20; free -m ;;
    *) uptime; top -l 1 -n 8 -o cpu | head -n 20; vm_stat ;;
  esac
}

run() { # dir arm id tag
  local log="$OUT/log-$4-$2-$3.txt" mem="$OUT/mem-$4-$2-$3.txt" stop="$OUT/.stop-$4"
  echo "$(date -u +%H:%M:%S) start $4 $2 $3"
  rm -f "$stop"; sample "$mem" "$stop" & local sampler=$!
  (cd "$1" && BENCH_ARM="$2" BENCH_ID="$3" BENCH_TAG="$4" BENCH_MEDIA="$MEDIA" BENCH_OUT="$RES" \
    npx vitest run --config vitest.smoke.config.ts src/timeline/benchReport.smoke.e2e.ts >"$log" 2>&1)
  local code=$?
  touch "$stop"; wait "$sampler" 2>/dev/null
  local peak minfree
  peak=$(awk 'BEGIN{m=0} {if ($2>m) m=$2} END {printf "%.0f", m/1024}' "$mem" 2>/dev/null || echo 0)
  minfree=$(awk 'BEGIN{m=-1} {if (m<0 || $3<m) m=$3} END {printf "%.0f", m/1024}' "$mem" 2>/dev/null || echo 0)
  echo "{\"kind\":\"memory\",\"tag\":\"$4\",\"arm\":\"$2\",\"id\":\"$3\",\"peakRssMiB\":${peak:-0},\"minFreeMiB\":${minfree:-0}}" >>"$RES"
  echo "$(date -u +%H:%M:%S) end   $4 $2 $3 exit $code; peak RSS $peak MiB, min free $minfree MiB: $(grep '"kind":"export"' "$RES" | tail -n 1 | cut -c1-300)"
  if [ $code -ne 0 ]; then echo "$4 $2 $3 exit $code" >>"$OUT/failures.txt"; tail -n 60 "$log"; fi
  return $code
}

load >"$OUT/load-before.txt" 2>&1 || true
run ../arm-c C-0.31.0 media media || exit 1
case "$JOB" in
  pairs)
    for id in E1 E4 K8 L10; do
      run ../arm-a A-0.30.1 "$id" "$id-1" || true
      run ../arm-c C-0.31.0 "$id" "$id-2" || true
      run ../arm-c C-0.31.0 "$id" "$id-3" || true
      run ../arm-a A-0.30.1 "$id" "$id-4" || true
    done ;;
  quality)
    for pair in "E1 E1H" "E4 E4H" "K8 K8H"; do
      set -- $pair
      run ../arm-c C-0.31.0 "$1" "$1-q1" || true
      run ../arm-c C-0.31.0 "$2" "$1-q2" || true
      run ../arm-c C-0.31.0 "$2" "$1-q3" || true
      run ../arm-c C-0.31.0 "$1" "$1-q4" || true
    done
    run ../arm-c C-0.31.0 K4L10 K4L10-q1 || true
    run ../arm-c C-0.31.0 K4L10H K4L10-q2 || true ;;
  K8L5)
    run ../arm-c C-0.31.0 K8L K8L-1 || true
    run ../arm-c C-0.31.0 K8L5 K8L5-1 || true ;;
  H60|K6L10)
    run ../arm-c C-0.31.0 "$JOB" "$JOB-1" || true ;;
  *) echo "unknown job $JOB"; exit 2 ;;
esac
load >"$OUT/load-after.txt" 2>&1 || true
echo "results:"
cat "$RES"
