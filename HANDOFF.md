# Webhooks and security products in view

Branch: `fix/webhooks-and-security-products-in-view`, from `origin/fix/shared-parts-joined-60`. No pull request is open.

| Point | State |
|---|---|
| 1. Webhooks: last delivery and actions out of view | **Fixed now.** The list is an `ObjectList` (`listId="webhooks"`), with cards on a phone. At 1280 px every column and the actions are in the box (English). After a delete the next row has the focus. |
| 2. Huntress and SentinelOne: status of a mapping cut at 1280 px | **Fixed now.** Both tables take the width they get; on a phone each row is a card. `MappingOrgField` is unchanged. |
| 3. Dark mode: white pill "Not connected" | **The pill was fixed already** (`CHIP_TONE.neutral` in both files, and both files were in `FILES`). **Fixed now:** three signs in a fixed palette colour that were left. |
| 4. SentinelOne says a result twice | **Fixed now** for a save and a sync: once, beside the button. |
| 5. The eye beside a secret is 16 px | **Was fixed already** in both files: the button is `h-7 w-7` (28 px), 44 px for a finger, the sign is still `h-4 w-4`; `secretEye.test.tsx` holds it. Nothing changed. |

## Deviations

1. **The webhook filters are the same search box and two lists as before**, in the toolbar of `ObjectList`, and not a `FilterBar`. So the list has no filter fields, and nothing was added to `pageFilterFieldLabels.test.tsx`. `#webhooks?ownerScope=…` works as before.
2. **A press anywhere on a webhook row no longer opens its details; the name does.** `ObjectList` has no press on a row. The name was a button before too.
3. **Edit and Delete of a webhook are in the menu of the row** (rule 3 of `ui-coherence.md`: one button on the row, the rest in its menu). Test stays on the row. The words are the same.
4. **The web address of a webhook takes up to two lines of 96 px below 2xl** (it was one line of 140 px). Without this the last delivery did not fit. All of it is in the tooltip, in the details and on the card.
5. **A long webhook name in "Webhook details" wraps now.** It made the page 74 px too wide at 360 px.
6. **The status sign of a mapping now has a word for a screen reader** ("Mapped", "Unmapped", from the Pax8 keys that exist in all 8 languages).
7. **With no row, a mapping shows its sentence without the table head.**
8. **A SentinelOne result is still a toast for a person who left the panel before the answer.** Otherwise a failure would be said nowhere. A warning of a save has the colour of a warning now.
9. **Three keys of `securityIntegration` are gone in all 8 languages:** `sentineloneSyncTriggered`, `integrationUpdated`, `integrationConnected`. Only the removed toasts used them. No text was added.
10. **Points 1 and 4 have a second commit** each, with what the review found.

## Measured

Made-up answers, the built application, Chromium. Box / content of the table in px; a content wider than the box scrolls.

| Width | Webhooks before | now | SentinelOne before | now | Huntress before | now |
|---|---|---|---|---|---|---|
| 360 | 276 / 1147 | cards | 278 / 720 | cards | 278 / 820 | cards |
| 768 | 364 / 1147 | 364 / 681 | 366 / 720 | 366 / 429 | 366 / 820 | 366 / 513 |
| 1024 | 428 / 1147 | 428 / 681 | 430 / 720 | 430 / 430 | 430 / 820 | 430 / 513 |
| 1280 | 684 / 1147 | **684 / 684** | 686 / 720 | **686 / 686** | 686 / 820 | **686 / 686** |

- Names: webhook 104 letters, site or vendor organization 60, a second one 49, Breeze organization 69.
- At 768 and 1024 px the webhooks and Huntress still scroll in their box; the actions of a webhook stay in view.
- In German the webhooks need 765 px at 1280, so the end of "Zuletzt ausgelöst" is under the actions until one scrolls.
- Colours of the signs, worst of page and card: amber-500 2.05 light / 8.38 dark, now warning ink 6.27 / 9.90; emerald-600 3.50 / 4.90, now success ink 6.27 / 7.29.

## Checks

- **Web tests: 353 of 3,813 files ran, all passed.** That is every file in `webhooks/` and `integrations/`, every web test that reads the source from disk, `pageFilterFieldLabels.test.tsx` and the language tests. 335 files with 7,502 tests passed (4 skipped, 1 todo), then 18 files with 292 tests.
- **`npx astro check`:** 0 errors, 0 warnings. It ran before the two commits from the review; the type check of the web app in `pnpm pre-pr` ran after them and passed.
- **`pnpm pre-pr`:** 81 passed, 1 failed. The failure was the Go lint, because this machine had no `pcap.h`; the base holds Go changes that are not on `main`, this branch has none. With the header installed the same lint gave 0 issues; the whole of `pre-pr` was not run again.
- **Narrow windows:** only the pages under `/integrations`, with the webhooks tab added for the run: 5 of 5 in English (one of them checks the list of known pages), 8 of 8 in German. The other pages were not run.
- **API tests, contract tests and integration tests:** none needed, no route or service changed.
- **One reviewer read the difference, one round:** two medium and four low findings. Four are fixed (lost result of a first save, lost answer after leaving, colour of a warning, fields of the made-up answers), one is deviation 2, one is the line for `DESIGN.md`.

## Seen red

- **Point 1:** 7 of 8 new tests in `WebhookList.shared.test.tsx` on the old table (no shared rows, cards or menu), and the focus test in `WebhooksPage.closeFirst.test.tsx` (no `data-focus-row` around the focus after a delete).
- **Point 2:** all 8 tests in `mappingCards.test.tsx` (no card).
- **Point 3:** the two signs in amber-500, 2.05:1 where 3:1 is needed. The emerald signs passed the limit before too; that change is measured above.
- **Point 4:** 12 tests in `SecurityIntegration.test.tsx`. Some of the 12 fell only because the one before them was not cleaned up; each that counts toasts failed with "called 1 times" or "called 2 times". After the review 7 more: the lost result of a first save, the answers after leaving, the colour of a warning.

## To look at in a browser

1. `/integrations#webhooks` at 1280 px, three webhooks, one with a name of 50 letters and one for all organizations: all columns, Test and the menu are in view.
2. The same at 360 px: cards, the order above them, edit and delete in the menu.
3. With the keyboard, delete the first of three webhooks: the focus is on the next row.
4. Press Test twice quickly on an active webhook: one delivery. On a disabled one the button says why it is off.
5. `/integrations#webhooks?ownerScope=partner`: the filter is set; sort and search leave the address alone.
6. `/integrations#huntress` and `#sentinelone` at 1280 and 360 px, one mapped and one unmapped row, in both themes: name, organization and status are in view. Change a mapped organization: the question comes as before.
7. SentinelOne, connected: Update, then Sync now: each result once, beside the buttons. Then Sync now and open another integration at once: one toast.
8. A person with `webhooks:read` only: no Test, no menu, the status as text.

## Decisions for the owner

1. **Should a press anywhere on a webhook row open its details again?** Recommendation: no. The name does it as in the other lists, and a row press would need a new part in `ObjectList`.
2. **Should a failed mapping be said once too?** Huntress and SentinelOne both show a box and a toast. Recommendation: yes, for both together in a later change; it is left here because both do the same today.
3. **Should the webhook filters become the shared filter bar?** Recommendation: later, as its own change, because it changes what stands in the address.

## Lines for files of others

**`e2e-tests/narrow-windows/pages.ts`**, in `IN_ENGLISH` after the line with `'/integrations'`. The answers are on the branch. Tried here and taken back: fits in English and in German at every width.

```ts
  ...pages(['Relay of the harbour office', 'HTTP 500'], '/integrations#webhooks'),
```

**`apps/docs/src/content/docs/features/webhooks.mdx`**, about line 838, in place of "In the dashboard, click the trash icon in the webhook's row and confirm. Through the API:"

```md
In the dashboard, open the menu in the webhook's row, choose **Delete webhook** and confirm. Through the API:
```

**`apps/web/DESIGN.md`**, "Toasts", in place of "`runAction` fires one for every mutation."

```md
`runAction` fires one for every mutation, except where the result stands in a status region beside its button (Huntress and SentinelOne: save and sync).
```

**Seen, not changed, in `HuntressIntegration.tsx`:** when the first save goes through and the read after it fails, the result of the save is not shown, and a warning of a save is green. SentinelOne had both and is fixed. The button that clears the Huntress search is 16 px.

## Release note

- The webhooks list shows the last delivery and its actions without scrolling on a laptop, and cards on a phone. Edit and Delete are in the menu of each row.
- The organization mappings of Huntress and SentinelOne show their status without scrolling, and cards on a phone.
- SentinelOne reports the result of a save or a sync once.

## Pull request text

**fix(web): keep webhooks and security product mappings in view**

On a laptop, the last delivery and the actions of a webhook stood outside the list until one scrolled, and so did the status of a mapped organization for Huntress and SentinelOne. On a phone most of each table was out of view.

- The webhooks are drawn by the shared list: every column fits at 1280 px in English, a phone gets cards, and the actions stay in view. Test is on the row, Edit and Delete are in its menu. The name opens the details; a press elsewhere on the row no longer does. After a delete the focus goes to the next row.
- The two mapping tables take the width they get and become cards on a phone. The choice of an organization, with its question, is unchanged.
- The status signs of a mapping can be seen in the light theme (amber was 2.05:1) and have a word for a screen reader.
- SentinelOne says the result of a save or a sync beside the button only. A person who left the panel before the answer gets a toast.

No API change, no migration, no new setting.

Tests: 353 web test files and `pnpm pre-pr` (the Go lint was repeated once a missing system header was installed); measured in a browser at 360, 768, 1024 and 1280 px.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCCd8W5hZ2XG8keZD6
