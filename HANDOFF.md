# HANDOFF: user risk keeps its title and the judgement

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | /security/user-risk, loading | Y19 title missing while it loads | fixed | Title, Beta badge and description stand outside the states (`UserRiskPage.tsx`, `framed`), also in the HTML the server sends. |
| 2 | /security/user-risk, failed | Y19 title missing when the read fails | fixed | Shared `ErrorState` below the title. A refusal (403) shows `AccessDenied` below the title, without Retry. |
| 3 | /security/user-risk, switched off | Y19 "user-risk v0 producer" | fixed | The title was there already. The text now says that it is switched off, where, and who can switch it on. |
| 4 | /security/user-risk, list | Y19 judgement forgotten | fixed (API and web) | Each row says what was judged, for which score, by whom and when. |
| 5 | /security/user-risk, detail of a person | Y19 judgement forgotten | fixed (API and web) | The same, with the buttons by the rule below. |

Branch: `fix/user-risk-keeps-the-judgement`, on `origin/fix/shared-parts-joined-20` at `ffb669ee`. No pull request was opened, as asked. `origin/main` was not merged.

## Where the judgement is stored, and for how long

`POST /user-risk/users/:userId/feedback` writes one row into `ml_feedback_events` (outcome, score in `metadata.score`, who, when), and an audit event. The table is append-only. Its retention job only counts rows today and deletes none (`jobs/historyRetention/complianceEvents.ts`, `reportOnly`, nominal 400 days). So the stored data answers the question: no new table, no migration.

## What was asked for, and where it stands

- Title and description in every state: done.
- A sentence for a technician instead of "user-risk v0 producer": done, in two versions (see Deviations).
- List and detail say the last judgement, by whom, when, for which score: done.
- Older when the score has another level now, buttons offered again: done. The level uses the risk thresholds of that organization. Only the level counts, not the number.
- A judgement can be changed, the newest counts: done. While it holds, the page offers only "Change to: …"; once older, or when its score is not recorded, both buttons.
- One query for the page of persons: done (`readLatestUserRiskJudgements`).
- Judgements only of persons the list shows, and the name only as the page names staff: done. Row level security on `users` decides, and a technician limited to sites sees only names of members of those sites. Otherwise the page says "by a person whose name cannot be shown here". Integration test with two partners and three organizations.
- An older server without the field: no judgement is shown and both buttons are there, as before. The title, the error panel and the phone layout are new there too.

## Deviations

1. The "switched off" text has two versions. Only the server's kill switch is "on this server"; the flag can also be off in the settings of the partner or the organization. No settings page has a switch for user risk, so that version says so and sends the technician to the person who runs the server.
2. The AI tools that read user risk do not get the judgement: the routes add it, `listUserRiskScores` and `getUserRiskDetail` are unchanged.
3. A saved judgement is shown at once, before the next read, so that the one before never comes back when that read is late or fails.
4. Found while looking in a browser and fixed in the same file: below 1024 px a long name made the page wider than the screen.
5. `data-testid="user-risk-page"` now marks the content only. No Playwright spec uses it.
6. The utility `u-min-h-px-420` in `styles/globals.css` has no user any more. Not my file, left.

## Decisions for the owner

1. **Should a changed judgement count once in "How well the scoring did"?** Today every stored judgement counts, so "true" changed to "false" gives 2 labels and 50 % precision. Left as it is, because it changes what the numbers mean. **Recommend:** count only the newest judgement per person and score level, as a change of its own in `getUserRiskEvaluation`.
2. **Should user risk get a switch in the settings?** It has none for the partner or the organization, so the page can only name a person. **Recommend:** yes, in the existing ML features cards, later.
3. **API callers only:** a judgement repeated with the same `sourceEventId` and outcome is not stored again, yet the answer says success. So true, false, true with one `sourceEventId` stays at "false". The web page sends no `sourceEventId`. **Recommend:** answer whether it was stored.

## What to look at in a browser

Data: one partner with two organizations; persons with a score of 50 or more; a technician with `users:write`.

1. Open Security → User Risk on a slow connection. The title and the description are there while grey cards show.
2. Let `GET /user-risk/scores` fail (500). The title stays, Retry reads again. With a 403: title and "no access", no Retry.
3. Set `ML_USER_RISK_V0_DISABLED=true` on the API and restart it. The page names the server and who can switch it on.
4. Mark a person "True positive". The row and the record say so at once with your name, and the only judgement button is "Change to: False positive". Reload: the same. Sign in as a colleague: the same.
5. Press "Change to: False positive". The newest counts, in both places.
6. A person judged at 88 whose newest score is 71: "Older judgement", a sentence, and both buttons. At 86 it is still "Last judgement".
7. As a member of the customer's organization (`users:read`), open a person whom a partner technician judged: the judgement without the name, and no buttons.
8. At 390, 1024 and 1280 px with a long name: nothing moves sideways.

## Checks

All on the tip of the work branch, `d89f7786`, unless a line says otherwise.

| check | result |
|---|---|
| `pnpm pre-pr`, last run | 69 passed, 0 failed, 0 skipped |
| `pnpm pre-pr`, run before it | 68 passed, 1 failed: `typecheck @breeze/api` ran out of memory, without a type error |
| API typecheck in the two halves, default heap | both ran out of memory |
| API typecheck, each of the 9 referenced projects as its own process with a larger heap | all exit 0, 0 errors. The last `pre-pr` run came after this and could reuse these build results. |
| Integration, real database: the new `userRiskJudgement` with the three other user risk suites and `aiToolsSecurityReadsSiteScope` | 5 files, 32 tests passed (run after the last change of API source) |
| API contract tests (`npx vitest run contract`) | 296 files, 9716 tests passed, 3 skipped |
| API `routes/userRisk.test.ts` | 31 passed |
| Web: security, shared, `lib/__tests__`, i18n, locales, and every test that reads source files | 448 files, 8832 tests passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |
| eslint on `components/security` and `locales` | clean |

Seen red first: the 4 integration tests (no `judgement` in the answer), 13 web tests (no title, no judgement), and later 2 web tests for a late or failed read after saving. The route test for one read per page was written together with the code and was not seen red. Nor was the added check in the route test for a person found across several organizations.

**Review run:** in-session reviewer subagent. Four findings: the old judgement coming back after a save, and a late jump of the keyboard focus (both fixed); changed judgements counted twice, and the repeated `sourceEventId` (decisions 1 and 3). It found no tenancy problem. The fixes after the review were not reviewed again.

## Not verified

- No real server together with the page in a browser. I looked at the page alone, without the console's frame and with made-up answers, at 390, 1024 and 1280 px: loading, failed, denied, switched off, and with judgements.
- The full API and web unit suites and the other integration suites: left to CI. Playwright was not run; no spec uses a control I changed.
- The translations were not read by native speakers.
- No refused calls.

## For the next waves

- `GET /user-risk/scores` rows and `GET /user-risk/users/:userId` have `judgement: { outcome, score, judgedAt, judgedBy, outdated } | null`.
- Nothing is missing in the shared parts.
- The docs are not wrong. If wanted, add to `features/user-risk.mdx` after "Label buttons need the `users:write` permission.": "The list and the record show the last judgement: what, for which score, by whom and when. When the risk level has changed since, it is marked as older and can be given again."

## Release note

User Risk now shows the last judgement on a person's risk, in the list and in their record: true or false positive, for which score, by whom and when. When the risk level has changed since, the judgement is marked as older and Breeze asks again. The page also keeps its title while it loads or fails, and says who can switch user risk on.

## Pull request text

fix(security): user risk keeps its title in every state and shows the last judgement

```markdown
Refs #14905

User Risk showed no title while it loaded or failed, and nothing said that a colleague had already judged a person's risk.

**What changes**
- The title and the description stand in every state: loading, failed, no access, switched off, content.
- "Switched off" says where it is switched off and who can switch it on.
- The list and the record of a person show the last judgement: true or false positive, for which score, by whom and when.
- When the score has another risk level now, by the organization's own thresholds, the judgement is marked as older and both buttons are offered again. Otherwise it can be changed. The newest counts.
- A long name no longer makes the page wider than a phone.

**API**
`GET /user-risk/scores` and `GET /user-risk/users/:userId` answer `judgement: { outcome, score, judgedAt, judgedBy, outdated } | null`. It is read from the stored feedback events, in one query for a page of persons. `judgedBy` is null when the reader may not see that account. No new table, no migration. With an older server the page shows no judgement and both buttons.

**Evidence**
- Integration on a real database with two partners and three organizations: the new suite and four neighbours, 32 tests passed. The 4 new ones were red before the change.
- API contract tests: 9716 passed, 3 skipped. `routes/userRisk.test.ts`: 31 passed.
- Web: 448 test files, 8832 tests passed. `astro check`: 0 errors.
- `pnpm pre-pr`: 69 passed, 0 failed. An earlier run ran out of memory in the API typecheck; its projects were then checked one by one, with 0 errors, and the last run could reuse those results.

**Not verified**
- The page with a real server in a browser; it was looked at alone, with made-up answers, at 390, 1024 and 1280 px.
- Playwright was not run; no spec uses a changed control.
- The full API and web unit suites and the other integration suites are left to CI.
- "How well the scoring did" still counts every stored judgement, also one that was changed later.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhMV6JVSxTAykzxWup
```

## Each point in one word

- **Y19:** closed
