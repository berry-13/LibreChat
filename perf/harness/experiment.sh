#!/usr/bin/env bash
# One experiment: benchmark the current build at every scale and compare it with the
# baseline. 1k and 10k also walk every listing; 100k walks only with WALK_100K=1.
#
#   perf/harness/experiment.sh <label> [only-prefixes]
#
# Exits non-zero when any response or walked listing differs from the baseline.
set -uo pipefail
label=$1
only=${2:-}
base=${BASE_LABEL:-baseline}
cd "$(dirname "$0")/../.."

suffix=""
if [ -n "$only" ]; then
  suffix="-$(printf '%s' "$only" | sed -E 's/[^A-Za-z0-9]+/_/g')"
fi

status=0
for scale in ${SCALES:-1k 10k 100k}; do
  walk="--walk"
  if [ "$scale" = "100k" ] && [ "${WALK_100K:-0}" != "1" ]; then
    walk=""
  fi
  node perf/harness/bench.js --scale "$scale" --label "$label" $walk ${only:+--only "$only"} \
    2>&1 | grep -v "ensureBaseConfig\|Custom config"
  node perf/harness/compare.js --base "$base" --head "$label" --scale "$scale" \
    --head-file "$scale$suffix" || status=1
done
exit $status
