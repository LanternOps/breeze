# Archive for flows: the server

- Branch: `feature/flow-archive-server`, pushed, level with `origin/main`.
- Pull request: **none opened**, as the brief says. The finished text is below.
- `Refs #14905`

## What the brief asked for, and where it stands

| Asked | State |
|---|---|
| `archived_at`, `archived_by_user_id` (set null on delete), `status` unchanged | Done: `2027-03-05-140000-flows-archived.sql`, idempotent, writes no rows |
| CHECK: archived means not enabled and not paused | Done: `flows_archived_chk`; it also refuses an archiver without an archive date |
| Only `disabled`, or `draft` with a history; else 409 `flow_not_disabled` | Done; a draft without a history is 409 `flow_has_no_history` (deviation 1) |
| The two routes, gated like `/disable`; a repeat is 200 and changes nothing | Done |
| Unarchive brings the flow back as it was, switched off | Done; the whole row is compared in a test |
| No enable, edit, manual run or webhook secret; no start by schedule, event or webhook | Done; 409 `flow_archived` for a person, the usual quiet refusal for a machine |
| Archive against enable: exactly one wins | Done, both orders tested with a held row lock |
| `GET /flows` with `archived=only` / `archived=include`; the total follows | Done |
| Detail, runs, steps, deliveries and the flow's address keep working | Done |
| Bulk `archive` and `unarchive` | Done |
| The slug stays taken; `slug_unavailable` | Done (deviation 2) |
| Assistant: list leaves archived out, answers say so, no new action | Done |
| Audit `flow.archive`, `flow.unarchive` through `auditFlowState` | Done |
| Every other reader of `flows` | Decided one by one, below |
| Export policy, cascade and merge registries, drift | Both columns `included`; cascade and merge need nothing, their suites pass; no drift |
| Shared types in a block of their own; product text | Done |

## Deviations

1. **New code `flow_has_no_history` (409).** The brief gives no code for archiving a draft that has no history.
2. **`slug_unavailable` only for a slug the caller typed.** A new flow that asks for a slug held by an archived flow is refused. A slug made from the name, or one held only by a flow in use, still gets the next free number, as today. For a partner-wide flow, this counts archived flows of every organization of the partner.
3. **The new bulk codes are a separate type, `FlowArchiveBulkCode`.** The flows pages have an exhaustive map over `FlowBulkCode`, and those files were not to be touched. The pages package can merge the two when it adds the labels.
4. **Archive and unarchive do not move `updated_at`.** Enable reads a moved `updated_at` as an edit and would clear the webhook secret, so the flow would not come back as it was.
5. **The API reference page changed too** (`reference/api.mdx`): it said that every disabled flow can be edited.
6. **The note after an organization merge marks archived flows** ("archived, unarchive it first"), because it tells the reader to change and publish them.
7. **One line in `.github/scripts/integration-suites.txt`:** a repository test asked for it, because the new flow suite imports the flow tools.

## Other readers of `flows`

| Reader | Archived flow | Why |
|---|---|---|
| Global search, dashboards | – | No reader of `flows` found |
| Flow tools in chat, MCP and agents; the agent's flow picker | Left out | They list enabled flows only |
| Schedule tick, event trigger, webhook ingest, run creation | Never starts | They need `enabled`, which the CHECK excludes |
| Runs, steps, deliveries, approval cards, notices | Kept, with its name | History |
| Reconciler, automatic pause, deleting a Job | Not touched | They act on enabled and paused flows |
| Flows that use a device group | Left out | It lists live publications |
| Slug lookup | Counted | The slug stays taken |
| Conversion of Jobs | The Job keeps running and its comparison goes on; Switch is 409 `flow_archived` | Unarchive the draft first. The Job cannot be converted again while that draft exists |
| Conversion revert | Works | It writes to the Job, not to the flow |
| Run and delivery retention | Same as for any flow | It goes by age |
| Tenant export | Included, with both new columns | It is the tenant's data |
| Partner API export (`/partner-api/flows`) | Included as `disabled`, without the archive fields | See the owner decisions |
| Organization merge | Moves with the others and stays archived | Its merge note marks it |
| `POST /flows/validate`, cancelling a run | Work | One writes nothing, the other only stops a run |

## Contract for the pages

**On every flow** (list and detail): `archivedAt: string | null`, `archivedByUserId: string | null`. `status` stays `disabled` or `draft`. Types in `@breeze/shared`: `FlowArchiveInfo`, `FlowArchivedFilter`, `FLOW_ARCHIVED_FILTERS`, `FlowArchiveResultDto`, `FlowArchiveBulkCode`.

**List:** `GET /flows?archived=only|include`. Without it, archived flows are left out. `total` follows. It combines with `orgId`, `status`, `limit` and `offset`. Any other value is a 400.

**Routes** (no body; `automations.write` and MFA):

- `POST /flows/:id/archive` → `200 { ok: true, changed, archivedAt }`
- `POST /flows/:id/unarchive` → `200 { ok: true, changed, archivedAt: null }`
- `changed` is `false` for a repeat.

| Status | `error` | From |
|---|---|---|
| 404 | `flow_not_found` | both |
| 403 | `partner_wide_forbidden`, `delegation_scope_restricted` | both |
| 409 | `flow_not_disabled` | archive: enabled or paused |
| 409 | `flow_has_no_history` | archive: delete the draft instead |
| 409 | `flow_archived` | enable, `PUT /flows/:id`, manual run, new webhook secret, Switch of a Job |
| 409 | `slug_unavailable` | `POST /flows` with a slug that an archived flow holds |

A stale `expectedVersion` on enable is still answered first, with `version_conflict`.

**Bulk:** `POST /flows/bulk` with `{ action: "archive" | "unarchive", items: [{ id }] }`. An `expectedVersion` on an item is accepted and ignored.

| Item outcome | Code |
|---|---|
| `succeeded` | none |
| `unchanged` | `ALREADY_ARCHIVED`, `NOT_ARCHIVED` |
| `skipped` | `FLOW_NOT_DISABLED`, `FLOW_HAS_NO_HISTORY`, `NOT_FOUND`, `PARTNER_WIDE_FORBIDDEN`, `DELEGATION_SCOPE_RESTRICTED` |
| `skipped`, for `enable` | `FLOW_ARCHIVED` |

**For the pages package:** add texts for `flow_archived`, `flow_not_disabled` and `flow_has_no_history`, also to the error list of the Job conversion pages, and labels for the five new bulk codes. The Jobs page should say when the draft of a conversion is archived, because Switch is refused then.

## Checks

| Check | Result |
|---|---|
| Integration: every file with `flow` in its name, plus organization merge, tenant cascade, tenant export and organization lifecycle | 72 files, 731 tests passed, in two halves on separate databases |
| Again after the last code change, on a fresh database: `flowArchive`, `flowsBulk`, `flowConversionSwitch` | 3 files, 55 passed |
| Again after the merge note change: `orgMergeBuiltInAlertRules` | 43 passed |
| RLS coverage; site scope coverage; integration suite coverage | 117; 15; 5 passed |
| API unit files with `flow` in the path | 123 files, 2748 passed, 1 skipped |
| Contract tests, with `partner-wide-write-coverage`, `mcp-coverage`, `autoMigrate`, `migrationRlsScope`, `migrationPartnerExportLocks`, `aiToolsDocs` | 300 files, 9940 passed, 3 skipped |
| Shared, `flow` | 422 passed |
| Web, flow files | 56 files, 1160 passed |
| `db:check-drift` | No drift, 1609 migration files |
| `pnpm pre-pr` | **Exit 1: 62 passed, 2 failed** (below) |
| `origin/main` | Had not moved since the branch was made, so there was nothing to merge |

The two `pre-pr` failures:

1. `integration-suites.test.mjs` asked for one line in `integration-suites.txt`. Added; the file now passes (26 of 26).
2. `typecheck @breeze/api` **ran out of memory**. Before that it reported one real type error, in the bulk route, which is fixed. After the fix the whole source half passes, and so do the seven changed test files on their own. The test half for all files ran out of memory a second time, so **it did not pass here and is left to CI**.

`pre-pr` was not run again as a whole after these fixes; ESLint on the changed API files was, and passes.

## Seen red

- Routes and bulk, before the code: 21 failed, 140 passed (404 for the routes, 400 for the unknown bulk actions, 422 instead of 409)
- `flowArchive`, before the code: 20 failed, 1 passed. Some of the later failures only followed from a lost connection earlier in the file
- `configurationFlows`, the test that every column is classified: failed until both were classified
- The CHECK test, with the constraint dropped: failed because the statement succeeded
- The race test, without the row lock: 500 instead of 409
- The Job switch test, without its refusal: a different error than `flow_archived`
- The merge note test: failed without the mark

## Not verified

- The API typecheck of all test files
- The whole API and web unit suites
- Two test files with `flow` in their name in the mobile app and the Outlook add-in, which this change does not touch
- Nothing in a browser: no page uses the new routes yet
- `docsIndex.json` was not regenerated. It is already behind the docs on `main`, so a new build would bring in unrelated pages; the assistant's docs search does not know the new text until then

## Review

Review run: in-session reviewer subagent. No high-severity finding; five low ones and two notes on the tests.

| Finding | Result |
|---|---|
| API reference wrong and incomplete | Fixed |
| Merge note sends the reader to a flow that cannot be edited | Fixed, test seen red first |
| The "no audit for a repeat" test could pass too early | Fixed: it now waits for a later audit row |
| A Job whose draft is archived cannot be moved again, and its page does not say why | Left for the pages package |
| An archived draft loses its history when its Job is deleted, and can then be deleted | Left: a draft without a history can be deleted, as today |
| Partner-wide slug refused because of another organization's archived flow | Left: it follows the brief (deviation 2) |
| The schedule, event and webhook tests would also pass on a flow that is only disabled | True: what holds there is the CHECK, tested directly in both directions |

## Refused calls

None.

## Decisions for the owner

1. **Should the partner API export say that a flow is archived?** Today it is exported as `disabled`. Recommended: leave it until a consumer asks.
2. **Is `flow_has_no_history` the right answer for an empty draft?** Recommended: yes; the page can offer Delete there.
3. **Should archiving the draft of a Job end its conversion?** Now it stays open and Unarchive is the way back. Recommended: keep it, and say so on the Jobs page.

## Release note

Flows can be archived over the API: an archived flow leaves the flow list, keeps its run history and address, and cannot run until it is unarchived. The buttons on the flow pages follow.

## Pull request text

Title: `feat(flows): archive and unarchive a flow, the server (#14905)`

Refs #14905

A flow can be archived. It leaves the flow list and keeps its runs, steps, webhook deliveries and its own address. This is the server; the buttons on the flow pages follow in a pull request of their own.

**Behaviour**

- `POST /flows/:id/archive` and `/unarchive`, with the permission, MFA, owner and site rules of `/disable`. A repeat answers 200 with `changed: false`.
- Only a disabled flow, or a draft with a history, can be archived. An enabled or paused flow is 409 `flow_not_disabled`; a draft without a history is 409 `flow_has_no_history`. The CHECK `flows_archived_chk` holds the status rule in the database.
- An archived flow cannot be enabled, edited, run by hand, given a new webhook secret or switched to from a Job (409 `flow_archived`). Schedules, events and webhooks start nothing.
- Archive and enable lock the same row, so of the two at the same time exactly one goes through.
- Unarchive brings the flow back as it was, switched off.
- `GET /flows` leaves archived flows out, also from `total`; `archived=only` and `archived=include` ask for them.
- `POST /flows/bulk` takes `archive` and `unarchive`, with one result per flow.
- The slug stays taken: a new flow that asks for it is `slug_unavailable`.
- The assistant's flow list leaves archived flows out, and its other answers say that a flow is archived.
- Audit: `flow.archive` and `flow.unarchive`.
- The note after an organization merge marks a flow that is archived.

**Migration:** `2027-03-05-140000-flows-archived.sql` adds two nullable columns, a reference to `users` (set null on delete) and the CHECK. It is idempotent and writes no rows. Both columns are in the tenant export.

**Settings:** none added.

**Evidence**

- Integration, every flow, organization merge, tenant cascade and tenant export suite: 72 files, 731 tests passed; RLS coverage 117; site scope coverage 15
- API unit files with `flow` in the path: 123 files, 2748 passed, 1 skipped
- `npx vitest run contract` and the migration, partner-wide and MCP coverage tests: 300 files, 9940 passed, 3 skipped
- Shared flow tests: 422 passed; web flow tests: 56 files, 1160 passed
- `db:check-drift`: no drift
- Typecheck: API source, the changed API test files, web, docs and shared pass; ESLint passes on the changed files

**Not verified**

- The typecheck of all API test files, and the whole API and web unit suites: left to CI
- No page uses the new routes yet, so nothing was checked in a browser

Review run: in-session reviewer subagent.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXF8PULLqoRhQbrsd5q
