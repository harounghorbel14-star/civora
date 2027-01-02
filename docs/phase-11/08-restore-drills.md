# 08 — Restoring the databases, and what going back in time undoes

| | |
|---|---|
| Date | 2 January 2027 |
| Work package | 7, first half (P11-D3). The second half, losing the key service, the object store and guide-ai while in use (P11-T4), is a separate change |
| Status | Run on synthetic data in containers, every night. **Not run in a hosted cell, nor with the people the runbooks name.** S7-13 stays open |

## 1. What the drill does

`infra/tests/restore-drills/run.sh`, about 15 seconds for the four databases at once, once the services are built:

1. Starts each database with the cell's roles and the real migrations, and writes data through the services' own code.
2. Takes a backup while the server works, writes more, and notes the time: **the chosen moment**.
3. Makes the changes people would hate to lose: a consent withdrawn, a mandate cancelled, a credential revoked, a history deleted, an agent stopped, a fee corrected.
4. Kills the server and removes its disk.
5. Restores it twice: to the latest point, and to the chosen moment.
6. Compares every row, role, right, rule and function with what was there, and lets the services' code use the result.
7. Runs the steps of the runbooks that follow a restore, and checks that they make it safe.

## 2. Results

| Database | To the latest point | To the chosen moment |
|---|---|---|
| `pg-core` | Identical | Identical; rows of other people stay hidden |
| `pg-health` | Identical; the access log and its signed checkpoints verify | The same; encrypted notes open with the health key and with no other |
| `pg-public` | Identical; both signatures valid | Identical; the Guide finds the same passages, by meaning and by words |
| Guide store | Identical | Identical; a conversation opens with its own secret only |

The check can fail. With a piece of the archived log taken away, a restore to a moment refuses to start. A restore to the latest point **starts all the same, with less data and no error**. The comparison finds it, and so does the time in the server's log. The database runbook now says to read it.

## 3. What was found

| # | Finding | Severity | Status |
|---|---|---|---|
| S11-16 | **After a restore to a moment in the past, withdrawn consents to health data were open again, and the runbook could not have found them.** R-6 relied on the copies in Medplum, whose database is on the same server and goes back too. In the Guide's store, histories that people had deleted came back, and an agent stopped by the operator answered again | Medium | Closed, 2 January 2027 |
| S11-17 | **After such a restore, a cancelled mandate lets the other person act again, and a revoked credential reads as valid to every verifier.** Credentials issued since are unknown to the core. Nothing lists what was undone | Medium | Open |
| S11-18 | **The key service's hourly backup exists on paper only.** Phase 2 plans encrypted snapshots at two sites; no job makes them and none was ever restored. Without the key service, the encrypted notes of `pg-health` cannot be read from a perfect backup | Medium | Open |

Nothing is deployed and no real data was ever held, so nobody was affected. The severities are engineering's proposal.

**S11-16 is closed by two steps that run before the services start.** For health, every open consent ends, and each patient sees why and may give it again. In the Guide's store, every kept history is deleted and every agent stops until the operator resumes it. Both choose safety over convenience (**PROPOSED**: the founder may prefer otherwise). The corrected steps are in [R-6](../phase-7/11-health-security-runbooks.md) and the [database runbook](../phase-2/runbooks/database-operations.md) §8.

**S11-17 needs a decision.** The same way would end every mandate and suspend every credential of the country after one restore. Engineering recommends another: a small record of cancellations, written at once and kept outside `pg-core`, and applied again after a restore. Until then the runbook says to keep the core stopped.

`pg-public` has the same weakness, without personal data: an old fee shown again carries a valid signature. The editors repeat their corrections from their own records.

## 4. Limits

- **PostgreSQL's own backup tools are used here**, not pgBackRest. That pgBackRest makes, encrypts and restores the backups, that a lost site is rebuilt and how much is lost are tested every night on `pg-core`'s role ([ADR-029](../phase-2/adr/ADR-029-backup-disaster-recovery-and-residency.md)).
- The drill closes the last piece of the log before the loss, so nothing is missing at the latest point. In a cell up to a minute can be.
- A row written in Medplum's database stands in for its copy of a consent; Medplum itself does not run here.
- The data is tiny: the times say nothing about a real restore.
- The consent and audit database holds nothing yet. Keycloak's database was not drilled: after a restore it has the same weakness, such as an account closed since. This belongs to S11-17.
