| Point | Result | Commit |
|---|---|---|
| 1. Detection rules on a phone | fixed now | `3d54344f83` |
| 2. Focus after the form of a rule set | fixed now | `a3a40ce27c`, `cc8d9a54fa` |
| 3. AI Tasks library on a phone | fixed now | `64e72e212d` |
| 4. "Next" by key, recommendations and storage runway | fixed now | `bfbd7ad06a`, `d713ebcc48` |
| 5. IOC scans: boxes and plural | fixed now | `e5d0f2b641` |
| 6. Fleet design: labels, tick box, plurals | fixed now; the light tick box is still faint with the decided colour (Decision 1) | `afaecb0dbf` |
| 7. AI governance, tab Approvals | was fixed already: `ApprovalHistoryFeed.tsx` about 91 has `flex flex-wrap … gap-x-4 gap-y-2`. Back keeps the window with the temporary password: `AiRiskDashboard.tsx` holds `TempPasswordWindow.tsx`, covered by `AiRiskDashboard.tempPassword.test.tsx`. Nothing changed | none |
| 8. One name for the EDR list | fixed now: "Other EDR detections" for tab and heading | `e82eddbdb3` |
| 9. "Match" as a game | fixed now, with a guard against its return | `e8cca2c4dd`, `6612c127c5` |

## State

Finished. Branch `fix/security-and-governance-second-walk`, from `origin/fix/shared-parts-joined-52` (`3646c7c7a9`). No pull request was opened. **One line in a file of somebody else must go together with this branch, or the narrow-windows guard is red** (see "Lines for files of others", 1).

One more commit holds only types in two tests, and the three later ones (`d713ebcc48`, `cc8d9a54fa`, `6612c127c5`) came from the review.

## Deviations

- **Point 8:** with one provider connected, the tab used to carry the name of that provider. It no longer does, or tab and heading would differ again. The key `securityOtherEdr.tabLabel` is gone from all 8 languages, and three tests that described the old behaviour were replaced.
- **Point 6:** `findingCount`, `displacesCount`, `skipped` and `rollbackDone` had the same fault in the same file and became plurals too.
- **Point 5:** the Spanish and Turkish sentence for several failed scans was reworded as well.
- **Point 9:** the search found one more, the French "Pas d'allumettes." (matches to light a fire) in the patch rules. It now reads "Aucune correspondance."
- **Point 4:** only the rows of another *page* of the same list stay. Those of another filter or organization are never shown while waiting. The storage runway scrolls only if the button could be seen before and the person has not gone on to another control.
- The classes of points 3, 5 and 6 that are only layout have no unit test. They were measured in a browser.

## Checks

| Check | Result |
|---|---|
| Tests of the changed folders (`security`, `analytics`, `aiOperator`, `fleetDesign`, `ai-risk`, `src/locales`, `src/lib/i18n`) and every web test that reads source from disk | 401 of 401 files, 8553 tests passed, 1 todo. The web app has 3758 test files; the others did not run |
| The two test files whose types were corrected after that run | 2 of 2 files, 56 tests passed |
| `npx astro check` | 0 errors, 0 warnings (7264 files). A first run found 2 type errors in new tests; corrected |
| `pnpm pre-pr` | 82 passed, 0 failed, 0 skipped. A first run failed on those types, and on the Go lint because a system header (`pcap.h`) was missing here. With it installed the lint passes |
| Narrow windows guard, whole, on a production build of the final code | 138 passed, 1 failed: `/security/scans` at 360 px "fits now, take its 225 px out of knownTooWide.ts" |
| API, contract and integration tests | not run: no API file changed |
| Reviewer subagent, one round | 8 findings: 6 corrected, 1 is a documentation line (below), 1 older than this branch and left (Observations) |

**Measured in a browser** with made-up answers, at 360, 768, 1024 and 1280 px in English and German. No page was wider than the window.

The layouts, the scans, the library and the EDR names were measured before the corrections of the review, which do not touch them. The storage runway, the recommendations, the focus, the scrolling rules and the tick box were measured again on the final code.

- Rules at 360 px: a table of 585 px (English) or 661 px (German) in 326 px. The arrow keys scroll it to its end, and Delete is then inside.
- Recommendations at 360 and 1280 px: "Next" stays at the same place while page 2 is read, and on pages 2 and 3.
- Storage runway, last page, upper edge of "Next": without the change −237, −245, −53 and −53 px at the four widths. With it 384 px each time, in view, with the focus.
- Library at 360 px: the card ends at 344 px (522 px before, with the data used).
- Scans at 360 px: the inner boxes run from 41 to 319 px in a card from 16 to 344 px.
- Fleet design: 8 px between label and field. Tick box: see Decision 1.
- Approvals at 360 px: the heading takes one line in English and two in German, and all four filters can be seen.

## Seen red

- The first run with the new tests on the old code: 26 failed, among them: focus on nothing, no named part that scrolls, "1 devices", "item(s)", "All 1 scan requests failed", two names for the EDR list, the wrong words, "Next" not brought back.
- The test for the rows of the recommendations first failed for a wrong reason (a missing test id). It was corrected and then seen red on the old page: "Recommendation 1" was gone while page 2 was read.
- From the review, on the code before the corrections: a refresh marked the list busy and blocked the pager; a half visible "Next" was not brought back; the guard did not know "ilk maç belirler".
- **Not seen red:** the late answer after a closed form of a rule set (`cc8d9a54fa`). It has no test of its own; the tests of the form pass.

## To look at in a browser

1. `/security/detection-rules`, a set with at least one rule, 360 px: scroll the table sideways by finger and by arrow keys, then press View, Edit and Delete.
2. The same set, by key: pencil, change the name, Save; pencil, Cancel. The focus is on the pencil both times.
3. AI Tasks, library, 360 px, with the real recipes: the cards stay inside the window.
4. `/security/recommendations` with more than 100 recommendations: "Next" by key up to the last page, on a slow connection.
5. `/analytics#capacity` with more than 25 volumes and a short last page: "Next" by key, and **by mouse in Safari**. Safari gives the focus to another element on a click; this is handled and tested in code, but was not tried in Safari.
6. `/security/scans`, 360 px, with one device whose scan request fails: "The scan request failed".
7. Fleet design with a finding for exactly one device, light and dark theme: the plural, the labels, the tick box.
8. `/security/edr` with exactly one provider of the framework connected, in German at 768 px: the tab was not in the visible strip there. It is presumably under "More"; that was not looked at.

## Decisions for the owner

1. **The empty tick box in the light theme.** `border-input` is what was decided, and it is rgb(225,228,234) on the card: a contrast of 1.24 to 1, hardly better than before (rgb(237,239,242)). The dark theme has 5.58 to 1, before and after. **Recommendation:** take the colour class off that box. The default of the forms plugin is a clear grey.
2. **The focus after the name form of a rule set opens** is on nothing. This was not in the point. **Recommendation:** put it on the name field.

## Observations, nothing changed

- `RuleSetRules.tsx`, about 140: a very long line in the source of an open rule widens the table, so the buttons move far to the right. They can now be reached by scrolling. `w-0 min-w-full` on the `<pre>` would probably prevent it (not tried).
- `RecipeCard.tsx`: a tool name of more than about 37 characters would stick out of the card at 360 px. The longest found today has 33.
- `filters.operators.matches` is English in both French files.
- Turkish `pamPamRuleModal.preview.matchedPrefix` holds leftover text `__BREEZE_TOKEN_1__` and `__BREEZE_TOKEN_0__`.

## Lines for files of others

1. **Needed with this branch.** `e2e-tests/narrow-windows/knownTooWide.ts`, in `at(360, …)`: take this line out.
   ```
       '/security/scans': 225,
   ```
2. `apps/docs/src/content/docs/features/edr-provider-framework.mdx`, line 95: the first cell becomes `**Security → EDR → Other EDR detections** tab`. In the second cell, take out the sentence "The tab carries the provider name when only one provider is connected."
3. The same file, line 109: "The **Other EDR** tab reports coverage above its detections." becomes "The **Other EDR detections** tab reports coverage above its detections."

## Release note

- On a phone, the buttons of a detection rule can be reached, and the AI Tasks library and IOC scans fit the screen.
- Turning the page by keyboard no longer makes the recommendations or the storage runway jump. After a rule set is renamed, the focus returns to its edit button.
- The tab for detections from other EDR products is now always called "Other EDR detections".
- Counts in Fleet Design and IOC scans read correctly for a single item, in all languages.
- German, Spanish, French and Turkish no longer translate a rule "match" as a game.

## Pull request text

**Title:** fix(web): security pages, AI tasks and fleet design after the second walk

**Body:**

Repairs from a second walk through the security pages, AI Tasks and Fleet Design.

- **Detection rules:** the table of rules scrolls sideways on a phone, by finger and by key, so View, Edit and Delete can be reached. After Save or Cancel in the name form, the focus returns to the pencil.
- **AI Tasks and IOC scans:** cards and boxes stay inside a 360 px window.
- **Turning pages:** the recommendations keep their rows, marked busy, while the next page is read. The storage runway brings the pressed button back into view when the next page is shorter.
- **Fleet Design:** space between label and field, `border-input` on the tick boxes, and real plurals in all 8 languages. The sentence for failed scan requests has them too.
- **EDR:** the tab and its heading are both "Other EDR detections". The tab no longer takes the name of a single provider.
- **Translations:** "match" no longer reads as a game or a matchstick in German, Spanish, French and Turkish. `wrongWords.test.ts` guards this.

`/security/scans` now fits at 360 px, so its line leaves `e2e-tests/narrow-windows/knownTooWide.ts`.

**Tests:** 401 web test files (the changed folders and all tests that read source), `astro check` and `pnpm pre-pr` pass. Layout was measured in a browser at 360, 768, 1024 and 1280 px in English and German. No API change and no migration.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXE6ByRRXowbA7mjwnu
