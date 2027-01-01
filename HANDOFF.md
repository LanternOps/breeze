# Approvals: names open their records, and the filter stays

Branch `fix/approvals-links-and-address`, on top of `fix/shared-parts-joined-16`. No pull request was opened, as asked.

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | /approvals | S24, filter, search and order are forgotten | fixed | `#org=`, `q=`, `sort=newest` beside the named request; `approvalsAddress.ts`, `ApprovalsInbox.tsx` |
| 2 | /approvals | S24, readers of `#intent-`, `#approval-`, `#proposal-` match the whole address | fixed | the named request is found wherever it stands; every writer's form has a test |
| 3 | /approvals, waiting request | S24, organization, ticket and device are plain text | fixed | links for a person who may open the record, in the card and in the group header; `ApprovalNames.tsx` |
| 4 | /approvals, review over several organizations | S24, organization and device are plain text | fixed | `CrossOrgBatchPanel.tsx` |
| 5 | /approvals, Recent | S24, the same names after the decision | was fixed already | links stood in `RecentApprovals.tsx`; they now use the same name components. Its open state is in the address (`recent=1`), so Back shows it open |
| 6 | /approvals, card of a software removal | S24, the devices to remove from are text | left | `ApprovalDeviceList.tsx` is not in this package's files; lines below |
| 7 | /approvals, card of diagnostic access | S24, organization and device in its details are text | left | `DiagnosticAccessApprovalDetails.tsx` is not in this package's files and reads names only; not checked whether the request carries ids |
| 8 | /approvals, status card of a request the person cannot decide | S24, its target is text | needs the API | `targetSummary` has no ids |
| 9 | AI operator task | words, "Approve in Approvals" | fixed | `aiOperator:operatorTaskDetail.nextAction.approveInInbox` |
| 10 | AI operator task, accounts | words, "AI activity feed (Approvals)" | fixed | `aiOperator:credential.reveal`, `revealNeedsFeedAccess`: "AI governance, Approvals" |
| 11 | AI chat: approval card, plan card, run card, waiting line | words | fixed | `ai:aiApprovalDialog.*` (4), `aiPlanReviewCard.policyRefused`, `aiRunCard.approvals.review`, and `aiThinking.openApprovals`, which the brief did not list |
| 12 | Script AI chat and script proposal | words | fixed | `scripts:scriptAiMessages.approval.*` (2), `scriptProposalDetail.reviewInApprovals` |
| 13 | Alert, AI verdict | words | fixed | `alerts:alertVerdict.suggestionPending` |
| 14 | Settings, AI agents (mode, runs, graduation, summary) | words | fixed | 8 keys in `settings:aiAgentsPage.*` |
| 15 | Settings, AI approvals of the partner | words | fixed | `settings:partnerAiApprovals.notForUnattendedNote` |
| 16 | Flow run | words, "Open approvals" | fixed | `flows:runDetail.openApprovals`, which the brief did not list |
| 17 | /approvals and the chat, critical request | words, "the Approvals page" | fixed | `approvals:errors.reauthElsewhere`, which the brief did not list |
| 18 | AI governance | words, its link to Action approvals | was fixed already | `security.json:77` says "Open Action approvals" |

## What was asked for and where it stands

- Filter, search and order in the address, beside the request it names: done.
- Every form of an address that names one request goes on working: done. Writers found with `git grep`: `#intent-` (notifications, AI governance, Wisp, runs, flows, operator tasks, the MCP server and API services), `#approval-` (`lib/chatToolApproval.ts`), `#proposal-` (chat, script record, the author's notification, the assistant's tool). The emails about ticket approvals open the customer portal's own page, not this one. The mobile app writes none.
- Back from a ticket shows the list as it was: done, also the number of requests that "Load more" had brought.
- Names are links only for a person who may open them: done for `tickets:read`, `devices:read` and the organization record.
- The decision buttons are where they were.
- The words, in 8 languages: done. The docs that quote or name the page say the same.

## Deviations

- A request that a link names wins over a filter in the same address that would hide it: the filter goes.
- A filter that the person chooses and that hides the named request takes that request out of the address. Typing while the linked request is still being read does the same, so a late answer never erases typed text.
- "Unknown organization" in the filter now really filters (`org=none`).
- Docs: besides the quoted texts, "Approvals inbox" and "Approvals page" are now "Action approvals …" in `wisp`, `flows`, `ai-impact`, `ai-agents`, `approval-security` and `script-ai`.

## Lines for files that were not ours

- `components/approvals/ApprovalDeviceList.tsx`: in place of `shown.join(', ')`, map over `list.devices` (each has an `id`) and render `<DeviceName id={d.id} name={deviceDisplayLabel(d.displayName, d.hostname)} />` from `./ApprovalNames`, with `', '` between. The chat's approval card shows the same list and would get the links too.
- `lib/useHashParam.ts`: it writes the address on every key pressed, and browsers limit how often a page may do that. Keep the typed value in the component's state and write the address after a short pause. This concerns every list with its search in the address.
- `apps/api/src/services/aiAgentSdk.ts`: two sentences still say "in the Approvals queue" and "in Approvals".
- `apps/api/src/data/docsIndex.json` is generated from the docs: run `scripts/build-docs-index.ts` when the docs index is next built.

One private note for the orchestrator: `apps/api/src/services/approvals/decideApprovalRequest.ts`.

## What the next waves must know

- `requestInAddress(kind)` and `dropRequestFromAddress()` in `approvalsAddress.ts` read and remove a named request. Do not compare the whole hash.
- `DeviceName`, `TicketName` and `OrganizationName` in `ApprovalNames.tsx` are the names on a request.
- `src/locales/approvalsPageNames.test.ts` holds the texts that open one of the two pages. A new such text belongs in its list.
- Tests of the inbox must reset the address after each test.

## What to look at in a browser

Data: a partner user who decides for two organizations, and more than 50 waiting requests, some with a ticket and a device.

1. /approvals: choose one organization, type in the search, choose "Newest". The address holds all three. Reload: the same list.
2. Press "Load more", open a ticket from a card, press Back. The same filter, search, order and number of requests.
3. Click the organization and the device on a card, in a group's header and in the review over several organizations. Each opens its record.
4. The same as a user without access to tickets: the ticket is text.
5. With "Newest" chosen and the page open, click a notification about one request. The list is read in the usual order, then scrolls to the request and marks it.
6. Filter to organization A and open `/approvals#intent-<id of organization B>`. The request is shown.
7. An AI operator task that waits for approval and one with a created account: "Approve in Action approvals" opens that page, "Reveal it in AI governance, Approvals" opens that tab. Once in German and once in French, for the longer texts.
8. Widths 390, 1024 and 1280 px with a long organization name.

Already looked at, with the dev server and made-up answers in place of the API, at 390, 1024 and 1280 px: the page is never wider than the window; after "Load more", a filter and a search, a ticket opened from a card and Back bring the same filter, search and number of requests; `#intent-<id>&sort=newest` scrolls to its request and marks it. Steps 3 to 7 were not done in a browser.

## Checks

| check | result |
|---|---|
| `src/components/{approvals,shared,aiOperator,scripts,alerts,ai,aiAgents,flows}`, `settings/aiAgents`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk | 690 of 690 files passed, 12,976 tests passed, 1 todo |
| `src/components/approvals` and the new locale test again, after the last change (two comments) | 24 of 24 files passed |
| `eslint src` | found 2 errors (a lint comment for a rule that is not loaded); corrected; passes inside `pnpm pre-pr` |
| `astro check` | 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr`, complete, after the last code change | 68 passed, 0 failed, 0 skipped; it includes the API typecheck |
| API tests and contract tests | not run: nothing under `apps/api` changed |
| docs search | the page's name corrected in 6 files |

## Seen red

- `ApprovalsInbox.address.test.tsx`: 17 of its first 26 tests failed before the change. Five more were written after the review; four failed for the right reason at once. The fifth failed first for a wrong reason (its refused answer went to another request), was corrected, and then failed rightly with the fix taken out.
- `approvalsPageNames.test.ts`: all 184 failed on the old texts, and 16 more for the two keys found by the review.
- The link tests were written beside the code. They were shown red afterwards by breaking `ApprovalNames.tsx`: 7 failed.
- `ApprovalsInbox.ssr.test.tsx` passed before the change too: it guards, it proves no fix.

## Review

Review run: in-session reviewer subagent. Seven findings.

- Fixed: a link followed from another order lost its scroll; the same link followed twice did nothing; the number of loaded requests was lost in three cases; two link texts were missed; a wrong French preposition.
- Left, with lines above: the device list of a removal, the details of diagnostic access, the address written on every key.
- Not taken: keeping the link while the person types. The late answer would erase the typed search.

## Not verified

- No run against a real API or with real data.
- The Playwright specs that open /approvals were read, not run. They use test ids that did not change, so none was adapted.
- The translations were not read by native speakers.
- The whole web suite and the API unit suite were left to CI.

## Refused calls

None.

## Decisions for the owner

1. A link to one request wins over a filter in the same address. Recommend: keep; the person followed the link to see that request.
2. "Load more" is remembered for Back and reload, and is not part of a copied link. Recommend: keep.
3. Switching the organization in the header still resets the filter of this page. Recommend: keep.
4. Device names in a software removal become links in the chat card too if the lines above are taken. Recommend: take them.

## Release note

On Action approvals, the organization filter, the search and the order now stay when you open a record and go back, reload or share the link. The organization, ticket and device of a waiting request open their records, and links elsewhere call the page "Action approvals".

## Pull request text

Title: `fix(web): approvals keep their filter in the address, and the names open their records`

````markdown
## Summary

- The organization filter, the search and the order of Action approvals stand in the address, beside the request that a link names. Back, a reload and a copied link show the same list; Back and a reload also bring back what "Load more" had loaded.
- The organization, ticket and device of a waiting request open their records, for a person who may open them. This covers the card, a group's header, the review over several organizations and Recent.
- Texts that open Action approvals, or the Approvals tab of AI governance, call the page by its name in all 8 languages. The docs do too.

Every existing form of `#intent-<id>`, `#approval-<id>` and `#proposal-<id>` goes on working, alone or beside other keys. A request that a link names is shown even when a filter in the same address would hide it.

## Linked Issues

Refs #14905

Still text: the device names in a software removal card, the names in the details of diagnostic access, and the target on the status card of a request that the person cannot decide.

## Merge Danger

**Door:** two-way

**Blast radius:** the Action approvals page; elsewhere only texts

## Type of Change

- [x] Bug fix

## UI coherence

Page type: list (existing page). Shared parts: `useHashParam`, `usePageHistory`, `EntityLink`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New nouns: none.

## Testing

- [x] Added new tests: the address and every form of a link, the names as links and as text, server rendering, and the page names in 8 languages
- The changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source from disk: 690 of 690 files, 12,976 tests passed
- `astro check`: 0 errors
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped
- Browser, with made-up answers in place of the API, at 390, 1024 and 1280 px: no sideways scrolling; filter, search and loaded requests are there after Back from a ticket; a linked request is scrolled to and marked
- Review run: in-session reviewer subagent

## Not verified

- No run against a real API
- Playwright specs not run; they use test ids that did not change
- Translations not read by native speakers
- The whole web suite and the API unit suite are left to CI

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCyHUHCXRH8Rp3nps3
````

## Closed or open

- S24: **open**. The device names in a software removal card, the names in the details of diagnostic access, and the target on the status card are still text; the filter, the links in the address and all other names are done.
- The words: **closed**.
