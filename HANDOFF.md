# Handoff: AI settings, tool sources and AI for Office

PR: #15559, https://github.com/LanternOps/breeze/pull/15559 (branch `fix/ai-settings-pages-say-more`, open, not merged)

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/ai-for-office` | F6: organizations cannot be read, filter says nothing | fixed | notice with Retry in Sessions, Usage and the template dialog; typed text stays |
| 2 | `/settings/ai-agents` | F2: link to a disabled or gone agent | was fixed already | `AiAgentsPage.tsx`: `linkedDisabled`, `linkedGone`, notice `ai-agents-linked-agent` |
| 3 | `/settings/ai-script-authoring` | F3: card does not name the organization | was fixed already | `ScriptAuthoringPage.tsx`: `script-authoring-org-name` |
| 4 | `/settings/ai-usage` | F4: stops at the newest 50 | fixed | the page already said so; "Load older" is new |
| 5 | `/settings/ai-usage` | F6: organization not named | was fixed already | `AiUsagePage.tsx`: `ai-usage-organization`, test "names the organization" |
| 6 | `/settings/tool-sources` | F1: "This organization only" | was fixed already | `ToolSourceForm.tsx` names it and offers it only with an organization chosen; tests "names the organization that…", "offers no single organization while all of them are in view" |
| 7 | `/settings/tool-sources/[id]` | F1: one failed read replaces the page | was fixed already | `ToolSourceDetail.tsx`: `refreshFailed`, notice `tool-source-refresh-failed`; test "keeps the page when one read fails…" |
| 8 | `/settings/tool-sources/[id]` | F2: discovery over a minute ends silently | was fixed already | `ToolSourceDetail.tsx`: `tool-source-still-discovering` and "Check again"; test "says after a minute that it goes on…" |
| 9 | `/settings/wisp-memory` | F3: Retract acts at once | fixed | question names the memory and keeps it |
| 10 | `/settings/wisp-memory` | F4: ignores the organization in the header | fixed | starts from it and follows it |
| 11 | `/settings/wisp-memory` | F5: choice not in a shared link | fixed | `org` or `user` in the hash |
| 12 | `/settings/ai-usage` | F5: whose conversation, cannot be opened | fixed in part; opening needs the API | the person is named and linked; a held-back title is no longer "Untitled" |
| 13 | `/settings/tool-sources/[id]` | F3: tools cannot be selected | needs the API | see below |
| 14 | `/settings/wisp-memory` | F1: raw program text | fixed | labels and values, no internal keys or record ids |
| 15 | `/settings/wisp-memory` | F2: device or person is not a link | fixed | device link needs `devices:read`; a device that is gone is named as such |
| 16 | `/ai-for-office` | F7: UTC days | fixed | local days |
| 17 | `/ai-for-office` | F8: session opens only by click | fixed | link `#sessions/<id>`, Back works |
| 18 | `/ai-for-office` | F9: "Active" where AI is off | fixed | the chip says that consent is given and AI is off |
| 19 | `/settings/ai-agents` | F3: "Run now" does not lead to the run | was fixed already | `AiAgentsPage.tsx`: toast action opens `/ai-agents/runs/<id>` |
| 20 | `/settings/tool-sources` | F2: no row actions | fixed | Re-discover, Edit, Delete; only for a source the person may change |
| 21 | `/settings/wisp-memory` | F6: stops at 500 | fixed | the page says so |

The tests named under "was fixed already" are in the suites below and passed.

## Needs the API

- **#13:** `POST /tool-sources/:id/tools/bulk` takes only a mode, no tool ids. An existing test rules out one request per tool.
- **#12, opening:** `GET /ai/sessions/:id` answers only the conversation's owner. The usage list also does not say what kind a conversation is, so the page cannot tell which of the viewer's own ones the chat page can open. No link is offered.
- **#21, beyond 500:** the memory list has no paging and no total.

## Left

- The tab strip of `AiForOfficePage` is still written by hand (it is in the baseline).
- Memories about tickets, quotes and similar records have no link; only devices and people do.
- Escape closes the edit form of a tool source without asking, in the list as on the source's own page. A click beside the form no longer does so in the list.
- A refused read of the organizations offers Retry beside its message.

## Review

Run: in-session reviewer subagent, nine findings, no blockers. Eight fixed (one in part, the Escape point above), one left (the Retry point above).
Fixed: a late flag, save or retraction closed what was opened meanwhile; a re-discovery from the list showed no result; the session address accepted a path; record ids shown as evidence; a German action was worded as a sentence fragment; a click beside the edit form discarded it.

## Checks, all on the final code

| Check | Result |
|---|---|
| `src/components/settings/` | 274 files, 4,616 passed |
| `src/components/toolSources/`, `clientAi/`, `shared/` | 115 files, 1,708 passed |
| `src/lib/i18n`, `src/locales`, `src/lib/__tests__` | 107 files, 1,856 passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |
| eslint, changed files | clean |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |
| docs search | `features/wisp.mdx` and `features/tool-sources.mdx` adapted |

The API contract tests were not run: nothing they read was changed.

**Seen red first:** Wisp memory 14 tests, AI for Office 12, tool sources and AI usage 12, review fixes 8. One test of this branch ("a link to a session opens it, and closing it…") failed when run alone, because it sent Escape to the document and not to the focused element. The test was corrected; the page was right.

**Refused calls:** none.

## Not verified

- Nothing was looked at in a browser, including the layout at 390, 1024 and 1280 px.
- Playwright was not run. No spec uses a changed control (`ai-budget-alerts.spec.ts` opens the usage page but uses other parts of it).
- The rest of the web suite is left to CI, whose result was not awaited.

## Look at in a browser

1. `/settings/wisp-memory`: an open memory of a device; Retract; the Organization tab with an organization in the header; 390 px, where the rows stack.
2. `/settings/tool-sources`: the row menu at 390 px and in the last row; Re-discover while it runs; Delete.
3. `/settings/ai-usage`: more than 50 conversations, "Load older"; the new User column at 1024 px.
4. `/ai-for-office#sessions`: open a session in a new tab, then Back; an organization with consent and AI off.

## Decisions for the owner

- "Load older" reads by position. When a conversation starts meanwhile, a repeated row is dropped; nothing is skipped.
- A person whose name cannot be read shows "Name not available", not an id.
- Re-discover from the list is followed for about a minute, like on the source's page, then a message says that it goes on.

## Release note

AI settings: Wisp memory asks before it retracts and shows memories in plain words, tool sources can be re-discovered, edited and deleted from the list, AI usage loads older conversations and says whose they are, and AI for Office sessions open by link.

## Round 2

Tip of the PR branch: `70266a7fff`. All ten points hold; `main` had not moved, so there was nothing to merge.

| Point | Result | Seen red first |
|---|---|---|
| 1. Edit undoes a newer change | fixed: Edit reads the source when the form opens (with loading and error states) and sends only changed fields. The source's own page uses the same form | yes: the old endpoint in the form, unchanged fields in the request |
| 2. Technicians tab | fixed: actions only where `ownerUserId` is the viewer; one line says that only the person can change their own memories | yes |
| 3. `nudge_feedback:` as subject | fixed: the prefix is internal, `content.summary` names it. The other places that write memories use `device:`, `instruction:` and `concern:` (known already), `work:` (shown as its words) or a key chosen to be read. The labels "Useful" and "Note" of feedback are translated now | yes |
| 4. Tab lost on an organization switch | fixed with `keepHashAcrossOrgSwitch`: keeps `tab`, leaves out `org` and `user` | yes |
| 5. Following a discovery | fixed: the source is read just before the request; when that read fails, no discovery starts and an error is shown. An edit that starts a discovery is followed, and neither that edit nor a rename saved meanwhile counts as the end | yes; the discovery that ended before failed when run alone |
| 6. Refused user list | fixed: no error after a 403; other failures still offer Retry | yes |
| 7a. UTC months on Usage | fixed: one line under the month range | yes |
| 7b. End of a local day | fixed in `lib/localDate.ts`: next local midnight minus 1 ms. The API key form and the PAM audit filter use the same helper and get the fix | yes: Santiago 2026-04-04 and Beirut 2026-10-24, each one hour short |
| 8. Session link without a UUID | fixed: shows the list, sends no request | yes |
| 9. Deleting a source that is gone | fixed: on 404 the row goes and a message says that it had already been deleted | yes |
| 10. Tests that notice nothing | added for every case named | these pass on the old code by nature. The code of each was taken out once, and its test failed each time |

### Checks on the final code

| Check | Result |
|---|---|
| `src/components/settings/` | 274 files, 4,626 passed |
| `src/components/toolSources/`, `clientAi/`, `shared/`, `pam/` | 130 files, 1,984 passed |
| `src/lib/i18n`, `src/locales`, `src/lib/__tests__`, `src/lib/localDate` | 108 files, 1,863 passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |
| eslint, changed files | clean |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |
| docs search | `features/wisp.mdx` and `features/ai-for-office.mdx` adapted |

A first run of the locale checks failed: the French "Note" is spelled like the English. It is "Remarque" now; no baseline was changed.

### Not verified

- The changes of this round were not looked at in a browser. Worth a look: Edit from a row with a slow or failed read, the switch of the organization on `#tab=org`, the new lines on Technicians and Usage.
- Playwright was not run; no spec uses a changed control.
- No second reviewer read this round.
- The rest of the web suite is left to CI, whose result was not awaited.

### Left, outside the ten points

- The source's own page (`ToolSourceDetail.tsx`) still compares a discovery with the source as the page last read it, and does not follow a discovery that an edit starts.
- `SendAgreementDialog.tsx`, `VulnBulkActionModal.tsx`, `S1ThreatList.tsx` and `auditFilterParams.ts` compute an end of day at 23:59 themselves. They belong to other pages and were not changed.
- An edit is followed when it changes the endpoint, the document address or the credential. When a colleague saved the same address first, the API starts nothing, and the row waits about a minute before it says that discovery goes on.

### Refused calls

None.
