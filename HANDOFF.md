# Handoff: small list reads, second part

PR: #15718, https://github.com/LanternOps/breeze/pull/15718
Branch: `feat/small-list-reads-second`. Not merged, no issue closed.

| # | read | result | where | test, and what was seen red |
|---|---|---|---|---|
| 1 | `GET /users/me`, `siteRestricted` | fixed | `apps/api/src/routes/users.ts` | `routes/users.test.ts` (9 new): 8 red, the field was missing. The ninth (a failed read of the permissions stays a 500) was green from the start, because it guards behaviour that exists. `__tests__/integration/usersMeSiteRestricted.integration.test.ts` (1 new): red for the same reason |
| 2 | `GET /time-status`, `deviceIds` | fixed | `apps/api/src/services/timeSync/fleet.ts`, `routes/timeStatus.ts` | `routes/timeStatus.test.ts` (11 new): the acceptance test was red (400). The 8 refusals were green before the change, because the query refused every unknown key; with the new check taken out for a trial 7 of them went red. "The parameter twice" stayed green in the trial, the string type alone refuses it. "One device as before" and "list only" were green, as they must be. `services/timeSync/fleetListing.integration.test.ts` (1 new): red, the key was unknown |
| 3 | `GET /sensitive-data/report`, `search` | fixed | `apps/api/src/routes/sensitiveData.ts` | `routes/sensitiveData.orgScope.test.ts` (6 new): 3 red (no condition, no limit); the 3 for "no text, as before" were green, as they must be. The refusal of a NUL character was seen red on its own. `__tests__/integration/sensitiveDataReportSearch.integration.test.ts` (2 new): both red, the search was ignored |

## For the web: requests and answers

**1. `GET /users/me`**

```
GET /users/me
{ "id": "…", "scope": "organization", "permissions": [ … ], "canManagePartnerWide": false, "siteRestricted": true, … }
```

Always a boolean. `true` also when the set of sites is empty. A person without a role gets `permissions: []` and `siteRestricted: false`.

**2. `GET /time-status?deviceIds=`**

```
GET /time-status?deviceIds=<uuid>,<uuid>,<uuid>&limit=100
{ "data": [ { "deviceId": "…", "hostname": "…", "displayName": null, "status": "online", "orgId": "…", "orgName": "…", "siteId": "…", "siteName": "…", "view": { … } } ],
  "total": 2, "page": 1, "limit": 100, "domains": [ … ] }
```

- The shape is the one of today. An id that is missing from `data` is not in the list, or not visible to the caller.
- **Send `limit=100`**: the default stays 50, so a page with more than 50 ticks would otherwise get two pages.
- To ask "still in the list?", send the filters of the page too (`search`, `health`, `includeDecommissioned=false`, …).
- 400: an empty list, an empty entry, no UUID, an id twice (upper and lower case count as the same), more than 100, `deviceIds` sent twice, `deviceId` and `deviceIds` together.
- More than 100 ticks: one request for each 100.

**3. `GET /sensitive-data/report?search=`**

```
GET /sensitive-data/report?search=payroll&risk=high&page=1&limit=50
{ "data": [ { "id": "…", "deviceName": "…", "filePath": "…", "risk": "high", … } ],
  "pagination": { "page": 1, "limit": 50, "total": 2, "totalPages": 1 } }
```

- `deviceName` is still the hostname. A search can match by display name, which the answer does not hold.
- 400: more than 200 characters after trimming, or a NUL character. An empty text or only spaces: no search.
- The order is the one of today: last seen first, then the id.

## Answers the brief asks for

- **Which numbers describe what (part 3):** all numbers of the report (`pagination.total`, `totalPages`) describe the filtered rows, and still do. It has no number for the whole organization; those are in `GET /sensitive-data/dashboard`, which is unchanged.
- **Masked sample:** the table holds none. The remediation metadata, the pattern and the file owner are not searched.
- **Other places that build a similar answer about the person (not changed):** password sign-in `routes/auth/login.ts`; second factor `routes/auth/mfa.ts` (two answers) and `routes/auth/passkeys.ts` (two answers); `middleware/cfAccessLogin.ts`; `routes/sso.ts`; also `routes/auth/invite.ts`, `password.ts` and `verifyEmail.ts`. None of these answers holds `permissions`, so none has no `siteRestricted` either: the web must take it from `/users/me`. The refresh returns tokens only. The mobile app also reads `/users/me` and gets the new field there. The web store (`apps/web/src/stores/auth.ts`) reads `/users/me` and must be taught the field.

## Plans on a real database

About 7,000 devices in two organizations (3,000 of them in the site of the person) and 35,000 findings, read through the real routes as a person limited to one site; plans taken with `auto_explain`.

- **`deviceIds`, 100 ids:** the count and the rows go through the primary key of `devices` together with the index on the site, and touch 100 rows. The same read without ids reads all 3,000 devices of the site. The read of the time source of the domain is unchanged and still looks at all visible devices. No new query per row; the page still reads the view of each of its devices, as before.
- **`search`:** the count and the rows each read the findings of the organization through an index on the organization (25,010), join the devices of the site by hash and check the text there. The count without a search reads the same 25,010 rows, so the search adds little to it. The rows without a search stop early through the index on "last seen"; with a search they cannot, and are sorted (top 50). A trigram index on the path would help with far more findings; that is a migration and was out of scope.

## Checks

All after the last code change, except where noted.

| check | result |
|---|---|
| Unit tests: changed files, `services/timeSync`, `src/db/offsetPaginationOrdering.test.ts`, the AI tool of the time sync fleet | 19 files, 460 passed |
| `npx vitest run contract` | 291 files, 9684 passed, 3 skipped |
| Integration: `services/timeSync`, `sensitiveData*`, `usersMe*` | 13 files, 68 passed |
| ESLint (in `pre-pr`) | passed |
| `pnpm pre-pr` | **not green**: 60 passed, 1 failed, in two runs. The failure is `typecheck @breeze/api`, stopped for lack of memory both times, with no type error printed |
| Typecheck of the changed files, their tests and all they import | passed (a replacement for the row above, not the same check) |

## Review

Review run: in-session reviewer subagent. No tenant, site or paging defect found. Fixed after it: a type error in the check "not both", a wrong sentence and a wrong default limit in the docs, a NUL character in the search is now a 400, the docs name the difference between `deviceId` and `deviceIds` for the PDC, and a test for `deviceIds` with a finding.

## Decisions for the owner

1. The same id twice in `deviceIds` is a 400 ("distinct"). The other reading would be to count it once.
2. `deviceIds` works on the list only. Both exports and `/time-status/domains` still refuse it.
3. The PDC in `domains` is looked up among all visible devices with `deviceIds`, as with search and the other display filters. With `deviceId` it stays limited to that device, as before.
4. A person without any role gets `siteRestricted: false`, because the server does not limit such a person by site; they have no permissions either.
5. Should the report also return the display name of the device, now that the search finds it? Left out, it was not asked for.
6. The docs said the default `limit` of the report was 200; it is 50, with 200 as the maximum. Corrected.

## Not verified

- The complete API typecheck. The CI of the pull request decides.
- The complete API unit suite, the web suite and the other integration suites: left to CI, whose result was not awaited.
- Nothing was checked in a browser or in the mobile app; no page uses the new answers yet.
- The plans come from made-up data, not from production data.

## Refused calls

None.

## Release note

The API tells the web whether a person is limited to some sites (`siteRestricted` in `GET /users/me`). The time sync list takes up to 100 device ids at once (`deviceIds`), and the list of sensitive data findings can be searched by file path and device name (`search`).
