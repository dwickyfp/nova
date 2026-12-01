#!/usr/bin/env bash
# After a TPC-H timed run: flag contended samples, rerun what lacks clean
# samples (quiet host), then profile. Research only.
#
# Usage: engine/research/bench/tpch/after-run.sh SF [FIRST_ROUND]   (e.g. 10)
# FIRST_ROUND (default 1) resumes after a stopped run without overwriting the
# rerun files of earlier rounds.
#
# Each group waits for a quiet host (other processes under QUIET_CPU percent,
# default 300, for 20 s) before it starts. The container VM is not counted:
# it runs the research stack, whose MinIO serves the benchmark's reads. The
# gate only avoids wasted reruns: every sample is still classified against
# analyze.py's THRESHOLD (350) on its own.
set -euo pipefail
sf="$1"
first="${2:-1}"
quiet="${QUIET_CPU:-300}"
engine="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$engine"
ev=target/r1-evidence/tpch
label="sf${sf//./_}"
bin=target/release/tpch-bench
an="python3 -I research/bench/tpch/analyze.py"

inputs=("$ev/$label-raw.jsonl:$ev/$label-load.log")
for f in "$ev/$label"-rerun*-raw.jsonl; do [ -e "$f" ] && inputs+=("$f"); done

quiet_host() {
  python3 -I - "$quiet" <<'EOF'
import subprocess, sys, time
for _ in range(10):
    out = subprocess.run(["ps", "-A", "-o", "%cpu=,comm="], capture_output=True, text=True).stdout
    other = sum(float(l.split()[0]) for l in out.splitlines() if l.strip() and "tpch-bench" not in l
                and "Virtualization.VirtualMachine" not in l)
    if other > float(sys.argv[1]):
        raise SystemExit(1)
    time.sleep(2)
EOF
}

for round in $(seq "$first" $((first + 2))); do
  $an "$ev/$label-final.json" "${inputs[@]}"
  groups=$(python3 -I -c '
import json, sys, collections
d = json.load(open(sys.argv[1]))
g = collections.defaultdict(list)
for m, v, q in d["needs_rerun"]:
    g[(m, v)].append(str(q))
for (m, v), qs in sorted(g.items()):
    print(m, v, ",".join(qs))' "$ev/$label-final.json")
  [ -z "$groups" ] && break
  while read -r mode variant qs; do
    until quiet_host; do sleep 30; done
    tag="rerun${round}-${mode}-${variant}"
    $bin run --sf "$sf" --reps 5 --modes "$mode" --variants "$variant" --queries "$qs" --tag "$tag" \
      > "$ev/$label-$tag.log" 2>&1
    inputs+=("$ev/$label-$tag-raw.jsonl")
  done <<<"$groups"
done
$an "$ev/$label-final.json" "${inputs[@]}"
$bin profile --sf "$sf" > "$ev/$label-profile.log" 2>&1
echo "after-run $sf complete"
