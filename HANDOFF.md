# AI for Office, models and settings after the reviews

Branch `fix/ai-and-settings-after-the-reviews`, made from `origin/fix/shared-parts-joined-56` (`b897b9acf5`). No pull request is open.

| Point | Result | Where |
|---|---|---|
| 1. AI for Office "off on the server" | fixed now | `1b2b9e9671`, `AiForOfficePage.tsx`: off only for the two codes, or for a 404 without a code whose `error` is exactly "Breeze AI for Office is not enabled" |
| 2. Wisp asks again at every look | fixed now | `692cfc5290`, `wispSession.ts`: a 403 is remembered for the partner as long as "on" is |
| 3. German choices of the policy | fixed now | `8a9599a492` (words), `b83be70b28` (5 px too wide at 768 px) |
| 4. Chip of an archived organization | fixed now | `931c3093c6`, `boardColumns.tsx`: chip, status column and export use the word of the record, also while it is being archived |
| 5. AI models: focus and long names | fixed now | `bcfa8fdb6f`, `56fa14daef`, `ModelsCard.tsx` |
| 6. Focus after the windows of Gmail and provisioning | fixed now; part was right already | `edac346a19`. Provisioning: after the question about revoking a token the focus was right already; it was lost when the secret was put away |
| 7. Detection rules | fixed now | `6de32b7d34`, `56fa14daef`, `RuleSetRules.tsx`, `RuleSetDetailsForm.tsx` |

## Deviations

- Nine commits, not seven. Point 3 has a second one, and `56fa14daef` holds the repairs from the review for points 5 and 7 together.
- Point 2: only a 403 and a readable answer are remembered. A 5xx, a network error or an unreadable body is asked again, because it can pass. As before, only the partner asked last is remembered.
- Point 4: the change is in the shared part that draws the chip, `OrganizationsBoardPage.tsx` is not touched. The two words that only the chip used are gone from all 8 `organizations.json`. In es-419, fr-CA, fr-FR and pt-BR the chip now has the form that the record has (Spanish "Archivado", before "Archivada").
- Point 5: the long name already broke. What pushed the page sideways was the chip with the reason of a failed check; that one is fixed. A switch that is blocked for another reason is now `aria-disabled` too and names its reason to a screen reader.
- Point 5: the switch takes the focus itself when it is pressed, because Safari does not focus a pressed checkbox.
- Point 6: after a Gmail mailbox is disconnected the focus is on the heading of the card. Before, it went to a button of the next row, as in the other lists of the settings. An existing test holds that; see Checks.
- Point 7: the box of a long rule can be reached and scrolled with the keyboard and carries the name of the rule. The name field takes the focus only when nothing else has it, so a form that opens late does not take it from another field.

## Checks

| Check | Result |
|---|---|
| Web tests: every folder that changed and every test that reads the source from disk | 791 of 3775 files ran: 788 passed, **3 failed**. 15582 tests passed, 3 failed, 1 is a todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 77 checks passed, **3 failed** |

The three web tests that fail:

1. `settingsCloseFirst.test.tsx`, "a mailbox that is disconnected": **caused by point 6**. It expects the focus on the next row, the brief asks for the heading. The file is not in "Yours", so it is not changed. The line it needs is below; with it all 104 tests of the file passed. **The branch stays red until that line is in.**
2. `humanizedKeyRegression.test.ts`: a list has one line too many. It was so in the starting state; this branch changes neither the list nor the word.
3. `controls-have-names.test.ts`: the same, two lines too many.

The three failures of `pnpm pre-pr`:

1. `docs-automation-retirement.test.mjs` and 2. `queue-selection.test.mjs`: both fail the same way in the starting state (run there too).
3. `golangci-lint`: the header `pcap.h` is missing where it ran. No Go file changed.

No API route or service changed, so no API, contract or integration test was run by hand.

One reviewer subagent read the finished difference: three small findings (late form takes the focus, keyboard cannot scroll the rule, Safari focus of the switch). All three are fixed.

## Seen red

- First run of the new tests before the changes, 8 files: 20 failed, 218 passed. By point: 1, three other 404s hid the tabs; 2, asked twice; 3, choices too long; 4, the chip said "Archiving…"; 5, the switch was `disabled`; 6, focus on nothing or on the next row; 7, no box of its own and no focus in the name field. One of the 20 was a mistake in a test's made-up answer (provisioning, revoked token) and not a fault of the product.
- The test for the chip with the result of a check: 1 failed, 33 passed with the change taken out.
- New tests for the findings of the review: 5 failed, 75 passed before the repairs.

## Measured in a browser

Chromium, made-up API answers, built web app, English and German, at 360, 768, 1024 and 1280 px.

| | Before | After |
|---|---|---|
| AI models, page too wide by | 656 / 320 / 520 / 264 px | 0 at all four |
| Table of rules with one long line open | 5898 px wide | as wide as when closed; the line scrolls in its box |
| German choices of the policy | cut by up to 247 px at 1024 px | none cut at any width |
| German policy page at 768 px | 5 px too wide | 0 |

Focus, English, after the changes at 360 and 1280 px, before them at 1280 px:

| | Before | After |
|---|---|---|
| A model turned off and confirmed | on nothing | on the switch |
| Form for the name of a rule set opened | on nothing | in the name field |
| Gmail disconnect, window closed | on "Disconnect" | on "Disconnect" |
| Gmail disconnect, confirmed | on a button of the next row | on the heading |

At 360 px the table of rules is wider than its box (470 px in English, 574 in German, box 326), with or without a long line. It scrolls in its own box, as before.

## To look at in a browser

1. Provisioning (sign-in card of an organization). Data: an organization with provisioning set up and no token. Create a token, put the secret away: the focus is on "Create token", or on the heading when that button has gone. Only tests have shown this.
2. Safari, AI models. Data: a model that is on and in use. Turn it off with the mouse and confirm: the focus is on its switch.
3. Safari, Gmail mailboxes. Data: two connected mailboxes. Press "Disconnect" with the mouse and cancel: the focus is on that button. Confirm: it is on the heading.
4. Screen reader, AI models. Data: a model whose switch is blocked, for example by a failed check. The switch is read as not available, with the reason.
5. AI for Office against an API that does not have the route of the setting yet. Data: a web app newer than the API. The tabs are there.
6. List of organizations. Data: one archived organization and one that is being archived. Both chips say "Archived", as their records do.
7. Welcome page, as a person who may not read the Wisp setting. Data: such a person; watch the requests for two minutes. The setting is asked for once.

## Decisions for the owner

1. The English choices of the AI for Office policy are cut too: at 1024 px by 68, 27, 14 and 13 px, and more at 768 and 360 px. The brief asked only for German. Recommendation: shorten them as well.
2. After a Gmail mailbox is disconnected the focus goes to the heading, in the other lists of the settings to the next row. Recommendation: keep the heading, as the brief says, and change the one line of the test.
3. The list no longer tells "being archived" from "archived" in the chip. Recommendation: keep it so, as decided.

## Lines for files of others

**Needed for this branch to be green:** `apps/web/src/components/settings/settingsCloseFirst.test.tsx`, line 270, in the case "a mailbox that is disconnected":

```tsx
    focus: () => screen.getByRole('heading', { name: 'Google Workspace support mailbox' }),
```

Two lists with lines too many, from the starting state. With these lines taken out both tests passed (137 tests):

- `apps/web/src/locales/humanizedKeyBaseline.json`, line 1837: `"patches.updateRingForm.placeholders.noDeadline",`
- `apps/web/src/lib/__tests__/baselines/controls-have-names.txt`: `components/configurationPolicies/featureTabs/SecurityTab.tsx ToggleRow control 1` and `components/configurationPolicies/featureTabs/WarrantyTab.tsx WarrantyTab control 2`

Also red in the starting state, for whoever owns them: `.github/scripts/docs-automation-retirement.test.mjs` (`e2e-nightly.yml` names a key that it must not name) and `.github/scripts/queue-selection.test.mjs` (`document-renderer.spec.ts` is expected as not run).

`apps/web/src/components/clientAi/OrgsTab.tsx`, line 245: its list still takes every 404 as "off". The page asks first, so this is hardly reached, but the rule should be the same. Export `SERVER_OFF` and `OFF_WITHOUT_CODE` from `AiForOfficePage.tsx` (or move them beside `PARTNER_OFF` in `OrgsTab.tsx`, which avoids a circle of imports), carry the text along in line 128 and ask for it:

```ts
throw { ...loadErrorFromStatus(404, body), code: (body as { code?: unknown } | null)?.code, said: (body as { error?: unknown } | null)?.error };
```

```ts
const off = list.source.error as { kind?: string; code?: unknown; said?: unknown } | null;
if (off?.kind === "notFound" && (off.code === PARTNER_OFF || off.code === SERVER_OFF || (off.code === undefined && off.said === OFF_WITHOUT_CODE))) {
  return <NotEnabledNotice partnerOff={off.code === PARTNER_OFF} />;
}
```

Every other 404 then falls through to the list's own failure message. Not tried.

Documentation: nothing in `apps/docs` quotes a word that changed.

## Release note

- AI for Office no longer says it is off on the server while an upgrade is under way.
- The list of organizations says "Archived" for an organization that is being archived, as its record does.
- After a window is confirmed or closed in AI models, Gmail mailboxes and provisioning, the keyboard stays where you were.
- Long check results in AI models and long lines in detection rules no longer push the page sideways. The German choices of the AI for Office policy fit on one line.

## Pull request text

fix(web): AI for Office, AI models and settings after the reviews

Refs #14905

- **AI for Office** says it is off only when the API says so: one of its two codes, or the exact sentence of an older API. Any other 404 leaves the tabs in place, for example during an upgrade.
- **Wisp**: a person who may not read the setting is asked for once per partner instead of about every 30 seconds.
- **AI for Office policy**: shorter German choices, each on one line; the page is no longer 5 px too wide at 768 px.
- **Organizations**: the chip in the list uses the word of the record, also while an organization is being archived.
- **AI models**: the switch stays focusable while busy or blocked and ignores a press, so the focus returns to it after the window. The result of a failed check wraps inside its chip.
- **Gmail mailboxes and provisioning**: after a window the focus is on the control that opened it, or on the heading of the card when that control has gone.
- **Detection rules**: a long line scrolls in its own box, also with the keyboard. The form for the name opens with the focus in the name field.

No API change, no migration, no change to who may do what.

Tested: new tests seen red first; layout measured in Chromium at 360, 768, 1024 and 1280 px in English and German; the web tests of the changed folders and those that read the source (791 files), `astro check`, `pnpm pre-pr`.
