# Handoff: Privileged Access page

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/pam` | F6: active elevation cannot be revoked on the Overview | fixed | Revoke on each active row, with the same question, request and permission (`pam:approve`) as on Requests. The row then stays under Recent decisions with what the server answered, also "Not confirmed by the device yet", until the server says more of it. |
| 2 | `/pam` | F7: device of a recent request is plain text | fixed | Links to the device, like the table above it. |
| 3 | `/pam` | F9: deleting a signer group does not name the rules | fixed | The question lists the rules by name, links to Rules, and offers the deletion only when no visible rule uses the group. A rule that begins to use it meanwhile is named as well. |
| 4 | `/pam` | F10: requests cannot be searched or filtered | fixed, one part needs the API | Device: filtered by the server. Search (user, device, program, reason, organization) and the organization filter look at the loaded page, and the tab says so. No separate user filter: the search covers it. |
| 5 | `/pam` | F11: what a rule looks at is shown as codes | fixed | Sentences in 8 languages, negated ones too. A condition the page does not know is shown as stored. |
| 6 | `/pam` | F12: "Offline" though it refreshes every ten seconds | fixed | Live, "Refreshes every 10 seconds", or Offline. The last two say when the tab was read last. |
| 7 | `/pam` | F13: site or signer group shown as an id | fixed on the Rules tab; rule form left | "Name could not be read" beside the id, with Retry after a failed read. The rule form is left: other work. |

None of the seven was fixed already on `main`.

## State

- Work branch: `fix/privileged-access-page`. No PR was opened, as the brief asks.
- `origin/main` was merged again before the last push.

## Round 2

The independent reviewer's verdict: **"merge after fixes"**.

| # | Point | Result |
|---|---|---|
| 0 | `PamRuleModal.tsx` out of this branch | Fixed: the file is the one on `main`, its test and its locale key are gone, and the pull request text does not name the form. |
| 1 | `paletteEntries.test.ts` did not load | Fixed: it imports the list `PAM_TABS` that the page itself reads, as it does for other pages. All of `src/lib` was run. |
| 2 | The row after Revoke | Fixed: the row stays. The route cannot read by the time of the decision, so the page also asks for that one request by its device and its own time, and shows what the server says of it. "Keeps trying" only when the server gave that state. `pam.mdx` and the Revoke question no longer promise immediate removal. |
| 3 | Partial failure | Fixed: the Overview names each status that could not be read and since when its rows are known; the header says "Partly out of date". Each opening of a tab has its own reads, so a late one of an earlier opening is ignored. |
| 4 | Filters | Fixed: a notice names both organizations and takes the filter off. Every tab is tied to the organization in view, its open questions too. A chosen filter is a step in the history; one search is one step. |
| 5 | Sentence for a time window | Fixed: over midnight it names the two parts of each chosen day; a window the engine never accepts says "Never". Negated conditions say that the value must be known. A negated user stays "User is not X", because `pamRuleEngine.ts` always has the user (`satisfied('user', true, …)`). |
| 6 | Signer groups | Fixed: the rules are read when the question opens and at each refresh while it is open. |
| 7 | Tests for 2 to 6 | Fixed: Back and Forward through the browser history, a switch of the organization during a read, partial failures, windows over midnight. |

No point was refused.

## Look at in a browser

| Tab | State that shows the change |
|---|---|
| Overview | An active elevation: Revoke, then the row under Recent decisions before the device confirms. |
| Overview | The read of one status fails (for example `status=approved`): the notice above Recent decisions and "Partly out of date" in the header. |
| Overview, any tab | Event stream blocked: "Refreshes every 10 seconds". API stopped: "Offline" with the time of the last read. |
| Requests | All organizations selected and more than 50 requests: search, organization, device, then the note about this page. Reload keeps the filters, Back brings the former one. |
| Requests | One organization selected and `#requests&org=<id of another one>`: the notice and its button. |
| Rules | A rule with negated conditions, a window over midnight with days, and a long hash; a rule whose site was deleted. The enable switch now stands in the last column with the buttons. |
| Signer Groups | Delete a group that a rule uses, and one that none uses. |

Widths 390, 1024 and 1280 px; on narrow tables the last column stays in view while the rest scrolls.

## Needs the API

- F6: `GET /pam/elevation-requests` orders by the time of the request. Ordered by the time of the decision, Recent decisions would also be complete after the page was opened anew: today an older request that was revoked elsewhere can be missing behind ten newer ones.
- F10: `GET /pam/elevation-requests` has no filter for text, user or organization. With one, search and organization could cover all pages.

## Pull request text

Title: `fix(web): Privileged Access page: revoke from the Overview, find requests, read rules in words`

```markdown
## Summary

- **Overview:** revoke an active elevation there; its row stays and says what the server answered, also while the device has not confirmed. Recent decisions link their device, and a part that could not be read is named with the time of its data.
- **Requests:** search, and filters by device and organization. Search and organization look at the loaded page and say so. The filters are kept in the address, and Back brings the former one. A link that names another organization than the header says that this filter does not apply.
- **Rules:** conditions are sentences in all 8 languages, as the rule engine reads them, time windows over midnight included; one the page does not know is shown as stored. A site or signer group whose name could not be read says so beside its id.
- **Signer groups:** the deletion question names the rules that use the group, and keeps up with changes while it is open.
- **Header:** "Offline" only when the open tab has no fresh data, with the time of the last read; "Partly out of date" when a part failed.

Also: row actions stay in view on narrow screens, the enable switch of a rule stands with them and follows `pam:manage_policy`, and a few wrong German, Spanish and Turkish strings on this page are corrected.

## Linked Issues

Refs #14971, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Privileged Access page

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass (the suites below)
- [x] Added new tests
- [x] Manual testing (below)

| Command (in `apps/web` unless named) | Result |
|---|---|
| `npx vitest run src/lib src/locales src/components/devices/pageFilterFieldLabels.test.tsx` | 344 files, 5905 tests passed, 1 todo |
| `npx vitest run src/components/shared/ src/components/pam` and the 10 files `src/components/layout/CommandPalette.*.test.tsx` | 134 files, 2008 tests passed |
| `pnpm pre-pr` (repository root, complete, after the last code change) | 62 passed, 0 failed, 0 skipped (with the lint and type checks of web and docs) |

Manual: the page in Chromium with made-up API answers at 390, 1024 and 1280 px. Nothing pushed the page sideways and row actions stayed visible.

**UI coherence, section 6:** page type: the existing tabbed page, no new page. Shared parts: `PageHeader`, `ConfirmDialog`, `SearchBox`, `DeviceOptionPicker`, `DeviceCell`, `EntityLink`, `HashLink`, `ReadRegion`, `NoMatchState`, `ReadFailed`, `useHashState`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New nouns: none.

**Not verified**

- Against a running API, a real device or a real event stream.
- Playwright specs were not run. `pam.spec.ts` uses no control that changed, so it was not edited.
- The whole web and API unit suites and the integration suites are left to CI.
- The translations were not read by native speakers.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDeYsa693rJr6WaLMe
```

## Release note

Privileged Access: revoke an active elevation from the Overview, search requests and filter them by device or organization, read rule conditions in plain words, and see which rules use a signer group before you delete it. The page says "Offline" only when its data is not fresh.

## Checks

| Command (in `apps/web` unless named) | Result |
|---|---|
| `npx vitest run src/lib src/locales src/components/devices/pageFilterFieldLabels.test.tsx` | 344 files, 5905 tests passed, 1 todo |
| `npx vitest run src/components/shared/ src/components/pam` and the 10 files `src/components/layout/CommandPalette.*.test.tsx` | 134 files, 2008 tests passed |
| `pnpm pre-pr` (repository root, complete, after the last code change) | 62 passed, 0 failed, 0 skipped (with the lint and type checks of web and docs) |

Docs: `apps/docs/src/content/docs/features/pam.mdx` was wrong or silent on the header indicator, the Overview, the Requests filters, Revoke, windows over midnight and signer group deletion, and is changed.

## Seen red

- Before the change, 59 of the new tests failed on the unchanged page and all 259 tests that existed passed.
- The tests for the review findings were run before their fixes: 10 failed. One of them (leaving a deletion question while it is sent) was then rewritten, because the question now stays open instead; the rewritten test was not seen red.
- Tests that already passed on the old code, kept as guards: no Revoke without the permission, the deletion question keeps its group, no organization filter with one organization. The cases for the other negated conditions were added after that code was written.

Round 2:

- 28 tests failed on the code of round 1 before the change, among them each behaviour of points 2 to 6; `paletteEntries.test.ts` failed to load. A 29th, a late answer to a revocation after a switch of the organization, was added and seen red later, and so was a 30th: a Revoke question that stayed open after a switch and said "immediately".
- Not seen red: reading the rules again for each question (it passed already), a plain window with hours of one digit (passed already), and the failed look at one revoked request (added with its code).

## Review summary

Round 1: review run: in-session reviewer subagent. 14 findings, checked against the code:

- Fixed: a reading of two translated sentences that was reversed or ambiguous; names that came after the page was opened; the enable switch follows the permission and has a name; old data after a refusal; a late answer closing another question; keyboard use of the device choice; "No rule that you can see uses it"; the revoked row against an older approval; Offline no longer waits for the next refresh; wrong strings in the filter bar; more negated conditions tested.
- Left: one, see the private notes.
- No change needed: one test that already passed on the old code is kept as a guard.

Round 2: the independent review, answered in the table above. No further reviewer was run on the round 2 changes.

## Private notes

- One private note for the orchestrator: `apps/web/src/components/pam/PamRuleModal.tsx`.
- One private note for the orchestrator: `apps/api/src/routes/pam.ts`.

## Seen, not changed

- `PamSignerGroupsTab.tsx`: a group whose entries carry a pinned certificate (set through the API) is not shown properly.

## Refused calls

None.

## Not verified

- Against a running API, a real device or a real event stream.
- Playwright specs: not run, not edited.
- Whole web and API unit suites, integration and contract suites: left to CI (nothing in `apps/api` or `packages/` changed).
- Translations by native speakers.

## Decisions for the owner

- Search and organization filter work on the loaded page with a note, rather than waiting for the API.
- The filters live in the address, so they can be shared; leaving the tab or switching the organization clears them. Turning a page is not a step in the history.
- When the rules cannot be read, the deletion of a signer group is still offered and the server decides.
- The Revoke question on Requests and on the Overview now says that the access ends once the device confirms.
- The enable switch of a rule moved into the last column, so that it stays visible on narrow screens.
