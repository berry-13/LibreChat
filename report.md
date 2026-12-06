# ⚡ scorpionfish: 1.0× faster

Measured 2026-12-06 on Intel(R) Core(TM) i5-10600K CPU @ 4.10GHz (12 logical CPUs), Linux x86_64.

`node /home/fleet/.ramtmp/fast-anything/run.cjs` went from **16.26s** to **15.97s** (median of 5 rounds, each running the original twice and Rust once in rotated order; middle half of the rounds 1.0–1.3×).

- CPU time 1.0×: **16.86s** → **16.54s** (user + system, the app and the processes it waits for)
- A/A control, the original against itself in the same rounds: +3.7% (middle half -22.3% to +8.8%); the Rust ports' change is within that noise

![fast-anything report](report.svg)

| function | per call | checked against |
|---|---|---|
| `packages.api.dist.index.countFormattedMessageTokens` | **0.1×** (234ns → 2.8µs) | 360/360 replay cases, 60 recorded real calls |

## How the ports were chosen

The last scan profiled `node /home/fleet/.ramtmp/fast-anything/run.cjs`, which took **14.48s** under the profiler. Shares are of that profiled run (`total` includes callees; `self` is the function's own body). They are not direct ratios: the profiler slows some code more than the rest, so a share isn't the part of the original's time a port can save.

| # | function | total | self | calls | outcome |
|---|---|---|---|---|---|
| 1 | `api.server.middleware.requireJwtAuth.requireJwtAuth` | 3.6% | 0.0% | - | portable, not ported |
| 2 | `packages.api.dist.index.runWithTenantContext` | 2.9% | 0.0% | - | portable, not ported |
| 3 | `packages.api.dist.index.countFormattedMessageTokens` | 1.5% | 0.0% | - | ported and enabled |
| 4 | `packages.api.dist.index.maybeRefreshCloudFrontAuthCookiesMiddleware` | 1.3% | 0.0% | - | too small to matter (1.3% of the run, 2% needed) |
| 5 | `packages.data-schemas.dist.index.runAsSystem` | 0.7% | 0.0% | - | too small to matter (0.7% of the run, 2% needed) |
| 6 | `packages.api.dist.index.buildRequestContext` | 0.3% | 0.0% | - | too small to matter (0.3% of the run, 2% needed) |
| 7 | `packages.api.dist.index.capabilityContextMiddleware` | 4.0% | 0.0% | - | does I/O: worker_threads.isMainThread |
| 8 | `packages.api.dist.index.attachAuditPolicy` | 3.9% | 0.0% | - | method or nested function (top-level functions and static methods only for now) |

28 more functions from the scan ranked lower.

The original code stays in place: set `FAST_ANYTHING_DISABLE=1` to run it, or `fast-anything disable <id>` to remove the switch.

<sub>Made with [fast-anything](https://github.com/EL4CTEO/fast-anything)</sub>
