---
tracking_issue: LanternOps/breeze#14621
status: approved at Gate B, 2026-12-21 (decisions at the end of this document)
date: 2026-12-19
---

# Command reconcile on agent reconnect — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** a command handed to an agent is never lost across a connection drop and never runs twice:
the agent keeps every result until the server acknowledges it, keeps a durable record of the commands
it accepted, and on reconnect answers the server's reconcile request so that each in-flight row is
resolved early, and only a command the agent proves it never accepted is delivered again.

**Architecture:** two independent first steps (the agent keeps results until acknowledged; the API
stops answering a throwing local write as retryable `offline`). Then an agent command store (an
append-only, checksummed acceptance log plus the result files, under one private directory), sessions
and lineage, and a reconcile answerer that is inert until a server advertises `command_reconcile_v1`.
Then the server half behind the rollout switch `COMMAND_RECONCILE` (`off` | `canary` | `on`, default
`off`): delivery records keyed by agent session, a fenced request and answer exchange on the socket
owner, and one connection-bound re-send per command for types whose policy allows it. The simulator
gains an execution ledger that counts executions apart from deliveries, which is how "at most once"
is proved.

**Tech stack:** Go agent (`agent/internal/heartbeat`, `agent/internal/websocket`, new
`agent/internal/cmdstore`), Hono/TypeScript API, postgres.js + Drizzle, Redis, Zod in
`packages/shared`, the Go agent simulator (`agent/tools/agentsim`), Vitest (unit, contract,
integration), `go test -race`.

**Spec:** `docs/superpowers/specs/platform-ci/2026-12-19-command-reconcile-on-reconnect-spec.md`
(approved 2026-12-19, Gate A: all twelve recommendations). § numbers refer to it; "decision N" refers to
its §11.

**Written against:** `origin/main` at `8b9e591523` (2026-12-19). The spec's line references were
taken at `0f2244aa67`; none of the files they name changed between the two revisions (checked with
`git diff --stat`). Re-check every `path:line` before editing. API paths are relative to
`apps/api/src/` unless they start with another top-level directory.

**Evidence labels.** **verified**: the plan author re-read the lines at `8b9e591523`. **spec-verified**:
the spec author read them at `0f2244aa67` and the file is unchanged. **reported**: from a comment, an
issue or another document, not traced. **not checked**: an assumption the wave confirms first.

**Read before any wave:** `CLAUDE.md`, `docs/agents/testing.md`, `docs/agents/tenancy-rls.md` (DB
context rules), the spec. Agent waves: the `breeze-testing` skill's Go section. API waves that add a
migration: `apps/api/migrations/README.md`.

## Relation to existing plans and issues

- **Scale-out plan** (`docs/superpowers/plans/platform-ci/2026-12-16-api-scale-out-plan.md`, #13656).
  Its L2 gate keeps "no lost command" and is gated on this plan's LR1 (decision 10). Until LR1 passes,
  L2 records lost commands split by cause (never accepted, result lost, uncertain), using this plan's
  W4a ledger. This plan builds on scale-out W2a's per-agent presence epoch (`services/agentPresence.ts:7-50`,
  `AGENT_PRESENCE_EPOCH_KEY` at `:37`, verified) and the relay outcomes of its W2b.
- **#14534** (design note) and **#7365** (in-memory result tracker): W1 points the #7365 tracker at
  the on-disk entries. No other plan defines waves for this work.
- The feature is #14621; its waves are its sub-issues (GitHub is the source of truth for their state).
  Branches: `feature/14621-command-reconcile/wave-<sub-issue#>`; PR body `Closes #<sub-issue#>`.

## Global Constraints

- **Invariants (spec §3).** A command runs at most once per agent install. A finished command's result
  is never lost while the agent's disk survives, within the bounds below. A command the agent provably
  never accepted is delivered again within its original deadline. Anything uncertain is never re-sent
  and ends as today (stays `sent`, the reaper fails it at its deadline).
- **Agent-shipped code is the highest blast radius in this repository.** Every agent wave: red test
  first, `go test -race`, the crash-point tests listed in the wave, per-OS permission tests, Opus
  implementer, one independent review. Agent code reaches machines only at a fleet promote, after the
  release's own-tenant canary (agent version pin), and the pin is cleared at that promote (release
  skill, "Canary pins must be cleared at promote time").
- **Scope (spec §4.7).** Journalable commands only: UUID ids of non-ephemeral types
  (`command_journal.go:108-114`, spec-verified). Ephemeral types, the three desktop types that bypass
  dedupe and non-UUID ids never touch the store. `backup_run` results are kept until acknowledged but
  never reconciled (no row).
- **Bounds (spec §4.5, decisions 6, 7).** Unacknowledged results: 256 files, 64 MiB in total, 7 days.
  `acked` lines: 24 h, at most 20,000. `disowned` lines: 7 days. Lineage: the current session plus every
  session in the last 7 days, at most 256. Compaction at startup and past 1 MiB. Over the per-result
  wire budget: keep status, exit code and error, drop the bodies, note the drop in `error`. The
  status-only-at-rest type list starts empty.
- **Protocol limits (spec §5).** 100 commands per request, 5 requests per connection, answers valid for
  30 s, in-flight window 45 s, lost-heartbeat ask after 2 minutes. Budgets per API process: 20 requests/s
  (burst 50, overflow deferred up to 60 s at random), 10 re-sends/s. Agent replays: 10/s and 1 MiB/s.
  One re-send per command (decision 8); re-send only if `max(60 s, 10 % of the type's timeout)` remains.
- **No reconcile frame except the re-send carries a field named `id`.** An agent treats any frame with
  a non-empty `id` as a command (`agent/internal/websocket/client.go:825-836`, verified). The W3p
  contract test pins it.
- **Rollout switch (decision 9).** `COMMAND_RECONCILE` = `off` (default) | `canary` | `on`, and
  `COMMAND_RECONCILE_ORG_IDS` (comma-separated organization UUIDs, used only at `canary`). It follows
  the repository's rollout-switch pattern: environment read on every call, blank reads as `off`, a typo
  refuses the boot (`services/assistRollout.ts:1-60`, `config/validate.ts:1355-1368`,
  `services/backupProgressiveSeedingFlag.ts:8-15`, all verified), registered in
  `system/connections/internalEnvVars.ts` (pattern at `:131-140`, verified), `.env.example`, both
  compose files and the environment docs page. Promote = set `on` **and clear
  `COMMAND_RECONCILE_ORG_IDS` in the same change**.
- **No tenancy change.** `device_commands` is intentionally system-scoped with no `org_id`
  (`docs/agents/tenancy-rls.md:38`, verified; schema `db/schema/devices.ts:918-975`, verified). The
  precedent migration `2027-02-19-180000-device-commands-bitlocker-suspend.sql` (verified) states that
  no policy, cascade or export-policy change applies to a new column; W5b re-checks the device lists
  (`services/orgMergeRegistry.ts:73`, `services/deviceInstallBoundary/classification.ts:162`, verified)
  and changes nothing unless a contract test says otherwise. New Redis keys carry TTLs and are keyed by
  agent, session or command id, never by tenant.
- **Every agent send after commit, through `dispatchCommandToAgent`** (`services/agentCommandRelay.ts:701-711`,
  verified). A re-send is one more send.
- **Migrations.** Named to sort after the newest committed one (at `8b9e591523`:
  `2027-02-23-100300-patch-version-holds.sql`, verified; re-check at write time), idempotent, DDL only.
- **Public repository.** No hostnames, addresses, regions, customer or environment names in code,
  docs, PRs or lab reports. Lab numbers go on #14621 as numbers only.

## Review Focus

Inputs a happy-path test does not reach. Each has a test in the wave named.

1. **One command id arriving on the WebSocket and in a heartbeat response at the same moment**, with
   the pool full on one of them. Exactly one execution; the other path answers as a duplicate; the
   pool-reject path never runs it either. (W3b, Task 2)
2. **A disk that fills between two commands.** The reserve is released once, cleanup commands are still
   accepted, then further journalable commands answer `acceptance_not_recorded` and nothing runs;
   when space returns the reserve is recreated. A read-only remount mid-run behaves the same. (W3a
   Task 3, W3b Task 3)
3. **An agent downgraded or upgraded with unacknowledged results on disk** (the agent rollback command
   exists, `AGENT_ROLLBACK_V1` in `services/commandOfflinePolicy.ts`, verified). No result is deleted
   by a version change; the older agent flushes them with its old rules. (W1 Task 5, Gate B 1)
4. **A reconcile answer that arrives after the agent's lease moved to another process**, and an
   answer replayed on a newer connection. Both are dropped; no row changes. (W5c Task 2)
5. **A re-send racing the reaper and a late real result.** The reaper's flip makes the re-send
   compare-and-set fail; a real result after the re-send is accepted once; the agent runs the id once.
   (W5c Task 4, W4b ledger)
6. **Two agent processes with copies of one store under one identity** (a copied disk or cloned VM),
   both connected. No re-send while the other session's connection has not ended. (W5c Task 3, LR2)

---

## Waves

"Side" is where the code runs. "Agent" waves ship to customer machines.

| Key | Side | Title | Depends on (merged) | Model | Lab gate |
|---|---|---|---|---|---|
| W1 | Agent (+ API pin tests) | Results kept until acknowledged | — | Opus (agent); Sonnet (API pin tests) | agent release canary; LR2 item 1 |
| W2 | API | A throwing local write answers `indeterminate`, not `offline` | — | Sonnet; Opus review | none |
| W3p | Shared + agent types | Protocol freeze: wire shapes, constants, golden fixtures | — | Opus | none |
| W3a | Agent | Command store core: log, checksums, header, sessions and lineage, compaction, damage, reserve, permissions (library, not wired) | — (merges after W1) | Opus | none |
| W3b | Agent | Store wired into every intake path: store lock, durable dedupe, pool-reject results, journal fold-in, session header | W1, W3a, W3p | Opus | agent release canary; LR2 |
| W3c | Agent | Reconcile answerer: hello, answers, `disowned`, re-send acceptance, paced replay | W3b, W3p | Opus | LR1, LR2 |
| W4a | Simulator | Execution ledger, fault injection, recorder series (works against today's server) | — | Sonnet; Opus review of the ledger | LR0 |
| W4b | Simulator | Store model with the real answer rules, session header, reconcile frames | W3p, W4a | Opus (store model); Sonnet (frames, recorder) | LR1 |
| W5a | API | Rollout switch, session header capture, delivery and session records, connect-time open-rows flag (inert) | W3p | Opus; Sonnet (switch scaffolding) | none |
| W5b | API | `redelivered_at` migration and the re-send policy registry with its contract test (inert) | — | Sonnet; Opus review of classifications | none |
| W5c | API | Hello, request, fencing, answers, connection-bound re-send, `fail_fast`, audit, metrics, budgets, lost-heartbeat sweep, old-agent test | W2, W3p, W5a, W5b | Opus | LR1 |
| W6 | Lab + docs | LR1 simulator gate, LR2 real-agent pass (owner gate), operator docs | W3c in a release build, W4b, W5c | operator; Sonnet (docs) | **is** the gate |

### Sequencing and parallel groups

1. **Group A, now, all from `main`, file-disjoint:** W1, W2, W3p, W3a, W4a, W5b. W1 and W2 each ship
   alone (see their waves). W3a creates files only in the new `agent/internal/cmdstore` package; it
   merges after W1 only because W3b needs both.
2. **Group B, after W3p:** W5a and W4b (W4b also needs W4a). **After W1 + W3a:** W3b.
3. **Group C:** W3c after W3b. W5c after W2, W5a, W5b.
4. **LR0** (baseline) may run as soon as W4a merges, against the current release.
5. **W6** after an agent release build carries W3c (lab only, not promoted), W4b and W5c are merged.

### File ownership (shared hot files)

- `agent/internal/heartbeat/heartbeat.go`: W1 (result write and REST acknowledgement, `:1834-1847`,
  `:2032-2059`, `:8100-8140`), W3b (intake, `:6664-6685`, `:8192-8293`, `:8546-8580`), W3c (hello on
  `OnConnected`). Merge order W1 → W3b → W3c.
- `agent/internal/websocket/client.go`: W1 (`ack` hook, `:795`), W3b (session header on the upgrade),
  W3c (reconcile frames beside `:781-821`). Same order.
- `routes/agentWs.ts`: W5a (header capture at upgrade, delivery record in `writeCommandFrame`
  `:6031-6043`, open-rows flag beside `hasBackupCatchUp` `:3753-3763`, capability list `:215`), W5c
  (frame handlers; it puts them in a new `routes/agentWsReconcile.ts` and adds only the dispatch lines
  to `agentWs.ts`). Merge order W5a → W5c.
- `services/agentCommandRelay.ts`: W2 only.
- `services/commandDispatch.ts`: W5a (heartbeat-claim delivery record, `:639-661`).

### Release ordering

| Step | Requires in a release | Effect on machines and servers |
|---|---|---|
| R1 | W1 (agent), W2 (API) | W1 reaches machines at that release's fleet promote, after the own-tenant agent canary; the pin is cleared at the promote. W2 is live on deploy. |
| R2 | W3a, W3b, W3c (agent); W5a, W5b, W5c (API, switch `off`) | Agents get durable dedupe and pool-reject results at fleet promote; the answerer stays inert because no server advertises the capability. Servers record nothing (switch `off`). **Minimum agent version for reconcile = the R2 agent release**, recorded in the release notes and the lab report; nothing checks it (the hello decides per connection). |
| R3 | none new: LR1 passed on release builds, LR2 passed (owner gate) | `COMMAND_RECONCILE=canary` with `COMMAND_RECONCILE_ORG_IDS` = the canary organizations (Gate B 3), in one region: our own tenant for 7 days, then one consenting customer organization added for 7 more. Pass: zero duplicate executions in the audit of re-sends, no `acceptance_not_recorded` spike, answer distribution as in LR1. |
| R4 | none new | `COMMAND_RECONCILE=on` per region **and** `COMMAND_RECONCILE_ORG_IDS` cleared in the same change. |
| R5 | the default flip in `config/validate.ts` | Self-hosted installs get `on` by default in a later release; the release notes name the minimum agent version. |

The agent canary in R1 and R2 is the release skill's own-tenant canary: the canary organizations are
pinned to the release with the organization agent version pin
(`organizations.settings.defaults.agentVersionPins`, `routes/orgs.ts:259-262`, `routes/agentVersions.ts:729`,
verified), soaked, then the fleet is promoted and **the pins are cleared in the same session**. The
server canary in R3 is the rollout switch's organization list, cleared at R4. The two are separate
mechanisms; R3 is useful only for organizations whose agents already run the R2 release, which the R2
agent canary guarantees for the canary tenant.

### Mixed fleets (each row is asserted by a test in the wave named)

| Wave | Old agent, new server | New agent, old server | Test |
|---|---|---|---|
| W1 | Unaffected (agent-only change). | Replayed results are acknowledged: the WebSocket `ack` frame for every result recorded or ignored (`routes/agentWs.ts:4957-4963`, spec-verified) or HTTP 200 on the REST twin, including `{success:true}` for a row of an earlier install (`routes/agents/commands.ts:370-389`, verified). HTTP 404 (`:352`, verified) ends the entry as unknown. | W1 Task 1 (API pins), Task 4 (fake server without `ack`) |
| W2 | Unaffected (server-internal). | — | W2 Task 1 |
| W3b | — | The session header is an unknown header to an old server and is ignored; durable dedupe and pool-reject results work with any server. | W3b Task 4 (fake server) |
| W3c | Never sends a hello, so never receives a request (W5c). | The old server's welcome has no `command_reconcile_v1`, so no hello is sent; nothing else changes. | W3c Task 1 |
| W5a | A connection without the header is recorded as unknown, so its rows can never be re-sent. With the switch `off`, nothing is recorded and no delivery path changes. | — | W5a Task 2 |
| W5c | A socket that sends no hello receives no reconcile frame, and its `sent` rows are untouched until the reaper (spec §6.6). A re-send is never written to a connection other than the one that answered, so an agent downgraded mid-exchange never receives one. | — | W5c Task 1, Task 4 |

### Rollback, whole plan

- **Server first.** `COMMAND_RECONCILE=off` stops all reconcile work on the next connection: no
  capability, no hello, no request, no delivery records. Rows already re-sent keep `redelivered_at` and
  end as any `sent` row does. Nothing needs cleanup: Redis keys expire (deadline + 1 h, at most 25 h).
- **W2** reverts as one commit; the only effect of a revert is the old retry of a throwing local write.
- **Agent waves** roll back by promoting the previous agent release (or pinning organizations to it)
  and clearing pins afterwards. A downgraded agent ignores `commands/` and reads the result files with
  its old rules (Gate B 1 keeps them where an older agent looks). Re-upgrading imports again; a store
  whose header names another agent identity is moved aside (spec §4.4).
- **Never** drop the `redelivered_at` column in a rollback; it is additive and unread when off.

---

## Lab gates

All gates run in the perf lab on release builds. Numbers go on #14621 (numbers only).

| Gate | When | Topology | Agents | Measure | Pass |
|---|---|---|---|---|---|
| LR0 | after W4a | the current release, N = 2 API processes (scale-out W5a0 topology) | 1,000 | W4a ledger: executions and deliveries per command id; lost commands split by cause | none (baseline for decision 10 and #13656 L2) |
| LR1 | W6, after W3c (release build), W4b, W5c | N = 2 and N = 3, switch `on` | 1,000 and 2,000, steady command load | the spec §9.3 scenarios: kill one API process with commands in flight; restart one; rolling replacement with and without drain; kill simulated agents mid-command (store survives); simulated reinstall (store lost). Plus §9.4: requests/s and deferrals per process, answer distribution, re-sends, `fail_fast`, reconnect-to-resolution time, extra transactions/s, reconcile and replay frames/s, store size and `fsync` per command | **0 lost commands and 0 duplicated executions in every repeat** (three repeats). `indeterminate` reported, never a pass; only the reinstall scenario may produce it. Transport duplicate deliveries reported separately. |
| LR2 | W6, after LR1 | one API with switch `on`, real agents | one Windows, one macOS, one Linux machine | see W6 Task 2 | **owner gate**: the owner schedules the machines and signs the report |

LR1 counts at-most-once from the W4 ledger: `executions[id] > 1` is a failure whatever the transport
did; `deliveries[id] > executions[id]` is reported as transport duplication only.

---

## W1 — Results kept until acknowledged

**Goal:** every journalable result (and `backup_run`) is on disk, `fsync`ed, before it is handed to the
socket or REST, and is deleted only when the server acknowledges it. Every reconnect replays the
unacknowledged ones, paced. Useful alone with any server: it closes the result-loss window of spec §2.3.

**Files (agent):** rename `agent/internal/heartbeat/backup_result_outbox.go` → `result_outbox.go`
(+ test), type `backupResultOutbox` → `resultOutbox`; modify `agent/internal/heartbeat/heartbeat.go`
(result hand-off `:1834-1847`, `:2032-2039`, flush on connect `:2054-2059`, REST submit `:8100-8140`,
the WS-plus-REST twin `:8236-8242`); `agent/internal/websocket/client.go` (`ack` handling `:795`, add an
`OnResultAcked func(commandID string)` hook); `agent/internal/websocket/result_resend.go` (`:36-61`,
`:276-319`: the tracker holds a command id and reads the entry from the outbox);
`agent/internal/heartbeat/command_journal.go` (`Recover(outbox *resultOutbox)`, `:237`).
**Files (API, tests only):** `__tests__/integration/commandResultReplay.integration.test.ts`.

**State added:** outbox entries now live until acknowledged; bounds 256 files / 64 MiB / 7 days.
**State removed:** delete-on-queue in `Flush` (`backup_result_outbox.go:226-247`, verified); the
in-memory copy of a result inside the #7365 tracker.

**Decided here:**

- Location and envelope stay as today: `<root>/outbox/`, `{enqueuedAt, result}` (`:20-40`, verified),
  so an older agent reads them after a downgrade (Gate B 1, recommended (b)). An `ackRequired` field is
  not needed: presence of the file is the state.
- No durable root (today's temp fallback, `:254-266`, verified): behave exactly as today (decision 1:
  no temp store for the new behaviour). Logged once.
- What acknowledges an entry: the `ack` frame; REST 2xx; REST 404 (the row does not exist: deleted,
  counter `result_dropped_unknown_total`). REST 403 (drain or role) and 5xx keep the entry.
- Over 64 MiB in total: strip the bodies of the oldest entries first (status, exit code, error kept,
  note in `error`); over 256 files or 7 days: evict non-UUID entries first, then the oldest (today's
  order), each with a log line and counter.

### Task 1: Server tolerance pins (API, Sonnet) — PARALLEL with Tasks 2–5

Pins today's server behaviour W1 relies on; these pass on `main`. If one fails, W1 stops and the plan
is amended.

- [ ] Write, in `__tests__/integration/commandResultReplay.integration.test.ts` (real Postgres, the
  harness of the existing `commandResult*` integration tests, not checked which one): `the same
  command_result twice on one socket records one terminal row and answers ack both times`; `a result
  for a row already terminal is acked and changes nothing, runs no per-type handler and queues no
  follow-up` (not checked today: the spec calls the duplicate harmless, spec §10; this test proves it);
  `the REST result twice answers 200 twice and records one terminal row`; `a REST result for an
  earlier incarnation's row answers 200 {success:true}`; `a REST result for an unknown id answers 404`;
  `two identical results on two sockets of one agent record one terminal row` (copied disk).
- [ ] Run the file alone with the single-file integration command in `docs/agents/testing.md` (not a
  `--filter … test -- --run` path filter, which is a substring match). Expected: PASS on `main`.
- [ ] Commit `test(api): pin duplicate result acknowledgement (#14621 W1)`.

### Task 2: Write before hand-off, delete on acknowledgement

- [ ] Red, `result_outbox_test.go`: `TestPutFsyncsFileAndDirectoryBeforeReturning` (fault hook records
  the order: write temp, fsync, rename, fsync dir); `TestFlushNoLongerDeletesOnSend`;
  `TestAckDeletesEntry`; `TestRest404DeletesAndCounts`; `TestRest403And5xxKeepEntry`;
  `TestBoundsStripBodiesPastTotalBytes` (64 MiB); `TestBoundsEvictNonUUIDFirstThenOldest` (256 files);
  `TestEntriesOlderThanSevenDaysAreDropped`; `TestNoDurableRootKeepsTodaysBehaviour`;
  `TestStatusOnlyAtRestTypeKeepsStatusExitCodeAndErrorOnly` (decision 6: the list
  `statusOnlyAtRestTypes` ships empty; the test injects one type); `TestStatusOnlyAtRestListShipsEmpty`.
- [ ] Implement `(*resultOutbox) Put(res websocket.CommandResult) error`, `Ack(commandID string)`,
  `Replay(send func(websocket.CommandResult) error, p pacer)` (no delete), `Get(commandID string)
  (websocket.CommandResult, bool)`; `pacer` allows 10 results/s and 1 MiB/s.
- [ ] Wire: every journalable result (and `backup_run`) goes through `Put` before `SendResult` or the
  REST submit; `OnResultAcked` and REST outcomes call `Ack`; `OnConnected` calls `Replay`.
- [ ] Green with `go test -race ./internal/heartbeat/ ./internal/websocket/`; commit
  `feat(agent): keep command results until the server acknowledges them (#14621 W1)`.

### Task 3: #7365 tracker reads from the outbox

- [ ] Red, `result_resend_test.go`: `TestTrackerResendsFromDiskEntry`; `TestTrackerStopsAfterThreeAttempts`
  (unchanged cap); `TestReconnectReplayDoesNotCountAgainstTrackerCap`; `TestAckClearsTrackerAndOutbox`.
- [ ] Implement; the tracker keeps ids and attempt counts only. Commit.

### Task 4: Mixed-fleet and crash points

- [ ] Red, against the package's fake server (pattern of existing websocket client tests, not checked
  which): `TestOldServerWithoutAckFrameIsAcknowledgedByRest`; `TestReplayAfterReconnectIsPaced`.
- [ ] Red, crash points, each by a re-exec helper process killed with SIGKILL (Windows:
  `TerminateProcess`) at a named fault point, then the store reopened: `TestKillAfterResultFsyncBeforeQueue_ResultReplayedOnce`;
  `TestKillBetweenExecuteAndResultWrite_JournalReportsInterrupted` (today's rule, unchanged);
  `TestKillAfterSocketWriteBeforeAck_ReplayedAndAcked`; `TestDiskFullOnResultWrite_DeliveredDirectly_JournalKept`;
  `TestDamagedEntryMovedAsideOthersReplayed` (truncated JSON, wrong command id inside);
  `TestCopiedOutboxOnTwoProcessesReplaysBoth` (the API pin in Task 1 proves one terminal row);
  `TestReenrolledAgentDropsEntriesAnsweredStale` (fake server answers 200 `{success:true}`).
- [ ] Green; commit.

### Task 5: Permissions and downgrade

- [ ] Red: `TestOutboxDirIs0700Files0600` (`_unix_test.go`, owner is the process user);
  `TestOutboxDirAclSystemAndAdministratorsOnly` (`_windows_test.go`, using
  `securefs.PrivateDirSecurityAttributes` and `securefs.VerifyPrivateDir`, `agent/internal/securefs/path_windows.go:263`,
  `:377`, verified to exist; their exact ACL not checked); `TestExistingOutboxDirPermissionsTightenedOnStart`;
  `TestEnvelopeReadableByPreviousReleaseDecoder` (decode with a frozen copy of today's struct).
- [ ] Implement with `securefs.EnsurePrivateDir` / `CheckPrivateDir` (`path.go:32`, `:38`, verified to
  exist). If permissions cannot be set, log and keep today's behaviour.
- [ ] Add `./internal/heartbeat` cases to the **Test Agent (Windows)** job, which runs listed packages
  and tests only (`.github/workflows/ci.yml:2691+`, verified). Commit.

**Old agent / old server:** table "Mixed fleets". **Minimum agent version:** none (agent-only).
**Server switch:** none; the agent release canary is the gate. **Release:** R1. **Rollback:** promote
the previous agent release; entries stay readable by it (Task 5). **At most once:** results only; no
command is run by this wave (`TestKillAfterSocketWriteBeforeAck_ReplayedAndAcked` asserts the executor
ran once).

### Execution split and parallelism (W1)

PARALLEL GROUP 1: Task 1 (**Sonnet**, API tests) ‖ Task 2 (**Opus**). Then Tasks 3, 4, 5 (**Opus**;
Task 5's Windows CI edit may go to **Sonnet**). One PR. Lab: covered by the R1 agent canary and LR2
item 1.

## W2 — A throwing local write answers `indeterminate`

**Goal:** the local fast path answers a `write_failed` socket write `indeterminate` and keeps the
claim, as the relay consumer already does (`jobs/agentCommandRelayWorker.ts:237-256`, verified). Today
it answers `offline` (`services/agentCommandRelay.ts:742-746`, verified: the `default` branch takes
`write_failed`), which releases the claim, and `commandQueue` retries up to 3 times
(`services/commandQueue.ts:1983-2013`, verified), so a frame that may have been written is written again.
Useful alone: it removes a double-write path with or without reconcile.

**Accepted cost (stated in the PR):** until W5c is on, a row whose local write threw waits for its
deadline instead of being retried. `writeCommandToLocalSocket` writes only to an OPEN socket and the ws
library discards writes to a closing one without throwing (`routes/agentWs.ts:5986-5994`, verified), so
`write_failed` is rare; the relay path already behaves this way.

**Files:** modify `services/agentCommandRelay.ts` (`:725-750`), `services/metricsRegistry.ts` (one
counter); tests `services/agentCommandRelay.test.ts`, `services/commandQueue.test.ts` (not checked: the
existing test files' names).

### Task 1

- [ ] Red: `a local write_failed answers indeterminate`; `a local write_failed keeps the delivery claim
  and the row stays sent`; `commandQueue writes a command once when the local write throws` (spy on
  `writeCommandToLocalSocket`: one call); `a local not_connected still answers offline and is retried`
  (regression); `a local refused still answers offline`; `the outcome counter records local_write_failed`.
- [ ] Implement: `case 'write_failed': return { status: 'indeterminate' };` before `default`, plus the
  counter. No other caller changes: every caller already maps `indeterminate` through
  `dispatchDisposition` to `uncertain` (`:262-278`, verified).
- [ ] Green; commit `fix(api): a throwing local command write is indeterminate, not offline (#14621 W2)`.

**Old agent / old server:** server-internal; agents see at most fewer duplicate frames. **Minimum agent
version:** none. **Server switch:** none, because it aligns the local path with the shipped relay rule
and a switch would keep a known double-write path reachable. **Release:** R1, live on deploy.
**Rollback:** revert the commit. **At most once:** `commandQueue writes a command once when the local
write throws`.

### Execution split and parallelism (W2)

One task, **Sonnet**; **Opus** reviews the disposition mapping. Independent of every other wave.

## W3p — Protocol freeze

**Goal:** one definition of the wire shapes of spec §5 that the agent, the simulator and the API test
against. No behaviour.

**Files:** create `packages/shared/src/validators/commandReconcile.ts` (+ test, exported from the
package index), `agent/internal/websocket/reconcile_frames.go` (+ test), fixtures
`agent/internal/websocket/testdata/reconcile/*.json` (hello, request, answer, re-send frame), read by
both the Go test and the TS test (repository-relative path).

**Produces:**

- TS: `COMMAND_RECONCILE_CAPABILITY = 'command_reconcile_v1'`, `AGENT_SESSION_HEADER =
  'X-Breeze-Agent-Session'` (existing agent headers use the `X-Breeze-` prefix, verified),
  `RECONCILE_LIMITS = { commandsPerRequest: 100, requestsPerConnection: 5, answerTtlMs: 30_000,
  inFlightWindowMs: 45_000, lostHeartbeatAskAfterMs: 120_000 }`, `reconcileHelloSchema`,
  `reconcileRequestSchema`, `reconcileAnswerSchema` (states `running | finished | never_accepted |
  indeterminate`), `redeliveryOfSchema` (UUID).
- Go: `ReconcileHello`, `ReconcileRequest`, `ReconcileAnswer`, `ReconcileAnswerItem`, the same constants,
  and `Command.RedeliveryOf string \`json:"redeliveryOf,omitempty"\``.

### Task 1

- [ ] Red: `every fixture parses with the Zod schema` (TS) and `TestFixturesRoundTrip` (Go);
  `no reconcile frame other than the re-send has an id field` (both sides: the schemas are `.strict()`
  and the Go structs have no `ID`); `the hello carries protocol 1, storeId, sessionId, lineage of at
  most 256 and degraded`; `a request over 100 commands is refused by the schema`.
- [ ] Implement; commit `feat(shared): command reconcile wire shapes (#14621 W3p)`.

**Old/new mixes, switch, release, rollback:** none (types only). Ships in any release.

### Execution split and parallelism (W3p)

One task, **Opus** (it freezes the protocol). Merge first in Group A; W4b, W5a and W3c rebase on it.

## W3a — Command store core (library, not wired)

**Goal:** `agent/internal/cmdstore`, the durable acceptance log of spec §4.1–§4.5, with every damage
and disk rule, and no caller. Inert in the binary.

**Files:** create `agent/internal/cmdstore/` — `store.go` (open, header, lineage, lock), `log.go`
(append, CRC-32C per line, `fsync`, torn-tail truncation), `compact.go`, `reserve.go`, `perms_unix.go`,
`perms_windows.go`, `fault.go` (test-only fault points, compiled in with a build tag `cmdstore_faults`),
tests beside each.

**Produces:**

```go
type State string // "accepted" | "finished" | "acked" | "disowned"
type Store struct{ /* … */ }
func Open(root, agentID string, opts Options) (*Store, OpenReport, error)
func (s *Store) SessionID() string
func (s *Store) StoreID() string
func (s *Store) Lineage() []string
func (s *Store) Degraded() bool
func (s *Store) Lookup(id string) (Entry, bool)        // Entry{State, Type, DisownedFor string}
func (s *Store) Accept(id, typ string) error            // append + fsync; ErrNotDurable
func (s *Store) Finish(id string) error
func (s *Store) Acked(id string) error
func (s *Store) Disown(id, requestID string) error
func (s *Store) Close() error
```

`OpenReport` names what happened: `created`, `imported`, `torn_tail_truncated`, `damaged_moved_aside`,
`agent_changed`, `rotated`. The store lock (`sync.Mutex`) is exposed to W3b only through
`func (s *Store) Intake(id, typ, redeliveryOf string) (IntakeDecision, error)`, which does lookup and
append under the lock (W3b Task 1 defines the decisions; W3a implements `Accept` and the lock).

### Task 1: Log, header, lineage

- [ ] Red: `TestAppendIsDurableBeforeReturn` (fault point after write, before fsync: reopen shows no
  line); `TestEveryLineCarriesCRC32C`; `TestTornTailTruncated`; `TestDamagedMiddleMovesStoreAside`
  (`commands.damaged-<time>`); `TestUnreadableHeaderMovesStoreAside`; `TestAgentIDChangeStartsNewStore`
  (re-enrol); `TestNewStoreHasNewStoreIDAndOnlyCurrentSession`; `TestEachOpenAppendsSessionToLineageBeforeReturn`;
  `TestLineageKeepsSevenDaysAtMost256`; `TestNoClockUsedForCorrectness` (a clock jumped by ±30 days
  changes only `acked` expiry).
- [ ] Implement; commit.

### Task 2: Bounds, compaction, rotation

- [ ] Red: `TestAckedLinesExpireAfter24hOr20000`; `TestAcceptedAndFinishedNeverExpireByAge`;
  `TestDisownedLinesKeptSevenDays`; `TestCompactionAtStartupAndPast1MiB` (temp file, fsync, rename,
  fsync dir); `TestKillDuringCompactionLeavesOldOrNewLogNeverMixed`; `TestOverLineCapWithUnackedLinesRotates`
  (new store id, new lineage, never a silent drop).
- [ ] Implement; commit.

### Task 3: Disk full, reserve, permissions

- [ ] Red: `TestReserveIs1MiBAndRecreatedWhenSpaceReturns`; `TestAcceptOnFullDiskReleasesReserveAndRetriesOnce`;
  `TestAcceptFailsWithErrNotDurableAfterReserveGone`; `TestReadOnlyFilesystemIsErrNotDurableAndDegraded`;
  `TestDisownWriteFailureReturnsError`; `TestDirIs0700Files0600OwnedByProcessUser` (Linux, macOS);
  `TestDirAclSystemAndAdministratorsOnly` (Windows); `TestPermissionCheckFailureMeansNoStore` (Open
  returns `ErrNoDurableStore`; callers behave as today); `TestNoTempDirectoryFallback`.
  Disk full and I/O errors are simulated with fault points; a real full disk is LR2 item 3.
- [ ] Implement; add the package to **Test Agent (Windows)**; commit.

**Old/new mixes:** none (not wired). **Switch:** none. **Release:** any; inert. **Rollback:** revert.

### Execution split and parallelism (W3a)

Task 1 → Task 2; Task 3 PARALLEL with Task 2 (different files). **Opus** for all. Starts from `main` in
Group A.

## W3b — The store in every intake path

**Goal:** every journalable command is recorded `accepted` and `fsync`ed before it is queued or run, on
all three intake paths, under one store lock (spec §4.2). Durable dedupe replaces "dedupe in memory
only" for journalable types; a pool-rejected heartbeat command gets a failure result; the in-flight
journal is folded into the store; the agent sends its session id on the WebSocket upgrade and on every
heartbeat. Useful alone with any server.

**Files:** modify `agent/internal/heartbeat/heartbeat.go` (WS intake `:8192-8245`, pool check
`:8284-8293`, dedupe `:8516-8580`, startup `:1535`), `handlers_backup_verify_forward.go` (`:161-171`),
`command_journal.go` (retired: `Begin`/`End` become store calls; `Recover` becomes the store's
"accepted without result" rule), `agent/internal/websocket/client.go` (upgrade header),
the heartbeat HTTP client (header; not checked which file builds the request); create
`agent/internal/heartbeat/intake.go` (+ test).

**Consumes:** W3a `Store`, W1 `resultOutbox`, W3p `AGENT_SESSION_HEADER`, `Command.RedeliveryOf`.

**Produces:**

```go
type IntakeDecision int // Run, RunRedelivery, DuplicateRunning, ReplayResult, DuplicateDone, IgnoreDisowned, NotDurable
func (s *Store) Intake(id, typ, redeliveryOf string) (IntakeDecision, error)
```

### Task 1: Intake decision table

- [ ] Red, `intake_test.go`, one test per spec §4.2 row: `TestUnknownIdAcceptedDurablyThenRun`;
  `TestFinishedUnackedIdReplaysResultNotRun`; `TestAckedIdAnswersDuplicateNotRun`;
  `TestAcceptedIdAnswersDuplicateNotRun`; `TestDisownedIdRunsOnlyForBoundRedelivery`;
  `TestDisownedIdIgnoredForOtherRequestOrPlainDelivery` (no result, a log line, a counter);
  `TestNotDurableAnswersAcceptanceNotRecordedAndDoesNotRun`; `TestTypeMismatchForKnownIdIsNotRun`;
  `TestEphemeralAndDesktopBypassTypesNeverTouchStore`; `TestNonUUIDNeverTouchesStore`.
- [ ] Implement `Intake`; commit.

### Task 2: One lock across three paths (Review Focus 1)

- [ ] Red, `-race`: `TestSameIdOnWebSocketAndHeartbeatRunsOnce` (1,000 iterations, random order);
  `TestSameIdOnLifecyclePathAndWebSocketRunsOnce` (the pool-bypassing lifecycle commands,
  `heartbeat.go:6671-6677`, spec-verified); `TestPoolFullOnOnePathStillRunsOnceViaOther`;
  `TestHeartbeatCommandRejectedByFullPoolGetsFailureResult` (today: dropped, spec §2.1);
  `TestPoolCheckHappensAfterIntake` (today it happens before dedupe, `:8284-8293`).
- [ ] Wire all three paths through `Intake`; commit.

### Task 3: Crash points and journal fold-in

Each by the re-exec helper of W1 Task 4, killed at a fault point, then restarted:

- [ ] Red: `TestKillAfterAcceptFsyncBeforeQueue_ReportedInterruptedNeverRun`;
  `TestKillBetweenExecuteAndResultWrite_ReportedInterruptedNeverRerun`;
  `TestKillAfterResultFsyncBeforeFinishedLine_ResultWinsReplayed`;
  `TestKillAfterFinishedBeforeHandOff_Replayed`; `TestKillAfterAckBeforeAckedLine_ReplayedOnceMoreAndAcked`;
  `TestDiskFullAtAcceptance_CleanupStillAcceptedViaReserve` (Review Focus 2);
  `TestDamagedLogAtStartup_ResultsSalvagedAndReplayed_NewStore`;
  `TestCopiedStoreOnTwoProcesses_EachDedupesLocally` (no shared state assumed; rule 3 is the server's);
  `TestReenrolWithNewAgentIdStartsNewStore`; `TestExistingJournalAndOutboxImportedOnFirstStart`;
  every test also asserts the executor's call count per id is at most 1.
- [ ] Implement; delete the journal's own files after import; commit.

### Task 4: Session header and mixed fleet

- [ ] Red: `TestUpgradeRequestCarriesSessionHeader`; `TestHeartbeatRequestCarriesSessionHeader`;
  `TestNewSessionAfterRotationForcesReconnect` (spec §4.4 rotation row); `TestOldServerIgnoringHeaderChangesNothing`
  (fake server).
- [ ] Implement; commit.

**Old agent / old server:** table "Mixed fleets". **Minimum agent version:** none for this wave's own
behaviour. **Server switch:** none; the behaviour is agent-local and gated by the agent release canary.
**Release:** R2. **Rollback:** previous agent release; it ignores `commands/` and reads the outbox; its
journal directory is empty after import, so commands interrupted at the downgrade are not reported
interrupted by the older agent and end by timeout (stated in the release notes). **At most once:**
Task 2 and Task 3 assert the executor count.

### Execution split and parallelism (W3b)

Task 1 → Task 2 → Task 3; Task 4 PARALLEL with Task 3 (`client.go` and the heartbeat client only).
**Opus** for all. Lab: R2 agent canary; LR2.

## W3c — Reconcile answerer

**Goal:** an agent with a usable store sends `reconcile_hello` when, and only when, the welcome lists
`command_reconcile_v1`; answers `reconcile_request` from its store alone (spec §5.2 table), appending
and `fsync`ing `disowned` before any `never_accepted`; runs a re-send only when bound to that request;
replays unacknowledged results through the normal result path, paced. Inert until a server advertises
the capability.

**Files:** create `agent/internal/heartbeat/reconcile.go` (+ test); modify `client.go` (route the two
frame types beside `:781-821`; a `reconcile_request` has no `id`, so it is routed before the command
branch), `heartbeat.go` (`OnConnected`: hello then replay).

**Consumes:** W3p types, W3b `Store.Intake`.
**Produces:** `func answerReconcile(s *cmdstore.Store, req websocket.ReconcileRequest) websocket.ReconcileAnswer`.

### Task 1

- [ ] Red: `TestHelloOnlyWhenCapabilityAdvertised` (old server: no hello); `TestNoHelloWhenStoreMissingOrPermsFailed`;
  `TestHelloDegradedWhileStoreCannotWrite`; one test per answer row: `TestAcceptedAnswersRunning`,
  `TestFinishedOrAckedAnswersFinishedAndReplaysIfUnacked`, `TestAbsentIdDisownedThenNeverAccepted`,
  `TestAlreadyDisownedInEarlierRequestAnswersIndeterminate`, `TestDisownWriteFailsAnswersIndeterminate`,
  `TestTypeMismatchAnswersIndeterminate`, `TestNonJournalableAnswersIndeterminate`,
  `TestDegradedAnswersIndeterminateForAbsentIds`; `TestAnswerNeverRunsAnything` (executor count 0);
  `TestRedeliveryForThisRequestRunsOnce`; `TestLateOriginalAfterDisownIsIgnored`;
  `TestRedeliveryForOtherRequestIgnored`; `TestReplayPacedTenPerSecondOneMiBPerSecond`.
- [ ] Crash points: `TestKillAfterDisownFsyncBeforeAnswer_LaterAskAnswersIndeterminate`;
  `TestKillDuringReplay_ResumesWithoutDuplicateExecution`.
- [ ] Write every answer case above as a fixture under
  `agent/internal/websocket/testdata/reconcile/answers/` (store state, request, expected answer); W4b
  Task 1 reads the same files.
- [ ] Implement; commit `feat(agent): answer command reconcile requests from the command store (#14621 W3c)`.

**Old agent / old server:** table "Mixed fleets". **Minimum agent version:** this wave's release (R2)
is the minimum for reconcile. **Server switch:** the agent never sends a hello unless a server
advertises; servers advertise only with `COMMAND_RECONCILE` not `off` (W5c). **Release:** R2.
**Rollback:** server switch `off` first (no capability), then the agent if needed. **At most once:**
`TestAnswerNeverRunsAnything`, `TestRedeliveryForThisRequestRunsOnce`, `TestLateOriginalAfterDisownIsIgnored`.

### Execution split and parallelism (W3c)

One task, **Opus**. Lab: LR1 (with the simulator model checked against this code by W4b Task 1's shared
fixtures) and LR2.

## W4a — Simulator: execution ledger and faults

**Goal:** the simulator counts, per command id, deliveries and executions separately, injects transport
faults, and reports lost and duplicated executions. Works against today's server, which gives the LR0
baseline for decision 10.

**Files:** modify `agent/tools/agentsim/sim/agent.go` (command handling, dedupe `:492-542`,
spec-verified), `recorder.go`, `report.go`, `config.go`; create `sim/ledger.go`, `sim/faults.go` (+ tests).

### Task 1

- [ ] Red: `TestLedgerCountsDeliveriesAndExecutionsSeparately`; `TestDuplicateDeliveryOfSameIdIsNotADuplicateExecution`;
  `TestExecutionsGreaterThanOneIsReportedAsDuplicateExecution`; `TestLostCommandIsRowTimedOutWhileLedgerShowsFinishedOrNeverAccepted`
  (the ledger joins with the server's final row status read at the end of a run);
  `TestFaultDropCommandFrameAfterServerWrote`; `TestFaultDropResultAfterAgentWrote`;
  `TestFaultKillBetweenAcceptanceAndResult`; `TestReportSplitsLossesByCause` (never accepted, result lost,
  uncertain).
- [ ] Implement; commit `feat(agentsim): execution ledger and command faults (#14621 W4a)`.

**Shipped:** no (lab tool). **Mixes, switch, rollback:** none.

### Execution split and parallelism (W4a)

One task, **Sonnet**; **Opus** reviews the ledger's definitions of "lost" and "duplicate" against spec
§9.3. Group A.

## W4b — Simulator: store model and reconcile frames

**Goal:** per simulated agent, a store model with the real answer rules (sessions, lineage,
`disowned`), surviving socket drops and simulated restarts (new session), able to lose itself
(simulated reinstall); the session header; hello, request, answer, re-send and replay until acknowledged;
recorder series for each answer, re-sends, `fail_fast` and reconnect-to-resolution time.

**Files:** create `agent/tools/agentsim/sim/cmdstore_model.go` (+ test); modify `agent.go`, `ws.go`,
`transport.go`, `recorder.go`.

### Task 1: Store model (Opus)

- [ ] Red: the model answers every W3p fixture exactly as `answerReconcile` does
  (`TestModelMatchesAgentAnswerFixtures`: W3c adds the fixture cases, this test reads them);
  `TestModelSurvivesSocketDrop`; `TestRestartCreatesNewSessionInLineage`; `TestReinstallLosesStore`.
  The model is in memory (2,000 agents per load generator); it reports the store size and `fsync`
  count the real store would have, without writing files.
- [ ] Implement; commit.

### Task 2: Frames and series (Sonnet) — PARALLEL with Task 1 after the W3p rebase

- [ ] Red: `TestSessionHeaderOnUpgradeAndHeartbeat`; `TestHelloOnlyWhenCapabilityAdvertised`;
  `TestReplayUntilAck`; `TestRecorderSeriesPerAnswerResendFailFastAndResolutionTime`.
- [ ] Implement; commit.

**Shipped:** no.

### Execution split and parallelism (W4b)

PARALLEL GROUP: Task 1 (**Opus**) ‖ Task 2 (**Sonnet**). Group B.

## W5a — Rollout switch, session capture, delivery records (inert)

**Goal:** the server knows, from the first frame of a connection, which agent session it talks to, and
records every delivery of a command to a session, so that W5c can apply the belief rules of spec §4.3.
All of it runs only when `COMMAND_RECONCILE` is not `off` (and at `canary`, only for listed
organizations); with `off` it writes nothing.

**Files:** create `services/commandReconcileRollout.ts` (+ test), `services/commandDeliveryRecord.ts`
(+ test), `__tests__/integration/commandDeliveryRecord.integration.test.ts`; modify `config/validate.ts`,
`system/connections/internalEnvVars.ts`, `.env.example`, `docker-compose.yml`,
`deploy/docker-compose.prod.yml`, the environment docs page under `apps/docs/src/content/docs/deploy/`
(not checked: file name), `routes/agentWs.ts` (upgrade header, `writeCommandFrame` `:6031-6043`, onOpen
and onClose session markers, open-rows flag `:3753-3763`), `services/commandDispatch.ts` (heartbeat claim
`:639-661`), the HTTP heartbeat route (header; `routes/agents/heartbeat.ts`, not checked where the claim
result is returned), `db/` partial-index helper beside `deviceHasBackupCatchUp` (not checked: its file).

**Produces:**

```ts
type CommandReconcileStage = 'off' | 'canary' | 'on';
function commandReconcileStage(env?: NodeJS.ProcessEnv): CommandReconcileStage;
function commandReconcileEnabledForOrg(orgId: string, env?: NodeJS.ProcessEnv): boolean;
function parseAgentSessionHeader(value: string | undefined): string | null; // UUID or null
type CommandDelivery = { sessionId: string | null; epoch: number | null; transport: 'ws' | 'heartbeat'; atMs: number };
function recordCommandDelivery(commandId: string, d: Omit<CommandDelivery, 'atMs'>, ttlMs: number): Promise<void>;
function readCommandDeliveries(commandId: string): Promise<CommandDelivery[] | null>; // null = no record
function markAgentSessionConnection(agentId: string, sessionId: string, epoch: number, event: 'open' | 'closed'): Promise<void>;
function agentSessionEndedBefore(agentId: string, sessionId: string, epoch: number): Promise<boolean>;
function deviceHasOpenSentCommands(): SQL; // read in the connect path's one device read
```

`LocalCommandWrite` (`routes/agentWs.ts:5965`, verified) gains `'not_recorded'` (nothing written). The
local fast path maps it to `infrastructure_error`; the relay consumer releases its claim and acks
`offline`, as for its other nothing-written answers (`jobs/agentCommandRelayWorker.ts:249-255`, verified).

**Decided here (plan-level, consistent with spec §4.3):**

- A delivery record is a Redis list `cmd-reconcile:delivery:<commandId>`, one JSON entry per delivery,
  `atMs` from Redis `TIME` (one clock for every process), TTL = the row's deadline + 1 h (at most 25 h).
- Rule 3 is evaluated from session markers: `cmd-reconcile:session:<agentId>:<sessionId>`, a hash of
  `open:<epoch>` and `closed:<epoch>` written in onOpen and onClose with the connection's presence
  epoch. "Session S' ended before the answering connection took the lease" holds when every `open:<e>`
  of S' has a `closed:<e>` and every such `e` is lower than the answering connection's epoch. A null
  epoch on either side means not believed. A hard-killed API process writes no `closed` marker, so a
  session whose connection lived there is never believed ended: that is decision 12's accepted cost.
- A heartbeat delivery records `epoch: null` and its session; rule 3 for it uses the same markers.
- **The record is written before the hand-off**: before `ws.send` in `writeCommandFrame`, and before a
  claimed command is put in a heartbeat response. If the record cannot be written, the command is not
  handed over on that path: the WebSocket write answers `infrastructure_error` (nothing sent; the
  caller releases its claim as today) and the heartbeat leaves the command out of its response and
  releases its claim for the next heartbeat. A record for a hand-off that then failed only adds a
  delivery, which can only make the server more cautious. This applies only where the switch enables
  the organization; elsewhere nothing is recorded and nothing changes. Reason: a delivery the server
  failed to record could otherwise let it believe a `never_accepted` from a store that never saw that
  delivery.

### Task 1: Switch (Sonnet)

- [ ] Red: `blank or missing COMMAND_RECONCILE reads off`; `a typo refuses the boot`; `canary enables
  only listed organizations`; `a non-UUID entry in COMMAND_RECONCILE_ORG_IDS is ignored with one
  warning`; `on enables every organization and ignores the list`; `internalEnvVars lists both
  variables` (existing contract, not checked: its test name).
- [ ] Implement with the `assistRollout.ts` shape; docs page rows; commit.

### Task 2: Records (Opus)

- [ ] Red, real Redis: `a WebSocket write records the connection's session and epoch`; `a heartbeat
  claim records the session from the header`; `a connection without the header records sessionId
  null`; `an invalid header is treated as absent`; `a second claim after release to pending appends a
  second delivery` (`services/patchJobFinalizer.ts:369-388`, spec-verified); `the record expires at
  the deadline plus one hour`; `the record is written before ws.send`; `a failed record means no frame
  is written and the outcome is infrastructure_error`; `a failed record leaves the command out of the
  heartbeat response and releases its claim`; `with the switch off nothing is written and a Redis
  outage changes no delivery`; `with canary only listed organizations' deliveries are recorded`; `session markers record
  open and closed with the epoch`; `agentSessionEndedBefore is false while any connection of the
  session is open, false for a null epoch, true only when all closed below the given epoch`.
- [ ] Implement; commit.

### Task 3: Connect-time flag

- [ ] Red: `the connect path's single device read carries hasOpenSentCommands`; `a connect with no
  open sent rows issues no extra statement` (statement count, pattern of the `hasBackupCatchUp` test,
  not checked: its name); `the flag uses the open-rows partial index`
  (`apps/api/migrations/2027-01-02-120200-device-install-incarnation-validate.sql:103-105`,
  spec-verified; an `EXPLAIN` assertion in the integration suite).
- [ ] Implement; commit.

**Old agent / old server:** a connection without the header is recorded as unknown, so none of its rows
can be re-sent. **Minimum agent version:** none. **Server switch:** `COMMAND_RECONCILE` (default `off`)
and `COMMAND_RECONCILE_ORG_IDS`; at `off` the wave is fully inert. **Release:** R2. **Rollback:** switch
`off`; keys expire. **At most once:** not applicable (records only).

### Execution split and parallelism (W5a)

PARALLEL GROUP: Task 1 (**Sonnet**) ‖ Task 2 (**Opus**) ‖ Task 3 (**Opus**). Task 2 and Task 3 both
edit `routes/agentWs.ts` at different lines; merge Task 3 after Task 2. Group B.

## W5b — `redelivered_at` and the re-send policy registry (inert)

**Goal:** the column the re-send compare-and-set uses, and a fail-closed registry that classifies every
command type `resend`, `resend_unless_superseded`, `fail_fast` or `leave` (decision 2: `leave` unless
reviewed).

**Files:** create `apps/api/migrations/<YYYY-MM-DD-HHMMSS>-device-commands-redelivered-at.sql` (after the
newest committed migration), modify `db/schema/devices.ts` (`redeliveredAt: timestamp('redelivered_at',
{ withTimezone: true })`, nullable); create `services/commandReconcilePolicy.ts` (+
`commandReconcilePolicy.contract.test.ts`).

**Produces:** `type ReconcilePolicy = 'resend' | 'resend_unless_superseded' | 'fail_fast' | 'leave'`;
`COMMAND_RECONCILE_POLICY_REGISTRY: Readonly<Record<string, ReconcilePolicy>>`;
`reconcilePolicyFor(type: string): ReconcilePolicy` (unknown type → `leave`, logged once).

### Task 1: Migration (Sonnet)

- [ ] Red: `the migration is idempotent` and `the schema matches the database` via `pnpm db:check-drift`
  and the migration test suite (`apps/api/migrations/README.md`).
- [ ] Write the migration: header comment as in the bitlocker precedent (system-scoped table, no
  policy, cascade or export change; metadata-only `ADD COLUMN IF NOT EXISTS`; DDL only, no scope line).
  Run the device-cascade, org-merge and export contract suites under Integration Tests to confirm no
  registration is needed (`docs/agents/testing.md`). Commit.

### Task 2: Registry (Sonnet; Opus reviews every non-`leave` entry)

- [ ] Red: `every type in COMMAND_OFFLINE_POLICY_REGISTRY has a reconcile policy`
  (`services/commandOfflinePolicy.ts:377`, verified); `a type missing from the registry reads leave`;
  `relay-send-once types, PAM v2 actuation and network_diagnostic are leave` (spec §6.3);
  `ephemeral and rowless types are leave`.
- [ ] Classify. Starting set, subject to Gate B 2: `resend` = read-only collection
  (`refresh_inventory`, `collect_audit_policy`, `security_collect_status`, `collect_reliability_metrics`,
  `system_state_collect`, `hardware_profile`, and the `list_*` read types; exact names from the
  registry); `resend_unless_superseded` = latest-wins settings and policy syncs (`set_log_level`,
  `set_auto_update`, `apply_browser_policy`, `peripheral_policy_sync`, `peripheral_policy_sync_v2`);
  `fail_fast` = power state (`reboot`, `shutdown`, `reboot_safe_mode`, `schedule_reboot`); every other
  type, including anything that reads secrets (`encryption_collect_keys`), `leave`.
- [ ] Commit `feat(api): command reconcile policy registry and redelivered_at (#14621 W5b)`.

**Old agent / old server:** column and registry are unread until W5c. **Switch:** none needed (inert).
**Release:** R2 or earlier. **Rollback:** leave the column; revert the registry.

### Execution split and parallelism (W5b)

PARALLEL GROUP: Task 1 ‖ Task 2, both **Sonnet**; **Opus** reviews the classification. Group A.

## W5c — The reconcile exchange

**Goal:** on a connection whose organization is enabled, the server advertises `command_reconcile_v1`;
on a hello, it lists the agent's open `sent` rows (spec §6.1), sends fenced requests, applies the
answers (spec §6.2), re-sends at most once per command over the answering connection, fails `fail_fast`
rows as `not_received`, audits re-sends and `fail_fast`, and asks once per row and connection about rows
stuck more than 2 minutes with no progress (decision 4).

**Files:** create `routes/agentWsReconcile.ts` (frame handlers, per-connection state), 
`services/commandReconcile.ts` (row selection, belief, answer application, re-send),
`services/commandReconcileBudget.ts` (token buckets), `jobs/commandReconcileSweep.ts` (decision 4), tests
beside each and `__tests__/integration/commandReconcile.integration.test.ts`; modify `routes/agentWs.ts`
(capability per connection at `:3827-3834`, frame dispatch beside the schema union `:1101-1107`),
`services/commandDelivery.ts` (a claim-safe preparation variant beside `:615-639`, spec-verified),
`services/metricsRegistry.ts`.

**Consumes:** W3p schemas, W5a records and switch, W5b column and registry, W2's outcome mapping.

**Produces:**

```ts
function selectReconcileRows(conn: ReconcileConnection, now: Date): Promise<ReconcileRow[]>;
function believeNeverAccepted(row: ReconcileRow, conn: ReconcileConnection, hello: ReconcileHello): Promise<boolean>;
function applyReconcileAnswer(conn: ReconcileConnection, answer: ReconcileAnswer): Promise<ReconcileOutcome[]>;
function prepareRedeliveryPayload(row: ReconcileRow): Promise<AgentCommand | null>; // never releases the claim
function resendOnce(row: ReconcileRow, conn: ReconcileConnection, requestId: string): Promise<'resent' | 'left'>;
```

### Task 1: Capability, hello, old agents

- [ ] Red: `the welcome lists command_reconcile_v1 only when the device's organization is enabled`;
  `a socket that sends no hello receives no reconcile frame and its sent rows are untouched until the
  reaper` (spec §6.6); `a hello on a connection whose organization is not enabled is ignored without an
  INVALID_MESSAGE error`; `a hello with a malformed lineage is ignored`; `no reconcile frame the server
  writes has an id field`.
- [ ] Implement; commit.

### Task 2: Selection and fencing (Review Focus 4)

- [ ] Red, one per rule, each broken alone: selection — `rows of another device are never listed`;
  `rows of an earlier incarnation are never listed`; `rows whose device agent_id differs are never
  listed`; `terminal rows are never listed`; `rows delivered less than 45 s ago are deferred to one later
  pass`; `already re-sent rows are not listed`; `leave rows are not listed`; at most 100 per request, 5
  per connection, oldest `executedAt` first. Fencing (spec §5.3) — `an answer on a superseded socket is
  dropped`; `an answer whose requestId belongs to an older connection object is dropped`; `an answer
  with another storeId is dropped`; `extra ids in an answer are ignored`; `an answer after 30 s is
  dropped`; `an answer while the presence lease names another connection is dropped`; any failure drops
  the whole answer and changes no row.
- [ ] Implement; commit.

### Task 3: Belief rules (spec §4.3; Review Focus 6)

- [ ] Red, each broken alone: `no delivery record means not believed`; `a delivery with unknown session
  means not believed`; `a delivered
  session missing from the lineage means not believed`; `a delivery to another session whose
  connection had not ended before this connection's epoch means not believed`; `a delivery within 45 s
  means not believed`; `a row released to pending and claimed again for a new session is believed only
  if both sessions pass`; `two connected sessions with copies of one store never produce a re-send`;
  `the API-failover case (one session throughout) is believed`.
- [ ] Implement `believeNeverAccepted`; commit.

### Task 4: Answers, re-send, `fail_fast`, audit (Review Focus 5)

- [ ] Red: `running changes nothing and counts`; `finished changes nothing; the replayed result completes
  the row through the existing compare-and-set`; `believed never_accepted with resend re-sends once with
  redeliveryOf`; `resend_unless_superseded is left when a newer command of the type was handed over`;
  `believed never_accepted with fail_fast fails the row as not_received`; `not believed or indeterminate
  changes nothing`; `the re-send compare-and-set has one winner under two concurrent connections`; `a
  reaper flip between answer and re-send makes the re-send compare-and-set fail`; `less than max(60 s,
  10 % of timeout) left means no re-send`; `a failed payload preparation leaves the row sent, never
  pending`; `the re-send uses claim key <commandId>:r1`; `the re-send is not written when the answering
  connection is no longer current` (downgrade mid-exchange); `executedAt is unchanged by a re-send`; `a
  re-send waits for follow-ups owed to the agent` (#14401); `each re-send and each fail_fast writes one
  audit entry with a system actor, command id, device, type, original executedAt, reason and storeId`
  (not checked: the audit helper the reaper or dispatch path uses for system actions; reuse it);
  `a second never_accepted for a re-sent row changes nothing` (cap 1).
- [ ] Implement; commit.

### Task 5: Budgets, sweep, metrics

- [ ] Red: `request starts above 20/s (burst 50) are deferred up to 60 s and never block a connect`
  (independent of `services/admission/`); `re-sends above 10/s wait inside the deadline or are left`;
  `the lost-heartbeat sweep asks once per row and connection about rows older than 2 minutes with no
  progress and no result, with one batched read per process per minute`; `the sweep skips connections
  without a hello`; metrics: requests, deferrals, answers by state, re-sends, `fail_fast`, dropped
  answers by fencing rule, resolution time.
- [ ] Implement; commit.

**Old agent / old server:** Task 1 and the "Mixed fleets" table. **Minimum agent version:** R2 agent
release, negotiated by hello. **Server switch:** `COMMAND_RECONCILE` + `COMMAND_RECONCILE_ORG_IDS`
(W5a). **Release:** R2 with the switch `off`; enabled at R3/R4. **Rollback:** switch `off`.
**At most once:** Task 4's compare-and-set and connection-binding tests here; executions counted by the
W4 ledger in LR1.

### Execution split and parallelism (W5c)

Task 1 → Task 2 → Task 3 ‖ Task 5 (different files: `commandReconcile.ts` belief vs
`commandReconcileBudget.ts`, `jobs/commandReconcileSweep.ts`) → Task 4. **Opus** for all; the metric
registrations in Task 5 may go to **Sonnet**. Run the Integration Tests suite locally before push.

## W6 — Lab gates and operator docs

### Task 1: LR1 (operator)

- [ ] Deploy W5c with `COMMAND_RECONCILE=on` and simulated agents with the W4b model to the perf lab
  (scale-out W5a0 topology, N = 2 and N = 3). Run every scenario of the "Lab gates" table, three repeats
  each, 1,000 and 2,000 agents. Record the §9.4 measures. Pass criterion as in the table. Numbers on
  #14621.

### Task 2: LR2, real agents (**owner gate: the owner schedules the machines and signs the report**)

On one Windows, one macOS and one Linux machine with the R2 agent build, enrolled to a lab server with
the switch `on`:

- [ ] 1. Result kept until acknowledged: block the server, finish a command, restart the agent, unblock:
  the result arrives once, the file is gone after `ack`.
- [ ] 2. Forced power-off right after a command is accepted (hold power or hypervisor hard stop): after
  boot the row ends interrupted, never run twice; the log's last line is intact or truncated, never
  half-applied.
- [ ] 3. Disk filled to the last megabyte: cleanup commands still accepted (reserve); then
  `acceptance_not_recorded`; space freed: reserve recreated, commands run.
- [ ] 4. Damaged log (one byte flipped mid-file): the store moves aside, results are salvaged and
  replayed, outstanding rows end as today.
- [ ] 5. Copied disk or cloned VM booted beside the original under one identity: no re-send while both
  are connected; at most one terminal result per row.
- [ ] 6. Re-enrolment in place: a new store; old rows are never asked about.
- [ ] 7. Permissions: Windows ACL is SYSTEM and Administrators only; macOS and Linux `0700`/`0600`
  owned by the service account; a standard user cannot list the directory.
- [ ] 8. API process restart with commands in flight: rows resolve within a minute of reconnect.
- [ ] 9. Agent downgrade to the previous release and back with results pending: nothing lost, nothing
  run twice.

### Task 3: Docs (Sonnet)

- [ ] The environment page rows (W5a), a short operator page section "Command reconcile" (what the
  switch does, the canary list and that it is cleared at `on`, the minimum agent version, the metrics,
  the `acceptance_not_recorded` and `not_received` results), release notes lines for R1–R5.

### Execution split and parallelism (W6)

LR1 (operator) → LR2 (owner gate) → R3 canary. Task 3 PARALLEL with LR1.

---

## CI map

| Job | Catches |
|---|---|
| Test Agent (Linux, `-race`) | W1, W3a–W3c unit and crash-point tests, W4 simulator tests |
| Test Agent (Windows) | the listed `cmdstore` and outbox tests, Windows ACL tests (W1 Task 5, W3a Task 3 add them) |
| Test API | W2, W3p, W5a–W5c unit and contract tests (`commandReconcilePolicy.contract.test.ts`) |
| Integration Tests | W1 Task 1 pins, W5a records on real Redis, W5b cascade/export suites, W5c `commandReconcile.integration.test.ts` |
| Test Shared | W3p schemas and fixtures |

`pnpm test` runs none of the integration suites (`docs/agents/testing.md`). Whether a macOS runner runs
the agent's unit tests is not checked; LR2 covers macOS permissions either way.

## Unverified items (each wave confirms before relying on it)

- A duplicate result for a terminal row runs no per-type handler and queues no follow-up (W1 Task 1).
- The exact ACL `securefs.PrivateDirSecurityAttributes` applies (W1 Task 5, W3a Task 3).
- Which file builds the heartbeat HTTP request on the agent (W3b Task 4) and where the API heartbeat
  route returns claimed commands (W5a).
- The audit helper for system-actor entries (W5c Task 4).
- Existing test file names cited as "not checked".
- Lines marked spec-verified, before editing.

## Gate B: decisions for the owner

**Decided 2026-12-21, all three as recommended: 1 (b), 2 (a), 3 (b).** Result files stay in today's
`outbox/` directory with today's envelope; the starting re-send classifications stand as listed in
W5b Task 2; the server canary is our own tenant for 7 days, then one consenting customer organization
for 7 more, then `on`. The options are kept below for the record.

1. **Where result files live across an agent downgrade.** The spec's layout puts them in
   `commands/results/`; an agent downgraded below W1 would not look there, and any result not yet
   acknowledged at the downgrade would be stranded.
   - (a) The spec's layout. Pro: one directory for everything. Con: a downgrade strands the results
     not yet acknowledged.
   - (b) Keep them in today's `outbox/` directory with today's envelope, for W1 and after; the store
     log alone lives in `commands/`. Pro: any older agent reads and flushes them; no move. Con: two
     directories; the spec's layout line is amended in W1's PR.
   - **Recommend (b):** a downgrade then loses nothing, at no cost.
2. **The starting re-send classifications (W5b Task 2).** Read-only collection types `resend`;
   latest-wins settings and policy syncs `resend_unless_superseded`; power-state types (`reboot`,
   `shutdown`, `reboot_safe_mode`, `schedule_reboot`) `fail_fast`; every other type `leave`.
   - (a) Approve as listed. (b) Ship with every type `leave` and classify after LR1: reconcile then
     only measures and replays results.
   - **Recommend (a):** the list re-sends only commands whose second run is harmless, and a late
     reboot is worse than an honest early failure.
3. **The server canary organizations for R3.**
   - (a) Our own tenant only, one region, 7 days, then `on`.
   - (b) Our own tenant for 7 days, then add one consenting customer organization for 7 more days,
     then `on`.
   - **Recommend (b):** our own tenant has few commands in flight at any moment; one customer's real
     command mix tests the classifications before the whole fleet does.
