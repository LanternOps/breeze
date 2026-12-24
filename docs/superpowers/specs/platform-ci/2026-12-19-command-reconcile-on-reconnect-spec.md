---
title: Command reconcile on agent reconnect — no command lost or run twice across a connection drop
status: approved by the owner (Gate A, 2026-12-19; all twelve recommendations of §11)
date: 2026-12-19
tracking_issue: LanternOps/breeze#14621
refs: LanternOps/breeze#14534, LanternOps/breeze#13656, LanternOps/breeze#7365
---

# Command reconcile on agent reconnect

When an agent's connection closes with commands in flight, the server does not learn their outcome
until each command's timeout. This spec adds a durable record on the agent of which commands it
accepted and which results the server has acknowledged, and a reconcile exchange on reconnect that
lets the server resolve each in-flight command early. Only a command the agent can prove it never
accepted is delivered again.

This is a spec, not a plan. The owner approved it on 2026-12-19 with every recommendation of §11
as written; §11 now records the decisions. The plan is
`docs/superpowers/plans/platform-ci/2026-12-19-command-reconcile-on-reconnect-plan.md`.

**Labels.** Every statement about today's code carries a file and line and one of two marks:
**(verified)** means the author read that code at `0f2244aa67`; **(reported)** means it comes from a
code comment, an issue or another document and was not traced in the code. Paths are relative to the
repository root. API paths under `apps/api/src/` are abbreviated to start at `routes/`, `services/`,
`jobs/` or `db/`.

## 1. Problem

The API scale-out plan's lab gate L2 kills, restarts and replaces API processes with agents
connected. Each such event lost between 1 and 14 commands (#14621, reported). "Lost" here means the
command row stayed `sent` and was failed by the stale-command reaper at its timeout, although the
agent was back within about a minute.

Three things combine:

1. **No reconcile step exists.** On connect the server sends a welcome with its capability list and
   nothing else (`routes/agentWs.ts:3827-3834`, verified). Rows already `sent` are never looked at
   again until the reaper: a `sent` row is due when `now − executedAt ≥ getCommandTimeoutMs(type)`
   (`jobs/staleCommandReaper.ts:633-634`, verified), and the default timeout is 30 minutes
   (`services/commandTimeouts.ts:11,15`, verified). The heartbeat claims `pending` rows only
   (`services/commandDispatch.ts:639-650`, verified).
2. **A result can be lost after the agent wrote it.** The agent deletes a persisted result as soon
   as it is queued on the socket, not when the server acknowledges it (§2.3).
3. **A command can be lost before the agent saw it.** A frame written to a socket that then dies, or
   a heartbeat response lost after the claim committed, leaves a `sent` row the agent never received.
   A blind re-send is unsafe: the server cannot tell this case from a command that ran and whose
   result was lost.

The scale-out acceptance criterion "no lost command" (scale-out amendment §10, plan L2,
`docs/superpowers/plans/platform-ci/2026-12-16-api-scale-out-plan.md:401`, verified) cannot be met
without this work. Rolling deploys of several API processes make connection moves routine, so the
loss is no longer a rare event.

## 2. Current behaviour

### 2.1 Command intake on the agent

| Behaviour | Where | Mark |
|---|---|---|
| WebSocket commands go to `HandleCommand`, which calls `executeCommandViaPoolReportingDelivery` | `agent/internal/heartbeat/heartbeat.go:8192-8245` | verified |
| Heartbeat-response commands are submitted to the pool by `dispatchPolledCommand`; lifecycle commands run on their own goroutine | `heartbeat.go:6664-6685`; `agent/internal/heartbeat/handlers_backup_verify_forward.go:165-171` | verified |
| A heartbeat-response command rejected by a full pool is logged and dropped with no result | `handlers_backup_verify_forward.go:161-170` | verified |
| A WebSocket command rejected by a full pool returns a synthetic failure "command rejected, worker pool full". The pool check happens **before** dedupe, which runs inside `executeCommand` | `heartbeat.go:8284-8293`, `:8546-8572` | verified |
| Dedupe is an in-memory map of command id → first-seen time. Eviction runs only once the map holds more than 50 ids, and then removes ids older than 2 minutes. Nothing survives a restart | `heartbeat.go:947-950`, `:8516-8543` | verified |
| `start_desktop`, `stop_desktop` and `desktop_stream_stop` bypass dedupe on purpose (#434) | `heartbeat.go:8563-8565` | verified |
| A WebSocket-delivered, non-ephemeral command also posts its result over REST, besides the WebSocket reply | `heartbeat.go:8236-8242` | verified |
| Ephemeral types (terminal, desktop, tunnel, `http_request`) are listed in `isEphemeralCommand` | `heartbeat.go:8502-8512` | verified |

### 2.2 The in-flight journal

`agent/internal/heartbeat/command_journal.go` (verified throughout) records one small file per
executing command so that a restart can report it failed (#8296).

- `Begin` runs after dedupe, when execution starts (`heartbeat.go:8580`), not when the command is
  received or queued. A command waiting in the pool queue is not journaled.
- It is best effort: `os.WriteFile` to a temporary file and `os.Rename`, with no `fsync` of the file
  or the directory (`command_journal.go:123-151`). A failed write only logs.
- `End` deletes the entry once the result is handed to a delivery path (`:153-182`). After that, the
  agent keeps no record that the command ran.
- `Recover` at startup turns every leftover entry into a synthetic failed result "agent restarted
  while command was running" in the outbox, unless the outbox already holds the real result
  (`:237-304`; called before the first connect, `heartbeat.go:1535`).
- Only UUID ids of non-ephemeral types are journaled (`journalable`, `command_journal.go:108-114`).

### 2.3 Results

| Behaviour | Where | Mark |
|---|---|---|
| `SendResult` returns nil when the result is queued on an in-memory channel, not when it reaches the wire | `agent/internal/websocket/client.go:1162-1237` | verified |
| A failed socket write, or a result produced while disconnected for a journaled command, goes to the outbox | `client.go:1040-1060`, `:1114-1140`; `heartbeat.go:1834-1847`, `:2032-2039` | verified |
| The outbox is flushed on every welcome (`OnConnected`) | `client.go:951-975`; `heartbeat.go:1834`, `:2054-2059` | verified |
| `Flush` deletes an entry as soon as `SendResult` returns nil, so a result is gone from disk before the server has it | `agent/internal/heartbeat/backup_result_outbox.go:226-247` | verified |
| Outbox caps: 20 entries, 48 hours; files `0600`; non-UUID results evicted first | `backup_result_outbox.go:25-29`, `:136-200` | verified |
| Outbox root: the service account's `~/.breeze`, else the data directory, else a temp directory | `backup_result_outbox.go:254-266`; `agent/internal/heartbeat/ip_tracking.go:486-495`; `agent/internal/config/config.go:1368-1382` | verified |
| The client's own comment names the remaining loss window: a write the OS accepted but the server never processed | `client.go:213-218` | verified (comment) |
| #7365 tracker: in memory, 256 entries or 16 MiB, 10-minute TTL, resends only on `RESULT_PROCESSING_FAILED`, at most 3 times with 5 s / 15 s / 45 s backoff; an `ack` frame clears it | `agent/internal/websocket/result_resend.go:36-61`, `:276-319` | verified |
| The server acknowledges every result it recorded or ignored with `{type:"ack",commandId}`, and answers a persistence failure with `RESULT_PROCESSING_FAILED` | `routes/agentWs.ts:4957-4963` | verified |
| A result on a superseded socket is dropped with no answer | `routes/agentWs.ts:4932-4943` | verified |

### 2.4 Server delivery

| Behaviour | Where | Mark |
|---|---|---|
| A claim flips `pending → sent` and sets `executedAt` from the API process clock | `services/commandDispatch.ts:221`, `:639-650` | verified |
| Claims and result acceptance check the row's install incarnation against both the device's current one and the caller's, and the heartbeat claim also checks the device's `agent_id` | `services/commandDispatch.ts:640-661`; `services/commandResultAcceptance.ts:134-171`; `services/commandIncarnation.ts:1-23` | verified |
| A row that the server timed out (`result.status='timeout'` with `timedOutBy`) still accepts a real late result, except `network_diagnostic` | `services/commandResultAcceptance.ts:139-156` | verified |
| Dispatch outcomes: `sent`, `offline`, `expired`, `owner_mismatch`, `indeterminate`, `infrastructure_error`; only `indeterminate` keeps the claim as `uncertain` | `services/agentCommandRelay.ts:242-277` | verified |
| The relay consumer answers a throwing socket write `send_failed` and keeps its claim | `jobs/agentCommandRelayWorker.ts:237-256` | verified |
| The **local** fast path answers a throwing write `offline`, which releases the claim | `services/agentCommandRelay.ts:734-751` | verified |
| `writeCommandFrame` returns false (evicting the socket) when `ws.send` throws **or** when recording the result expectation throws after `send` returned | `routes/agentWs.ts:6031-6043` | verified |
| `commandQueue` retries an `offline` answer up to 3 times, 500 ms apart | `services/commandQueue.ts:97`, `:1983-2013` | verified |
| The relay send claim is keyed by agent and command id; a `sent` marker lives 10 minutes | `services/agentCommandRelay.ts:227-228`, `:376-422` | verified |
| A send waits for follow-up commands this process owes the agent (#14401) | `services/agentCommandRelay.ts:701-711`; `services/commandResultFollowUp.ts:1-43` | verified |
| Terminal and tunnel stops use non-UUID ids (`term-stop-`, `tun-close-`), have no row, and are repeated by `agentStopDelivery` for 5 minutes | `services/agentStopDelivery.ts:1-77` | verified |
| A partial index covers the open rows of one device | `apps/api/migrations/2027-01-02-120200-device-install-incarnation-validate.sql:103-105` | verified |
| The connect path already folds a cheap partial-index flag into its one device read (`hasBackupCatchUp`) | `routes/agentWs.ts:3753-3763` | verified |
| The welcome carries `timestamp: Date.now()` | `routes/agentWs.ts:3829-3834` | verified |

**Premise check.** The agent does not reconcile today. It has no durable record of accepted commands,
no record of acknowledged results, and no frame that answers per command id. The premise of #14621
holds.

## 3. Goals, non-goals and invariants

**Invariants**, in plain words:

1. **A command runs at most once.** No path added here runs a command id a second time on the same
   agent install.
2. **A finished command's result is never lost while the agent's disk survives.** The agent keeps
   it until the server acknowledges it, within the size and age bounds of §4.5.
3. **A command the agent provably never accepted is delivered again within its original deadline.**
4. **Anything uncertain is never re-sent and ends as today**: it stays `sent` and the reaper fails
   it at its deadline.

**Goals.**

- G1. Resolve, at reconnect, every row that was handed to an agent and has no terminal result.
- G2. Close the result loss window of §2.3 for every server-tracked command.
- G3. Make the scale-out gate "no lost command" measurable as two numbers: lost and duplicated
  executions, each 0 (§9).
- G4. No extra database round trip on a connect with nothing outstanding.

**Non-goals.**

- Interactive and session-bound commands (terminal, desktop, tunnel, `http_request`) and rowless
  ids (`mon-`, `snmp-`, `term-`, `tun-`, `dev-push-`). Their session dies with the connection, and
  `agentStopDelivery` already repeats stops.
- Agents that never open a WebSocket (§5.7).
- Exactly-once execution across a reinstall, a disk wipe or a lost record. Those end as
  `indeterminate`.
- Changing any timeout, the reaper, or the result acceptance predicate.

## 4. Agent side

### 4.1 One durable command store

**D1. Where the acceptance record lives.**

- (a) Extend the in-flight journal: keep each file after `End`.
- (b) A new store: an append-only acceptance log plus one file per unacknowledged result, under one
  directory with a header.
- (c) An embedded database (bbolt or SQLite).

**Adopted: (b)** (no owner question; approved with the spec). The journal writes one file per command and deletes it, which cannot answer
"never seen" (it would need every id ever seen, kept as files). An embedded database adds a
dependency and a new crash-recovery behaviour to code that ships to customer machines. An append-only
log with per-record checksums is small, easy to verify and easy to rebuild. The journal's recovery
rule (§2.2) and the outbox's result files are folded into the store, so there is one place on disk
that answers for a command id.

**Layout** (all under one directory, `commands/`):

- `store.json`: format version, `storeId` (random 128 bits), `agentId`, `createdAt` (agent clock,
  informational only), and the **lineage**: the session ids (§4.3) of every process that has opened
  this store, newest last.
- `accept-<n>.log`: one line per state change, `{"v":1,"seq":…,"id":…,"type":…,"state":…}` followed by
  a CRC-32C of the line. States: `accepted`, `finished`, `acked`, `disowned` (§4.3).
- Result files are not in this directory. They stay in today's `outbox/<id>.json`, with today's envelope,
  so an agent downgraded below this feature still finds and delivers them (Gate B decision 1 (b)).
  `results/<id>.json` elsewhere in this spec means that file.
- `reserve`: a pre-allocated file of 1 MiB, released when the disk is full (§4.4).

**D2. Store directory.** (a) The data directory only. (b) The same root as today's outbox and journal
(service account home first, then the data directory). **Decided: (b), without the temp fallback**
(decision 1). One root keeps an upgrade simple: existing outbox and journal entries are imported on
first start. A temp directory can be cleared by the OS while the agent runs, so with no durable root
the agent does not advertise the capability and behaves as today.

### 4.2 When the record is written

The order for every journalable command (the `journalable` rule of §2.2, narrowed to the 36-character
form of a UUID, the only one the server sends and the store takes). Every intake
path goes through one store lock: the WebSocket path in `HandleCommand`, the heartbeat path before
`dispatchPolledCommand`, and the lifecycle commands that bypass the pool on both paths
(`heartbeat.go:6671-6677`, verified). The lookup and the append in steps 1 and 2 happen under that
lock, so two deliveries of one id on two transports cannot both find it absent.

1. **Lookup.**
   - Known and `finished` or `acked`: do not run it. If the result is not yet acknowledged, replay it.
     Otherwise answer as a duplicate, as today.
   - Known and `accepted` (running or queued): do not run it; answer as a duplicate, as today.
   - Known and `disowned`: run it only if the frame is the server's re-send for the request in which
     the agent disowned it (§5.2). Otherwise ignore it: no result, a log line and a counter. A result
     here would end the row before the re-send arrives.
2. **Unknown:** append `accepted` and `fsync` the log. Only then submit to the pool. A command is
   never queued, and never started, before its acceptance is durable.
3. **The acceptance cannot be made durable:** see §4.4. A command the server can ask about later is not
   run without it. Any other command runs without a record.
4. **Pool rejected it:** append `finished` with the existing synthetic failure "command rejected,
   worker pool full" and deliver it. This changes one thing: a heartbeat-delivered command rejected by
   a full pool now gets a failure result instead of being dropped (§2.1).
5. **Execution ends:** write `results/<id>.json` (temporary file, `fsync`, rename, `fsync` of the
   directory), append `finished`, then hand the result to the socket or REST.
6. **The server acknowledges** (`ack` frame, or HTTP 200 on the REST submit): append `acked`, delete
   the result file.

For journalable types the store is authoritative. The in-memory dedupe stays for what the store cannot
know: an id it dropped in a rotation, and a command it could not record (§4.4). In one process an id is let
through once, or refused, and never both; that holds for a re-send too. A command whose result is still
stored never runs either, and is listed as `finished` at the next start if the store does not have it.

The in-flight journal file (§2.2) is still written while a command runs, beside the `accepted` line. A
start that cannot open the store reports interrupted commands from it, and so does an older release after
a downgrade. The three types that do not wait for the disk (below) have no such file: a worker that hangs in one
would hold them up.

No step waits for the disk without a bound. The store counts as stuck when it has completed no call for 10
seconds while some are waiting; commands that only wait for each other's writes do not make it so.

| Delivery | Waits for its record | Then |
|---|---|---|
| The server can ask about it: it named a session, and the server offered `command_reconcile_v1` on the connection that brought it. A heartbeat names a session only where that is so (§4.3). Or it is a re-send (§5.2). | Up to 60 seconds, also while the store is stuck | It is refused (§4.4). |
| `script_cancel`, `script_list_running`, `network_diagnostic_cancel` | About 1 second, and not at all while the store is stuck | It runs without a record. They stop other work or only ask, and the server never sends them again (§6.3). |
| Any other | Up to 10 seconds, and not at all while the store is stuck | It runs without a record. |

The server hands commands to a connection, and records those deliveries, before it writes the welcome that
offers reconcile. So a command that arrives before the welcome and cannot be recorded waits up to 60 seconds
for it, and is refused if it does not come. A connection that ends without a welcome counts as one that offered
reconcile too: the delivery can be on record.

Commands go to work in the order they arrived, on whatever path. One that has its record, or needs none, waits
until every earlier one is in its pool or will not run: a `cancel_reboot` must not overtake its
`schedule_reboot`. All of them wait for the disk at the same time, so a command is held back for at most 60
seconds after it arrived. With a disk that works, that is the time the flushes take. A command keeps the place of
its first delivery, whichever of them the store records. The three types in the
second row wait for nobody. Two commands that arrive on a websocket at the same moment have no order, as before.

A `script_cancel` also stops a script that has not started, whether it waits for its record, for its turn or in
its pool. The script never runs. The cancel answers `terminated`, and the script's own result says that it was
cancelled, and by which command. While nothing can be written this lasts as long as the process: a restart forgets
it. The server does not send a script again (§6.3), so nothing follows from that.

A record that completes late is still taken over. The commands of one heartbeat wait side by side and are
queued in order, so none is held back by the ones before it for more than those 60 seconds. The heartbeat
itself waits for at most 5. In steps 5 and 6 the agent goes on after 10 seconds, because the stored result
alone decides after a restart.

Ephemeral types and the three desktop types that bypass dedupe (§2.1) never touch the store.

**Cost.** One `fsync` at acceptance and two at completion per server-tracked command. Commands are
not a per-heartbeat stream; the simulator measures the cost at 10,000 agents (§9.4).

### 4.3 What "never accepted" means: sessions, lineage and delivery records

An intact store without an id proves only that the id never reached **this store**. It does not
prove the id never reached an earlier store on the same machine (one lost to damage, a reinstall or a
wipe), and it does not prove a delivery still in flight will not arrive later. Three mechanisms close
those gaps, and none of them uses a clock.

**Sessions and lineage.** Each time a process opens a store, at startup or after a rotation, it
creates a random **session id** and appends it to the store's lineage (`fsync`) before it connects.
The agent sends its session id as a request header on the WebSocket upgrade and on every heartbeat
request, so the server knows it from the first frame of a connection. Old servers ignore the header. An
agent that cannot record what arrives (no store, a store in use by another process, or §4.4) sends none.
On the websocket it sends the header whether or not the server offers reconcile, because it cannot know yet. It
drops a connection to announce a changed session only if the server offered it there. A heartbeat names the
session only while the welcome of the agent's current connection offered reconcile: the process that answers a
heartbeat records its deliveries by its own switch, and may ask about them.

**Delivery records on the server.** Every time the server hands a command to an agent, it records the
receiving session id under the command: on the socket owner when the frame is written (beside the
result-expectation record `writeCommandFrame` already writes, `routes/agentWs.ts:6031-6043`,
verified), and in the heartbeat claim for commands returned in a heartbeat response. A command can be
handed over more than once: a row can go back to `pending` and be claimed again, which clears
`executedAt` (`services/patchJobFinalizer.ts:369-388`, verified; `services/commandDispatch.ts:318-345`,
verified). So the record is a set of every delivery, not a single value. It lives in Redis under the
command id until the row's deadline plus one hour. A delivery whose session is not known (a connection
that sent no header) is recorded as unknown. The record is written before the hand-off (before the frame is
written, before a claimed command is put in a heartbeat response); if it cannot be written, the command
is not handed over on that path and its claim is released, so the server never holds a delivery it
did not record.

**Disowning.** Before the agent answers `never_accepted`, it appends `disowned` for the id with the
request id and `fsync`s it. From then on the id runs only if it arrives as the server's re-send bound
to that request (§4.2 step 1). A delivery of the original that was still in flight, a heartbeat
response for example, can no longer run it.

**The server believes `never_accepted` only when all of these hold** (§5.3 adds the transport
fencing):

1. The delivery record exists and none of its deliveries is unknown.
2. Every delivered session id is in the answering store's lineage. A store that lists a session was
   opened by that session, so everything handed to it was recorded there, unless the store was
   damaged, in which case it is a new store with a new lineage.
3. For every delivery to a session other than the answering one, that session's connection had
   ended before the answering connection took the agent's presence lease (§5.3). A process that is
   still alive somewhere is never assumed to have lost a command.
4. The last delivery is older than the in-flight window of §5.5.

Otherwise the answer counts as `indeterminate` and the row ends as today.

The main case this feature exists for, an API process failover while the agent keeps running, has
one session throughout, so rules 2 and 3 hold trivially. An agent that restarts gets a new session;
its re-sends need rule 3, which a hard kill followed by a reconnect inside the lease lifetime does not
meet. Such rows end as today (decision 12).

### 4.4 Damage, loss, disk-full and clock changes

| Condition | Behaviour |
|---|---|
| Missing store (first start, or deleted) | Create a new one with a new `storeId` and a lineage holding only the new session. Import any old outbox and journal entries. Commands handed to earlier sessions fail rule 2 of §4.3. |
| Unreadable end of the newest log (a torn last line) | Keep the lines that can be read, for local dedupe, but give the store a new `storeId` and a lineage holding only the new session. Everything handed to earlier sessions fails rule 2. Reason: a torn write is not distinguishable from damage to durable lines (a zero-filled tail, a flipped newline, a flipped bit in the last line), and that damage can take several accepted commands with it. The unreadable end stays in the old log until the new identity is on disk. |
| Checksum fails elsewhere, unreadable header, or `agentId` differs | Move the directory aside as `commands.damaged-<time>` for diagnosis, salvage the valid result files for replay, start a new store. Everything outstanding fails rule 2. Results of another `agentId` are not replayed: each result file names its agent, and those of an earlier enrolment are set aside. |
| Cannot write or `fsync` the acceptance (disk full, I/O error, a stuck disk) | Delete the `reserve` file and retry once, so that cleanup commands can still be accepted on a full disk. If that fails too, a command the server can ask about (§4.2) is not run: answer it failed with `acceptance_not_recorded`. Running it without a durable record could let a later crash restore a store that does not list it, and the agent would then answer `never_accepted` for a command it ran. Every other command runs, once per process, as on an agent without a store: a server with the switch off in every process records no delivery and never asks (for a switch that is on in some, see the next row). From then on the agent names no session (§4.3), and reconnects if the server offered reconcile, so that what arrives next is an unknown delivery, which rule 1 never believes. The session is named again once the store records a command at least a minute after its last failure. That pause doubles with each relapse, up to an hour, and is a minute again after an hour without one. The reserve file is recreated when space allows. |
| A command ran without a record although its delivery named a session, and the record never completed | The delivery can be recorded although the agent saw no offer. The API process that claims a command decides whether to record it, by its own switch, and the welcome of a websocket connection can come from one with another. (A heartbeat names no session without an offer, §4.3.) So before the session is named again the store takes a new `storeId` and a lineage holding only a new session. Everything handed to the old one fails rule 2. This happens only once the disk works again, and the agent can end before that. So the server counts a delivery on a connection that it offered nothing as one to an unknown session, which rule 1 never believes (#14985). |
| Cannot write a result file | Deliver the result directly. If that also fails, keep the `accepted` line, so the next start reports the command interrupted (today's journal rule, §2.2). |
| Cannot append `disowned` | Answer `indeterminate` for that id. |
| A rotation while the process runs (a line cap, §4.5) | The new store gets a new session id; the agent reconnects so the server sees it. Commands handed to the old session fail rule 2. |
| Agent clock jumps | Correctness does not use any clock. Only the expiry of `acked` lines uses the agent clock (§4.5). Expiring them early is harmless because no server path delivers a terminal row again (§6.1). Expiring them late is bounded by the count cap. |

### 4.5 Bounds and retention

| Item | Bound | Reason |
|---|---|---|
| `acked` lines | 24 hours, at most 20,000 lines (about 2.4 MB) | Only guard against a late duplicate delivery, which the relay's 10-minute `sent` marker already covers (§2.4). |
| `accepted` and `finished` lines | Until acknowledged. Not expired by age. | Every replayed result is acknowledged, even for a terminal row (§2.3), so they drain on the next connect. |
| `disowned` lines | 7 days | Longer than any command timeout (the longest is 24 hours, `services/commandTimeouts.ts:225,256`, verified). |
| Lineage | The current session, plus every session that opened the store in the last 7 days, at most 256 | A delivery older than any row's deadline is never reconciled. Dropping an old session only turns its deliveries into `indeterminate`. |
| Unacknowledged result files | 256 files, 64 MiB in total, 7 days | Up from 20 files and 48 hours (decision 7). The server already accepts a late result for a timed-out row (§2.4). |
| One result | The existing wire budget (`boundResultFieldForServer`, `client.go:1170-1200`, verified) | Unchanged. |
| Over the result cap | Keep the terminal status, exit code and error; drop stdout, stderr and `result`; note the drop in `error` | Detail is expendable, the terminal status is not (the same rule as `client.go:1173-1179`, verified). |
| Over the line cap with unacknowledged lines | Rotate the store (new `storeId`, new lineage) | Never drop an unacknowledged line silently, since that would make a false `never_accepted` possible. |

Compaction rewrites the live lines into a new log (temporary file, `fsync`, rename) at startup and
when the log passes 1 MiB.

### 4.6 Results at rest

Results can hold anything a script prints. Today's outbox already stores results with mode `0600`
(`backup_result_outbox.go:190`, verified) under the service account's home or the data directory.
This design stores more of them, but for shorter: a result file normally lives for one round trip,
until the `ack`.

- Unix: the directory is `0700` and the files are `0600`, owned by the service account. The agent
  checks this at startup and does not advertise the capability if it cannot set them.
- Windows: the directory carries an ACL for SYSTEM and Administrators only, set at creation and
  checked at startup, with the same fallback.
- Result files are deleted on `ack`, and a damaged store's salvage deletes them once replayed.
- Result bodies are not encrypted (decision 6). A per-type list names the types that keep only the
  terminal status, exit code and error at rest; the list starts empty, and adding a type is a reviewed
  change to that list.

### 4.7 Excluded types

| Excluded | Why |
|---|---|
| Ephemeral types (`isEphemeralCommand`) and the desktop dedupe bypass | Session-bound and frequent. The session ends with the connection; a replay or re-send would act on a session that no longer exists. |
| Non-UUID ids | Rowless on the server (`command_journal.go:100-107`, verified). Nothing to reconcile. |
| `backup_run` | It has no `device_commands` row (`heartbeat.go:8465-8489`, verified comment). Its result is still kept until acknowledged; it is just never listed by the server. |

## 5. Protocol

### 5.1 Capability negotiation

**D3. How each side learns the other supports reconcile.**

- (a) A version check on the agent version string.
- (b) The server advertises `command_reconcile_v1` in the welcome capabilities. An agent that has a
  usable store answers with a `reconcile_hello` frame.
- (c) The agent puts its capability in the WebSocket upgrade URL.

**Adopted: (b)** (no owner question; approved with the spec). It reuses the existing negotiation: agents record the welcome's capabilities
and ignore unknown ones (`client.go:951-975`, verified). The agent must not send `reconcile_hello`
unless the server advertised it, because a server that does not know a frame type answers with an
`INVALID_MESSAGE` error (`routes/agentWs.ts:4913-4929`, verified). An agent whose store is missing a
durable root or failed its permission check does not send the hello. Version strings are not
capabilities. (c) would put store details in a URL that proxies log. The session id alone travels
as a request header from the first request (§4.3), because the server needs it for delivery records
before any hello can arrive.

`reconcile_hello`: `{ "type": "reconcile_hello", "protocol": 1, "storeId", "sessionId", "lineage":
[…], "degraded": bool }`. `degraded` is true while the store cannot write (§4.4).

### 5.2 Request and answer

The server sends, on the socket that received the hello:

```
{ "type": "reconcile_request", "requestId": <uuid>, "commands": [ { "id", "type" }, … ] }
```

At most 100 commands per request, oldest `executedAt` first, and at most 5 requests per connection.
The request carries no `id` field: an agent treats any frame with a non-empty `id` as a command
(`agent/internal/websocket/client.go:825-836`, verified), and an agent without the capability must
never be able to mistake a request for one.

The agent answers from its store alone, without running anything:

```
{ "type": "reconcile_answer", "requestId", "storeId",
  "answers": [ { "id", "state": "running" | "finished" | "never_accepted" | "indeterminate" } ] }
```

| Answer | Agent condition |
|---|---|
| `running` | `accepted`, no result yet (queued or executing) |
| `finished` | `finished` or `acked`. The agent then replays the result through the normal `command_result` path if it is not yet acknowledged. The answer never carries the result itself, so there is one result path with one acceptance rule. |
| `never_accepted` | Store intact, not degraded, id absent, and a `disowned` line for the id and this request is durable (§4.3). Already `disowned` in an earlier request: `indeterminate`. |
| `indeterminate` | Anything else: degraded, the `disowned` line could not be written, the type in the record differs from the type asked, or the id is not journalable |

The process also counts what the store cannot know. An id whose result is stored is `finished`. One that ran
without a record, was refused, or has arrived and is not decided on yet is `indeterminate`, and is never
disowned. So is a missing command of the three types that run without waiting for a record (§4.2). An original that arrives while its id is being disowned either runs, and the answer is
`indeterminate`, or is ignored, and the answer is `never_accepted`: one step in memory decides which. The store
must still have the `storeId` of this connection's hello when the `disowned` line is written.

The agent gives an answer 20 seconds. What it could not disown by then, because the disk is slow or hangs, is
`indeterminate`. A `disowned` line that lands later stays: nobody was told, so that row ends at its deadline. A
hello and an answer are written to their own connection or not at all. A request is not answered, and nothing is
given up for it, if it comes before the hello, is the sixth of its connection, or asks for none or for more than
100 commands.

**The re-send frame** is the original command frame (same id, type and payload) with one extra
field, `"redeliveryOf": <requestId>`. An agent runs it only if its store holds `disowned` for that id
and that request (§4.2 step 1). Agents without the capability never see one, because the server
re-sends only after a believed answer.

### 5.3 Fencing

An answer counts only when all of these hold. Any failure drops the whole answer, and the rows stay
`sent`.

1. It arrives on the socket that is still the agent's current one (`ownsCurrentAgentSocket`,
   `routes/agentWs.ts:691-693`, verified). An answer from a superseded or closed connection is
   dropped. This is the existing check that already guards results.
2. Its `requestId` is outstanding on **that connection object**. Outstanding requests live in the
   connection's own state on the process that holds the socket. A new connection starts with none,
   so an answer to a request sent on an older connection cannot match.
3. Its `storeId` equals the one in this connection's hello.
4. Each answered id was in that request. Extra ids are ignored.
5. It arrives within 30 seconds of the request.
6. The agent's shared presence lease still names this connection (`readAgentPresence`, the check the
   relay consumer makes before a write, `jobs/agentCommandRelayWorker.ts:176-184`, verified). Rule 1
   checks this process's maps only, and another process may already hold a newer connection.

The rows a request lists are selected with the claim's own identity checks: the device of this
socket, the caller's install incarnation equal to both the device's current one and the row's, and
the device's `agent_id` equal to the authenticated one (§2.4). A re-enrolled or reattached agent has
a new incarnation, so it is never asked about an earlier install's rows; the reattach boundary has
already cancelled those (`services/commandIncarnation.ts:8-16`, verified comment).

An in-place re-enrollment changes the device's `agent_id` without advancing the incarnation
(`services/commandDispatch.ts:653-660`, verified comment). The agent's store records its `agentId`
and is replaced when it changes (§4.4), so the new identity's store has a new lineage, and commands
handed to the old identity fail rule 2 of §4.3.

**Two processes under one agent identity.** Two agent processes that present one identity (for
example after a machine image is copied) can carry copies of one store. Reconcile cannot tell such
copies apart from their stores, and the invariants of §3 speak of one install. Rule 3 of §4.3 keeps
reconcile from re-sending while another session of the agent is still connected: a delivery to a
session whose connection has not ended is never treated as lost. A copy that connects only after the
original's connection ended is not distinguishable by this feature; that case belongs to the identity
handling outside it.

### 5.4 Ordering against new commands

New commands are not held back by reconcile. The agent answers from its store and never runs
anything because of a request, so answers and new commands do not interfere on the agent. On the
server, a re-send is one more send and goes through `dispatchCommandToAgent`, which already orders
sends behind follow-ups this process owes the agent (§2.4).

Types where a later command replaces an earlier one (schedules, policy applies, settings) must not be
re-sent after a newer command of the same type has been handed over. Each type's re-send policy
(§6.3) says whether it is `resend`, `resend_unless_superseded`, `fail_fast` or `leave`.

### 5.5 When reconcile runs

- **On connect**, after the hello, only if the agent's device has open `sent` rows. The flag comes
  from the device read the connect path already makes, as `hasBackupCatchUp` does (§2.4), so a
  connect with nothing outstanding costs no extra statement (goal G4).
- **One deferred pass.** Rows with a delivery less than 45 seconds before the request are skipped and
  asked in one later pass. The 45 seconds are longer than the longest time a delivery can still be in
  flight: the agent gives up on a heartbeat response after 30 seconds (`heartbeat.go:6236`, verified),
  and the relay transport deadline is 7 seconds (`services/agentCommandRelay.ts:224`, verified). The
  disowned line (§4.3) also stops a late original from running. The window also covers the
  `commandQueue` retries of §2.4, so a send still under way on another process is not reconciled
  while it might still be written.
- **Lost heartbeat responses** (decision 4). A command claimed by a heartbeat whose response never
  reached the agent leaves a `sent` row while the WebSocket stays up, so no reconnect happens. The
  socket owner therefore also asks, once per row and connection, about rows claimed more than
  2 minutes ago with no progress and no result. It finds them with one batched read per process per
  minute over its own connections that sent a hello, on the open-rows index, inside the same budget.

### 5.6 Rate limits

Reconcile has its own budget, separate from connection admission (`services/admission/`), so it
never takes a WebSocket setup slot and never delays a connect.

| Budget | Value | Overflow |
|---|---|---|
| Reconcile requests started per API process | 20 per second, burst 50 | Deferred with a random delay up to 60 s. Nothing is lost by waiting: the rows stay `sent`, and results are replayed on connect anyway (§4.2). |
| Re-sends per API process | 10 per second | Deferred within the command's remaining deadline. If the deadline would pass, the row is left to time out. |
| Commands per request, requests per connection | 100, 5 | The rest waits for the next connect or the deferred pass. |
| Agent result replays after connect | 10 per second, at most 1 MiB per second | Paced so that replays stay inside the per-socket message budget (`services/agentWsMessageBudget.ts`, verified to be a per-socket token bucket). |

**Fleet arithmetic at 10,000 agents.** In L2, a process event left 1 to 14 open commands
(reported), so the expected load is tiny. As an upper bound, suppose every agent in the fleet
reconnects at once and every one has an open command. With 10 API processes at 20 per second, all
10,000 reconciles start within 50 seconds. That is 200 indexed reads per second fleet-wide on the
open-rows index, against the scale-out amendment's estimate of about 2,100 transactions per second
at 10,000 agents (amendment §4, reported). The agents with nothing outstanding, normally almost all
of them, cost nothing.

### 5.7 The HTTP heartbeat path

The heartbeat path is unchanged in the first version. Commands it delivers are recorded at intake
like any other (§4.2), so they are covered when the WebSocket reconnects. Agents that never hold a
WebSocket keep today's behaviour. A reconcile exchange over the heartbeat would need its own request
nonces in Redis and a second answer path, for a population that is small. Not in the first version
(decision 5).

## 6. Server side

### 6.1 Which rows

Rows of this agent's device, `status = 'sent'`, `target_role = 'agent'`, with the identity checks of
§5.3. Also:

- no delivery recorded in the last 45 seconds (§5.5),
- not yet re-sent (§6.2),
- a type whose reconcile policy is not `leave`.

Rows that are already terminal are never listed, whatever their result.

### 6.2 What each answer does

| Answer | Transition |
|---|---|
| `running` | None. A metric. The row keeps its deadline. |
| `finished` | None from the answer. The replayed `command_result` goes through `processCommandResult` with its existing compare-and-set (`routes/agentWs.ts:2683`; `services/commandResultAcceptance.ts:134`, verified). |
| `never_accepted`, believed (the four rules of §4.3 and the six of §5.3), policy `resend` or `resend_unless_superseded` with no newer command of the type | Re-send (below). |
| `never_accepted`, believed, policy `fail_fast` | The row fails at once with `result.status = 'not_received'` (decision 3). The agent has disowned the id, so a late original cannot run and contradict it. |
| `never_accepted` not believed, or `indeterminate` | None. It ends as today, at its deadline. |
| No answer | None. |

**The re-send.**

1. A compare-and-set on the row: `status = 'sent' AND executed_at = <observed> AND
   redelivered_at IS NULL`, setting a new nullable column `redelivered_at`. Only one process wins,
   even if two connections race. `executedAt` does not change, so the reaper's deadline does not
   change (§2.4).
2. Only re-send if at least `max(60 s, 10 % of the type's timeout)` is left before that deadline.
   Otherwise leave the row.
3. Prepare the payload the way the first delivery did (the payload refresh and decryption,
   `services/dispatchDeviceCommand.ts:450-458`, verified), but through a variant that never releases
   the claim. Today a deferred or failed refresh puts the row back to `pending`
   (`services/commandDelivery.ts:615-639`, verified), which would let a heartbeat deliver the
   original again. For a re-send, a failed preparation leaves the row `sent` to end at its deadline.
4. Send the re-send frame (§5.2: the original id plus `redeliveryOf`) through
   `dispatchCommandToAgent`, bound to the connection that gave the answer: if that connection is no
   longer this process's current one for the agent when the write is due, nothing is written and the
   row stays `sent`. Add the delivery to the command's delivery record. The relay send
   claim is keyed by agent and command id, and its `sent` marker outlives the first delivery by up to
   10 minutes (§2.4), so a re-send uses its own claim key (`<commandId>:r1`).
5. If the dispatch answers `not_delivered`, the row stays `sent` with `redelivered_at` set and ends
   at its deadline. One re-send per command (decision 8).

The column needs a migration: hand-written, idempotent, named to sort after the newest shipped
migration (`apps/api/migrations/README.md`). `device_commands` is intentionally system-scoped
(`docs/agents/tenancy-rls.md:38`, verified). The API wave checks the device-cascade and export lists
for the new column, as that document requires.

### 6.3 Re-send policy per type

**D4.** (a) An allow-list in code. (b) A fail-closed registry beside
`COMMAND_OFFLINE_POLICY_REGISTRY` (`services/commandOfflinePolicy.ts:377`, verified), with a contract
test that every command type is classified.

**Decided: (b), with `leave` as the classification for anything not yet reviewed** (decision 2). The
offline-policy registry shows the pattern works here, and a new type cannot ship unclassified.
Starting classifications the plan proposes and the owner approves:

- `leave`: one-shot deliveries bound to a connection and deadline (`relay-send-once`,
  `routes/agentWs.ts:6045-6060`, verified comment), PAM v2 actuation (its own reconciliation,
  `services/commandResultAcceptance.ts:104-117`, verified comment), `network_diagnostic` (its plan
  expires, `:9-18`, verified comment).
- `resend_unless_superseded`: types where the latest command wins.
- `resend`: idempotent or single-shot maintenance work whose payload is valid until its deadline.

### 6.4 Timeouts, follow-ups, stops and audit

- **Timeouts.** Unchanged. The reaper still owns the deadline (§2.4), and a reaper flip makes the
  re-send compare-and-set fail. A late real result after a server timeout is accepted as today.
- **Follow-up commands.** A replayed result goes through the normal result handler, so its follow-up
  commands are queued after commit and delivered in the existing turn order (#14401). A re-sent
  command waits for owed follow-ups like any send.
- **Stop delivery.** Terminal and tunnel stops are rowless and excluded (§4.7). `agentStopDelivery`
  is unchanged.
- **Audit.** Each re-send and each `fail_fast` writes one audit entry with a system actor: command
  id, device, type, the original `executedAt`, the reason, and the answering `storeId`. Other
  answers are metrics only (decision 11).

### 6.5 Relay `indeterminate` and several API processes

A dispatch that answered `indeterminate` keeps the row `sent` (§2.4), and today that means waiting
for the timeout. Reconcile resolves it on the next connect. `running` or `finished` means the frame
arrived. `never_accepted` means it did not, and the row is re-sent. `indeterminate` ends as today.
Nothing about the relay's own "never retry an `indeterminate` send" rule changes: the re-send is
justified by the agent's proof, not by the relay outcome.

Reconcile always runs on the process that holds the agent's socket, because the request and the
answer travel on that socket. The rows are in Postgres, so it does not matter which process claimed
them. When the reconnect lands on a different process while the old one is still draining, the old
process cannot reconcile, because answers on a superseded socket are dropped and the lease names the
new connection (§5.3). Its in-flight sends to the agent fall inside the 45-second window of §5.5; one
written later is deduplicated by the agent's store, or ignored if the agent has disowned the id.

### 6.6 Old agents

An agent without the capability never sends a hello, so the server never sends a request. Its rows
end exactly as today. The API wave adds a test for this: a socket that sends no hello receives no
reconcile frame, and its `sent` rows are untouched until the reaper.

## 7. Security

- **Only its own commands.** The rows asked about are selected with the claim's identity checks
  (§5.3). The answer can only refer to ids from a request sent on the same connection. An agent can
  name no other agent's or device's command.
- **Replay and forgery of answers.** An answer is accepted on the current socket only, for an
  outstanding `requestId` of that connection object, within 30 seconds, with the hello's `storeId`,
  while the shared presence lease names that connection. A captured answer replayed later matches no outstanding request. A forged `finished` changes
  nothing by itself: only a real `command_result` completes a row, through the existing
  compare-and-set. No answer cancels a row, and none can revive a terminal row, since terminal rows
  are never listed and the re-send compare-and-set requires `status = 'sent'`.
- **Running a command twice by lying.** An agent that falsely answers `never_accepted`, or reports a
  false session id or lineage, gets the same command id once more, with the same payload, on its own
  connection, within the original deadline. It already holds what it would receive. The session id
  and lineage are not credentials: they only decide whether the server re-sends, and a false value
  can only turn a re-send into "ends as today" or into that one re-send. The server accepts one terminal result per row. The
  re-send cap is 1, so a lie cannot repeat. An agent able to lie about its store already runs with
  full rights on its own machine and can run any program there, so it gains no capability it did not
  have.
- **Tenant isolation.** No new table and no new tenant path. One column on `device_commands` and one
  Redis key family for delivery records, both keyed by command id and read only for the agent that
  owns the row. The reads and writes use the same system-scoped `device_commands` access as the result
  path (§2.4).
- **What a compromised agent could already do, and what this adds.** It could already withhold or
  falsify results for commands sent to it, and run anything locally. This feature adds one thing it
  can trigger: one more delivery of a command already addressed to it. That gives it no new data, no
  new reach and no new rights.
- **Data at rest.** §4.6.

## 8. Rollout

**D5. Which side ships first.** (a) Agent first. (b) Server first. **Adopted: (a) for the store and
(b) for the server code behind a switch that is off** (no owner question; approved with the spec), in
this order:

1. The first step (§10): an agent release with durable results until acknowledged, and the server's
   local write classification. Each is safe alone.
2. The agent release with the store and the reconcile answerer. It is inert until a server
   advertises `command_reconcile_v1`, and its durable dedupe and pool-reject results help on their
   own.
3. The server reconcile code with the rollout switch `COMMAND_RECONCILE` at `off` (values `off`,
   `canary`, `on`; the repository's existing rollout-switch pattern). Off means no capability in the
   welcome, so no agent sends a hello. With `canary`, only connections of devices in the organizations
   listed in `COMMAND_RECONCILE_ORG_IDS` get the capability (decision 9).
4. The lab gate (§9). Then `canary` for a few organizations, then `on`, then default `on` in a later
   release. The canary list is cleared in the same change that sets `on`.

**Mixed fleets.** The server decides per connection from the hello, not from a version string. Old
agents, and new agents on old servers, behave as today. The minimum agent version is the release
that ships step 2. It is recorded in the release notes and the lab report, and nothing checks it.

## 9. Verification

### 9.1 Unit and contract tests

- Agent: the store's crash points (kill between each `fsync`), a torn tail, a damaged middle, a
  missing store, disk full with and without the reserve, store rotation and lineage, every answer,
  the `disowned` rule (a late original is ignored, the bound re-send runs, a re-send for another
  request is ignored), one id arriving on the WebSocket and the heartbeat at once, and compaction.
  `go test -race`.
- API: answer fencing (each of the six rules of §5.3 broken one at a time), each of the four belief
  rules of §4.3 broken one at a time (including a row released to `pending` and claimed again for a
  new session), the re-send compare-and-set under two concurrent connections, a re-send whose payload
  preparation fails (the row stays `sent`), the deadline rule, the policy registry contract, and the
  old-agent test (§6.6).

### 9.2 Simulator support

The agent simulator (`agent/tools/agentsim`) answers commands from an in-memory dedupe set that it
clears after 1,024 ids (`agent/tools/agentsim/sim/agent.go:492-542`, verified). It needs:

- a per-agent store model with the real answer rules (sessions, lineage, `disowned`), which survives
  socket drops, survives a simulated process restart with a new session, and can be told to lose
  itself (simulated reinstall);
- the session header on the upgrade and on heartbeats;
- an execution ledger: how many times each command id was **executed**, kept apart from how many
  times it was **delivered**, so that transport retries and duplicate deliveries are not counted as
  duplicate executions;
- the hello, request and answer frames, and result replay until acknowledged;
- injected faults: drop a command frame after the server wrote it, drop a result after the agent
  wrote it, and kill the simulated agent between acceptance and result;
- recorder series for each answer, re-sends, `fail_fast`, and time from reconnect to resolution.

### 9.3 Lab gate in the perf lab

With N = 2 and N = 3 API processes, 1,000 and 2,000 simulated agents, and a steady command load:

- kill one API process with commands in flight;
- restart one API process;
- rolling replacement, with and without drain;
- kill simulated agents mid-command (the store survives);
- simulated reinstall of agents with commands in flight (the store is lost).

**Acceptance:** 0 lost commands and 0 duplicated executions in every repeat. A lost command is a row
that ended by server timeout although the agent finished it or never accepted it, as shown by the
ledger. `indeterminate` outcomes are reported, never counted as passes. Only the reinstall scenario
should produce them. Transport-level duplicate deliveries are reported separately.

The scale-out plan's L2 keeps its "no lost command" criterion and is gated on this feature's lab gate
(decision 10). Until that gate passes, L2 records its lost commands split by cause: never accepted,
result lost, uncertain.

A short pass with real agents on lab machines covers what the simulator cannot: a forced power-off
with a command just accepted, to check the `fsync` ordering, and the Windows ACL check.

### 9.4 What is measured at 10,000 agents

In the scale-out profile P2: reconcile requests per second and deferrals per process, answer
distribution, re-sends, time from reconnect to resolution, extra database transactions per second,
WebSocket frames per second from reconcile and replays, agent store size and `fsync` count per
command (from the simulator model), and the two acceptance counts.

## 10. First step and wave split

**The smallest safe first step**, shippable alone, in two independent parts:

- **Agent: results kept until acknowledged.** Every journalable result is written to disk before it
  is handed to the socket, and deleted only on `ack` or HTTP 200, not when it is queued. On every
  reconnect, all unacknowledged results are sent again, paced as in §5.6, with the bounds of §4.5.
  The #7365 tracker points at these entries instead of holding them in memory only. Its 3-attempt cap
  on `RESULT_PROCESSING_FAILED` stays; replays on reconnect do not count against it. No protocol
  change: servers already acknowledge every result (§2.3), and a duplicate result is harmless
  because of the compare-and-set. This closes the result loss window for finished commands.
- **API: a local write exception is not `offline`.** The local fast path answers a throwing write
  `indeterminate` and keeps the claim, as the relay consumer already does (§2.4). This includes a
  throw from the expectation record after `ws.send` returned. Today the `offline` answer releases the
  claim and `commandQueue` may retry, which can write the same frame twice.

**Proposed waves.** The plan fixes scope and order and splits these further on the agent, API and
simulator seams:

| Wave | Side | Scope | Depends on |
|---|---|---|---|
| W1 | Agent | Results kept until acknowledged (first step) | — |
| W2 | API | Local write classification (first step) | — |
| W3 | Agent | Durable store, store lock across intake paths, durable dedupe, pool-reject results, sessions and lineage, session header, `disowned`, hello and answerer | W1 |
| W4 | Simulator | Store model, ledger, frames, faults, recorder series | protocol frozen in W3's PR |
| W5 | API | Capability flag, session header, delivery records, connect-time flag, request and fencing, re-send with migration and claim-safe preparation, policy registry, metrics, audit, old-agent test | W3 protocol, W2 |
| W6 | Lab | §9.3 gate, then the real-agent pass | W3 released to lab, W4, W5 |

The wire shapes of §5 go into `packages/shared` in W3's pull request, so W4 and W5 build against one
definition.

## 11. Decisions (Gate A, approved 2026-12-19)

The owner approved every recommendation as written.

| # | Question | Decision | Reason |
|---|---|---|---|
| 1 | Store location | (a) The same root as today's outbox and journal, without the temp fallback | One root, a simple upgrade, and no move of files customers may already have. |
| 2 | Default re-send policy for unreviewed types | (a) `leave`; types move to another class one review at a time | Fails closed, as the offline-policy registry does. |
| 3 | A proven `never_accepted` for a type that must not be re-sent | (a) Fail the row at once as `not_received` | The agent proved it never saw the command; an early, honest failure beats a 30-minute wait. |
| 4 | Rows claimed by a heartbeat whose response was lost, WebSocket still up | (a) Ask once per row and connection for rows claimed more than 2 minutes ago with no progress and no result, in the first version | Same frames and budget; covers a loss a process kill produces without a reconnect. |
| 5 | Agents with no WebSocket | (a) No reconcile in the first version | Small population and a second answer path; their results are still kept until acknowledged. |
| 6 | Result bodies at rest | (c) Plain files with the permissions of §4.6, deleted on `ack`, plus a per-type status-only list that starts empty | Encryption with a key on the same machine protects only against a copied disk and costs a key store per platform. |
| 7 | Retention of unacknowledged results | (a) 7 days, 256 files, 64 MiB | A device offline over a weekend should not lose a finished result. |
| 8 | Re-sends per command | (a) 1 | A second loss within one deadline points to a problem a re-send will not fix, and 1 bounds what a lying agent can trigger. |
| 9 | Enablement | (b) A server rollout switch plus an organization canary list | A few organizations run it before the whole fleet does. |
| 10 | Scale-out gate wording | (a) Keep L2's "no lost command" and gate it on this feature's lab gate; until then L2 records losses by cause | The criterion stays honest and measurable. |
| 11 | Audit volume | (a) An audit entry per re-send and per `fail_fast`; metrics for the rest | A command delivered twice to a customer machine is an event an operator may need to find later. |
| 12 | Agent restarts with a fast reconnect | (a) Accept that such rows end as today | API failover keeps one agent session; a clean-close rule can follow once the lab shows how often restarts strand commands. |

## 12. Alternatives considered

- **Blind re-send of every `sent` row on reconnect.** Rejected: it runs commands twice whenever the
  result, not the command, was lost.
- **Treat the agent's `indeterminate` as safe to re-send.** Rejected after an independent review of
  #14534's design note: an agent that lost its history cannot prove anything, and a re-send could run
  the command twice.
- **A clock rule instead of delivery records.** An earlier draft let the server believe
  `never_accepted` for rows claimed after the store's first welcome timestamp plus a margin for clock
  difference. An independent review found it unsound: a row can go back to `pending` and be claimed
  again, which clears `executedAt` (`services/patchJobFinalizer.ts:369-388`, verified), so a late
  claim time says nothing about an earlier delivery to a lost store; and the margin assumed bounds on
  clock difference and on welcome delay that nothing enforces. Delivery records keyed by session id
  use no clock and record every delivery.
- **Exactly-once via idempotency keys in every command handler.** Rejected as the main mechanism:
  it needs changes in every handler and still needs results kept until acknowledged. Handlers that
  are already idempotent are what the `resend` policy class reflects.
