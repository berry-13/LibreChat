# Mongo read-path benchmark

Measures the Mongo work behind LibreChat's conversation read paths (list, search, sidebar
and workspace views, loading a conversation's messages) and the background pollers, at
1k, 10k and 100k conversations for one user.

## Setup

The harness only runs against a private, throwaway mongod (`common.js` refuses port 27017
and non-local hosts). Start one with its data outside the repo:

```sh
mkdir -p /home/fleet/cow/perf-mongo-db/data
systemd-run --user --unit=perf-mongo --quiet -p MemoryMax=6G -p LimitNOFILE=65536 \
  ~/.cache/mongodb-binaries/mongod-x64-ubuntu-8.2.6 --bind_ip 127.0.0.1 --port 27497 \
  --dbpath /home/fleet/cow/perf-mongo-db/data --wiredTigerCacheSizeGB 2 \
  --logpath /home/fleet/cow/perf-mongo-db/mongod.log
```

`PERF_MONGO_HOST` overrides `mongodb://127.0.0.1:27497`. Build the packages first
(`npm run build:data-provider && npm run build:data-schemas && npm run build:api`).

## Commands

| step | command |
|---|---|
| seed one scale (drops `perf_<scale>`) | `node perf/harness/seed.js --scale 100k` |
| request benchmark | `node perf/harness/bench.js --scale 100k --label baseline --walk` |
| poller cost per minute | `node perf/harness/pollers.js --scale 100k --label baseline` |
| equivalence + deltas | `node perf/harness/compare.js --base baseline --head exp-01 --scale 100k` |

`bench.js` accepts `--only list.,search.` to run a subset, `--explain` to store
`explain('executionStats')` for every captured query, and `--iterations`/`--seconds` for
the latency pass. Results land in `perf/results/<label>/`.

## What the numbers mean

- **docs / keys examined, server ms, plans**: summed over the profiler (level 2) entries
  between two marker commands, one profiled run after two warm-up runs.
- **round trips**: commands the driver sent during that run (command monitoring).
- **p50 / p95**: wall time of the whole user action (every HTTP request it makes, response
  fully read), profiler off, up to `--iterations` runs within `--seconds`.
- **equivalence**: a SHA-256 per response body, chained per action; `--walk` pages through
  whole listings and hashes the ordered ids, with a duplicate count. `compare.js` fails on
  any difference.

## What is real and what is not

Real: the Express routers (`api/server/routes/{convos,messages,tags,projects}`), the app's
`~/models` wiring, every data-schemas method, the `mongoMeili` plugin's Mongo populate step,
and for pollers the services the server starts at boot
(`~/server/services/Agents/triggers`, `startPlaygroundRecovery`).

Replaced: JWT verification (the stub sets `req.user` to the seeded user, so the per-request
user lookup is not counted) and the Meili HTTP client (answers from hit lists the seed
recorded in `perf_search`, so Meili latency is not counted).

The seed is deterministic (fixed PRNG seed and clock): one main user with a skewed
message-count distribution (mean about 22, a 0.5% tail of 200 to 1000 messages), 12 tags,
8 projects, 20 agents, 40 pins, 15% archived, 1% shared, 8% with files, 1% temporary and
0.5% child threads; 50 noise users with 10% more conversations; an idle agent-trigger queue
of `scale / 4` deliveries (retained successes, dead letters, future retries).
