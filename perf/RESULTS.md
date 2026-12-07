# Results log

One line per experiment, in the order run. Numbers are from `perf/harness/bench.js` and
`perf/harness/pollers.js` on the private mongod (8.2.6, `--wiredTigerCacheSizeGB 2`) on
fleet-10600k; JSON for each run is under `perf/results/<label>/`. "docs" is documents
examined per user action, summed over every Mongo operation the action caused; "rt" is
driver round trips; p95 is the whole action's wall time. "Equivalent" means `compare.js`
passed: every response body hash identical, and (where walked) every full listing in the
identical order with no duplicates.

## Baseline (origin/dev 5435c5910c)

See the baseline tables in `REPORT.md`.

## Experiments

| # | change | path(s) | docs at 100k before -> after | p95 at 100k before -> after | equivalent | kept |
|---|---|---|---|---|---|---|
