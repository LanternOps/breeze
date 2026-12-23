# Handoff, round 2: security pages ask before acting, name the device, say only what was measured

PR: #15104, https://github.com/LanternOps/breeze/pull/15104
Branch: `fix/security-pages-ask-and-name`. Not merged; no issue closed. Round 1 is on `handoff/cloud-security-ask-and-name`.

**Correction of round 1.** That handoff and the pull request text said that no page mounts `ThreatDetail`. That was wrong: `/security/scans` mounts it (`SecurityScansPage.tsx`), so the changes to it are visible. The pull request text is corrected.

## The points

| # | Point | State | What a person sees differently |
|---|---|---|---|
| 1 | Device names of an incident | done, with a limit | The record looks the names up in the incident's own organization. A failed lookup is tried again when the list or record is read again. Limit: the rows of the incident list do not say their organization, so the list asks across every organization the person can see. |
| 2 | User risk after a failed read | done | The error (with Retry) or the access message, no "No recent evidence" sentence, and feedback buttons that wait until the evidence was read. An answer without a record counts as a failed read. |
| 3 | French and Italian Roll back | done | "Restaurer l'état précédent" and "Ripristina lo stato precedente" in label, title and messages. The other five languages and the other actions had no such clash. A test compares every text of the dialog with the Cancel verb in all 8 languages. |
| 4 | Dashboard | done | Only the admin card waits for its read, and says that it loads. No devices reads "There are no devices." |
| 5 | Selection on the threats page | done | A filter, a search or a change of the organization clears the selection; ticks on other pages of the same list stay and are counted. Quarantine and Remove ask first, with the number, the first five names, "and N more" and the number of devices. The page now uses the shared `useListSelection`. |
| 6 | The same question everywhere | done | One dialog (`security/ThreatActionDialog.tsx`) for `/security/edr`, the EDR panel and security tab of a device, `/security/scans` (list and detail) and `/security/vulnerabilities`. A request in flight blocks a second one across the whole page; a batch holds all its threats from the start. |
| 7 | Organization in the question | done | Shown when all organizations are in view. |
| 8 | `S1ThreatList` | done | An older answer or failure never replaces a newer one; the read after an action uses the filters on screen; `warnings` appear in a warning message. |
| 9 | Export name, French admin card | done | The file is named after the person's own day. Flagged devices are "à risque", reported accounts keep "signalé". |

DNS was left as it is.

## Needs attention: Restore

The question for Restore is truthful, but Restore itself is not expected to work today. The server queues the command with `path`; the agent requires `quarantinedPath` and `originalPath` (`agent/internal/heartbeat/handlers_security.go`, `handleSecurityThreatRestore`), and nothing under `apps/api/src` sends them. This comes from reading the code, not from a run. It was so before this branch. The dialog says that the file stays in quarantine when the device cannot do it. The fix is on the server.

## Release note

Security pages: every threat action (Kill, Quarantine, Roll back, Remove, Restore) now asks before it acts and names the threats and the devices, on the security pages and on the page of a device; with all organizations in view it names the organization too. Quarantine and Remove are offered for active threats only, and changing a filter, the search or the organization clears the selection. SentinelOne warnings are shown. Incidents, sensitive data findings and vulnerability details link to the device. Privileged access: the "To" date includes the chosen day, an export that stops at 1,000 rows says so, and the file carries your own date. DNS policies show whether they reached the provider and why not. Counts and "none" messages on these pages say what they cover.

## What the server would have to send

1. For Restore: the path in quarantine and the original path (see above).
2. The state of a threat action (sent, failed, with the reason). Today a failed action changes nothing in the list.
3. The organization of each row in the incident list, and best also the device names in the list and the record. `/devices/options` leaves out decommissioned devices; those show "name not available".
4. A way to delete a file that is already in quarantine, if Remove should be offered for quarantined threats again.
5. For the password card: the share of compliant devices and the number of measured devices.
6. In `/security/dashboard`: the number of flagged and of reported devices.
7. The caller verification notice should link to `/incidents/<id>` (`apps/api/src/jobs/callerVerificationPublisher.ts`).
8. For privileged access: a filter for decided requests, ordered by decision time.
9. The display name in the sensitive data answers.

## Review

Review run: in-session reviewer subagent, on the new commits only. No path sends an action to a threat that the question did not name. Eight findings: 3 medium, 1 low to medium, 4 low.

Fixed, tests first:
- a batch held a threat only when its turn came; the detail panel could send a second action for one that waited;
- the restore text promised an outcome; now it also says what happens when the device cannot do it;
- Quarantine and Remove were offered for threats that are no longer active, where the text was not true;
- the admin card said "not known" for a moment while the organization changed;
- buttons stayed blocked during the read after a request;
- the bulk buttons lost the focus after the question;
- a button and its question used different words in some languages.

Not fixed: isolating a device can also answer with warnings, and they are still dropped (`isolateDevice` in `lib/edr.ts`). It is not one of the points.

## Checks

| Command | Result |
|---|---|
| `npx vitest run src/components/security` | 677 passed |
| `npx vitest run src/components/pam … dnsSecurity … sensitiveData … vulnerabilities … incidents src/lib/edr` | 531 passed (before the review fixes, which touched none of these folders) |
| `npx vitest run src/components/devices/DeviceEdrPanel … DeviceSecurityTab` | 28 passed; run again after the review fixes with the security files, all passed |
| `npx vitest run src/lib/__tests__` (guards) | 833 passed, 1 todo |
| `npx vitest run src/lib/i18n src/locales` | 975 passed |
| `cd apps/api && npx vitest run contract` | 9,467 passed, 3 skipped |
| `pnpm pre-pr`, complete, after the last code change, with lint and `astro check` | 57 passed, 0 failed, 0 skipped |

`main` gained 1 commit after the last merge and the final checks; it was not merged in. A trial merge had no conflicts.

## Seen red first

- Point 1: 3 tests. Point 2: 3. Point 4: 2, checked against the old component after the fix was written. Points 5 to 8: the new and changed page tests, for the missing dialog, the kept selection, the older answer, the old filters or the missing warning. Point 9: 1 (`2026-03-10` instead of `2026-03-09`). Review fixes: 17.
- The French admin card words have no test of their own. The test of the dialog itself, with the Cancel verb check of point 3, was written beside the new texts and was not seen red against the old ones.

Suites that found a mistake of this branch, since fixed: one key without its namespace; two older tests that pressed a bulk action without the new question; one that ticked a quarantined threat; a threat that was no longer active left the selection one step after its row changed. One `EncryptionPage` test timed out while other suites ran at the same time; it passed alone and in the last complete run.

## Refused calls

None. One thing differs from the brief: the body of the `@strix-security review` comment was sent alone, but a "Generated by Claude Code" footer was added to it on the way. If the review did not start, post the line once more by hand.

## Not verified

- No page was opened in a browser; no real device, SentinelOne or DNS provider took part.
- Translations are machine-drafted, not read by native speakers.
- The whole web and API unit suites, the integration shards and the end-to-end tests were left to the CI.

## Decisions for the owner

- Only active threats can be ticked for Quarantine and Remove, and the detail panel offers Restore only for a quarantined one. The security tab of a device already worked like that. A quarantined threat can therefore no longer be sent a Remove; the agent would look for the file at its old path, where it no longer is.
- A filter, search or organization change clears the whole selection, also rows that would still match. That is how the shared list selection works.
- The "not confirmed" mark on a threat still lives in the page only; a reload loses it.
