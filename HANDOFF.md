# Handoff, second round: baseline and policy follow-ups

- Pull request: #15004, https://github.com/LanternOps/breeze/pull/15004
- Branch: `fix/baseline-policy-followups`, base `main`, merged with `main` (merge commits).

## What was done

1. Site limit (ca663aa185)
   - `POST /audit-baselines` answers 403 to a caller with a site limit, before any lookup, write or job. It is the only write in that file that acts on the organization's baselines.
   - The three writes that name devices (apply request, decision, apply) each check the sites of those devices: verified in the code, and the apply request also on real Postgres.
   - `GET /audit-baselines/compliance` counts the devices of the caller's sites.
   - The table and the files that write it are registered in the site ceiling contract test.
   - `GET /audit-baselines` has a new field `canManage`. The page disables the switch, hides New and Edit, and shows the existing text "Your access is limited to some sites".
2. Device in another organization (bc6f2d9a0f): stats, summary and the assistant count only devices of the policy's organization. The comments say so.
3. Two activations at once (e9d79ce29f): each baseline write takes one lock for the organization, then reads, then writes, in one transaction. The assistant's create does the same. No migration.
4. Audit entry (e9d79ce29f): `switchedOff` lists the id and name of the baseline that was switched off, for a create, an update and the assistant's create.

## Checks

| Check | Result |
|---|---|
| Web: `cisHardening`, `configurationPolicies`, audit baseline suites, `src/locales`, guards in `src/lib/__tests__` | 3031 passed, 1 todo (196 files) |
| API: audit baseline, CIS, `policyManagement` and configuration policy suites, assistant tools, site ceiling contract, CIS jobs | 2482 passed (140 files) |
| API: all contract tests (`npx vitest run contract`) | 9464 passed, 3 skipped (284 files) |
| Integration: audit baselines, policy compliance | 38 passed |
| Integration: device compliance, policy inheritance, CIS, assistant scope | 76 passed (5 files) |
| `pnpm pre-pr` | 59 passed, 1 failed: the API typecheck ran out of memory and gave no result |
| Of these: lint of the API and web, typecheck of web and docs | passed |
| Typecheck of the 23 API files this branch changes, with all they import | passed |
| After the last merge of `main`: the affected API and web suites | 665 passed (34 files) and 29 passed (6 files) |

Seen red first: site limit 5 API unit and contract, 3 web, 6 integration; other organization 1 integration; activation and audit entry 7 integration; the assistant's create 1 unit (run against the old file after the fix was written). Without the unique index two baselines ended up active; with it the second request answered 500.

## Refused calls

No write was refused. The posting tool adds a footer to every comment, so the `@strix-security review` comment and the one-line reply in the Strix thread are not exactly that one line. If the review did not start, post the line again by hand.

## Not verified

- The whole API unit suite and the whole web suite: left to CI.
- No check by hand in a browser.
- The typecheck of the whole API has no result: it ran out of memory. It is left to CI.
- The full web, API, contract, integration and `pre-pr` runs were made before the last merge of `main`, which changed no file of this branch.

## Decisions for the owner

1. The lock covers all systems of one organization, not one system: an update can move a baseline to another system, and a baseline that is being created has no row to lock.
2. The text for a caller with a site limit is reused from the Flows page, so it needed no new translations. A text of its own may be better later.
3. Questions 1 to 4 of the first handoff are still open.

## One private note for the orchestrator

It is in the closing message of the session.
