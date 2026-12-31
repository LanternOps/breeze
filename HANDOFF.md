# Handoff: connected apps, who authorized an app (server)

- Branch: `feat/connected-apps-authorized-by` (from `origin/main`), pushed.
- Pull request: none, on purpose (the brief says no pull request yet). The text is below.

## What the brief asked for, and where it stands

- `authorized_by` and `authorized_by_count` in the list: done.
- Only connections that still work: done, with `liveGrantCondition` (`oauth/grantStatus.ts`), the rule bearer admission and `mcpConnectionToolListMode.ts` use.
- One person with several connections is one entry with the newest dates: done.
- Sorted by name, at most 50 people per app, the count is the real one: done.
- Nothing from `payload`, no token id, no grant id: done, asserted on the raw answer.
- Nothing about another partner's people, not in the count either: done, proved on real Postgres with two partners that use one app and with a person of the other partner only.
- The same callers as before: done, the access checks are unchanged.
- One statement for all apps: done.
- `DELETE` answers `affected_people`, counted in the transaction of the revoke; the audit entry carries the number: done.
- Every field the page reads today is kept: done; the page's 13 tests pass.
- `openapi.ts`: the route is not in it, so nothing to change.
- Docs page, one sentence: done (`features/mcp-server.mdx`).
- Migration: none needed.

## The exact answers, for the page

`GET /api/v1/settings/connected-apps` → 200

```json
{
  "clients": [
    {
      "client_id": "client-1",
      "client_name": "Example app",
      "created_at": "2026-04-20T12:00:00.000Z",
      "last_used_at": "2026-04-22T12:00:00.000Z",
      "mcp_tool_list_mode": "default",
      "authorized_by": [
        {
          "id": "6f1c1f0e-0000-4000-8000-000000000001",
          "name": "Ada Example",
          "email": "ada@example.test",
          "authorized_at": "2026-04-21T09:00:00.000Z",
          "last_used_at": "2026-04-22T12:00:00.000Z"
        }
      ],
      "authorized_by_count": 1
    }
  ]
}
```

- `authorized_by` is always an array, `[]` when nobody has a working connection; `authorized_by_count` is then `0`.
- `authorized_by_count` can be higher than `authorized_by.length` (more than 50 people): show "and N more".
- A person's `last_used_at` is `null` when none is stored. The app's own `last_used_at` is unchanged. It covers everyone who uses the shared app, so it can be newer than every person's.

`DELETE /api/v1/settings/connected-apps/:clientId` → **200** `{ "affected_people": 3 }`

- This was 204 with no body. 404 (no body) and 503 are as before.

## Deviations and choices

- A successful `DELETE` is 200 with a body instead of 204, because it now has an answer. The page works with it unchanged.
- "Last used" of a person is the time of the newest refresh token stored for one of their working connections. Every token exchange stores one, and the same event sets the app's `last_used_at`. The column `oauth_refresh_tokens.last_used_at` is almost never written, so on its own it would nearly always be empty.
- "People of this partner" means the connection was made for this partner AND the person's own partner is this one or they are a member of it. A person of another partner who is also a member here is listed.
- The audit entry is now a named one, `oauth.client.partner_revoke`, with `affectedPeople`, `grantsRevoked`, `refreshTokensRevoked`. It replaces the generic `api.delete.settings.connected-apps.…` entry for this action.
- When the token cache is down, the disconnect is saved but the answer stays 503, as before. That audit entry has result `failure`, the number, and `retryQueued: true`.

## Review summary

Review run: in-session reviewer subagent. No tenant isolation problem found.

- Fixed: the number was missing from the audit entry when the token cache was down (see above). Two tests were added.
- Not changed: two disconnects of one app at the same moment can both report the same number. The revoke itself stays correct. The reviewer inferred this from the code; it was not reproduced.
- Not changed: 200 instead of 204, noted above. The page's own test still mocks 204; it belongs to the open page work.

## Checks

| Check | Result |
|---|---|
| New suite `connectedAppsAuthorizedBy` + `oauth-revocation-service` + `mcpToolListModeRoutes`, real Postgres, final code | 3 files, 27 passed |
| Integration files with `oauth` in the name + the new suite (before the review fix) | 11 files, 120 passed |
| Unit files with `oauth` in the name or path, connected apps, tool list mode, lifecycle routes, final code | 43 files, 651 passed, 3 skipped |
| Contract tests (`vitest run contract`, as two shards), final code | 292 files, 9651 passed, 3 skipped |
| Web `ConnectedAppsList.test.tsx` | 13 passed |
| API typecheck, in parts | all runtime code: completed without errors; the four changed test files: no errors; all other test files: not checked |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck was killed for lack of memory while it checked the test files, with no type error reported. It is left to CI and is not claimed as passed. ESLint on the API and the docs typecheck passed |

## Seen red

- New integration suite before the implementation: 8 of 8 failed (fields missing, 204 instead of 200).
- Changed and new unit tests before the implementation: list shape, `DELETE` answer and audit, `affectedPeople` of the service. Other tests in `revocationService.test.ts` failed in that run only because a queued mock was left over.
- The two tests of the review fix: both failed before it.
- Deliberate breaks, on real Postgres, then restored:
  - connection's partner check removed from the list: 1 of 8 failed (a member of both partners);
  - the list's and the count's conditions made always true: 5 of 8 failed, among them the person of the other partner only;
  - check for a working connection removed: 3 of 8 failed.

## Not verified

- The full API typecheck: it ran out of memory here; left to CI
- The whole API and web unit suites and the other integration suites: left to CI.
- The page in a browser, and a real AI client.
- The 503 case with a real token cache outage: unit tests only.
- The cost of the list query on a large database was not measured.

## Refused calls

None.

## Decisions for the owner

1. A disabled person's connection follows the shared rule (not revoked, not expired). Disabling a person revokes their connections, so they normally drop out. Should the list also check the person's status? Taken: no, one rule everywhere.
2. Is 200 with a body fine for scripts that expect 204 from `DELETE`? Taken: yes.
3. Should two simultaneous disconnects be serialized, so that only one reports the number? Taken: no.

## Release note

Connected apps: the API now tells a partner administrator which of their people authorized each app and when it was last used, and disconnecting an app reports how many people were affected. A successful `DELETE /settings/connected-apps/:clientId` now answers 200 with `affected_people` instead of 204.

## Pull request text

Title: `feat(api): name who authorized a connected app and count who a disconnect affects`

```markdown
## Summary

- The Connected Apps list answers `authorized_by` for each app: the people of the caller's partner whose connection to it still works (id, name, email, when they authorized it, when it was last used), at most 50 by name, and `authorized_by_count`, the full number.
- `DELETE` answers `affected_people`, counted in the transaction of the revoke. The audit entry `oauth.client.partner_revoke` carries the number.
- Server only. The page follows separately; every field it reads today is kept.

An app is shared between partners, so both reads require the caller's partner on the connection and on the person. "Still works" is `liveGrantCondition`, the rule bearer admission uses. The list is one statement for all apps. No payload, token id or grant id is returned.

A successful `DELETE` is now 200 with a body instead of 204.

## Linked Issues

Refs #15009, #14920

The server half of finding F2 on `/settings/connected-apps`; the page is not in this pull request.

## Merge Danger

**Door:** two-way (no migration)

**Blast radius:** the Connected Apps list and its disconnect

## Type of Change

- [x] New feature

## Testing

- [x] Added new tests
- Real Postgres, two partners on one app, a person of the other partner only, a member of both: new suite with `oauth-revocation-service` and `mcpToolListModeRoutes`, 27 passed
- Integration files with `oauth` in the name: 11 files, 120 passed
- Unit files with `oauth` in the name, connected apps, lifecycle routes: 43 files, 651 passed, 3 skipped
- Contract tests: 292 files, 9651 passed, 3 skipped
- Web `ConnectedAppsList.test.tsx`: 13 passed
- `pnpm pre-pr`: 61 passed, 1 failed: the API typecheck was killed for lack of memory while it checked the test files, with no type error reported. It is left to CI and is not claimed as passed. ESLint on the API and the docs typecheck passed
- Each new test was seen to fail first. Removing the partner conditions or the check for a working connection turns the new suite red.

Review run: in-session reviewer subagent.

## Not verified

- The full API typecheck: it ran out of memory here; left to CI
- The whole API and web unit suites and the other integration suites: left to CI
- The page in a browser, and a real AI client
- The 503 answer with a real token cache outage (unit tests only)

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuv5KmRYfDZoQU9kxKt
```
