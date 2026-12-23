# Handoff: security pages ask before acting, name the device, say only what was measured

PR: #15104, https://github.com/LanternOps/breeze/pull/15104
Branch: `fix/security-pages-ask-and-name`. Not merged; no issue closed.

## The points

Every finding still held on fresh `origin/main` when its group was started.

| # | Point | State | What a person sees differently |
|---|---|---|---|
| 1 | `/security/edr` F2 | done | Kill, Quarantine and Roll back ask first and name the device, the threat and what happens. While a request for a device is in flight, the buttons of all its threats wait and say why. |
| 2 | `/security` F1, F2, F4 | done | The admin card counts devices with an admin account issue, not all devices. "No weak admin accounts detected." only when a device has reported; otherwise how many have not. The password card says "Average score". |
| 3 | `/security/user-risk` F1 | done | While another person's detail loads, nothing of the previous person is shown and the feedback buttons wait. The save message names the person. |
| 4 | `/security/vulnerabilities` F1 | done, with a limit | The page says that the request was sent and waits for the device; the row says "not confirmed by the device yet". A failed request stays selected with its reason. Limit: see "What the server would have to send", 1. |
| 5 | `/security/scans` F2 | done in code, not visible today | "No related threats." only when known; otherwise how much was looked at. The reviewer found no page that mounts `ThreatDetail`; it is only exported. |
| 6 | `/incidents` F1, F2, `/incidents/[id]` F1 | done on the web side | `/security/incidents` leads to `/incidents`. Findings link their device by name. The record lists the affected devices of the answer as links, 10 first and then more on request. |
| 7 | `/pam` F2, F3, F4 | done | From and To are whole days in the user's time. An export over 1,000 rows says so by the button, in a message after it, and in the file name. Recent decisions say "Among the 10 newest requests"; "No decided requests yet." only when all were looked at. A failed read shows no zeros. |
| 8 | `/sensitive-data` F2, `/vulnerabilities` F1 | done | The device in findings, scans and both vulnerability drawers is a link. |
| 9 | `/dns-security` F2 | done | Synced with its time (quiet text), "Waiting to sync" (amber), "Sync failed" (red) with the reason when the answer has one and the last successful sync. |

## Release note

Security pages: Kill, Quarantine and Roll back now ask before they act and name the device and the threat. Incidents, sensitive data findings and vulnerability details link to the device. Privileged access: the "To" date includes the chosen day, and an export that stops at 1,000 rows says so. DNS policies show whether they reached the provider and why not. Counts and "none" messages on these pages say what they cover.

## What the server would have to send

1. The state of a threat action (sent, failed, with the reason). Today a failed action changes nothing in the list, so the row can only say "not confirmed".
2. For the password card: the share of compliant devices and the number of measured devices.
3. In `/security/dashboard`: the number of flagged and of reported devices. The page makes one more read (`/security/admin-audit?limit=1`) for them.
4. The caller verification notice should link to `/incidents/<id>` (`apps/api/src/jobs/callerVerificationPublisher.ts`). The web can only lead the old address to the list.
5. Device names in the incident list and record. The page looks them up in `/devices/options`, which leaves out decommissioned devices; those show "Device xxxxxxxx (name not available)".
6. For privileged access: a filter for decided requests, ordered by decision time.
7. The display name in the sensitive data answers; they carry the hostname only.

## Review

Review run: in-session reviewer subagent. Ten findings: 0 critical, 2 medium, 8 low.

Fixed, tests first (14 red, then green):
- the admin card could put one organization's counts beside another's devices after a failed read;
- "0 devices flagged" when the counts could not be read;
- the row kept saying "waiting for the device" after a failure; now "not confirmed by the device yet";
- related threats were read in the selected organization, not the threat's own;
- one failed device name lookup lasted until a reload;
- "First affected device" and the record's heading claimed more than the answer holds;
- German: the save message quoted another label than its button; one word for requests;
- the selection could change while a batch went out, and the read after it could use old filters;
- the threat buttons lost the focus after the question. The test now also clicks a busy button.

Not fixed: names of decommissioned devices (needs the server, 5 above). The reviewer also noted that the redirect test checks the source of the page only, and that one user risk test covers behaviour that was there before; both were left as they are.

## Checks

| Command | Result |
|---|---|
| `npx vitest run src/components/security src/components/devices/DeviceEdrPanel` | 649 passed |
| `npx vitest run src/components/pam … dnsSecurity … sensitiveData … vulnerabilities … incidents src/lib/edr` | 527 passed |
| `npx vitest run src/lib/__tests__` (guards) | 833 passed, 1 todo |
| `npx vitest run src/lib/i18n src/locales` | 975 passed |
| `cd apps/api && npx vitest run contract` | 9,467 passed, 3 skipped (before the last merge of `main`; this branch changes nothing under `apps/api`) |
| `npx eslint src` | clean (before the review fixes; `pre-pr` linted every changed file again) |
| `pnpm pre-pr`, complete, after the last code change, with `astro check` | 57 passed, 0 failed, 0 skipped |

`main` gained 2 commits after the last push; they were not merged in. A trial merge had no conflicts.

## Seen red first

Group 1: 6 of 17. Group 2: 8 of 23. Group 3: 4 of 18. Group 4: 5 of 11. Group 5: 5 of 18. Group 6: 9 of 31. Group 7: 6 of 31. Groups 8 and 9 together: 9 of 300. Review fixes: 14 of 105. Each failed for the missing behaviour.

Checks that found a mistake of this branch, since fixed: two old entries in the translation baseline; one missing prop in a new test (`astro check`); one read that the silent mutation guard could not recognise as a read.

Failures that were not from this branch's code: three tests in `EncryptionPage.test.tsx` and `HuntressIncidentList.test.tsx` failed while other suites ran at the same time, and one of them once more later. They passed alone, and in the last complete run of `src/components/security`.

## Refused calls

None. The pull request and both comments were accepted at the first try.

## Not verified

- No page was opened in a browser; no real device, S1 or DNS provider took part.
- Translations are machine-drafted, not read by native speakers.
- The whole web and API unit suites, the integration shards and the end-to-end tests were left to the CI.

## Decisions for the owner

- "Devices that have a weak admin account" is counted as devices with any admin issue (default, weak or stale), which is what the card lists.
- The "not confirmed" mark on a threat lives in the page only; a reload loses it.
- A tracked incident names one affected device in the list ("An affected device").
- The "From" date on `/pam` was changed to the local day too, so that both ends agree.
- `components/devices/DeviceEdrPanel.tsx` on the device page runs the same EDR actions without a question. It is outside this brief; the same dialog would fit.
