# Handoff: page review, Settings, marks from code (#14919)

- PR: #14993, https://github.com/LanternOps/breeze/pull/14993 (base `main`, `Refs #14919`, `Refs #14905`)
- Branch: `feature/14905-ui-coherence-page-review/wave-14919`, tip `294df97060`
- Marked at: `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`
- Scope: 24 page files and the area README. Documents only. No issue filed; the "Filed" cells are empty.
- Result: 223 findings of single pages and 15 shared faults. Marks: Pass 121, Partial 143, Fail 49, n/a 47.

## The five findings that matter most

1. **TD SYNNEX** (`/integrations` F2): when the settings cannot be read, both tabs show "Not configured" and an empty form. Save then deletes the stored login, or clears the account number, and switches the connection off.
2. **Organization settings, Notifications** (`/settings/organizations/[id]` F1, F2): "Test" for Slack says it was sent and sends nothing. No code reads the values saved on that tab.
3. **Enrollment keys** (F1): with one customer selected, "Delete expired" deletes the expired keys of every customer the person can reach, and the question does not say so.
4. **Organization settings** (F4): saving one card reloads the page and drops unsaved edits in the other cards.
5. **Custom fields** (F1): with all organizations open, "This organization only" creates the field for every organization and reports success.

All five are cost A. All are size S, except F2 in number 2 (M).

## Findings I was unsure about

- `/settings/partner` F3 (AI budget amounts): the code rewrites the amount at every key; the exact text a person ends up with needs a browser.
- `/integrations`, SentinelOne: what the server deletes when an organization is unmapped was not read, so unmapping may deserve a finding of its own.
- `/integrations`: the older Microsoft 365 card may show a raw error with all organizations open, as Google Workspace does (F6). Not in the page file; needs a browser.
- `/integrations`: endpoints of an unmapped EDR tenant are counted but not stored, so they never appear under unlinked endpoints. Whether the help text says so was not checked. Not in the page file.
- `/settings/billing` F1: whether the organization's Billing page warns that its profile was archived was not checked.
- `/settings/profile`: the link to the keyboard shortcuts section may not scroll, because the card is drawn after the profile loads. Not in the page file.
- `/settings/catalog`: the suggested price for a TD SYNNEX item whose cost is in another currency may be stored in the partner's currency. Not in the page file.
- Rule 5 is Pass on some lists and n/a on similar ones, and shared fault 10 counts as Fail on some pages and Partial on others. The reviewer noted both; left as they are.

## Review summary

Review run: in-session reviewer subagent. It read 165 of 224 findings against the code (all 88 of cost A, 77 of cost B or C).

- One finding was contradicted by the code (`/settings/partner` F7) and was rewritten.
- Eight more sentences were narrowed, five costs went from A to B, two rules were corrected and one finding was dropped.
- I compared the 59 findings it did not check with the code myself. None changed.
- A comment with the details is on the PR. `@strix-security review` was posted after the last push; its result had not arrived when this was written.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` | 55 passed, 0 failed, 0 skipped. Run once, on the first commit (`1187b0f874`). After it came sentence corrections in these documents and a merge of `main`; it was not run again. |
| Script that writes the pages | OK: 24 pages, 15 marks each, 935 citations, all files and ranges exist at the marked commit |
| Citations opened again and compared with the findings | done; one missing citation found and added (`/settings/catalog` F10) |
| Index check (pages in the repository against the inventory) | prints nothing |
| Merge of `main` | no conflict; no cited file changed |
| `git diff --check` | clean |

Seen red: only the script's own check, once, before the first commit (a mark without a finding on `/settings/catalog`, rule 11). It was corrected.

Refused calls: none.

## Not verified

- Nothing was opened in a browser. Every mark says "code".
- What each role sees, narrow screens, languages other than English, and real connections to outside services.
- The parts that each page file lists under "Not looked at".
- The whole web and API suites and the typechecks were left to CI. CI results were not awaited.

## Decisions for the owner

1. `/integrations/psa` and `/integrations/webhooks` are also tabs of `/integrations`. Are the separate pages meant to stay? The code does not say. I marked them as pages that stay.
2. The Notifications tabs of an organization and of the partner hold fields nothing reads. Remove them, or build what they promise? The page files suggest removal.
3. Approval Security edits the rule for all organizations from inside one organization. The page file suggests one home in Partner Settings.
4. `docs/agents/ui-coherence.md:324` says the palette has no support for synonyms. Pages in the sidebar have it; pages in the settings catalogue do not. Not changed here.

## Private notes

One private note for the orchestrator each:

- `apps/web/src/components/settings/OrgSecuritySettings.tsx`
- `apps/web/src/components/settings/PartnerSecurityTab.tsx`
- `apps/web/src/components/settings/OrgDefaultsEditor.tsx`
- `apps/web/src/components/settings/PartnerDefaultsTab.tsx`
- `apps/web/src/components/settings/OrgSettingsPage.tsx`
- `apps/web/src/components/settings/SsoProviderList.tsx`
- `apps/web/src/components/settings/SsoProviderForm.tsx`
- `apps/web/src/components/webhooks/WebhooksPage.tsx`
- `apps/web/src/components/integrations/M365CustomerGraphActionsCard.tsx`
- `apps/api/src/routes/users.ts`
- `apps/api/src/routes/accessReviews.ts`
- `apps/api/src/routes/psa.ts`
- `apps/api/src/routes/dnsSecurity.ts`
- `apps/api/src/routes/sentinelOne.ts`
- `apps/api/src/routes/huntress.ts`
- `apps/api/src/routes/connectedApps.ts`
