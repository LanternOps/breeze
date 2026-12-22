---
tracking_issue: LanternOps/breeze#14783
---

# Correct a Route's Audit Entry When Its Change Is Not Saved: Implementation Plan

> **For agentic workers:** implement task by task, in one PR. Write each red test first and see it fail for the
> stated reason. Steps use checkbox (`- [ ]`) syntax.

**Goal:** an audit entry whose request did not save its database changes is followed by a second entry that says
so, and every reader shows the two together.

**Architecture:** every entry is written at once, on its own connection, as today. The open database transaction
keeps a short in-memory list of the `success` entries written during it. After a commit the list is thrown away.
After a rollback one correcting entry is appended for each entry on it. No call site changes and no migration.

**Evidence:** every `path:line` is on commit `5babd7fbaee39fd97f0aa4856952106d1dba0fb9`. Paths are under
`apps/api/src/` unless they start with another root folder. **[V]** = read in the code. **[I]** = inferred from
code that was read, not run. No test was run for this plan.

**Design approved 2026-12-22.** The seven decisions of section 9 are settled as recommended. The work is split in two,
because a failed commit is rare and most readers stay correct without a change:

- **Wave 1:** tasks 1 to 4 (scope, ids, the correction, the proof on Postgres), and of the readers in 4.2 only these:
  the audit page (list, search, single entry) with its mark, the CSV and JSON export column, `excludeActions`, and the
  user risk score, which must not count a correction against a person.
- **Later, on its own:** the other readers of 4.2 (reports and stats, device change history, the assistant's tools,
  security events, the dashboard and organization feeds). Until then they show a correction as an ordinary entry with
  its full sentence.

## 1. Problem

`writeRouteAudit` starts its insert at the call and does not wait for it (`services/auditEvents.ts:219`, `:244`)
[V]. The insert runs in its own system-scope transaction on another connection
(`services/auditService.ts:144-186`) [V]. Most handlers call it while the request transaction is still open. If
that transaction then fails at commit, the change is rolled back and the entry that says it happened stays, with
nothing beside it.

### 1.1 Considered and rejected: hold the entry until the commit

The first version of this plan held each `success` entry and wrote it after the commit. Rejected. An audit log
should rather hold one entry too many, clearly corrected, than lose the entry of something that happened. Holding
loses evidence in two ways:

- **A process that stops** between the commit and the write leaves a change with no entry.
- **An effect that does not depend on the request transaction** would lose its entry when that transaction rolls
  back, although the effect stands. Three examples:
  - `script.execution.cancel`: the cancellation commits in its own system transaction unless the caller already
    holds system scope (`services/scriptCancellation.ts:82-85`, `:322`), and the entry follows in the request
    (`routes/scripts.ts:1901-1903`) [V].
  - Organization creation and import: the row is committed in a separate system transaction
    (`routes/orgs.ts:2466-2467`, `services/orgImport/index.ts:713`), and creation is then audited in the request
    (`routes/orgs.ts:2521-2523`) [V].
  - Endpoint isolation through an integration: the order is sent out (`services/sentinelOne/actions.ts:235`)
    before anything is stored (`:270`) [V].

The call does not show which kind an entry is. A list of refusal names does not catch these, and sorting more than
850 calls by hand is not wanted.

## 2. What exists

| Fact | Where |
|---|---|
| The auth middleware runs the whole handler in one transaction, unless the route manages its own context | `middleware/auth.ts:967-987` [V] |
| A context opened inside an open context joins it | `db/index.ts:1121-1123` [V] |
| Both openers of a transaction go through `runInPoolSlot`, which learns how the transaction ended and then releases the permit | `db/index.ts:703`, `:776-812`, `:1147`, `:1599` [V] |
| Both call `slot.throwIfAbandoned()` as their last step before COMMIT | `db/index.ts:1176`, `:1619` [V] |
| `writeRouteAudit`, `writeRouteAuditAsync`, `writeAuditEvent` and `writeAuditEventAsync` all end in `createAuditLogAsync` | `services/auditEvents.ts:139-141`, `:219-221`, `:244-267` [V] |
| `createAuditLogAsync` marks the request as audited at the call, then inserts; a failed insert goes to a bounded in-memory queue: 3 attempts, drained every 30 s | `services/auditService.ts:61-66`, `:207-216`; `index.ts:2645` [V] |
| `audit_logs` is append only, its primary key is `id`, and the id is a random v4 uuid from the database | `apps/api/migrations/2026-05-25-a-audit-log-append-only.sql:17-22`, `0001-baseline.sql:6348`, `db/schema/audit.ts:17` [V] |
| Some audit rows already have an id computed by the application | `services/wisp/unattendedAudit.ts:27-29` [V] |

**When does a request transaction roll back?** A handler that returns 4xx or 5xx, or that throws, still commits:
Hono's `compose` catches the error and `next()` resolves (hono 4.13.23, `dist/compose.js:34-45`) [V]. It rolls back
when a statement failed on it, even if the handler caught that error (postgres.js 3.4.9, `src/index.js`, function
`scope`) [V], or when COMMIT itself fails. So corrections are rare.

## 3. The design

### 3.1 The transaction remembers

New leaf file `db/transactionScope.ts`, importing only `node:async_hooks`:

```ts
export type NotSaved = 'not_saved' | 'unknown';
export interface TransactionScope {
  state: 'open' | 'settled';
  commitReached: boolean;
  remembered: number; // for the warning about an abandoned transaction
  /** Set by the audit writer. Returns the work to start now, or undefined when no entry needs a correction. */
  onEnd?: (how: 'committed' | NotSaved) => (() => Promise<void>) | undefined;
}
/** The transaction itself, or a savepoint in it. */
export interface Frame { scope: TransactionScope; parent?: Frame; rolledBack: boolean }

/** The frame around this call, or undefined: no transaction, or it has already ended. */
export function currentFrame(): Frame | undefined;
export function runInScope<T>(scope: TransactionScope, fn: () => Promise<T>): Promise<T>;
/** Runs `open` in a child frame and marks it when `open()` rejects. `open` starts the savepoint itself.
 *  With no frame around it, it only runs `open`. */
export function runInSavepointFrame<T>(open: () => Promise<T>): Promise<T>;
export function exitScope<T>(fn: () => T): T;
```

`db/index.ts` uses it in these places. Its exports and its existing after-commit list do not change.

1. `runInPoolSlot` creates the scope next to the existing list (`:750`, `:763`). In the callback that already runs
   the deferred work after the permit is released (`:797-803`) it settles the scope and calls `onEnd`, also after a
   commit, because a savepoint may have rolled back. If work comes back it starts it as one task with
   `startAfterContextExitTask` (`:970`), so it runs outside every context.
2. Both openers set `commitReached = true` right after `slot.throwIfAbandoned()`.
3. `withDbTransaction` (`:1678`) wraps the whole `executor.transaction(...)` promise in a savepoint frame. Wrapping
   only the callback is not enough: when the callback caught a failed statement and returned, postgres.js still
   rolls the savepoint back afterwards [V].
4. The `db` proxy (`:2036`) does the same for `db.transaction(...)` when a context is held.
5. `runOutsideDbContext` (`:1799`) leaves the scope, as it leaves the list.

A leaf file is needed because more than 3,000 API test files mock `../db` [V, by script on the earlier commit]. In
those tests there is no scope and nothing is remembered.

### 3.2 Which end was it?

| What the opener sees | Outcome |
|---|---|
| The promise resolved | Taken as committed: forget everything, except entries of a rolled-back savepoint |
| It rejected and `commitReached` is false | `not_saved`: COMMIT was never sent |
| It rejected after `commitReached`, and the error is a server error (`name === 'PostgresError'`) with a SQLSTATE outside 08, 57P and 40003 | `not_saved`: the server refused the commit, or the driver rolled back for a caught statement failure |
| Anything else after `commitReached`: `CONNECTION_*`, a raw socket error, a terminated backend | `unknown` |
| A savepoint promise rejected | `not_saved` for the entries written before that, whatever happens to the transaction. Later ones: 4.5 |

Check the error name and not only the shape of the code: `EPIPE` also looks like a SQLSTATE. Do not reuse
`classifyPoolSlotSettlement` (`db/poolAdmission.ts:292-296`): it calls a raw socket error an ordinary rejection
[V]. When in doubt the answer is `unknown`, never `not_saved`.

- **A connection lost in the middle of a request** often ends as `unknown`, although COMMIT was never sent: Hono turns
  the failed statement into a response, the callback returns, and `commitReached` is set. That is honest and safe.
- **Limit: a commit that is really a rollback.** If a statement that nobody awaited fails after the callback has
  returned, Postgres answers COMMIT with the tag `ROLLBACK` and no error, and postgres.js resolves the promise
  (`src/index.js`, `scope` does not look at the result of `commit`) [V for the driver, I for the case]. The change is
  lost and no correction is written, as today. See decision 6.

### 3.3 The writer remembers itself

`createAuditLogAsync` gives each entry its id with `randomUUID()` before the insert, and puts a small record on the
current frame. Nothing is awaited.

```ts
export async function createAuditLogAsync(params: CreateAuditLogParams): Promise<void> {
  markRequestAuditWritten();
  const entry = { ...params, id: randomUUID() };
  const first = storeOrQueue(entry);   // never rejects: 'stored' | 'queued' | 'dropped'
  rememberForCorrection(entry, first); // result === 'success' and an open frame, else no-op
  await first;
}
```

The logic lives in a new `services/auditCorrections.ts`. It receives `storeOrQueue` as an argument, so the two
files do
not import each other. The record holds: id, organization, partner, actor,
resource, action, IP, user agent, `initiatedBy`, the time of the call, the scope keys of 3.4, the frame, and the
promise `first`. It does not hold `details`, so a large entry is not kept in memory.

An id given by the application has one side effect: a retry after a lost answer would now fail on the primary key.
`storeOrQueue` and the queue treat a unique violation on `audit_logs_pkey` as stored. Today such a retry stores the
row twice [I].

### 3.4 The correcting entry

| Field | Value |
|---|---|
| `id` | The first entry's id with the version digit `4` replaced by `8`. See 4.1 |
| `action` | **`audit.entry.corrected`** |
| `result` | `failure` |
| Organization, partner, actor, resource, IP, user agent, `initiatedBy` | As in the first entry |
| `errorMessage` | One of the texts below |
| `details` | `correctsEntryId`, `correctsAction`, `recordedAt` (time of the first call), `outcome` (`not_saved` or `unknown`), `part` (`request` or `savepoint`), `firstEntry` (`stored`, `queued`, `dropped`, `pending`), and the scope keys |

Texts, stored in English:

- `not_saved`: "Corrects <action> (<id>): the request that recorded this did not save its database changes."
- `not_saved`, savepoint only: "... the part of the request that recorded this did not save its database changes."
- `unknown`: "... it is not known whether the request that recorded this saved its database changes."

None of them says that nothing happened. For an effect that stands on its own, all of them are still true. Labels on a
page follow the same rule: they speak of the request ("Request not saved"), never of the action ("Not saved").

**Scope keys.** Some readers narrow or name a row by keys inside `details`: `deviceId`, `linkedDeviceId`,
`deviceIds` (`services/aiToolsAudit.ts:190-207`), `rawActorId` (`routes/auditLogs.ts:466`, `:822-826`), `sessionId`,
`agentId` and the service principal's id and name (`routes/auditLogs.ts:192-248`, `:277`) [V]. The correction copies
these keys and no others. In particular not `executionId` or `commandId`: `services/aiOriginSummary.ts:170-186` finds
the newest entry by them. Every reader then treats it exactly as it treats the first entry. A test pins the list.

A new action name is needed so that no reader that matches an exact action or a prefix such as `device.` takes a
correction for an action.

## 4. What the plan settles

### 4.1 How the correction points to the first entry

- **The insert does not return an id in time**, because nobody waits for it. So the application makes the id. The
  column default stays for every other writer.
- **The request id is not used.** One exists (`middleware/requestPathLogger.ts:18-23`) [V], but it is not stored on
  audit rows and does not name one entry among several.
- **Both directions work without an index or a migration.** `details.correctsEntryId` names the first entry. In the
  other direction the correction's id is computed from the first id, so a reader finds it by primary key:
  `overlay(id::text placing '8' from 15 for 1)::uuid`. Version 8 is the uuid version reserved for custom use. Only
  v4 ids have a correction id; for any other id the function returns null. The reader also checks the action.
- **There can be only one correction per entry**, because its id is fixed.
- **The first entry may not be stored yet.** The correction waits for the first attempt of the first entry, and
  then states what it saw in `firstEntry`:
  - `stored`: the normal case.
  - `queued`: it is in the retry queue. The queue is drained from the end (`services/auditService.ts:279`) [V], so the
    correction may be stored first and carry the earlier time. The ids still join them, and `recordedAt` gives the
    true time.
  - `dropped`: it was refused for good or the queue was full. The correction is still written. It then is the only
    trace of the action, and it says so.
  - `pending`: the wait ran out. It is 30 seconds for all entries of one transaction together.

  The value says what was known when the correction was written. A `queued` first entry can still be dropped after its
  last attempt. The correction then names an id that is not in the log, and its own text still says what was recorded.
- **Limit.** If the organization itself was created in the transaction that rolled back, neither entry can be stored:
  the foreign key refuses both, as it refuses the first one today. The log line of 4.7 remains.

### 4.2 How readers show it

One helper, `loadCorrections(ids)` in `services/auditCorrections.ts`: a primary-key read for the rows just read, in
the caller's own database context. It returns `{ id, outcome, part }` per first entry. Organization and partner are
equal on both rows, so whoever may read the first may read the correction (`services/auditReadScope.ts:31-38`) [V].

**Rule:** a reader that lists entries marks the corrected one. A reader that counts shows the number of corrected
entries beside the count. It does not subtract them, because the effect may stand. In JSON the field is always
`correction: null | { id, outcome, part }` on a first entry and `corrects: { id, action, outcome }` on a correcting
one.

| Reader | Change |
|---|---|
| Audit page: list, search, `/logs`, single entry (`routes/auditLogs.ts:772-786`, `:790`, `:836`) | Both fields on every entry, and `errorMessage` on a correcting one. Partner scope uses the same routes |
| Fast path of the dashboard (`routes/auditLogs.ts:503`) | Same: the lookup runs on its result |
| `excludeActions` in both query paths (`routes/auditLogs.ts:411-414`, `:516-518`) | Also leaves out a correction whose `correctsAction` is excluded. Otherwise corrections of hidden agent traffic fill the five rows of the dashboard |
| Exports, CSV and JSON (`routes/auditLogs.ts:872`, `:936`) | New last column `correction`. On a first entry: empty, `not_saved` or `unknown`. On a correcting entry: `corrects <id>`. The server adds it whenever `action` or `result` is exported, also when the caller chose the columns: a deliberate change of that contract. It becomes a valid name in `auditExportColumns` (`:68-83`). JSON with chosen columns has the same text, JSON without has the fields above. Lookup in groups of 1,000 |
| Reports and stats (`routes/auditLogs.ts:992-1100`) | Counts stay. Each count of actions gets a `corrected` number. Correcting entries are not counted as a person's action |
| Change history of a device (`services/deviceEventFeed.ts:257-377`) | Both fields on each row; `message` ends in "(request not saved)" or "(request outcome unknown)"; a label for the new action, without the "(failed)" that a `failure` gets today (`:559-571`) |
| AI tool `get_device_events` (`services/aiToolsDeviceInventory.ts:79-93`) | Copies named fields only, so both fields are added there |
| AI tool `query_audit_log` (`services/aiToolsAudit.ts:219-256`) | `correction` on each entry, and one sentence in the tool description |
| AI security events (`routes/ai.ts:1900-1965`) | `correction` on each entry |
| User risk score (`services/userRiskScoring.ts:674-686`) | Leave out `audit.entry.corrected`. It counts a person's `failure` entries of 30 days [V], and a failed commit is not the person's failure |
| Tenant export (`services/tenantExportPolicyRegistry.ts:253`) | None. Both rows are exported. `details` is not, so `errorMessage` names the first action and id |
| Readers that match an exact action (sign-in and abuse signals, idempotency markers, state kept as an entry) | None. The new action does not match. The first entry still counts, which is right: the attempt was made, or the entry itself is the state |
| API description and docs (`openapi.ts:5852`, `apps/docs/src/content/docs/reference/audit-logs.mdx`) | The new fields, the column and the action |
| Origin of a run (`services/aiOriginSummary.ts:170-186`), and address signals (`services/abuseSignals/originIp.ts:361-381`) | None. The first matches a key that is not copied. The second reads person and address, which are equal on both rows |
| Last activity of an organization (`services/orgSummary.ts:283-287`) | None. It takes the newest time only |

Web: a badge "Request not saved" or "Request outcome unknown" next to the action, with the full sentence as its text
for screen readers, in `AuditLogViewer`, `AuditLogDetail` (with a link to the other entry), `DeviceActivityFeed`,
`DeviceEventLogViewer`, `RecentActivity` and the organization overview. `UserActivityReport` counts the entries
itself, so it shows
"N, M corrected" and leaves the correcting entries out. All locales get the texts.

A filter by action finds the first entry with its mark. A filter by `audit.entry.corrected` lists every correction.

### 4.3 The generic fallback entry

It does not change. The request is marked as audited at the call, as today, so a request that wrote its own entry
gets no fallback entry (`index.ts:884-886`) [V]. After a failed commit the log then holds the first entry and its
correction, and no third entry says the same. A request with no entry of its own still gets the fallback entry with
`failure`. The correction is stored without marking the request, so it can never silence a fallback entry. The
fallback entry is written outside the request transaction and is never corrected.

### 4.4 The audit chain

Both entries are ordinary inserts, each in its own system transaction. The seal takes its place at each COMMIT
(`apps/api/migrations/2026-06-11-h-audit-chain-seal-and-verify.sql:45`, `:86-90`) [V]. Nothing is updated or
deleted. When the first entry was stored at its first attempt the correction comes after it in the chain, because it
waited. In the `queued` and `pending` cases the order may be reversed. The chain is valid in both cases, because it
records the order of the commits. Retention needs no change: both rows are at most minutes apart.

### 4.5 Savepoints, self-managed contexts, streaming, unawaited work

| Case | Result |
|---|---|
| Savepoint rolled back and caught, the request commits | Only the entries written inside it, or inside a savepoint within it, are corrected, with `part: 'savepoint'` |
| Savepoint rolled back, then the transaction ends too | One correction per entry. `not_saved` wins over `unknown` for these entries |
| Entry inside `runOutsideDbContext` | Belongs to the context opened there, or to none. Not to the request |
| Route that manages its own context, `runBulkItems` (`lib/bulkOps.ts:160-187`) | An entry inside a short context follows that context. An entry after it is not remembered: the change is already committed |
| Streaming body, or work that a handler did not await | While the transaction is open: remembered. After it has ended: written as today, not remembered. The code cannot know whether it describes the undone change |
| Work beside a failed savepoint that goes on after the rollback, such as a sibling in a `Promise.all` | Its later statements belong to the outer transaction and may be saved. So an entry written through a savepoint that has already rolled back gets `unknown` when the transaction commits, and `not_saved` when it rolls back |
| Entry written while COMMIT is under way | Still open, so remembered |
| Work that is retried in a new transaction | Each try has its own entry. Failed tries get a correction, the last one does not |
| Jobs and WebSocket handlers that write through `createAuditLogAsync` inside a context | Covered by the same rule. The text says "request" there too |

Corrections are written when the outermost transaction has ended, also for a savepoint. A write at the moment the
savepoint fails would ask for a second connection while the request holds its first.

**Not covered:** `tx.transaction(...)` on an explicit `tx`, which passes neither the proxy nor `withDbTransaction`.
It is used in 18 places and no `writeRouteAudit` call is written directly inside one [V, by script; calls through a
helper were not traced]. Such an entry would belong to the frame around it.

**Abandoned transaction.** It rolls back when it ends (`db/index.ts:1172-1176`) [V], and only then is the correction
written. If it never ends there is no correction. The existing warning (`:754-760`) also gives the number of
remembered entries, also when no other work is waiting.

### 4.6 Which writers are covered

| Writer | Covered |
|---|---|
| `writeRouteAudit`, `writeRouteAuditAsync`, `writeAuditEvent`, `writeAuditEventAsync`, direct calls of `createAuditLogAsync` | Yes, in one place. So there is no second wave for `writeAuditEvent` |
| `createAuditLog`, `writeAuditEventStrict` | Yes, with the same call after the row is stored. They use the same `persistAuditLog`. See decision 2 |
| `insert(auditLogs)` in the transaction of the change | No, and not needed: the row is rolled back with the change |
| `insert(auditLogs)` in a system transaction of its own, for example `routes/remote/helpers.ts:359-374` | No. The insert does not pass the writer. These are service events, and moving them is a separate change |
| Entries whose result is `failure`, `denied` or `dispatched` | No, as directed. **Known gap:** a `dispatched` entry can name a command whose row was rolled back, so it was never sent. See decision 7 |

**No new guard test.** The first plan needed one because a wrong writer lost evidence. Here every entry is stored
whatever the writer, and the common path covers new call sites by itself. `services/auditDirectInsertTracking.test.ts`
keeps watching the direct inserts.

### 4.7 When writing the correction fails

- It goes to the same retry queue, with the same three attempts, and is then dropped, counted and reported
  (`services/auditService.ts:218-262`, `:300-311`) [V].
- **It never takes the place of a first entry.** A database that fails commits also fails inserts. A correction is
  queued only while the queue is under half of its two limits. Above that it is dropped with the existing
  `queue_full` reason.
- At the moment of the rollback, before any write, one `console.warn` per transaction states the outcome, the number
  of entries and up to 20 ids. If the process stops there, the log line is what remains.
- New counter `breeze_audit_entries_corrected_total{outcome}`. No Sentry event: the failed commit reports itself.

**Orderly stop.** Today the shutdown drains only the retry queue (`services/refusalAuditAggregator.ts:423-437`,
`worker.ts:776-781`) [V]. The running correction tasks are kept in a set, and both shutdowns wait for them before the
drain, inside the same five seconds.

**Limit.** If the process dies between the rollback and the correction, the first entry stays without one, as today.
See decision 1.

### 4.8 Cost and cap

**Normal path:** one `randomUUID()`, one object and one array push per `success` entry; one small object per
transaction and per savepoint. No statement, no connection, no wait. The list is released at the commit.

**After a rollback:** one insert per remembered entry, one after the other, in one background task. It starts after
the request has given back its connection, and the caller does not wait.

**Full pool:** the correction waits for a permit like any other new work, up to the acquire
limit (`db/prologueDeadline.ts:105`) [V], and then goes to the queue.

**Cap: 2,000 remembered entries per transaction** (small records, about 1 MB). Above it, entries are still written at
once as always, but are only counted. After a rollback the first 2,000 are corrected, and one `console.error` gives
the
number of the rest by organization or partner. A counter `breeze_audit_corrections_over_cap_total` shows it. Those
entries stay unmarked. A summary entry was considered and rejected: it has no single actor, readers could not mark the
entries by it, and it could show action names to a reader who may not see the entries themselves. See decision 5.

## 5. Tenant and permission rules kept

- `audit_logs` policies, the partner read policy, the append-only triggers and the chain do not change.
- The correction takes organization and partner from the stored form of the first entry, so an organization row still
  never carries a partner.
- The scope lives in async storage and belongs to one transaction. It is never module state.
- No permission or site check moves. Readers look up corrections in the caller's context, only for rows that caller
  has just been given.
- Log lines use ids and action names only, never names, details or error text, as `droppedEntryLogFields` does
  (`services/auditService.ts:103-122`) [V].

## 6. Tasks (one wave)

Run a single unit file with `cd apps/api && npx vitest run <path>`. For integration files start
`pnpm test-stack up`, run `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`, and end with
`pnpm test-stack down`. Never `pnpm --filter <pkg> test -- --run <path>` (`docs/agents/testing.md`).

**Task 1. Scope and frames.** Files: new `db/transactionScope.ts` and its test; `db/index.ts`,
`db/afterContextExit.test.ts`.

- [ ] Red unit tests: no frame outside a transaction or after it ended; a child frame is marked when the savepoint
      rejects after its callback has returned; siblings and the parent are not marked; a joined inner context has the
      outer scope; `runOutsideDbContext` has none.
- [ ] Red tests of the outcome table in 3.2 with the fake driver of `db/afterContextExit.test.ts`, one per row, among
      them `EPIPE`, `ECONNRESET`, `CONNECTION_CLOSED`, 57P01 and a deferred 23503.
- [ ] Red test: an entry through a savepoint that has already rolled back, with the outer transaction committing and
      rolling back.
- [ ] Wire the places of 3.1. The existing tests in this file, `db/dbContextMemo.test.ts` and
      `db/poolAdmissionWiring.test.ts` pass unchanged. Deferred work must not start a microtask later than today
      (comment at `db/index.ts:784-790`).

**Task 2. Ids made by the writer.** Files: `services/auditService.ts` and its test, and
`services/auditService.trigger.test.ts`, which compares the whole inserted row (`:18`, `:23`) and must accept the id.

- [ ] Red tests: the insert gets a v4 id; a retry uses the same id; a unique violation on `audit_logs_pkey` counts as
      stored, any other unique violation stays permanent; the attempt reports `stored`, `queued` or `dropped`.
- [ ] Implement. `createAuditLogAsync` still never rejects and still marks the request synchronously.

**Task 3. The correction.** Files: new `services/auditCorrections.ts` and its test; `services/auditService.ts`.

- [ ] Red unit tests: only `success` is remembered; no correction after a commit; every field of 3.4; the scope keys
      are copied and nothing else from `details`; the texts for each outcome and part; `firstEntry` in each of its
      four
      values; one shared limit of 30 seconds; the cap and its log line; the half-queue rule; the shutdown waits for a
      running correction; a correction is never remembered itself and does not mark the request; the log line holds
      no name, detail or error text.
- [ ] `correctionIdFor` in TypeScript and the SQL form give the same value; null for ids that are not v4.
- [ ] Implement, with the counters and the wait in `drainAuditWritesForShutdown` and `worker.ts`. Then add the same
      call
      to `createAuditLog`.

**Task 4. Proof on real Postgres.** File: new `__tests__/integration/routeAuditCorrection.integration.test.ts`. A
small
test router behind the real `authMiddleware` and the real fallback callback, loaded as
`__tests__/integration/auditFallbackOrg.integration.test.ts:36-51` does it. `failItemAtCommit`
(`__tests__/integration/helpers/bulkAuditTiming.ts:108`) fails a commit.

- [ ] **Commit fails:** 500, the row is unchanged, the first entry **and** its correction exist with the ids of 4.1,
      the correction follows in the chain, and there is no fallback entry. *Red today: no correction.*
- [ ] **A caught statement failure** outside a savepoint gives the same result.
- [ ] **A caught savepoint:** the request succeeds. Entries before, inside and after it all exist. Only the inner
      one is
      corrected, with `part: 'savepoint'`. Run it twice: catch outside `withDbTransaction`, and a callback that
      catches
      its own failed statement.
- [ ] **An independent cancellation:** the handler calls the real `cancelScriptExecution` for a running execution,
      writes
      its entry, and the request commit fails. The execution is still cancelling, the first entry exists, and the
      correction has the exact sentence of 3.4.
- [ ] **Commit** (control, passes today): the first entry exists, and a spy that calls through shows that no
      correction was started. The same for
      a handler that returns 409 and for one that throws.
- [ ] **Unknown outcome:** a deferred trigger holds the COMMIT on an advisory lock, the backend is terminated, and the
      correction has `outcome: 'unknown'`. It needs a trigger of its own: the one in `bulkAuditTiming.ts` raises an
      error
      after the lock.
- [ ] **Two organizations** in one failed request: one pair in each, `audit_log_verify_chain` returns no row for
      either,
      and a reader of one organization sees only its own pair.
- [ ] **Partner entry** (no organization): the correction has the partner id, and only that partner can read it.
- [ ] **Full pool,** on a fresh `db` module with a small pool and `DB_POOL_ACQUIRE_TIMEOUT_MS=1000`, loaded as
      `dbPoolRecovery.integration.test.ts:223-228` does it. Every other permit is held and the COMMIT waits on a
      lock for
      longer than the limit, so the first entry goes to the queue. Then the commit fails. The response comes without
      waiting for the correction, the correction says `queued`, and after `drainAuditRetryQueue({ nowMs })` both
      exist.
      Releasing the request's permit too early would let the first entry in and make this test prove nothing. A second
      test keeps the pool full after the failure, so the correction is queued too, and drains it.
- [ ] **No own entry** (control): a failed commit leaves one fallback entry with `failure`, as today.

Wait for expected rows with `awaitAuditRows`. An absence is proved by the spy, never by a delay alone.

**Task 5. Readers.** Files: the API files of 4.2 and their tests; `aiToolsAuditDetailsSiteScope.integration.test.ts`.
`routes/auditLogs.test.ts:648` and `:661` pin the exported columns and change on purpose. Reader tests that mock a
single `db.select` need a second answer [I].

- [ ] Red tests: list, search, `/logs`, single entry, fast path and both exports mark a corrected entry; an action
      filter
      that leaves the correction out still shows the mark; `excludeActions` hides corrections of excluded actions;
      reports return `corrected` beside unchanged counts and do not
      count corrections as actions of a person; the device feed marks a `device.` entry in the filtered view; the risk
      score does not change; a caller limited to some sites gets the correction exactly when they get the first entry.
- [ ] Implement `loadCorrections` and use it in each.

**Task 6. Web.** Files: the components of 4.2, `apps/web/src/components/audit/AuditExport.tsx`,
`apps/web/src/lib/auditFormat.ts`, all locales. Read `docs/agents/ui-coherence.md` first.

- [ ] Red component tests: the badge and its text for both outcomes; no badge without a correction; the detail view
      links
      both entries; the activity report shows the corrected number.
- [ ] Implement.

**Before the PR:** the full API and web unit suites, `test:rls`, and the integration files named `audit*`, `*Bulk*`,
`caughtQuery*`, `portalAuthAudit*` and `dbPool*`. CI runs the rest. Then add one paragraph to
`docs/agents/tenancy-rls.md`, next to the catch rule: an entry is written at once, and a rollback adds a correction.

## 7. Rollout, release notes, undo

- **Rollout:** an ordinary API and web release. Old and new processes can run side by side. Watch
  `breeze_audit_entries_corrected_total`: it should stay near the number of failed commits. A sudden rise means
  commits
  are failing, and is worth a look for its own sake.
- **Release note:** "When a request could not save its changes, the audit log now adds an entry that says so and marks
  the original one. Nothing is removed from the log. Audit exports have one new last column, `correction`. No
  action is
  needed."
- **Undo:** go back to the previous version. There is no schema change. Corrections already written stay valid
  entries,
  and the chain verifies with either version.

## 8. Out of scope

- Correcting `dispatched` entries (decision 7), and a commit that Postgres turned into a rollback (decision 6).
- Entries from before this release. Nothing records how their request ended.
- A durable queue for audit entries.
- Direct inserts in a transaction of their own, and `tx.transaction(...)`.
- Whether a request whose handler throws should roll back.
- The wording, result or coverage of any existing entry.

## 9. Open decisions

**1. A process that stops between the rollback and the correction.**
- A. Accept. The first entry stays without a correction, as today, and the log line remains.
- B. Store the list in Redis or a table while the transaction is open. No window, but a write on every request.

**Recommend A**: no evidence is lost, and the normal path stays free.

**2. The strict writers (`createAuditLog`, `writeAuditEventStrict`).** They do not pass `createAuditLogAsync`.
- A. Include them. One line, the same wording, one rule for the reader.
- B. Leave them out, as the letter of the direction says. A failed commit then leaves some entries without a mark.

**Recommend A**: their entries stand next to the others and a reader cannot tell them apart. The plan assumes A.

**3. The wording for a savepoint.**
- A. "the part of the request that recorded this". True when the rest of the request was saved.
- B. The same sentence as for the whole request. One text fewer, but not true in this case.

**Recommend A.**

**4. Counts in reports.**
- A. Keep the count and show the corrected number beside it.
- B. Subtract corrected entries. Simpler to read, but it hides effects that stand on their own.

**Recommend A.**

**5. The cap.**
- A. 2,000 per transaction, then a log line and a counter.
- B. No cap. Every entry is marked, but one failed transaction can start any number of inserts.

**Recommend A**: most handlers write one entry [I], and bulk work already commits item by item.

**6. A COMMIT that Postgres answers with `ROLLBACK`** (3.2).
- A. Leave it out here. Open a separate issue: the repository already patches postgres.js
  (`patches/postgres@3.4.9.patch`), and a small addition could reject the promise.
- B. Add it to this wave. The gap closes, but requests that answer 200 today would then fail.

**Recommend A**: it changes far more than the audit log, and needs its own review.

**7. `dispatched` entries.**
- A. Correct only `success`, as directed.
- B. Also correct `dispatched`. The same sentence is true for them, and it is one more value in one condition.

**Recommend B later**: ship A as directed, then add B once the first release has shown the volume.
