| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/settings/organizations/[id]#event-logs` | T5, says "off" while the partner forwards | fixed | The tab shows the partner's destination (on, endpoint, index names, kind of sign-in), read-only, with a link to Partner settings. Save is disabled. If the partner's settings were not read, the tab shows an error with Retry, not the organization's own destination. |
| 2 | `/settings/partner#security` | T13, no editor for approval security | fixed | New card `PartnerApprovalSecurityCard.tsx`, its own address `/settings/partner#approval-security`. |
| 3 | `/settings/organizations/[id]#approval-security` | T13, a partner rule edited in an organization | fixed | Read-only: device rule, level per risk, whose rule it is, link to the editor. The old address works. |
| 4 | Action approvals (`/approvals`), notice | T13, no link with all organizations selected | fixed | Partner and platform sessions: the partner card. Sessions of an organization: the read-only tab of that organization. |
| 5 | Cmd+K | T13, "approval security" led to the list of organizations | fixed | Opens the partner card. |
| 6 | `/settings` | T23, the search does not know the words of Cmd+K | fixed | Uses `searchPalette`, the function behind Cmd+K. Tabs without a card ("mfa", "business hours") appear under "Inside these pages" with the name of their page. |
| 7 | `/settings/ai` (the AI group only) | T23, same search box | fixed | Same search, limited to the AI cards as before. |
| 8 | `/settings/partner#ai-features` | T24 (part), the AI data policy card is missing when its read fails | fixed | `LoadErrorState` with Retry; a loading state before. |
| 9 | `/settings/enrollment-keys`, create form | T-short 2, every default is "(org default)" | fixed for Breeze's own; rest needs the API | "(Breeze default)", or "(limited by partner)" when the partner's maximum cut Breeze's default. The API flag does not separate a partner's default from an organization's. |
| 10 | `/settings/api-keys`, create form | T-short 3, errors in English | fixed | All seven errors, and the default title and description, which were English too. |
| 11 | `/settings`, card Partner, and the rail of Partner settings (Regional) | T-short 4, promises business hours | fixed | Both texts changed. "business hours" in the search opens Ticketing, Priorities. |
| 12 | `/settings/partner#event-logs` | T-short 5, several names | fixed | One name: Event Logs. |
| 13 | `/settings/organizations/[id]#event-logs`, tab, menu, messages | T-short 5, several names, "retention" | fixed in the texts; one keyword left | The menu no longer promises retention. The search keyword `retention` is in `lib/paletteIndex.ts`, not ours. |
| 14 | `/settings/partner#ai-features` | T-short 9, one card, two ways of saving | left (as asked) | Opinion below. |

All points were still there on `main` when this was written (`OrgSettingsPage.tsx` mounts Event Logs without `effective`, `PartnerSecurityTab.tsx` has no approval rule, `SettingsCatalog.tsx` compares title and description only, and so on). None was fixed already.

Branch: `fix/settings-in-force`, on top of `fix/shared-parts-joined-16`. No pull request was opened, as asked.

## What was asked and where it stands

- T5, T13, T23, the part of T24, T-short 3 and 4: done.
- T-short 2: done for Breeze's own defaults; naming a partner's default needs the API.
- T-short 5: done apart from one keyword in a file that is not ours.
- T-short 9: opinion only.

## Settings rule 9, for approval security

- **Home:** Partner settings, Security, card "Approval Security".
- **Level:** partner. The organization shows the rule and cannot change it.
- **Resolver:** on the server, `loadPartnerPolicy` with `describeEffectivePolicy`; the web reads the answer of `GET /authenticator/policy`. No second resolver in the web.
- **Places where it is configured:** before 1 (the settings of every organization), after 1 (Partner settings). Places that show it read-only: before 0, after 1.
- Who may change it is what the route asks for, unchanged.

## T-short 9: what I would do

Split the one card into two. The AI data policy stays a form card that the header Save sends. The machine learning switches become a card of their own, with the line "Changes are saved at once". Two cards make the two ways of saving visible and need no API change. Moving the switches under the header Save would be more uniform, but each switch has a request and a message of its own today.

## Deviations

1. The editor is a new file, `PartnerApprovalSecurityCard.tsx` (moved with `git mv`), plus `approvalSecurityLabels.ts` for the texts both views use. Neither name was in the list "Yours"; `PartnerSecurityTab.tsx` is unchanged, because its content sits in the form of the header Save and this rule has a route, a permission and a Save of its own.
2. In `OrgSettingsPage.tsx` a few lines beyond the two mounts changed: the state that keeps the partner's event log settings, whether they were read, and the removal of the two exceptions for the old approval editor.
3. T23 uses `searchPalette`, not only `searchSettingsCatalog`: the second one does not know the tabs, and "mfa" is a tab.
4. Two pages of the docs were corrected: `features/approval-security.mdx` and `features/event-log-forwarding.mdx`.
5. `readOnlySettings.test.tsx` has one more case: a reader can try again when the partner's settings were not read.

## Lines for files that are not ours

- `apps/web/src/lib/paletteIndex.ts`, `PARTNER_SETTINGS_KEYWORDS`: `'event-logs': ['logs', 'log forwarding', 'siem']` (without `retention`, which the tab does not have).
- `packages/shared/src/validators/enrollmentDefaults.ts`, `ResolvedEnrollmentDefaults`: `ttlSource` and `deviceCountSource`, each `'organization' | 'partner' | 'product'`, and `ttlCapped: boolean`. Then the form can also say "(partner default)", and "(limited by partner)" for a configured default that the maximum cut.
- `partnerSettings/units/aiDataPolicyUnit.ts` and `stores/authenticatorPolicy.ts`: throw an error that carries the HTTP status, so that the cards can tell "no access" from "failed".
- `apps/api/src/data/docsIndex.json` is generated from the docs. Run `scripts/build-docs-index.ts` after the merge if your process does not do that.

## Look at in a browser

1. **Event Logs, partner forwards.** Partner settings, Event Logs: turn forwarding on with an https endpoint and an API key, save. Open an organization, Settings, Event Logs. Expect: on, the partner's endpoint, "Saved in Partner settings" in the key field, a note with a link, Save disabled. Follow the link.
2. **Event Logs, partner does not forward.** Turn it off again. The organization's own form is back and can be saved.
3. **Event Logs, read fails.** Block `/effective-settings` in the developer tools and load the tab. Expect an error with Retry. Unblock, press Retry.
4. **Approval Security, partner.** Open `/settings/partner#approval-security` cold, as a partner admin. The Security tab opens and the card is in view. Change a level: the line at the top says "Unsaved changes" and names Security. Go to another tab: a question appears. Save in the card.
5. **Approval Security, organization.** Open `/settings/organizations/[id]#approval-security`. The values of step 4 show, with nothing to edit. Repeat as a user of an organization: no link to Partner settings.
6. **Notice on Action approvals.** Needs a partner that never saved a choice and a person without an approver device. With all organizations selected, the link opens the partner card.
7. **Search.** On `/settings` type: udf, tax rate, installer, mcp (tool sources enabled), mfa, business hours. Compare with Cmd+K.
8. **AI Features, read fails.** Block the AI data policy request and open `/settings/partner#ai-features`. Expect an error with Retry; the switches below still work.
9. **Enrollment key.** Needs an organization with no default of its own and none at the partner: "(Breeze default)". Set a partner maximum below 30 days: "(limited by partner)".
10. **API key form in German.** Submit it empty: all messages in German.
11. Steps 1, 4, 5 and 7 at 390, 1024 and 1280 px.

## Decisions for the owner

1. **Keep the read-only tab "Approval Security" in the organization's menu?** Recommended: yes, for now. It answers "what applies here" and keeps old links working.
2. **Header Save and the approval card.** The status line names an unsaved rule, but only the card's own Save stores it. Recommended: keep it, because the route asks for another permission and a second factor. The alternative is a save unit like the others.
3. **Split the AI Features card** as described under T-short 9. Recommended: yes, as a small package of its own.
4. **A source per enrollment default in the API** (lines above). Recommended: yes; it is small, and only then is the label always true.

## What the next waves must know

- `/settings/partner#approval-security` is the address of the rule. Link there, not to an organization.
- The address is in `CARD_HASHES` of `partnerSettings/tabRegistry.ts`: a card inside a tab can get an address of its own there.
- A new card with its own Save on the partner page should report its edits for the status line, as `onDirtyChange` of this card does.
- The index at `/settings` now follows `searchPalette`. A keyword added for Cmd+K works there too.
- `OrgEventLogSettings` gets `effective`, `partnerUnread` and `onRetryPartner` from the page.

## Release note

Approval Security is now edited in Partner settings, on the Security tab; each organization shows the rule in force. An organization's Event Logs tab shows the partner's log destination while it is in use, and the search on the Settings page finds the same words as Cmd+K.

## Review

Review run: in-session reviewer subagent. It read the diff, found no critical defect and reported eight points.

- Fixed, each with a test seen red first: the status line said "All changes saved" with an unsaved approval rule; Event Logs showed the own destination when the partner's settings were not read; the index dropped a tab whose card the person does not get; the scroll to the card ran before the card had its height; an outdated notice stayed when the read after a save failed.
- Left, see above: a configured default that is the partner's or was cut by the maximum is still "(org default)"; the keyword `retention`.
- Tests that assert little: two page tests were added for the status line and for the missing tab.

## Checks

| check | result |
|---|---|
| Web tests: `components/settings`, `components/approvals`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, the palette and settings index tests, Cmd+K, and every web test that reads the source from disk | 686 of 686 files, 12,533 tests passed, 1 todo, 0 failed |
| Lint (`eslint src`) | clean |
| `pnpm pre-pr`, complete, after the last code change | 68 passed, 0 failed, 0 skipped (includes the typecheck of the API and `astro check`) |
| Docs search for renamed controls | two pages corrected, see Deviations |

After the run of 686 files only the type of one stub in `OrgSettingsPage.test.tsx` changed; that file was run again (83 passed).

An earlier run of `pre-pr` failed on that type error (67 passed, 1 failed). Two failures of earlier web runs were caused by this change and are fixed: a direct `scrollIntoView` (now `useScrollToHash`), and a test that expected the organization's own error when every read fails (now one case for each of the two errors).

**Seen red first:** the tests for T5, T23, T24, T-short 2, T-short 3, the notice, the palette entry and the five review fixes.
**Not seen red first:** the tests of the moved editor and its place on the partner page were written together with the code. The tests of the read-only organization tab were run against the old tab afterwards: 8 of 8 failed there.
The text changes of T-short 4 (rail of Partner settings) have a test only for the card on `/settings`.

**Refused calls:** none.

**Not verified:** nothing was opened in a browser, so layout at 390, 1024 and 1280 px is judged from the classes only. No Playwright spec uses a changed control, and none was run. The full web suite and the API suites are left to CI. The translations were not read by native speakers.

## Pull request text

Title: `fix(web): settings show the value in force, and approval security is edited in Partner settings`

```markdown
## Summary

- **Event Logs of an organization** shows the partner's log destination while that is the one in use: on, with its endpoint and index names, read-only, and a link to Partner settings. Save cannot be pressed then. When the partner's settings could not be read, the tab says so and offers Retry.
- **Approval Security** is edited in Partner settings, on the Security tab (`/settings/partner#approval-security`). Each organization shows the rule in force, with a link for people who can open Partner settings. `#approval-security` in an organization still works. The notice on Action approvals and Cmd+K open the new place.
- **The search on `/settings`** uses the same index as Cmd+K, so "udf", "tax rate", "installer", "mcp" and "mfa" find their page. Tabs inside a page are listed with the name of that page.
- **Partner settings, AI Features:** the AI data policy card shows an error with Retry when it was not read.
- **Enrollment key form:** names a default of Breeze as "(Breeze default)", and as "(limited by partner)" when the partner's maximum cut it.
- **API key form:** its errors, default title and description are translated.
- **Texts:** business hours are no longer promised under Partner; log forwarding is called Event Logs everywhere, and its menu entry no longer promises retention. Eight languages.
- **Docs:** the pages on approval security and event log forwarding name the new places.

Web and docs only.

## Linked Issues

Refs #14905 (one package of it: the settings pages named above)

## Merge Danger

**Door:** two-way

**Blast radius:** the settings pages of partners and organizations

## Type of Change

- [x] Bug fix

## Setting: approval security (rule 9)

- Home: Partner settings, Security
- Level: partner; organizations read it
- Resolver: `loadPartnerPolicy` with `describeEffectivePolicy` on the server; the web reads its answer
- Places where the concept is configured: 1 before (the settings of each organization), 1 after (Partner settings)

The permission that the route asks for is unchanged, and the card follows it.

## Testing

- Web tests of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source from disk: 686 of 686 files, 12,533 tests passed, 1 todo.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped.
- `eslint src`: clean.
- Review run: in-session reviewer subagent; its findings in this change are fixed, each with a test.


- [x] Added new tests
- [ ] Manual testing: none, see "Not verified"

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: stated above
- [x] UI coherence: settings pages (form and read-only view). Shared parts used: `StateRegion`, `ErrorState`, `LoadErrorState`, `LoadingState`, `AccessDenied`, `PermissionFieldset`, `useUnsavedForm`, `useScrollToHash`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Not verified

- Not opened in a browser; layout at 390, 1024 and 1280 px was judged from the classes only.
- No Playwright spec uses a control that changed, and none was run.
- The full web suite and the API suites were left to CI. Nothing under `apps/api` changed.
- The translations were not read by native speakers.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFMBuoB74uCsrZG4pb
```

## Closed or open

- T5: **closed**
- T13: **closed**
- T23: **closed**
- T24 (the part named in the brief): **closed**
- T-short 2: **open**: Breeze's own defaults are named, but a partner's default still reads "(org default)", because the API does not say which of the two it is.
- T-short 3: **closed**
- T-short 4: **closed**
- T-short 5: **open**: all texts use one name and none promises retention, but the search keyword `retention` for the partner tab remains in `lib/paletteIndex.ts`.
- T-short 9: **open**: an opinion was asked for and given; the card is unchanged.

## Round 2

| point | result | what changed |
|---|---|---|
| 1. `/effective-settings` without any answer | fixed | Only an answer that was read counts as read. A refused or timed-out request, an error status and an unreadable body all end in the error with Retry (`OrgSettingsPage.tsx`, `partnerUnread={!partnerSettingsRead}`). While it is being read, Retry included, the tab shows the loading state. A later read that fails keeps what is already known, so a save does not replace the form. |
| 2. Words of the menu | fixed | `SettingsCatalog.tsx` uses the addresses in `.pages` too: "customers" and "clients" find Organizations, "offices" finds Sites. |
| 3. "You can view these settings but not change them" | fixed | Not shown on the Security tab to a role that can change the approval rule. The status line names that role's unsaved rule. |
| 4. Event Logs for a person of the organization | fixed | They see the title and one sentence: "Your service provider forwards the event logs of this organization. There is nothing to set here." Partner and platform sessions see the destination, as before. |
| 5. The two lines outside the list | done | `paletteIndex.ts` (keywords of `event-logs`) and the root `.env.example`. |

T-short 5 is now **closed**: the keyword `retention` is gone. T-short 2 and T-short 9 stay open, as you decided.

**Small additions to what was asked**

- Point 2: `.pages` also holds hits for a tab of a record ("audit retention" finds Organizations). The card then says how to get there ("Open the settings of an organization, then Audit Retention"), as Cmd+K does, in place of its usual description.
- Point 3: the other fields of that tab stay locked for this role, so one sentence says why: "On this tab you can change only Approval Security." The other tabs still show the read-only sentence.
- Point 4: while the session is not known yet, the short sentence shows, never the destination.
- The docs page on event log forwarding says what a person of the organization sees.

**For the orchestrator**

- `deploy/.env.example`, about line 523, has the same old path "Settings > Organization > Approval Security". It was not in the permission, so it is unchanged. The line to use: `# approval-security enforcement setting (Settings > Partner > Security >` and `# Approval Security left on "Platform default") require a registered approver device`.
- One private note for the orchestrator: `apps/api/src/routes/orgs.ts`.

**Seen red first**

14 tests failed before the fixes, for the expected reasons: the three ways of not reading the partner's settings and the loading state on Retry; the loading state and the one sentence in the tab; "customers", "clients", "offices" and the way to a tab of a record; "siem", "log forwarding" and "retention" in the palette; the sentence and the unsaved rule for the role with only the approval rule. The case "answers with an error" was red only for the new loading property; the error itself was handled in round 1. Not seen red: the checks that hold what must stay (the read-only sentence on other tabs, a role that may not change the rule, a person without rights over the whole partner) and the check of which sessions see the destination.

One test of round 1 was removed: it expected the destination without a link for a person who cannot open Partner settings. Point 4 replaces that state.

**Checks, after the last code change**

| check | result |
|---|---|
| Web tests of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, palette, Cmd+K, and every web test that reads the source from disk | 686 of 686 files, 12,551 tests passed, 1 todo, 0 failed |
| `pnpm pre-pr`, complete | 68 passed, 0 failed, 0 skipped |

Not verified: still nothing opened in a browser; no Playwright spec was run; the full web suite and the API suites are left to CI. No second reviewer ran on round 2.

**Look at in a browser, in addition**

1. Step 3 of the list above, with the request blocked (no answer at all), then Retry.
2. Event Logs as a user of an organization whose partner forwards: title and one sentence, nothing else.
3. Partner settings, Security, as a role with `organizations:read`, `users:read` and `users:write` and access to the whole partner: the card can be changed, the other fields are locked, and a change is named at the top.

**Corrected sentences for the pull request text**

Replace the first and the third point of the summary, and the last sentence of the point "Texts":

```markdown
- **Event Logs of an organization:** while the partner's log destination is the one in use, partner and platform sessions see it there, read-only, with a link to Partner settings; a user of the organization sees that the service provider forwards the logs and that there is nothing to set. Whenever the partner's settings could not be read, also without any answer, the tab says so and offers Retry.
- **The search on `/settings`** uses the same index as Cmd+K, words of the menu included, so "udf", "tax rate", "installer", "mcp", "mfa", "customers" and "offices" find their page. Tabs inside a page are listed with the name of that page.
- **Texts:** business hours are no longer promised under Partner; log forwarding is called Event Logs everywhere, and neither its menu entry nor the search promises retention. Eight languages.
```

Add to the summary:

```markdown
- **Partner settings, Security:** a role that can change only the approval rule is told so, and its unsaved rule is named in the status line.
```

Replace "Web and docs only." with "Web and docs, and one comment in `.env.example`." Replace the first two lines of "Testing":

```markdown
- Web tests of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source from disk: 686 of 686 files, 12,551 tests passed, 1 todo, 0 failed.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped.
```

**Corrected release note**

Approval Security is now edited in Partner settings, on the Security tab; each organization shows the rule in force. While the partner forwards the event logs, an organization's Event Logs tab shows the destination to technicians and tells the organization's own users that there is nothing to set. The search on the Settings page finds the same words as Cmd+K.
