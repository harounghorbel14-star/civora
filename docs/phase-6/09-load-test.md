# 09 — Load test (P6-T3), indicative; P6-AC3 under load

| | |
|---|---|
| Date | 4 Dec 2026 |
| Specification items | P6-T3: "load test (e.g. 200 concurrent officers, 5,000 submissions/hour per cell [A])" ([00 §1](00-phase-6-start-and-specification-audit.md)). P6-AC3 measured under load: doc [06 §5](06-notifications.md) left that to week 10 |
| Where it ran | Q6-6 ([00 §3](00-phase-6-start-and-specification-audit.md)) proposes CI runners against a dev-cell core, with the result labelled indicative; the choice is the founder's. Runs 1 and 2 ran in a 4-CPU cloud development container. Run 3 ran on a GitHub runner, as the `load-test` job of the nightly workflow (§8) |
| Result | **INDICATIVE, not a measurement of production capacity.** Three runs at the specified load (200 officers working at once, 5,000 submissions an hour), 10 minutes each. In all three: **no error, no unexpected refusal, nothing lost, every sampled event chain intact**; median answers of 3 to 17 ms. The citizen saw every status change on the request at once and in the inbox within about 2 s (P6-AC3, §4). Run 1 had a slow tail: about 1 % of officers' writes took around 2 s, at most 2.6 s. Runs 2 and 3 were instrumented to find it and did not reproduce it: no request over 75 ms. **Its cause is not established** (§5) |
| Data | Synthetic only (ADR-025): a synthetic institution, synthetic officers and citizens, the synthetic birth extract case type of the TN pack |

## 1. What the test does

The tool is `services/core/src/tools/load-test.ts`. The workload it runs is a profile,
`services/core/load/birth-extract.json`. Case types are configuration (P6-AC1), so the case type is named in the
profile, never in the code; its states, public statuses and reason codes are read from the country pack.

1. **A cell of its own.** A fresh database, migrated. The core as its own process (`dist/src/main.js`), connected as the
   request role `civora_core_app` like a cell, with its timers on: the outbox relay and notifications every 2 s, the
   deadline sweep every 60 s. Tokens are signed the way Keycloak signs them, with a local key (no Keycloak). Files go
   to the filesystem object store. **No e-mail or SMS is sent**: the core reads a citizen's address from Keycloak,
   which is not there, so only the in-app message is produced.
2. **A synthetic institution.** 10 offices, one area each; the case type offered; 200 officers spread over them and one
   supervisor per office; 400 requests waiting before the window opens.
3. **The window: 30 s of warm-up, then 600 s measured.**
   - Citizens (3,000 of them) submit at 5,000 an hour, as Poisson arrivals (an open loop: they do not wait for the
     system). Each then reads the request and the list of their requests.
   - Each officer works in a closed loop with an exponential think time of 5 s on average: read the unassigned queue,
     claim a case, open it, start the review, then approve and mark it delivered. One time in ten the officer asks for
     a correction with a reason instead.
   - Each supervisor reads the office dashboard every 30 s.
   - **The P6-AC3 probe**, every 30 s: a new citizen files a request at a probe office whose only officer claims it and
     starts the review. The time until the citizen sees the new status on the request, and the message in the inbox, is
     measured. Both are polled every 100 ms, so the figures are upper bounds.
4. **Afterwards.** Every accepted request is in the database. The event chain of a sample of 60 cases is intact.

"200 concurrent officers" here means 200 officers signed in and working at the same time at a human pace, not 200
requests in flight at every instant. Latencies are measured by the client per operation. "Errors" are 5xx answers and
failed connections. A `409` on a claim is the expected answer when two officers take the same case at once, counted
apart. Any other 4xx counts as unexpected. **The run fails** on any error, any unexpected 4xx, a lost request, a broken
chain, or a probe the citizen did not see within a minute.

## 2. The machine

| | |
|---|---|
| CPUs, memory | 4 (Intel Xeon @ 2.30 GHz), 15.7 GiB |
| Software | Node 22.23.5; PostgreSQL 16 in a container, default settings |
| Shared | **The load generator, the core and PostgreSQL share the machine.** Nothing sits between the client and the core: no gateway, no TLS, no Keycloak |

This is why the result is indicative. A cell has several core instances behind a gateway, a database on its own
hosts, and real network paths between them (Phase 2 docs). None of that is measured here.

## 3. Results

Three runs with the same settings, on 4 Dec 2026. Runs 1 (21:03 UTC) and 2 (21:20 UTC) ran in the development
container of §2. Run 3 ran on a GitHub `ubuntu-24.04` runner (4 CPUs, AMD EPYC 7763, 15.6 GiB), the nightly job on
commit `9d7564b`, with PostgreSQL 16 as a service. Runs 2 and 3 also recorded every request over 500 ms with its time,
the event-loop delay of the generator and of the core, and the core's garbage collection. In run 2, PostgreSQL also
logged lock waits over 200 ms and statements over 400 ms (§5).

| | Run 1 | Run 2 | Run 3 (CI runner) |
|---|---|---|---|
| Requests in 600 s | 29,838 (49.7 a second) | 30,065 (50.1 a second) | 29,698 (49.5 a second) |
| Errors (5xx or no answer); unexpected 4xx | **0; 0** | **0; 0** | **0; 0** |
| Submissions accepted of sent (rate) | 871 of 871 (5,226 an hour) | 867 of 867 (5,202 an hour) | 833 of 833 (4,998 an hour) |
| Target for the window | 833 | 833 | 833 |
| Cases claimed; claims lost to a colleague (`409`) | 890; 84 | 879; 47 | 856; 46 |
| Delivered; corrections asked | 874; 99 | 864; 91 | 845; 98 |
| Core process: CPU on average; memory at most | 0.13 cores; 271 MiB | 0.12 cores; 267 MiB | 0.12 cores; 289 MiB |
| Database connections at most | 19 | 13 | 14 |
| **Nothing lost**: cases stored for accepted | 1,317 for 1,317 | 1,335 for 1,335 | 1,287 for 1,287 |
| **Event chains** intact, of a sample | 60 of 60 | 60 of 60 | 60 of 60 |
| Requests over 500 ms; slowest | not recorded; 2,639 ms | 0; 75 ms | 0; 74 ms |

Arrivals are random (Poisson), so the number submitted in a window varies around the target of 833.

Latency per operation, in milliseconds (client side):

| Operation | Count (run 2) | p50 | p95 | p99, run 2 | max, run 2 | p99, run 1 | max, run 1 |
|---|---|---|---|---|---|---|---|
| citizen: submit a request | 867 | 6.4 | 9.9 | 14.7 | 75 | 327 | 1,985 |
| citizen: read the request | 865 | 5.2 | 8.3 | 10.7 | 50 | 100 | 964 |
| citizen: list my requests | 865 | 2.7 | 4.6 | 7.9 | 15 | 18 | 581 |
| officer: read the queue | 22,391 | 6.5 | 10.5 | 14.8 | 75 | 22 | 1,842 |
| officer: claim a case | 926 | 12.1 | 19.1 | 26.8 | 44 | 2,186 | 2,318 |
| officer: open the case | 879 | 9.8 | 15.9 | 23.6 | 33 | 232 | 1,616 |
| officer: start the review | 879 | 11.8 | 18.4 | 25.8 | 59 | 194 | 2,321 |
| officer: approve | 816 | 13.0 | 19.4 | 23.8 | 41 | 1,927 | 2,638 |
| officer: mark delivered | 864 | 12.9 | 20.6 | 25.4 | 33 | 1,990 | 2,639 |
| officer: ask for a correction | 91 | 13.3 | 21.1 | 28.7 | 29 | 2,048 | 2,048 |
| supervisor: read the dashboard | 200 | 16.3 | 23.2 | 30.8 | 35 | 29 | 46 |

The p50 and p95 columns are run 2's. Run 1's medians are within 1 ms of them and its p95 within 7 ms, except for
claims (278 ms) and marking delivered (62 ms), §5. Run 3's medians are within 1 ms of run 2's and its p95 within
5 ms. In each window the officers claimed cases at least as fast as
citizens filed them. Most officer requests are reads of the queue, the way a queue page that refreshes would read it.

## 4. P6-AC3 under load

| | Run | Probes | Not seen within a minute | p50 | p95 | max |
|---|---|---|---|---|---|---|
| New status on the request | 1 | 18 | 0 | 17 ms | 25 ms | 25 ms |
| | 2 | 18 | 0 | 18 ms | 26 ms | 26 ms |
| | 3 (CI) | 18 | 0 | 17 ms | 20 ms | 20 ms |
| Message in the citizen's inbox | 1 | 18 | 0 | 1,997 ms | 2,030 ms | 2,030 ms |
| | 2 | 18 | 0 | 1,997 ms | 2,042 ms | 2,042 ms |
| | 3 (CI) | 18 | 0 | 1,991 ms | 2,010 ms | 2,010 ms |

The figures match the ones without load in doc 06 §5 for the request and the inbox. The status changes in the same
transaction as the step, so the request shows it at once. The inbox waits for the next run of the 2 s timer. Under
this load the citizen sees both **well within a minute**.

What this does not cover: e-mail and SMS, which were not sent under load (§1). Doc 06 measured them without load and
names their limits: a real provider's delay (none is chosen, Q6-4), and a send that fails the first time (its retry
comes after 30 s, then 60 s). The in-app message is not affected by either.

## 5. The slow tail

**What run 1 showed.** About 1 % of officers' writes (claim, approve, mark delivered, ask for a correction) took
around 2 s, up to 2.6 s. Their medians stayed at 13 ms. Reads were touched less: the queue's p99 was 22 ms, and its
slowest read took 1.8 s. The claim's p95 was 278 ms, against 19 ms in run 2. No request failed, and the probe office's
requests (about 400 of them) never took more than 29 ms.

**What was ruled out.**
- PostgreSQL checkpoints: the two during run 1 spread their writes over minutes, and their sync took 35 ms at most.
- A short run: 150 s at the same load, with lock-wait logging on, had no request over 49 ms.
- Run 2, the full 10 minutes with everything recorded. No request over 500 ms; the slowest took 75 ms. The core's
  event loop was never delayed by more than 55 ms, nor the generator's by more than 23 ms. Of the core's 668 garbage
  collections, none took 100 ms or more. PostgreSQL logged no lock wait over 200 ms and no statement over 400 ms.
- Run 3, on a CI runner: no request over 500 ms either (the slowest 74 ms); the core's event loop delayed 68 ms at
  most, the generator's 17 ms.

**Not established.** Run 1 had none of this instrumentation, so its tail cannot be explained after the fact. The
machine is a shared cloud container. Activity outside the test, such as CPU taken by other tenants of the host, would
fit what was seen, but that is a guess, not a finding. If the tail had been in the core's design, a lock or an
exhausted connection pool, runs 2 and 3 would most likely have shown it.

**What follows.** The load test now records this by default: slow requests with their time, both event loops, the
core's garbage collection. Every nightly run on CI (§8) will show whether the tail comes back. The core's case pool
holds 5 connections, with a 3 s wait for one. Under a larger load or a slower database it is the first limit to watch.

## 6. What this does not show

- **Production capacity.** One machine shared by the generator, the core and the database (§2). A cell's figures need
  its own hardware, the gateway, TLS and several core instances. That is a pilot-gate measurement, not this one.
- **The other journeys.** No document upload or malware scan, no appointment booking, no Workspace web pages, no
  sign-in through Keycloak. Each of those is tested for function elsewhere (docs 03, 05, 07, 08), not for load.
- **E-mail and SMS.** None were sent under load (§1), by simulated or real providers. Doc 06 times them without load
  through the simulated providers; real providers are not chosen (Q6-4).
- **Long runs.** Ten minutes. A soak test of hours, with the database growing and the deadline sweep finding work,
  has not been run.
- **Failure under load.** No database failover or core restart during the run. Those are tested without load
  (Phase 2 HA rehearsals; doc 06 for the relay).
- **A bigger database.** The run starts from an empty one and stores about 1,300 cases.

## 7. Found while building the test, and fixed

These were defects of the test tool, not of the core. Doc 10 §2 lists them too.

| What | Effect | Fix |
|---|---|---|
| The tool read the wrong table and the wrong field of a reason code | Its first run would have exercised nothing | Corrected before any run |
| The tool named a case type in the core's source | The AC1 test (doc 08 §3), which scans the source for case-type codes, failed | The workload moved to a profile file; the rest is read from the pack |
| The tool started the core as the database owner | The owner bypasses row-level security; every officer's `/v1/me` answered with the same person and the setup failed | The core now runs as `civora_core_app`, as in a cell |

## 8. Running it

```
pnpm build
TEST_DATABASE_URL=postgres://… LOAD_OUT=/some/dir pnpm --filter @civora/core run load:test
```

Settings, with their defaults: `LOAD_OFFICERS` 200, `LOAD_OFFICES` 10, `LOAD_SUBMISSIONS_PER_HOUR` 5000,
`LOAD_DURATION_SECONDS` 600, `LOAD_WARMUP_SECONDS` 30, `LOAD_THINK_MS` 5000, `LOAD_BACKLOG` 400, `LOAD_CITIZENS` 3000,
`LOAD_PROBE_SECONDS` 30, `LOAD_PROFILE` `load/birth-extract.json`. The database user must be allowed to create a
database; the run drops it at the end. Results go to `LOAD_OUT`: `load-result.json`, `load-result.md` and the core's log.

**On CI.** The nightly workflow has a `load-test` job with the defaults above, on a GitHub `ubuntu-24.04` runner with
PostgreSQL 16 as a service. It keeps the results as an artifact for 30 days. Its first run, on commit `9d7564b`,
passed: run 3 of §3.
