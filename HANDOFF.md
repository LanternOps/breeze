# Settings of an organization after the walk in the browser

Branch `fix/organization-settings-after-the-walk`, cut from `fix/shared-parts-joined-44` (`d2e301851f`). No pull request was opened.

| Point | State | What |
|---|---|---|
| ST6 | fixed now | Domains: cards below `sm`, state on one line, actions below each other in a fixed cell |
| WB11 | fixed now, same commit as ST6 | The same repair: one list, two findings |
| ST7 | fixed now | General at 360 px: Save and the copy button stand inside their tile |
| ST12 | fixed now | A tab that the person may not read is not listed, a link to it says "no access"; the sentence stands once, above the tabs; the sign-in form of the portal is locked |
| ST13 | half was fixed already, rest now | The page without "Try again" was there already; new is the sentence that the page is for the provider's team |
| ST15 | fixed now | "This organization only" is locked without an organization, with a line beside it |
| ST20 | fixed now | Password rules: a field is never narrower than 9 rem |
| ST26a | was fixed already | `OrgRecordHeader.tsx` asks for `organizations:write` and for the billing right (`2f124234ed`, `c229bec348`). Nothing changed |
| ST26b | fixed now | The limits of an agent stand on one line |
| ST26c, ring | fixed now | The ring goes around the whole row |
| ST26c, "Last login" at 1024 px | left | See "Left" |
| ST26d | fixed now | Texts of the AI tab, 8 languages |
| WA15 | fixed now | A mail address stays whole |
| Later 1: overview at 360 px | the repair of ST7 | `grid-cols-[minmax(0,1fr)]` is what `grid-cols-1` writes. Save ended at 364 px (German 400), now at 302 |
| Later 2: "Never" in every language | fixed now, in `UserList.tsx` | The list puts the word in where it draws the row, so nothing is read twice and `UsersPage.tsx` stays as it is |
| Later 3: "Not set" cut at 1280 px | the repair of ST20 | Room for the words was 42 px, German needs 69; now 243 px. No shorter German word is needed |
| Later 4: two presses on "Resend invite" | fixed now, in `UserList.tsx` | One invitation for each user until the answer is there; the item is `aria-disabled` meanwhile |

## Left

- **ST26c, "Last login" under the actions at 1024 px.** The box is 668 px wide and the columns need more than that with ordinary data. Folding columns belongs to the shared list, which is not in this package. The column is reached by scrolling.
- WA15 makes this table about 120 to 150 px wider. At 1280 px in English it now scrolls by 78 px, where it did not scroll before.

## Deviations

- **`W/settings/orgSettingsTabAccess.tsx` is new.** It holds the rights of the tabs, so `OrgSettingsPage.tsx` gets only a few lines.
- **The page hides the notes of the cards by their test id** (`[&_[data-testid=settings-read-only]]:hidden`), because the cards are files of others. There are precedents (`WispRail`, `FindingDrawer`). The clean way is below.
- **Where one card of a tab can be changed, the sentence is not above the tabs**; each locked card says it, as today.
- **Audit Retention** keeps its own sentence ("You do not have permission to change this setting.").
- **Extensions** is listed only when an extension adds a section. While that is not known, or cannot be read, the tab is listed as before.
- **On the Portal tab the form of sign-in and registration is locked, its panels are not.** The panels for the tenant, the directory and SCIM keep buttons that the server refuses, now below the sentence that says the settings can only be read. The lines for the card are below.
- **Two findings named `UsersPage.tsx`.** The package excludes that file, so both repairs stand in `UserList.tsx`.
- **ST20 instead of `sm:grid-cols-2`:** the line of the package was taken. At 1280 px two columns would be 135 px each, and the three fields now stand below each other at 285 px.
- In four commits in the middle (`2611d68c3b` to `3ab6faeba6`) the text for an empty Extensions tab stands one level too deep in the language files. From `f3a2ebb47a` on it is right.

### Right to read a tab, from its routes

| Tab | Right |
|---|---|
| General, Branding, Portal, Ticketing, Notifications, Billing, Security, AI | `organizations:read`, which the page itself needs |
| Domains | provider's team, every organization, `tickets:read`, and `*:*` or platform administrator |
| Pax8 | `billing:manage` |
| Approval security | `users:read` |
| Remote Access | `sites:read` and `devices:read` |
| Event Logs | `orgs:read` |
| Audit Retention | `audit:read` |

## Measured in the browser

The last state of the users list, the portal tab and the new agent was walked again at 360 and 1280 px.

Production build before and after, answers made up, 16 scenes at 360, 768, 1024 and 1280 px, English and German, light and dark: 256 pages before and 256 after, no failed page.

| | before | after |
|---|---|---|
| Domains, state "Declared — mail routing only" | 74×68 px, 4 lines (German 93×52) | 178×20, 1 line (German 228×20) |
| Domains at 1280 px, hidden width | 122 px (German 222) | 0 (German 73) |
| Domains at 1024 px, hidden width | 378 px (German 478) | 256 (German 329) |
| Domains at 360 px | table, hidden width 401 px | 4 cards |
| General at 360 px, right edge of Save | 364 px (German 400) | 302 |
| Password fields at 1280 / 1024 px | 84 / 42 px | 285 / 157 px |
| Limits of an agent, top of the fields | 445, 445, 465 | 465, 465, 465 |
| Mail address in the users list at 1024 px | 46×98 px (German 40×118) | 192×20, 1 line |
| Reader: tabs listed | 17 | 10 |
| Reader: the sentence on AI / Security | 5 / 3 times | once |
| Reader: fields of the sign-in form that can be used | 14 | 0 |
| Reader on Pax8 | error with Retry | "Access denied", no button |

- At 1024 px in German the longest state still runs under the fixed actions (228 px wide in a box of 406 px). It is reached by scrolling.
- At 360 px the header of the page is 31 px too wide with the made-up name of 45 letters without a space, before and after. That is the shared `PageHeader`.

## Checks

- **All web tests**, in 6 parts: 3700 files of 3700 ran, 3698 passed. 2 files failed, both because of this work, and were repaired: `readOnlySettings.test.tsx` (its reader now also has `orgs:read`, which the route of Event Logs asks for) and `OrgSignInRegistrationCard.test.tsx` (its stand-in for the sign-in store lacked a part the form now uses).
- **After that repair**, `components/settings`, `components/organizations` and `lib/i18n`: 393 files of 393, 7269 tests, all passed. The other parts were not run a second time.
- An earlier single run of all web tests broke off without a result and is not counted.
- **`npx astro check`** on the last state: 0 errors, 0 warnings.
- **`pnpm pre-pr`**: 79 of 80 passed. `golangci-lint` failed because `pcap.h` is not installed on the machine; no Go file is changed. It ran before the last two commits.
- **Production build**: complete.
- No API file is changed, so no API, contract or integration test was run.

**Seen red first:** ST6, ST7, ST12 (tabs, sentence, Extensions, form), ST13, ST15, ST20, ST26d, WA15, "never", "Resend invite". ST26b and the ring of ST26c are only layout: measured and looked at in the browser, no test.

**Review:** one reviewer read the difference. Repaired: the line beside "This organization only" was read out twice, and a test was weak. The findings in files of others are in the lines below. A lock around the whole sign-in card was tried and taken back (`a2133743a1`, `0df12746f3`), because it also locked Retry after a failed read.

## To look at in a browser

1. Organization settings, Domains, on a phone: four domains, one of each state and one that was lost. Press Verify, Move and Delete on a card, and change the order.
2. The same at 1024 px: scroll the table sideways; the actions stay.
3. Sign in with a role that has only `organizations:read`. Walk every listed tab: the sentence stands once. Then open `#pax8`, `#event-logs`, `#audit-retention`, `#remote-access`, `#domains` by link.
4. The same role plus `ai_agents:write`, AI tab: only the data policy can be changed, and the other cards say that they are locked.
5. Sign in as a user of a customer and open `/settings/organizations/<id>`.
6. An installation with an extension that adds a section to organization settings: the tab Extensions is listed.
7. AI agents, new agent, with "All organizations" in the header: "This organization only" is locked. Choose an organization: it opens.
8. AI tab with a real budget: the first choice of the approval mode reads "Default (Per Step)". The made-up answers of the walk did not draw this card; a test reads the texts.
9. Users, invited person, no working mail: press "Resend invite" twice quickly. One message with one link appears.
10. Users in German, a person who never signed in: "Niemals".

## Decisions for the owner

1. **Should the users list fold columns at 1024 px?** Recommendation: yes, "Last login" first, in the shared list, so that every list gets it.
2. **Should the session fields at 1280 px get the repair of the password fields too?** They are 135 px wide, and the German "Nicht festgelegt" is cut there as well. Recommendation: yes, the same class. The package named only the password fields.

## Lines for files of others

- **`W/settings/SettingsSectionNav.tsx`** (most important). On a phone, a link to a tab that is not listed shows "General" as chosen, and General cannot be picked without picking another tab first. Before the options of the select: `{!groups.some(g => g.items.some(i => i.key === activeKey)) && <option value={activeKey} disabled hidden />}`
- **`W/settings/portalAccess/OrgSignInRegistrationCard.tsx`**: `const mayWrite = useMayChange('organizations', 'write');`, then `view.canEdit && mayWrite` for Save and for `canEdit` of `DirectoryDeprovisioningPanel` and `ScimProvisioningPanel`, and a `canEdit` for `EntraTenantPanel`. Do not put a `PermissionFieldset` around the whole card: it locks Retry too.
- **`W/settings/PermissionFieldset.tsx`**: `export const ReadOnlySaidAbove = createContext(false);` and in `ReadOnlyNote` `if (allowed || useContext(ReadOnlySaidAbove)) return null;`. Then `OrgSettingsPage.tsx` sets the context and the two `:hidden` selectors go.
- **`W/callerVerification/CallerVerificationPolicyForm.tsx:158`**: its own sentence "You can view this policy but not change it." stands below the one of the page. It should use `ReadOnlyNote`.
- **`W/shared/AccessDenied.tsx`**: a prop that leaves out "contact your administrator", for the page of ST13, where no administrator of the customer can help.
- **`W/organizations/record/OrgUsersTab.tsx:273`**: `onResendInvite={canInvite ? resendInvite : undefined}`, and its `resendingRef` can go. It drops the promise today, so the item is not shown as waiting, and a press for a second person is ignored while the first is on its way.
- Documentation: no page in `apps/docs` names one of the changed texts.

## Release note

Organization settings now show only the tabs you may open, and say once when you can read but not change them. Domains are cards on a phone. "Resend invite" sends one invitation even when pressed twice.

## Pull request text

fix(web): organization settings after a walk in the browser

Refs #14905

- Domains are cards on a phone. In the table the state stands on one line and the actions stay in view.
- Only the tabs a person may read are listed. A link to another one says "no access" instead of an error with Retry.
- Where nothing on a tab can be changed, the page says it once above the tabs. The fields of the portal sign-in form are locked too.
- A person of the customer reads that the page is for the provider's team.
- "This organization only" for a new agent needs a chosen organization and says so.
- General and the password rules fit at every width; the limits of an agent stand on one line.
- Users: mail addresses stay whole, the ring of a linked user is complete, "never" is in the language of the page, and two quick presses on "Resend invite" send one invitation.
- The AI tab says in plain words what its choices do.

Rights are unchanged: every route checks the same as before. No new setting: the count of places where a setting is changed stays the same.
