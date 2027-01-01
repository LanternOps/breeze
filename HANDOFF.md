# Handoff: security overview and score, one way of counting, one word for one score

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | /security | Y6, removed devices keep counting | fixed | score, its parts, device counts and the trend that is worked out from device readings; one exception, see "Y6" below |
| 2 | /security/score | Y6, removed devices keep counting | fixed | same reader |
| 3 | /security/recommendations | Y6, removed devices keep counting | fixed | it reads through the same function, so it follows without a change in its files |
| 4 | /cis-hardening | Y6, removed devices keep counting | left | changed later, as decided |
| 5 | /sensitive-data | Y6, removed devices keep counting | left | changed later, as decided |
| 6 | /security | Y7, every card counts as the page it opens | fixed | Antivirus, Firewall, Password Policy and Encryption; each number opens its devices; "View details" of the recommendations opens the open ones; "+N more" flagged devices is text |
| 7 | Dashboard | Y8, one word and one limit for a score | fixed | `SecurityPostureCard.tsx` |
| 8 | /security | Y8, one word and one limit for a score | fixed | also the colour of the trend line |
| 9 | /security/score | Y8, one word and one limit for a score | fixed | word, letter colour, total and parts; the server judges the parts at the same limits |
| 10 | /security/score, /security | Y23, "1 devices audited", "1 devices tracked" | fixed | `_one`/`_other` in 8 languages, counted by the number |
| 11 | device page, Security tab | Y23, "1 threats" | fixed | locale files only; the component already passed a number |

- **Y6: open.** CIS and sensitive data are not changed; and where no device in view has a stored score, `/security` works the score out from the antivirus status rows, which still include Quick Support and parked devices (removed ones are left out there already).
- **Y7: closed.**
- **Y8: closed.**
- **Y23 (only these counts): closed.**

## Status

Branch `fix/security-overview-one-count`, based on `origin/fix/shared-parts-joined-16`, pushed. No pull request, as asked. Nothing was aborted; the premise held.

## What was asked and where it stands

- Y6: the posture readers use the condition of `services/postureEvidence.ts`: not Quick Support, not parked, not removed. Stored points of an organization's trend stay. A new integration test has an active and a removed device in two organizations.
- Y7: the numbers of the Antivirus and Firewall cards come from `POST /devices/query/counts` with the conditions of the tiles on the pages they open. The card says On / Off. Percentages are of the devices that reported; "Not reported" stands beside them.
- Y8: `components/security/scoreBand.ts` holds the limits (80, 60), word and colours. `scoreAnswers.ts` has the same limits; `scoreAnswers.test.ts` reads the web file and fails when the two differ (proven by changing one of them).
- Y23: done for the three counts.

## Deviations

- `SecurityDashboard.tsx` now ties each answer to its organization: after a switch the page shows its loading state, then only the numbers of the organization in view. Found in review; same file, needed for "a number opens exactly its devices".
- "View all flagged devices" and the link on "+N more" are gone: the audit page has no address for only the flagged devices, so the number is text.
- The posture list (`/security/posture`) and the posture tool of the assistant use the same reader, so they also leave out removed devices.
- `locales/humanizedKeyBaseline.json` lost one line, for a key that was removed.
- `apps/docs/.../features/security.mdx` was corrected.

## Review

Review run: in-session reviewer subagent. Three medium and three low findings.

| finding | outcome |
|---|---|
| numbers of the former organization stay during or after a switch | fixed, two tests, seen red |
| Quick Support and parked devices in the score worked out from status rows | left, not my files; lines below |
| no test with a parked device | added; fails when the condition is taken out |
| trend line always green | fixed, follows the score |
| a count card whose first read fails has no Retry of its own | left: same as the Encryption card before; Refresh in the header works |
| two sentences in the docs too broad | fixed |

The fixes made after the review were tested but not reviewed a second time.

## Checks

| check | result |
|---|---|
| new integration test `securityScoreRemovedDevices` (test database) | 6 of 6 passed |
| other integration files of the same readers and routes (9 files) | passed: 8 files with the first run (57 tests together with the new file), `aiToolsSecurityReadsSiteScope` after it |
| API unit tests beside the changed files and their readers | 41 files, 757 tests passed; `scoreAnswers.test.ts` again at the end, 12 passed |
| API contract tests (`vitest run contract`) | 296 files, 9,716 passed, 3 skipped |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed; the first try of the first half ran out of memory at a smaller heap |
| web: changed folders, `shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads source | 473 of 473 files ran: 9,127 passed, 1 todo, 1 failed (an entry of the key baseline for a removed key) |
| web after that fix and the review fixes: `components/security` and the baseline test | 88 of 88 files ran: 1,961 passed, 1 failed (a test that held an element the page now replaces); fixed, then `SecurityDashboard.test.tsx` and `scoreBand.test.tsx`: 68 passed |
| eslint on the changed folders, web and API | passed |
| `astro check` | first 2 type errors in `SecurityDashboard.tsx`, fixed; passes in the last `pre-pr` |
| docs searched for the changed names | `security.mdx` corrected, nothing else found |
| `pnpm pre-pr` | first run: 1 failure, a cross-area rule (the limits test sat in the web app; it is in the API tests now, which already run for web changes). Complete run on the last commit: 68 passed, 0 failed, 0 skipped |

### Seen red first

- New integration file: 4 of 5 failed before the change (the fifth, "stored points stay", guards what must not change and passes both ways). The parked case, added later, was proven by taking the condition out: 1 failed, 5 passed.
- `scoreAnswers.test.ts`: 5 of 11 failed before.
- `scoreBand.test.tsx`: 8 of 10 failed before; some of those were mistakes in the test's own set-up, fixed since.
- `SecurityDashboard.test.tsx` against the old component: 14 failed, 36 passed. The two switch tests: both failed before their fix.

### Refused calls

None that mattered for the work.

## Not verified

- Nothing was looked at in a browser: not the layout at 390, 1024 and 1280, not the colours.
- Playwright was not run. `dashboard-clickthrough.spec.ts` is the only spec that names these cards; its addresses did not change, so it was not edited.
- The translations were not read by native speakers.
- The whole API unit suite, the whole web suite and the other integration files are left to CI.

## Browser checklist

1. Data: an organization with ten agent devices, two of which never sent a security report. Open `/security`. Antivirus and Firewall: the percentages are of eight, "Not reported" says 2.
2. Click every number of the four device cards: the list opens with exactly that many devices.
3. Data: one open and one dismissed recommendation. "View details" of the recommendations opens only the open one.
4. Data: organizations with a score of 85, 70 and 40. Dashboard, `/security` and `/security/score` say Good, Needs work, At risk, in one colour each, and the trend line follows.
5. Remove a device with a low score. The score, "devices audited" and the parts change at the next load; stored points of the trend do not.
6. Switch the organization on `/security` with a slow network: placeholders, never the former numbers. Block `/security/dashboard` and switch again: the cards say that data is unavailable.
7. Data: an organization with one device. "1 device audited", "1 device tracked". Repeat in German and French.
8. Repeat steps 1 and 4 at 390, 1024 and 1280 pixels wide, light and dark.

## What the next waves must know

- Use `scoreBand` and `scoreWord` for any security score; do not write limits again.
- `listLatestSecurityPosture` and `getSecurityPostureCounts` no longer return removed, Quick Support or parked devices. `getLatestSecurityPostureForDevice` still answers for any single device.
- For a person limited to sites the trend is worked out from device readings, so a removed device leaves its past days too. Stored points of a whole organization stay.

## Decisions for the owner

1. **Should the trend of a person limited to sites also keep removed devices on past days?** Recommend no: it is worked out anew each time, and one rule for a device is simpler.
2. **Should the Admin audit page get an address for only the flagged devices?** Recommend yes; then the number on the overview can be a link again.
3. **"Devices at risk" on the Dashboard is the risk level of a device, "At risk" is a score below 60.** Recommend another word for the first in a later wave.

## Lines for files that are not mine

`apps/api/src/routes/security/dashboard.ts`, in place of `const statuses = statusRows.map(toStatusResponse);`, with `unlisted` being the answer of `listUnlistedDeviceIds` in the same `Promise.all` (not tried; check the other counts of the answer, and do the same in `services/aiToolsSecurityCompliance.ts`):

```
    const statuses = statusRows.filter((row) => !unlisted.has(row.deviceId)).map(toStatusResponse);
```

## Release note

The security score, its parts and the cards of the security overview now leave out removed devices, and every number on the Antivirus, Firewall, Encryption and Password Policy cards opens exactly the devices it counts. A score is called Good from 80, Needs work from 60 and At risk below, with the same word everywhere.

## Pull request text

fix(security): one way of counting and one word for one score on the security overview

```markdown
## Summary

- The security score, its parts, the device counts and the trend worked out from device readings count the devices of the fleet: a removed device leaves them the same day. Stored points of an organization's trend stay.
- Every device card of the security overview counts as the page it opens, and each number opens exactly its devices or is text. "View details" of the recommendations opens the open ones.
- A score has one word and one colour on the dashboard, the overview and the score page: Good from 80, Needs work from 60, At risk below. The parts are judged at the same limits, and a test holds the web app and the API together.
- "1 device audited", "1 device tracked" and "1 threat" in 8 languages.
- The overview shows only the numbers of the organization in view.

## Linked Issues

Refs #14905

CIS hardening and sensitive data are changed later. Where no device in view has a stored score, the overview still works it out from the antivirus status rows.

## Merge Danger

**Door:** two-way

**Blast radius:** the security overview, the score page, the recommendations list and the score card of the dashboard

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [ ] Manual testing

- New integration test with an active and a removed device in two organizations, a Quick Support and a parked device: 6 of 6 passed; 9 other integration files of the same readers passed.
- API: 41 unit files, 757 tests, passed; contract tests 296 files, 9,716 passed, 3 skipped; both typecheck halves passed.
- Web: 473 files, 9,127 tests passed in the wide run; its one failure, a stale baseline entry, is fixed and re-run.
- Seen red first: 4 integration tests, 5 in `scoreAnswers.test.ts`, 14 in `SecurityDashboard.test.tsx`, 2 for the switch of the organization.
- `pnpm pre-pr` on the last commit: 68 passed, 0 failed, 0 skipped

**Not verified:** nothing was looked at in a browser; Playwright was not run; the whole API and web suites are left to CI.

Review run: in-session reviewer subagent. Its findings in these files were fixed, except one: a count card whose first read fails has no Retry of its own, the page's Refresh reads it again.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: overview page; uses the shared read hook, `securityListHref` and the shared formatters; adds 0 hand-written tables, overlays, tab strips, search boxes and formatters.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Miy7WEdrni4aDPSg1G
```
