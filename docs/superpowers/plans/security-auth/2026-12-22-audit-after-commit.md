---
tracking_issue: LanternOps/breeze#14783
---

# A Route's Audit Entry Is Written After Its Change Commits: Implementation Plan

> **For agentic workers:** implement one wave at a time, task by task. Write each red test first and see it
> fail for the stated reason. Steps use checkbox (`- [ ]`) syntax.

**Goal:** an entry that says a change happened is stored only if that change was committed.

**Architecture:** the database context keeps a list of entries for its open transaction. `writeRouteAudit` puts
a success entry on that list. After the commit the context writes the list, in order, on its own connection.
After a rollback it drops the list. Refusals and failures are still written at once. No call site changes, no
migration.

**Evidence:** every `path:line` is on commit `345ef930c0c77df939a88256dca1500e915fe1e8`. Paths are under
`apps/api/src/` unless they start with another root folder. **[V]** = read in the code. **[I]** = inferred from
code that was read, not run. No test was run for this plan.

## 1. Problem

`writeRouteAudit` starts its insert at the call and does not wait for it (`services/auditEvents.ts:219`, `:244`)
[V]. The insert runs in its own system-scope transaction on another connection
(`services/auditService.ts:144-186`) [V]. Most handlers call it while the request transaction is still open. If
that transaction then fails at commit (a deferred constraint, a serialization failure, a lost connection), the
change is rolled back and the entry that says it happened stays.

## 2. What exists

| Fact | Where |
|---|---|
| The auth middleware runs the whole handler in one transaction, unless the route manages its own context | `middleware/auth.ts:967-987` [V] |
| A context opened inside an open context joins it; there is one transaction | `db/index.ts:1121-1123` [V] |
| Each outermost context has a list of deferred work. It runs after the transaction has settled and its pool permit is released | `db/index.ts:750`, `:763`, `:776-803` [V] |
| `runAfterDbContextCommit` runs work only after a commit. With no context it runs at once. Work registered in a savepoint that rolled back **still runs** | `db/index.ts:1012-1040` [V] |
| Deferred work has started before the caller of the context resumes | `db/afterContextExit.test.ts:179` [V] |
| `runOutsideDbContext` leaves the context and its list | `db/index.ts:1799-1801` [V] |
| A failed async insert goes to a bounded in-memory queue: 3 attempts, drained every 30 s | `services/auditService.ts:61-66`, `:207-216`; `index.ts:2644` [V] |
| Bulk precedent: `runBulkItems` calls `onItemCommitted` after each item's commit, with no context held | `lib/bulkOps.ts:160-187` [V] |
| The generic fallback entry is written when a mutating request recorded none of its own. It runs outside the request transaction and takes its result from the final status | `index.ts:884-951` [V] |

A source scan found 854 `writeRouteAudit` calls in 244 files, and 226 `writeAuditEvent` calls [V, by script].

**When does a request transaction roll back?** Less often than one would expect:

- A handler that returns 4xx or 5xx returns normally, so the transaction **commits**.
- A handler that throws also commits. Hono's `compose` catches the error next to the handler, stores it in
  `c.error`, and `next()` resolves (hono 4.13.23, `dist/compose.js:34-45`) [V]. The middleware passes `next`
  straight to the context (`middleware/auth.ts:976-986`) [V].
- It rolls back when a statement failed on it, even if the handler caught that error (postgres.js 3.4.9,
  `src/index.js:265-273`, `:291-292`) [V], or when COMMIT itself fails.

So only these last cases lose an entry under this plan.

## 3. The design

### 3.1 One list, moved into a leaf file

The existing list of deferred work moves out of `db/index.ts` into a new leaf file `db/afterCommit.ts`, which
imports only `node:async_hooks`. There is still one list and one place that settles it. It gains two things: a
state, and the savepoint each task was registered in.

```ts
type Scope = { state: 'open' | 'committed' | 'rolledBack'; tasks: Task[] }; // one per outermost context
type Frame = { parent?: Frame; rolledBack: boolean };                       // one per savepoint
type Task = { label: string; run: () => unknown; commitOnly?: boolean; frame?: Frame; dropped?: (why: Outcome) => void };

/** Runs after the commit, unless the transaction or a savepoint around the call rolled back.
 *  false: no open transaction, the caller acts now. */
export function deferUntilCommit(label: string, run: Task['run'], dropped: Task['dropped']): boolean;
/** Marks the frame when `open()` rejects. `open` starts the savepoint itself, not only its callback. */
export function runInSavepointFrame<T>(open: () => Promise<T>): Promise<T>;
```

`db/index.ts` keeps its exports and uses the file in four places:

1. `runInPoolSlot` creates the scope where it creates the list today (`:750`, `:763`) and settles it in the same
   callback (`:797-803`). Audit entries are started as one task that awaits them one after the other. The warning
   for an abandoned transaction (`:754-760`) then names held audit entries without extra code.
2. `withDbTransaction` (`:1678`) wraps the whole `executor.transaction(...)` promise in a frame. Wrapping only the
   callback is not enough: when the callback caught a failed statement and returned, postgres.js still rolls the
   savepoint back afterwards (`src/index.js:260-273`) [V].
3. The `db` proxy (`:2036`) does the same for `db.transaction(...)` when a context is held.
4. `runOutsideDbContext` (`:1799`) exits the scope and the frame.

**Why not call `runAfterDbContextCommit`.** It has two gaps for this use. It keeps work from a savepoint that
rolled back. And work registered by code that outlives the transaction is pushed on a list that nobody reads
again (`db/index.ts:1027-1032`, `:799`) [V], so the entry would be lost without a trace. Today that entry is
written.

**Why a leaf file.** 3,373 API test files mock `../db`, and 2,584 of those do not mock the audit modules [V, by
script]. A mock without a new export throws when `auditEvents.ts` reads it. With a leaf file those tests see "no
open transaction" and the entry is written at once, as today. `db/requestStatementBudget.ts:31-33` is separate
for the same reason [V]. The other way, a new export in `db/index.ts` with a catch in `auditEvents.ts`, needs no
new file, but the catch could hide a real error.

### 3.2 The rule in `writeRouteAudit`

```ts
export function writeRouteAudit(c, event) {
  const params = buildRouteAuditParams(c, event);        // now: actor, partner, IP, sanitized details, occurredAt
  const write = () => createAuditLogAsync(params);
  if (waitsForCommit(params) && deferUntilCommit('route audit', write, (why) => reportNotCommitted(params, why))) return;
  void write();
}
const waitsForCommit = (p) => p.result === 'success' && !REFUSAL_ACTIONS.has(p.action);
```

`REFUSAL_ACTIONS` is a short constant list beside the writer: the exact names of actions that always mean a
refusal and whose callers state no result. A pattern on the name would be wrong. Some actions end in a word like
`rejected` because a person made that decision, and that is a stored change that must wait. Task 4 builds the list
by reading each candidate.

Everything that depends on the request is resolved at the call, not at the commit. That matters for partner
attribution, which reads the request's auth or the ambient context (`services/auditEvents.ts:121-137`), and for
`details`, which the sanitizer copies (`:191-193`, `services/auditPayloadSanitizer.ts:28-68`) [V].

The request is marked as audited when `createAuditLogAsync` runs (`services/auditService.ts:207-210`) [V], so
now at the commit. If the entry was dropped and the request wrote no other entry, the request is not marked. The
existing fallback then writes its generic entry from the final status, `failure` after a failed commit. Three
cases differ:

- The request also wrote an entry at once, for example a refusal. There is one mark per request
  (`services/auditRequestTracking.ts:6-26`) [V], so the fallback stays silent.
- Only a savepoint rolled back and the request answers 200. The fallback says `success`, which is true for the
  request.
- Reads, and paths the fallback excludes, get no generic entry.

In all of them the log line and counter of 5.1 remain.

## 4. The seven points

### 4.1 Entries that must not wait or be dropped

Two things tell them apart: which writer is used, and the entry's own result. Both are read at run time.

| Class | How it is recognized | Behaviour |
|---|---|---|
| Refusal or failure through `writeRouteAudit` | `result` is not `success` | At once, own connection, survives a rollback |
| Refusal that states no result, so it is stored as `success` (`services/auditEvents.ts:212`) | The action is in `REFUSAL_ACTIONS` | Same |
| Something was sent out (`dispatched`) | `result` is not `success` | Same |
| Sign-in and failed sign-in | Written with `createAuditLogAsync` (`routes/auth/helpers.ts:2015-2099`) [V] | Not touched |
| Must not proceed unaudited | `writeAuditEventStrict`, `createAuditLog` reject on failure and are awaited (`services/auditEvents.ts:147`, `services/auditService.ts:191`) [V] | Not touched. Waiting for the commit inside the transaction would never finish |
| Entry in the caller's own transaction | `insert(auditLogs)` with `markRequestAuditWritten`, guarded by `services/auditDirectInsertTracking.test.ts` [V] | Not touched |
| A report that stays true if the change does not (`routes/approvals.ts:1709-1735`) | Written with `writeAuditEventAsync` [V] | Not touched |
| Handler answers 4xx or 5xx and then the transaction commits | Nothing to recognize | Written after the commit |

A read that is audited as a success waits too. That is right: Hono sends the response only after the middleware
has returned, so if the commit fails the caller gets an error and not the data [I].

**Limit.** A `success` entry for an effect outside the database, such as a message already sent, is dropped if
the transaction rolls back, although the effect stands. The log line of 5.1 remains, and in most cases the
fallback entry (3.2). See decision 2.

### 4.2 Savepoints

An entry keeps the frame it was registered in. At the commit it is written only if no frame above it rolled
back. So an entry from a savepoint that failed and was caught is dropped, while entries before, after and beside
it stay in order. An entry registered after the catch belongs to the outer frame and is written.

Frames are used and not "remove everything added since the savepoint began", because unrelated work may register
an entry in the same moment.

Not covered: `tx.transaction(...)` called on an explicit `tx`, which passes neither the proxy nor
`withDbTransaction`. It is used in 18 places, and no `writeRouteAudit` call is written inside one, nor inside a
`db.transaction` or `withDbTransaction` callback [V, by script: direct calls only, not calls made through a
helper]. The guard in task 6 keeps the direct count at zero.

The behaviour of the existing `runAfterDbContextCommit` does not change.

### 4.3 Is there always a context?

No. The rule is: an open scope defers, everything else writes at once.

| Caller | Scope | Result |
|---|---|---|
| Normal request, API key, portal, partner API, agent route | Request transaction | Deferred |
| Route that manages its own context (`middleware/selfManagedDbContextRoutes.ts:849`) | Only inside the short contexts it opens | Inside one: deferred to that commit. After it: at once, and the change is already committed |
| `runBulkItems` hook | None (`lib/bulkOps.ts:160`, `:182`) [V] | At once and awaited, as today |
| Work in `runOutsideDbContext` | None, or the scope of the context it opens | Follows its own transaction, not the request's |
| WebSocket handlers | They use `createAuditLogAsync`, `logSessionAudit` (`routes/remote/helpers.ts:350`) or `writeAuditEvent` (`routes/agentWs.ts:3230`) [V] | Not touched in wave 1. The last one is read in wave 2 |
| Streaming body | The transaction ends when the handler returns; the stream runs later and still carries the settled scope | At once |
| Work a handler starts and does not await | The request's scope, open or settled | Open: deferred. Settled: at once |
| Background jobs | No `writeRouteAudit` call in `jobs/` [V, by script] | Not touched |
| AI tools that audit through a snapshot | Mostly `writeAuditEvent`. The few that build a context for `writeRouteAudit` run in the tool's own context | First group: wave 2. Second group: follows the tool's context |

A late entry after a rollback is also written at once, as today. Its author did not wait for the transaction, so
the code cannot know whether the entry describes the change that was undone.

### 4.4 Order and time

Entries of one context are written in the order they were registered, one at a time. An entry that is written at
once can be stored before an earlier success entry that waits, so the time must carry the order.

Today the row gets the column default `now()` in the audit transaction (`db/schema/audit.ts:24`) [V]. Under this
plan that would be the commit time, or later after a retry. So `writeRouteAudit` records `occurredAt` at the call
and passes it in `CreateAuditLogParams`:

- Inside one scope each `occurredAt` is at least 1 ms after the previous one. Two entries in the same
  millisecond then keep their order in the lists that sort by time and id
  (`services/deviceEventFeed.ts:291`) [V].
- `persistAuditLog` must take `occurredAt` out of the spread `...rest` (`services/auditService.ts:166`) and store
  `${iso}::timestamptz` in `timestamp`. The column has no time zone. Postgres then converts the value with the
  session time zone, as it does for `now()`. A plain JS `Date` would be written as UTC digits instead (drizzle
  `pg-core/columns/timestamp.js:34-36`) [V].
- The retry queue keeps the value. Other writers do not set it and keep the default.

The clock is now that of the API process, not of the database. A skew between them shows in the entry. Accepted.

**Chain.** The seal takes its order from the commit of the audit row, not from its time
(`apps/api/migrations/2026-06-11-h-audit-chain-seal-and-verify.sql:45`, `:86-90`) [V]. Verification and retention
follow `chain_seq`, and the sealing design already accepts that this order differs from time order
(`docs/superpowers/specs/security-auth/2026-06-11-audit-chain-deferred-sealing-design.md:136-174`) [V]. Nothing
changes there.

### 4.5 The write after the commit fails

As today: the request has succeeded, the entry goes to the retry queue, and after three attempts it is dropped,
counted and reported (`services/auditService.ts:218-262`, `:300-311`) [V]. The one change is that a retried entry
keeps the time of the action.

**Why not put the entry in the same transaction?** It would close the window of 4.6: change and entry stand or
fall together. It is still the wrong default for every route:

- **Row security.** An entry with no organization is refused outside system scope. The insert policy is
  `breeze_has_org_access(org_id)` (`apps/api/migrations/0001-baseline.sql:16268`) [V]. An insert on the request
  transaction would have to raise the scope and put it back.
- **The seal cannot follow.** It is a deferred trigger, so it runs at COMMIT under the scope in force then, and
  it inserts into a table with the same policy (`apps/api/migrations/2026-06-11-g-audit-chain-table.sql:60`)
  [V]. Either the whole commit runs in system scope, with every other deferred trigger, or the seal is forced
  early and the chain lock is held across application round trips. The sealing design rejected that second form
  because it hangs.
- **A failed entry would undo the change.** A failed statement ends the whole transaction (section 2). This is
  the reason for the separate connection today (`services/auditService.ts:145-163`) [V]. A savepoint covers the
  insert but not the seal at COMMIT.
- **Lock time.** The seal lock is per organization and lasts until the commit ends. In the request transaction it
  would also cover the rest of that commit. A request that audits two organizations would take two locks, and two
  such requests in opposite order can deadlock.

A route whose change must not stand without its entry already has the tool: `buildAuditLogParams` and an insert in
its own transaction (`services/auditEvents.ts:151-156`) [V]. That stays the exception, chosen per route.

### 4.6 Process stop, pool cost, batching

**Process stop.** If the process dies after the commit and before the entry is stored, the change has no entry.
Today the insert starts before the commit, so this window is new for a crash. For one entry it is the wait for a
connection plus one short transaction. A handler that writes many entries has a longer window, because they are
written one by one. On an orderly stop the server first waits `SHUTDOWN_DRAIN_MS` (5 s by default) for requests,
then drains the retry queue (`index.ts:1785-1795`) [V]. Entries still being written are not in that queue, today
or after this change. Accepted, see decision 1.

**Lost connection during COMMIT.** The server may have committed although the client saw an error. The entry is
then dropped and the fallback records a failure for a change that may stand. The outcome is unknown to the
process. The log line of 5.1 carries `outcome: 'unknown'` for this case; `classifyPoolSlotSettlement`
(`db/poolAdmission.ts:292`) [V] already recognizes it.

**Pool.** The number of statements does not change: one audit transaction per entry, as today. It moves. Today the
insert asks for a second connection while the request still holds its first. After this change the first is
released before the write starts (`db/index.ts:780`, `:797`) [V], so a request holds one connection at a time.
Entries of one request also no longer run side by side. The response does not wait for the write.

**Priority.** The write also loses a privilege. Today it is a nested acquisition, which is served first and may use
the nested reserve (`db/index.ts:719-726`, `db/poolAdmission.ts:23-28`) [V]. After the commit it waits like any
new work, and once the response has closed it counts as background (`db/poolLane.ts:95-99`) [V]. When the pool is
full, more entries may then reach the acquire limit (10 s by default, `db/prologueDeadline.ts:105`) and go to the
retry queue [I]. The rollout watches for this. If it shows, the fix is a small reserve for these writes, not a
return to the early write.

**Abandoned transaction.** A transaction that a prologue timeout abandoned can stay open for a long time. Its
deferred work runs only when it settles (`db/index.ts:999-1006`) [V]. The entries wait with it, and the existing
warning names them. It can never commit (`:1172-1176`), so nothing true is lost.

**Batching.** No. A multi-row insert would fail as a whole on one bad row, and one with several organizations
would take several chain locks. Most handlers write one entry [I]. One at a time is enough.

### 4.7 Proof

See the tests in section 6. The three that carry the claim run on real Postgres through the real middleware.

## 5. Tenant and permission rules kept

- `audit_logs` policies, the partner read policy and the chain are not changed. No table, column or migration.
- The entry is still inserted by `persistAuditLog` in system scope. Its `orgId` and `partnerId` are resolved at
  the call, under the caller's auth. The rule that an organization row never carries a partner stays in
  `derivePartnerAttribution`, `persistAuditLog` and the CHECK.
- The scope list lives in async storage and belongs to one transaction. It is never module state, so one
  request's entry cannot be written by another.
- No permission or site check moves. A route audits after its checks, as before.
- The drop log line uses only the fields of `droppedEntryLogFields` (`services/auditService.ts:103-122`): ids and
  action, never names, details or error text.

### 5.1 Signal for a dropped entry

One `console.warn` per dropped entry with those fields plus `outcome` (`rolled_back`, `savepoint_rolled_back`,
`unknown`), and a counter `breeze_audit_entries_not_committed_total{outcome}` beside the existing ones
(`services/auditService.ts:346-377`). No Sentry event: the failed commit already reports itself.

## 6. Waves

Run a single unit file with `cd apps/api && npx vitest run <path>`. For integration files start
`pnpm test-stack up`, run `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`, and end
with `pnpm test-stack down`. Never `pnpm --filter <pkg> test -- --run <path>` (`docs/agents/testing.md`).

### Wave 1: `writeRouteAudit`

**Task 1. The list in its leaf file.** Files: new `db/afterCommit.ts`, new `db/afterCommit.test.ts`.

- [ ] Red unit tests: no scope returns `false`; entries come back in order after a commit; none after a rollback,
      and `dropped` runs once for each; a rolled-back frame drops its own and its children's entries only,
      also when the savepoint rejects after its callback has returned; a settled scope returns `false`.
- [ ] Write the file. `runAfterDbContextExit` and `runAfterDbContextCommit` keep their behaviour.

**Task 2. Wire it into the context.** Files: `db/index.ts`, `db/afterContextExit.test.ts`.

- [ ] Red tests with the file's fake driver: an entry in a joined inner context waits for the outermost commit;
      an entry in a caught `withDbTransaction` or `db.transaction` failure is dropped and its neighbours are kept;
      an entry registered by unawaited work after the commit is written at once; an entry inside
      `runOutsideDbContext` does not join the outer scope; writing starts after the permit is released and before
      the caller resumes.
- [ ] Wire the four places of 3.1. The existing tests in this file, `db/dbContextMemo.test.ts` (the memo is
      keyed by the same list, `db/index.ts:1742`) and `db/poolAdmissionWiring.test.ts` must pass unchanged.

**Task 3. The time of the action.** Files: `services/auditService.ts`, `services/auditService.test.ts`.

- [ ] Red tests: `occurredAt` reaches the insert as `timestamp` and is not passed as a column; without it the
      insert sets no `timestamp`; a retried entry keeps the first value.
- [ ] Add `occurredAt?: Date` to `CreateAuditLogParams` and handle it in `persistAuditLog`.

**Task 4. `writeRouteAudit` uses the scope.** Files: `services/auditEvents.ts`, `services/auditEvents.test.ts`,
`services/auditService.ts` (counter and log line).

- [ ] Red unit tests: `success` waits; `failure`, `denied`, `dispatched` and each action in
      `REFUSAL_ACTIONS` do not; an action that ends in `rejected` but records a person's decision waits; with
      no scope it writes at once; `partnerId`, IP and `details` are those of the call even if the caller changes
      the object afterwards; two entries in one millisecond get increasing times.
- [ ] Red test with the real `db/index.ts` and the fake driver of `db/afterContextExit.test.ts`: no audit
      transaction is opened while the request's own is open. *Red today: it opens beside it.*
- [ ] Read every `writeRouteAudit` call that states no result and whose action names a refusal or failure, and
      build `REFUSAL_ACTIONS` from those that are refusals.
- [ ] Change `writeRouteAudit` as in 3.2. Update its comment and the one in `__tests__/integration/auditWait.ts`.
- [ ] `writeRouteAuditAsync` stays immediate: its callers run after an item's commit and wait for the row.

**Task 5. Proof on real Postgres.** File: new `__tests__/integration/routeAuditAfterCommit.integration.test.ts`.
It mounts a small test router behind the real `authMiddleware` and the real fallback callback, loaded the way
`__tests__/integration/auditFallbackOrg.integration.test.ts` does it. Do not move the callback out of `index.ts`:
that test and three unit tests read it from the file as text. Use `failItemAtCommit`
(`__tests__/integration/helpers/bulkAuditTiming.ts:108`) to fail a commit.

- [ ] **Commit fails:** 500, the row is unchanged, no entry for the action, and one fallback entry with
      `result: 'failure'` and status 500. *Red today: the success entry exists.*
- [ ] **A caught statement failure** outside a savepoint gives the same result. *Red today.*
- [ ] **Savepoint rolled back and caught:** the request succeeds, the inner entry is absent, the entries before
      and after it exist in order. Run it twice: once with the catch outside `withDbTransaction`, once with a
      callback that catches its own failed statement and returns. *Red today.*
- [ ] **Savepoint rolled back, no other entry, 200:** one fallback entry with `success`. **A refusal entry and a
      dropped success entry in one request:** the refusal stays and there is no fallback entry.
- [ ] **One per class of 4.1,** each in a transaction that fails to commit: a `denied` entry, a refusal that
      states no result, a sign-in entry, a strict entry and a `writeAuditEventAsync` entry all stay. A row
      inserted by the caller in its own transaction is gone. *These pass today and must keep passing.*
- [ ] **Handler returns 409, and handler throws, after a success entry:** the transaction commits and the entry
      exists.
- [ ] **Time:** with the commit held for one second, the entry's time is the time of the call, also when the test
      session's time zone is not UTC. *Red without task 3.*
- [ ] **Two organizations in one request:** both entries exist, in order, and `audit_log_verify_chain` returns no
      row for either.
- [ ] **Partner entry** (no organization, partner scope): the entry has the partner id, and only that partner can
      read it.

An absence is never proved by a delay alone. An early write and the fallback run on different connections, so
waiting for the fallback entry proves nothing about the other one. Each such test wraps
`createAuditLogAsync` with a spy that calls through and asserts it was never called with the dropped action. It
then waits for the expected entry with `awaitAuditRows` and reads the table.

**Task 6. The guard.** File: new `services/routeAuditWriter.contract.test.ts`, a TypeScript AST scan in the style
of `middleware/requestStatementTimeoutCoverage.test.ts`. It checks non-test files:

- [ ] The number of calls in `routes/` to each of `writeAuditEvent`, `writeAuditEventAsync`, `createAuditLog` and
      `createAuditLogAsync` equals a number in the test. A new route that uses one of them goes red. The message
      says: use `writeRouteAudit`; raise the number only for a class in 4.1 and name the class in the PR. When a
      call goes away the number is lowered.
- [ ] `writeRouteAuditAsync` is called only inside an `onItemCommitted` option.
- [ ] No `writeRouteAudit` call is written inside a `tx.transaction(...)` callback.
- [ ] A `writeRouteAudit` call whose literal action ends in `.refused`, `.rejected`, `.denied` or `.failed` states
      its `result` or is in `REFUSAL_ACTIONS`, and every action in that list still has a call.
- [ ] The scan checks itself: it must find more than 700 `writeRouteAudit` calls.

Direct inserts stay guarded by `services/auditDirectInsertTracking.test.ts`.

**Before the PR:** the full API unit suite, `test:rls`, and the integration files named `audit*`, `*Bulk*`,
`caughtQuery*` and `portalAuthAudit*`. CI runs the rest. `audit-logs-rls.integration.test.ts:198` pins that
`logSessionAudit` survives a rollback and must pass unchanged. Then add one paragraph to
`docs/agents/tenancy-rls.md`, next to the catch rule: which writer to use, and what a rollback does to an entry.

### Wave 2: `writeAuditEvent`

Starts after wave 1 has been in one release. See decision 3.

- [ ] Read the 226 call sites once and sort them by the classes of 4.1. A site that must stay immediate moves to
      `writeAuditEventAsync` with `void`, which this wave does not change. The list goes in the PR only as counts
      per class.
- [ ] Red tests in the wave 1 integration file: a `writeAuditEvent` success entry in a transaction that fails to
      commit is absent; the same from an AI tool context through `requestLikeFromSnapshot` keeps its partner.
- [ ] Move the rule of 3.2 into a shared function used by both writers. The fallback middleware runs outside any
      scope and is not affected.
- [ ] Lower the guard: `writeAuditEvent` in `routes/` is now allowed.

## 7. Rollout, release notes, undo

- **Rollout:** an ordinary API release. Old and new processes can run side by side. Compare before and after:
  `breeze_audit_writes_dropped_total`, `breeze_audit_retry_queue_depth` and the number of audit rows per hour.
  The new counter should stay near the number of failed commits. A rise in retry
  depth or in `exhausted` drops at busy hours means the lost priority of 4.6 matters.
- **Release note:** "An audit entry for a change is now stored after the change is saved. If saving fails, the
  entry for the change is not stored; for most failed changes a general entry records the failed request. The time of an
  entry is still the time of the action. No action is needed."
- **Undo:** go back to the previous version, or revert the PR. There is no schema or data change. Entries written
  meanwhile stay valid and the chain verifies with either version. An entry that was dropped cannot be recovered
  from the database, only from the log line.

## 8. Out of scope

- A durable queue (outbox) for audit entries, and the limits of the in-memory retry queue.
- Direct inserts, the strict writers, WebSocket and background job entries.
- The savepoint and late-registration behaviour of `runAfterDbContextCommit` for its other callers. The second one
  deserves its own issue.
- Whether a request whose handler throws should roll back.
- The wording, result or coverage of any existing entry.

## 9. Open decisions

**1. A crash between the commit and the entry.** After this change a hard stop in that short window leaves a change
without an entry.
- A. Accept it. No new table, no cost per request. The window exists.
- B. Store the entry in the request transaction. No window, but the problems of 4.5 on every request.
- C. An outbox row in the request transaction and a worker that moves it. No window and no chain lock, but a new
  tenant table, a write in every request, and a failed outbox insert undoes the change.

**Recommend A**: the owner's direction, and routes that cannot accept the window can already insert in their own
transaction.

**2. What remains after a rollback.** The specific entry says who did what to which record. The generic one says
which path failed.
- A. Drop the specific entry. The generic failure entry and a log line remain. No new meaning for any action.
- B. Store the specific entry with `result: 'failure'`. More detail, also for paths the fallback excludes. But
  readers that match an action without its result would count a change that did not happen.

**Recommend A**: it is the direction given, and it cannot be misread as the change.

**3. `writeAuditEvent` in the same rule.** It has the same ordering but more kinds of callers.
- A. Wave 2, after one release. One reading of its call sites.
- B. In wave 1. One release fewer, but a larger change to every request at once.
- C. Never. Two writers with different rules stay side by side.

**Recommend A**: the first release proves the mechanism on the writer whose callers are all alike.

**4. How to recognize a refusal that states no result.**
- A. A short list of exact action names in the writer. No call site changes and no stored value changes. The list
  must be kept, which the guard does for literal actions. A computed action name escapes the guard.
- B. Set `result` at those call sites. More explicit, but it changes what is stored and shown for them.

**Recommend A**: it keeps this change to ordering only.

**5. A switch to turn it off.**
- A. None. Undo is the previous version.
- B. An environment variable for one release. Faster to undo, but a second path to test and later remove.

**Recommend A**: there is no data change, so going back to the previous version is safe.
