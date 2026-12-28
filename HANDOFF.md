# Handoff: DNS security, peripherals, sensitive data, detection rules

**PR:** #15557, https://github.com/LanternOps/breeze/pull/15557, branch `fix/security-tool-pages-say-more`, last commit `e0b3674a95`. `main` was merged twice; at the last push the branch was not behind.

The six commits of the first worker are kept. The two baseline files hold only the lines that both sides had. Size without locale files: 2,377 lines added, 676 removed.

## Every finding

| # | Finding | Result |
|---|---|---|
| 1 | SF1 page headers | **fixed** on `/dns-security` and `/peripherals`; **was fixed already** on `/security/detection-rules` (`SecurityPageHeader` draws `PageHeader` since #15506, one translated breadcrumb); **left** on `/sensitive-data` |
| 2 | SF3 codes and English labels | **fixed** for DNS providers and categories, peripheral types and rule severities; **left** on `/sensitive-data`: the detection classes in Create Scan are English in every language |
| 3 | SF5 filters in the address | **fixed** on `/dns-security` and `/peripherals`; `/security/detection-rules` has no filters and its open set **was in the address already**; **left** on `/sensitive-data` |
| 4 | SF6 numbers open their set | **fixed** on `/dns-security`; **left** on `/sensitive-data` |
| 5 | SF7 whose row it is | **fixed** on `/dns-security` and `/peripherals`; the owner column of `/security/detection-rules` **was there already**; **left** on `/sensitive-data` |
| 6 | SF8 tab strips | **fixed** on `/peripherals`; `/dns-security` **was fixed already**; **left** on `/sensitive-data` and in the rule set editor |
| 7 | peripherals F1 aim a policy | **left** (larger than its label: the form needs a target picker) |
| 8 | detection rules F2 auto-quarantine explained | **fixed** |
| 9 | detection rules F3 change a description | **left** (the API takes it) |
| 10 | dns F4 Overview names its period | **fixed** |
| 11 | dns F5 tiles and blocked domains open events | **fixed** |
| 12 | dns F6 dropped domains are said | **fixed** |
| 13 | dns F7 typed domains stay | **fixed**, also when another tab is opened (asks first) |
| 14 | peripherals F2 100 policies | **fixed**: reads up to 500 and says when there are more |
| 15 | peripherals F3 blank exception | **fixed** |
| 16 | peripherals F4 switch off or delete from the list | **fixed** for switching off and on; deleting **needs the API** |
| 17 | peripherals F5 policy links | **fixed** |
| 18 | peripherals F6 activity filters | **fixed** |
| 19 | sensitive data F5 charts count closed findings | **fixed**: the titles say so |
| 20 | sensitive data F6 newest scans | **fixed**: reads up to 200 and says so |
| 21 | sensitive data F7 "Found" | **fixed**: "Last seen" |
| 22 | sensitive data F9 starting a scan | **fixed** |
| 23 | sensitive data F11 device menu | **left** |
| 24 | detection rules F4 search, filter, sort | **left** |
| 25 | detection rules F5 link to sweeps and threats | **left** |
| 26 | dns F8 delete, rename, switch off a policy | **needs the API** |
| 27 | dns F9 event filters | **fixed** |
| 28 | dns F10 allow or block from an event | **fixed** |
| 29 | peripherals F7 allow from an event | **fixed** |
| 30 | sensitive data F12 open a scan | **left** (`GET /sensitive-data/scans/:id` exists) |
| 31 | sensitive data F13 search all findings | **needs the API**; the footer already says "on this page" |
| 32 | detection rules F6 rule set is a link | **left** |
| 33 | detection rules F7 severity in a test | **fixed** |
| 34 | dns F11 removing a domain asks | **fixed** |
| 35 | dns F12 browser's own box | **fixed** |
| 36 | dns F13 integration link | **fixed** |
| 37 | dns F14 reason of a partial sync | **fixed** |
| 38 | peripherals F9 policy form | **fixed**: `Drawer` |
| 39 | peripherals F10 dates | **fixed** |
| 40 | peripherals F11 device of an event | **fixed**: state, Connect and the device menu |
| 41 | sensitive data F15 switching a policy | **fixed** |

## What this round corrected in the six commits

- A peripheral policy opened a second time showed the version before the last save, and saving it would have undone that save.
- Back dropped typed text of an open peripheral policy; another tab dropped typed DNS domains. Both ask now.
- The switch-on question could name an older rule than the one that was sent.
- Allow on a peripheral added an exception that was there already.
- A link and Allow were shown for a policy that the person cannot read.
- The DNS dialog did not name a list that holds the domain already when another list could be chosen.
- One message (scan already started) could never appear and is removed.
- The merge with `main` brought one doc sentence with an old permission name; it is corrected.
- `no-silent-mutations` failed on the branch for `PeripheralPoliciesList.tsx`; the request now stands inside `runAction`.

## Needs the API

- Delete, rename or switch off a DNS policy: there is no route.
- Delete a peripheral policy: there is no route.
- Search sensitive data findings on the server: `/sensitive-data/report` has no search.
- A value in the signed-in user that says whether organization-wide policy changes will be accepted, so that DNS and peripheral pages do not offer what is then refused with a message.
- Whether allowed DNS traffic is stored, in the answer of `/dns-security/events`: with the filter "Allowed" the empty list says "no match" even when such events are never kept.

## Look at these in a browser (390, 1024 and 1280 px)

| Page | State |
|---|---|
| `/dns-security` | Overview with blocked events: change the period, open a tile and a blocked domain |
| `/dns-security#events` | All organizations in view; every filter; Allow and Block on a row; a device filter that is open |
| `/dns-security#policies` | A policy open with typed domains, then another tab (asks); remove a domain |
| `/dns-security#integrations` | One with a partial sync; delete one |
| `/peripherals` | Policies: switch off and on, open, edit, close, open again, browser Back with typed text |
| `/peripherals#activity` | A blocked event: Allow; the device menu and Connect; no dates, one date, more than 90 days |
| `/sensitive-data` | Chart titles, "Last seen", start a scan, switch a policy |
| `/security/detection-rules` | An editable rule set: the auto-quarantine text beside the switch |

## Review

In-session reviewer subagent, read only: ten findings (1 must fix, 5 should fix, 4 nits). Eight fixed, two left (the last two points under "Needs the API"). It found no missing key and no wrong variable in the locales.

## Checks, on the last commit

| Check | Result |
|---|---|
| `npx vitest run` on `components/{dnsSecurity,peripherals,sensitiveData,security}` | 92 files, 1,477 passed |
| `npx vitest run` on `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` | 210 files, 3,385 passed, 1 todo |
| `pnpm pre-pr` (lint of the changed files, contracts, `astro check` of web and docs) | 61 passed, 0 failed, 0 skipped |
| Whole web suite, all API suites | left to CI |

**Seen red first (this round):** the DNS typed-domains question; the DNS "already" text; the stored rule in the switch-on question; a policy switched on in the meantime; a policy that could not be read; a policy opened again after a save; Back with typed text; no link and no Allow without the policy's name; three cases of an exception that exists. The guard `no-silent-mutations` was red before its fix. The tests of the first six commits were not seen red by me.

**Refused calls:** none.

## Not verified

- No browser run, so no layout check at 390, 1024 or 1280 px.
- No live API, DNS provider or agent.
- Translations were not read by native speakers.
- No Playwright spec uses the changed controls (searched); none was run.

## Decisions for the owner

- Turning on auto-quarantine for a rule set takes effect at once, without a question. The text beside the switch now says what it does. Should it also ask? It was not in the list, so it is unchanged.
- "Accept" and "FP" on a sensitive data finding also act at once. Unchanged for the same reason.
- Switching a peripheral policy on sends the rule that the question named. A change made by someone else while the question is open would be replaced; the API has no version check.
- `lib/useHashParams.ts` (this PR), `lib/useHashParam.ts` and `components/security/useAddressKeys.ts` (both new on `main`) do nearly the same. One of them should win in a later change.

## Release note

DNS security, Peripherals, Sensitive data and Detection rules: numbers open the events behind them, filters stay in the address, domains and peripherals can be allowed from an event, peripheral policies can be switched off from the list, and deletions ask first.
