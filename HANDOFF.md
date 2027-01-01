| # | page | finding | result | note |
|---|---|---|---|---|
| 1a | Integrations → Accounting, mapping workbench | hand-written strip | fixed | shared strip; address keys `<provider>-customers` / `-items` unchanged |
| 1b | Organization record → Tickets | hand-written strip | fixed | `tickets.status` in the address unchanged; e2e test ids unchanged |
| 1c | Privileged Access (`/pam`) | hand-written strip | fixed | e2e test ids unchanged |
| 1d | Detection rules, one rule set | hand-written strip | fixed | `#<id>/import` and `/test` unchanged; still asks about unsaved text |
| 1e | Wisp, "Link an item to Wisp" | hand-written strip | fixed | wide: kinds that do not fit go under "More"; phone: scrolls |
| 1f | Network isolation badge (device, incident) | hand-written strip | fixed | always scrolls, see Deviations |
| 2 | Script proposal card (approvals, AI chat) | no link to the proposal's page | fixed | "Open the proposal", to `/ai-script-proposals/<id>` |

No finding was fixed already, left out, or needs the API.

**Pull request:** none opened, as asked. Branch `fix/last-hand-written-strips`, tip `37a76d838b`.

## Asked for, and where it stands

- Six strips use the shared part, keyboard included: done. Six lines are gone from `no-handwritten-tablist.txt`, none added.
- The link on the card, only for a person who may open the page: done. The card and the page read the same endpoint, `GET /ai/script-proposals/:id`. It has no permission of its own in the route; the service decides (someone who decides on approvals, or the requester, in reach of the devices). The link is drawn only after that read succeeded.
- 390, 1024 and 1280 px: measured, see Checks.
- `main` merged before the last push: done.

## Deviations

1. `components/shared/OverflowTabs.tsx` changed, although the brief does not name it. Escape in its open "More" menu also closed a dialog around it, so the Wisp picker would have closed with the menu. The menu now keeps that Escape. With the menu closed nothing changes.
2. All six became the shared strip, none a segmented control. `ui-coherence.md` and `DESIGN.md` on `main` have no rule for a segmented control and there is no shared part for one. Each strip swaps the content below it.
3. The isolation strip scrolls and never folds: its box is only as wide as its tabs, so folding by width could fold it for no reason.
4. Mapping workbench, beyond keyboard and look: choosing the tab that is already open no longer throws away the loaded mappings (Home and End would have done it). Back and Forward now clear the rows of the former tab, and an answer for a tab that was left is dropped.

## Look at in a browser

1. `/pam` at 390 px: the strip scrolls. Arrow keys, Home and End move the tab, and the address follows.
2. An organization record → Tickets at 390 px: strip and **New ticket** on one line. End opens Closed.
3. Integrations → Accounting → a connected provider → Items → Load mappings → browser Back: Customers is open and shows no item rows.
4. Detection rules → a rule set → Import IOCs, type something, press the left arrow: the question about unsaved text appears.
5. A Wisp thread → link an item, at 1280 px: open **More**, press Escape (the menu closes, the dialog stays), press it again (the dialog closes). At 390 px the kinds scroll.
6. An incident with two isolated devices that offer a release token: each strip works for its own device.
7. `/approvals` → open a script proposal: **Open the proposal** above the buttons opens its page.

## Review

Review run: in-session reviewer subagent. One round, three findings:
- Two isolated devices on one incident had the same tab and panel ids: fixed, with a test.
- Mapping rows stayed after Back, and the guard for the open tab took away the click that cleared them: fixed, with tests.
- Home on the open status tab of the organization's tickets goes back to page 1: left. A click on the open tab always did that.

## Checks

- Guard after taking out the six lines, before the change: red, named exactly the six files.
- New tests before the change: 16 red, each for the missing strip name, panel, "More" menu, link or locale key. The three tests from the review: red before their fix.
- Code taken out again for a moment: the Escape tests and the "Home keeps the mappings" test went red.
- Vitest: all of `components/{integrations,organizations,pam,security,wisp,ai,shared}`, `components/devices/networkIsolation`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk (200 of 200 files): 641 of 641 files, 12262 passed, 1 todo. After that run only one test line changed (a type); its file ran again, 55 passed.
- Lint (`eslint src`): clean.
- `astro check`: one error the first time, in a new test, fixed; result after the fix is in the `pre-pr` line.
- `pnpm pre-pr`, complete, after the last code change: 61 passed, 0 failed, 0 skipped (with `astro check` of the web app)
- Browser (Chromium, a temporary page with stubbed answers, not committed): all six strips at 390, 1024 and 1280 px. No page moved sideways, End reached the last visible tab in view, each tab pointed at its panel. This was before the fixes from the review, which change no layout.
- Docs search: the tab names are unchanged, no text to change.

## Not verified

- No running API and no real data: the seven steps above were not done in the app.
- Playwright specs were not run. None needed a change: the test ids they use are the same.
- Other languages were not looked at in a browser.
- The rest of the web suite and all API suites: left to CI. Nothing in the API changed.

Refused calls: none.

## What the next waves must know

- A test that clicks a tab of a converted page needs `giveTabsRoom()` from `src/testUtils/tabWidths`; without a width every tab but the first is under "More".
- A strip that can be on a page more than once needs its own `testIdPrefix` (it makes the DOM ids) and `testId` for a fixed test id.
- `no-handwritten-tablist.txt` now holds only files that this brief said to leave alone.

## Release note

The tabs on Privileged Access, an organization's tickets, accounting mapping, detection rule sets, the Wisp item picker and network isolation now work with the arrow keys, Home and End, and fit on a phone. The card of an AI script proposal links to the page with its full record.

## Decisions for the owner

- Should a click (or Home) on the open status tab of an organization's tickets keep the page? Today it goes to page 1; unchanged here.
- Is a shared segmented control wanted? The brief mentions one, the rules and the shared folder have none.

## Pull request text

fix(web): the last hand-written tab strips use the shared strip

```markdown
## Summary

- Six tab strips that were written by hand use the shared `OverflowTabs`: accounting mapping, an organization's tickets, Privileged Access, detection rule sets, the Wisp item picker and the network isolation codes. Arrow keys, Home and End work, each panel carries the name of its tab, and a strip that does not fit scrolls or folds. Addresses and the test ids used by e2e page objects are unchanged.
- The card of a script proposal links to the proposal's page. The link is drawn only after the card's own read succeeded, which is the same read the page makes.
- `OverflowTabs`: Escape in the open "More" menu closes only the menu, so a dialog around the strip stays open.
- Accounting mapping: choosing the open tab keeps the loaded mappings, Back and Forward clear the rows of the former tab, and a late answer for a tab that was left is dropped.

## Linked Issues

Refs #14971, #14905

This covers the strips named above and the link on the card. The other files in `no-handwritten-tablist.txt` stay.

## Merge Danger

**Door:** two-way

**Blast radius:** the tabs of six web pages, and the "More" menu of every shared tab strip

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: `vitest run` on the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 641 files, 12262 passed, 1 todo. `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped.
- [x] Added new tests, seen red first. The guard was red with the six lines removed from its baseline.
- [x] Manual: the strips at 390, 1024 and 1280 px in Chromium with stubbed answers. Nothing pushes the page sideways.

**Not verified**

- Against a running API with real data
- Playwright specs (not run; their test ids are unchanged)
- The rest of the web suite and the API suites are left to CI

## Checklist

- [x] UI coherence: no new page. Shared part used: `OverflowTabs`. Hand-written tab strips: 6 fewer. Hand-written tables, overlays, search boxes and formatters added: 0.
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Round 2

Branch `fix/last-hand-written-strips`, tip `dfb0683a5d`. No pull request opened, `main` not merged. What this section says replaces the text above where they differ.

| Point | What changed | Seen red before the change |
|---|---|---|
| 1. Link on the card | Opens in a new browser tab, `rel="noopener"`, with "(opens in a new tab)" for screen readers. New key `ai:scriptProposal.opensInNewTab` in 8 locales, same words as the existing one in `devices`. | `ScriptProposalApprovalCard.test.tsx`: 1. `scriptProposalKeys.test.ts`: 8, one per locale |
| 2. Mapping, there and back | Every change of tab and every load takes a number. Only the load with the newest one writes rows, shows an error or ends the loading mark. After a change of tab the other tab can load at once. | `AccountingMappingWorkbench.test.tsx`: 1 (Customers, Items, Customers, with two late answers) |
| 3. Card used for another proposal | The card has a `key` per proposal. Rows, link, typed note and ticked acknowledgements never pass to the next proposal. Until the first answer it shows "Loading", not the error line. | New file `ScriptProposalApprovalCard.nextProposal.test.tsx`, with the real hook: 1 |
| 4. Focus and a refused change | `OverflowTabs` keeps the focus on the open tab until the host shows another one, then the focus follows, if it is still in the strip. Same for a click on a tab. | `DetectionRulesPage.test.tsx`, the real page: 2 (arrow, click), each cancelled and then confirmed. `OverflowTabs.test.tsx`: 2 |
| 5. Mapping actions and rights | Confirm, Create new, Unlink and Sync now: `accounting:manage` plus `organizations:write` for a customer or `catalog:write` for an item. Save income account: `accounting:manage`. System scope needs no role for any of them. All as in `routes/accounting/index.ts`. | `AccountingMappingWorkbench.accountingPermissions.test.tsx`: 4 of 7 new cases; the other 3 held already |

**Hosts that can refuse a change (point 4), read one by one:** detection rules, billing settings, ticketing settings, CIS hardening, DNS security, sensitive data, backup, cloud backup (C2C) and the flow editor ask or refuse; the AI panel accepts later, after a read. All of them pass the open tab to the strip, so none needed a change. Only the detection rules page has a test with a real question.

**Behaviour to know**

- In a host that accepts later, the focus moves when the tab changes, not at the key press.
- A tab chosen from the "More" menu and then refused: the focus goes back to the "More" button, as before.
- Five existing tests used a host that never changes its tab and expected the focus to move. They now have a host that accepts: three in `OverflowTabs.test.tsx`, one each in `AiChatSidebar.tabs.test.tsx` and `RuleSetEditor.test.tsx`.

**Left as it is, as asked:** an import draft when the right to change rules is taken away meanwhile.

**Checks**

- Vitest: `components/{shared,integrations,ai,security,pam,wisp,approvals}`, the folders of every page that draws the strip, `locales`, `lib/__tests__` and all 203 test files that read the source from disk: 1946 files, 1944 passed, 2 failed (34650 tests passed, 2 failed, 1 todo). The two failures were the last two tests named above. This set was not run again as a whole after they were corrected.
- After the correction (tests only, no source changed): all 33 test files that use arrow keys or End, both corrected files among them: 33 passed, 1041 tests.
- `pnpm pre-pr` on the tip: 61 passed, 0 failed, 0 skipped. The web type check is part of it.

**Not verified:** no running API, no real browser in this round, Playwright specs not run. No second reviewer round.

### Pull request text, round 2

Same title. In the Summary, the second and the last two points become:

```markdown
- The card of a script proposal links to the proposal's page, in a new browser tab. The link is drawn only after the card's own read succeeded, which is the same read the page makes. Each proposal gets its own card.
- `OverflowTabs`: Escape in the open "More" menu closes only the menu, so a dialog around the strip stays open. The focus stays on the open tab until the page shows another one, so a cancelled question about unsaved text leaves it there.
- Accounting mapping: choosing the open tab keeps the loaded mappings, Back and Forward clear the rows of the former tab, and only the newest load writes rows. Each action on a row is offered with the rights its write asks for.
```

Blast radius becomes: the tabs of six web pages, the script proposal card, and keyboard focus and the "More" menu of every shared tab strip.

The first Testing line becomes:

```markdown
- [x] Existing tests pass: `vitest run` on the changed folders, every folder that draws the shared strip, `lib/__tests__`, `locales` and every test that reads the source from disk: 1946 files, 1944 passed. The other two expected the focus to move before the page changed its tab; they were corrected and pass. `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped.
```

Under "Manual", add: done before the focus change, which was tested in jsdom only.
