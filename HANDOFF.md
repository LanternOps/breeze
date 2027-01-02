# Audit trail and approvals in words, long names that leave the columns in view

Branch `fix/audit-approvals-and-long-names`, from `origin/fix/shared-parts-joined-47` (53de22b921). No pull request is open.

| # | Point | Result |
|---|---|---|
| 1 | User filter of the audit trail runs out of its card | **Fixed now** |
| 2 | Audit trail and activity card in raw words | **Fixed now**, except one line in a file of others: a row without a name shows `audit_log` as its resource |
| 3 | Raw tool keys in approvals | **Fixed now** |
| 3b | Two sentences for a missing second factor | **Was fixed already** in the inbox: `ApprovalsInbox.tsx` (about 1401 and 1492) gives the message the same `errors.*` sentence that the card shows. A test now holds it. The sentence of `intentApprovals.ts:285` belongs to the approval card in the chat, which has no field for a code and points to the approvals page: left |
| 4 | One long name pushes columns under the row actions | **Fixed now** for the names. In German, and with long organization names in English, part of the last column still does not fit at 1280 px: see the table of measurements |
| 5 | Choice of an organization for a Pax8 company too narrow | **Left**: it needs one line in `Pax8CompanyList.tsx`, which is not in this branch's list. Tried and measured: see "Lines for files of others" |
| 6 | Colour in script authoring, and the refused request | **Fixed now** |
| 7 | "Choose which organizations a partner can access." | **Fixed now** in 8 languages. The height of the window: **left**, it lies in components that are not in the list, and no class of this branch's files reaches it |

## What is different from the brief

- **Point 2, how it is said.** 37 actions got a text of their own: the frequent ones, and those whose last word would mislead the rule. All others follow one rule in the new file `lib/auditActionRule.ts`: what it is about, then what was done: "Custom field: created", "Contract: activated", "Organization › Deliverable: submitted". The names of resources are those that already existed (`audit.resourceTypes`, 300 of them); the words for what was done and for other parts are `audit.actionWords`. **Limit:** of the 1132 actions found in the server's source, about a third have at least one rare part without a translation; that part stays readable English inside the translated line ("Warnungsregel › Convert to monitor").
- **French, Spanish, Italian, Portuguese and Turkish say what was done as a noun** ("Contrat : activation"), because a participle would have to agree with a noun that the rule does not know.
- **Product names** (Microsoft 365, Hyper-V, UniFi, Pax8 …) stand in the rule and not in 8 files.
- **Commands to an agent** have moved from the code into `audit.commands`, translated. **AI tools** use the names of the agent builder, translated already.
- **The options of the filter** are translated too. What is sent is unchanged.
- **Point 3:** the line of the panel is now "4 requests across 2 organizations · Manage patches: Install a patch". The old order would have put a name in front of "requests".
- **Point 4, API keys:** the name wraps instead of being cut, so it needs no `title`. The organization wraps too: three long organization names alone hid the status.
- **Point 4, Pax8:** sorted by product name by the server, which already knows that order; the column says so. The list reads the address itself, because the shared function has no order (line below). German "Zur Änderung vormerken" and the QuickBooks button got shorter labels, because the button column took the room of the last column.
- **Point 6:** a person of an organization makes no request to the partner's policy any more; the card still says that it is read-only. The page waits until the token says who the person is.

## Measured in a browser (Chromium, answers from fixtures; before → after)

| Page | English | German |
|---|---|---|
| Audit filter, 360 px, long name chosen: beyond the card | 283 → 0 px | 283 → 0 px |
| Audit trail | "Submitted orgs › deliverables" → "Organization › Deliverable: submitted"; "Submitted contracts › activate" → "Contract: activated" | "Contact update" → "Kontakt aktualisiert"; "Audit logs export" → "Audit-Protokoll exportiert"; "Custom field create" → "Benutzerdefiniertes Feld: erstellt" |
| Approvals | "manage_patches:install" in headers and names for screen readers → none | the same |
| API keys, all organizations, 1280 px: width that does not fit | 179 → 25 px (the edge of Status) | 220 → 67 px (most of Status) |
| API keys, 768 px | 499 → 345 px | 540 → 387 px |
| Pax8 subscriptions, 1280 px | 0 → 0 | "Zielmenge" 93 → 2 px (empty edge) |
| Pax8 subscriptions, 768 px | 55 → 39 px | 149 → 58 px |
| QuickBooks mapping, 1280 px | 232 → 0 px | 367 → 0 px |
| QuickBooks mapping, 768 px | 552 → 283 px | 687 → 296 px |
| Script authoring, colour of the warning | amber `oklch(0.666 0.179 58.3)` → `rgb(142 77 11)` | the same |

The data had one name of 60 to 80 characters and two of three organizations with a long name. At 360 px all lists are cards, as wide as the page. What is left of the API keys at 1280 px in German is made by the headers, which do not wrap. At 768 px these tables scroll sideways, as before.

## Lines for files of others

1. `W/audit/AuditLogDetail.tsx`, `AuditResourceName`: one name for the resource, as on the dashboard (point 2). It serves the list and the details:
   ```tsx
   const formatResourceType = useAuditResourceTypeFormatter();
   // A row without a name carries its type in place of it.
   const name = entry.resource === entry.resourceType ? formatResourceType(entry.resourceType) : entry.resource;
   ```
   and `name` in place of both `entry.resource` below it.
2. `W/integrations/Pax8CompanyList.tsx`, column `organization` (point 5): add `card: "subtitle",`. Measured with that line at 360 px: the field grows from 87 to 244 px, in both languages; "Unmapped" needs about 85 px plus arrow and padding, "Nicht zugeordnet" 112. The visible label of the field goes, its name for a screen reader stays. `min-w-*` in `MappingOrgField.tsx` was tried too: the field then ran 57 px out of the card, because `CardField` keeps the width of its label.
3. `L/lib/api/pax8Orders.ts`, `listPax8Subscriptions`: take `sort` and `order`, then `Pax8OrgSubscriptionList.tsx` can use it again.
4. Documentation, `D/reference/audit-logs.mdx:163`: "(e.g. `device.create` renders as "Created device")" → "(e.g. `device.create` renders as "Added device"; an action without a text of its own says what it is about and what was done, e.g. `custom_field.create` renders as "Custom field: created"). The details of an entry show the code itself." (The old example was wrong before this branch too.)

## Checks

- **Web tests:** the whole suite, 3710 of 3710 files. 3709 passed at once; `locales/humanizedKeyRegression.test.ts` failed on one of the new English texts. After the fix, that file and all of `src/locales`, the audit tests and `translationCoverage` passed: 41 files, 1182 tests. The suite was not run a second time after that one text changed.
- **`npx astro check`** on the final state: 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 80 passed, 1 failed: `golangci-lint` could not compile, because the machine had no `pcap.h`. With that header installed, the same command alone: 0 issues. No Go file is changed.
- **API, contract and integration tests:** not run; nothing outside `apps/web/src` is changed.
- **Production build**, measured again in the browser on the final state, with the numbers above.

## Seen red, for the right reason

- Points 1, 5 and 6: 5 of 105 tests failed before the change (the grid had no column of its own; the partner's policy was asked for; the amber class). The test of point 5 went away with its change.
- Points 4 and 6: 8 of 126 (no cap on the name, no order asked from the server, `aria-sort` missing).
- Point 3: 8 of 417 (the raw key in the headers, the panel and the names for screen readers).
- Point 2: against the old formatter "Custom field create" instead of "Benutzerdefiniertes Feld: erstellt", "Submitted contracts › activate" instead of "Vertrag: aktiviert", "Restart service" instead of "Dienst neu starten". A text missing in one language fails "every action that the web names has a text in every language".
- **Never red:** the test for the one sentence about the second factor (3b) holds what was right already. Point 7 is text only and has no test.

## Review

One reviewer read the finished difference, one round. Fixed: calls to a tool over MCP read as changes ("Preview configuration: updated"); the reason of a refusal read as the thing refused; `DELETE …/link` read as "linked"; ten actions whose last word misleads have their own text; a name of an organization that is no link did not wrap; the partner's policy stayed in memory after a change of person; five wrong words in Turkish, French, German and Italian. Not changed: the long tail of English parts (see the limit above).

## To look at in a browser

Everything above was seen with answers from fixtures, not with a real server.

1. `/audit`, a phone of 375 px: open the filter, choose a person with a name of more than 30 characters. The field stays in the card. Needs: one such user.
2. `/audit` in German: create a custom field, activate a contract, export the trail, sign in with a wrong password. All four rows are German; the details of each show the code. Needs: a contract in draft, rights to custom fields.
3. `/` in German: the activity card has the same words for the same rows.
4. `/approvals`: two or more patch requests of an agent in two organizations. Panel and headers say "Manage patches: Install a patch"; approve once, and all go through as before. Needs: an agent run over two organizations.
5. `/settings/api-keys` with all organizations at 1280 px: one key with a 60-character name, one organization with a long name.
6. An organization's Pax8 tab, German, 1280 px: a product with a long name; the list is in the order of the product names.
7. QuickBooks mapping, German, 1280 px: a customer with a long name and a suggested match.
8. Script authoring as a person of an organization: no request to `/partner/ai/script-policy` in the network tab, the card is read-only. Then as a partner: unchanged.

## Decisions for the owner

1. **API keys in German at 1280 px still hide most of the status.** The headers alone are too wide. Recommendation: move Status to the third place in this list, so that what does not fit is a date. Not done, because the order of columns was not in the brief.
2. **How far to translate the rare parts of audit actions.** Recommendation: add words when support meets one; each is one line in 8 files and needs no code.

## Release note

The audit trail, the activity card and the approvals now say in words what was done, in all eight languages. Long names no longer push columns out of view in the lists of API keys, Pax8 subscriptions and QuickBooks mappings, and the audit filter fits on a phone.

## Pull request text

fix(web): audit trail and approvals in words, long names that leave the columns in view

## Summary

- The audit trail, the activity card, the activities of a device and the filter of the trail name actions in all 8 languages. Frequent actions have their own text. All others follow one rule: what it is about, then what was done ("Custom field: created", "Contract: activated"). Commands to an agent and AI tools, also over MCP, have their translated names. The stored code stays in the details of an entry, and the filter sends what it sent before.
- Approvals show "Manage patches: Install a patch" in place of `manage_patches:install`, for the eye and for screen readers. What is sent and what an approval does is unchanged.
- One long name no longer pushes the other columns under the row actions: API keys, Pax8 subscriptions (now in the order of the product names) and the QuickBooks mapping.
- The audit filter stays in its card on a phone.
- Script authoring has a readable colour for its warning, and no longer asks for the partner's policy on behalf of a person of an organization, whom the server refuses.
- The window for a user says "this person" and not "a partner".

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the texts of the audit trail and the approvals inbox, four settings and integration lists

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests
- [x] Manual testing (below)

Measured in a browser at 360, 768 and 1280 px in English and German, before and after, with answers from fixtures. A test fails when an action, a command or a word that the web names has no text in one of the languages.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved. The places where each one is configured stay as many as before.

No migration, nothing under `apps/api`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuvNa6UdTchdcLFVC4S
