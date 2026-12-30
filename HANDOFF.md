| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/fleet` | F4, a figure does not open what it counts | fixed | Policies, active policies, alerts, alerts by severity and groups open exactly the rows they count, also without the right to use AI. Patches, automations and reports link the page from their title only; deployments and maintenance windows have no link (see "Needs the API"). Asking Breeze AI stays in its own section with the same eight prompts. |
| 2 | `/fleet` | F5, fixes listed but not openable | fixed | Each run in a finding's history opens its panel: every device, linked, with its whole result. |
| 3 | `/fleet` | F7, evidence as cut raw text | fixed | Labelled values where the form is known; the whole raw text is one click away, no longer cut. |
| 4 | `/fleet` | F9, progress lost on reload | fixed | The open run is in the address (`&run=<id>`) and read again from the server. |
| 5 | `/fleet` | F10, overlay made by hand | fixed | The shared `Drawer`. The page header is `PageHeader`. |
| 6 | `/approvals` | F3, search and filter see only loaded rows | fixed | It says so, with the number loaded, in the filter, under it and when nothing matches. A search on the server: "Needs the API". |
| 7 | `/approvals` | F4, does not follow the header's organization | fixed | It says that all organizations are listed, with "Show only (organization)" when that one has loaded requests. |
| 8 | `/approvals` | F5, failed refresh | fixed | Says how old the rows are, with Retry. |
| 9 | `/approvals` | F6, Recent | fixed | Says that it holds the newest 20; the device, ticket and organization are linked. |
| 10 | `/ai-agents/fix-memory` | F3, fix name is plain text | scripts: was fixed already; playbooks: needs the API | Scripts link in `FixMemoryPage.tsx` (`EntityLink kind="script"`), since 380d885afe (#15421). |
| 11 | `/ai-agents/impact` | F1, top figures cannot be opened | needs the API | No list can be filtered to the rows these figures count. "Promotion-eligible" keeps its link. |
| 12 | `/ai-agents/impact` | F5, tiles are not the shared ones | fixed | `SecurityStatCard`; "How is this estimated?" now unfolds under the cards. The cards link nowhere until 11 is done. |
| 13 | `/ai-agents/runs` | F4, filters | organization: was fixed already; the rest needs the API | Organization filter in `RunsListPage.tsx`, since 589a644b66 (#15566). Trigger, verdict, device and date are not parameters of the list. |
| 14 | `/operator/tasks/[taskId]` | F2, Reveal opens AI governance in general | fixed | Opens the account's own entry in the approval history, or says that it is not in the list. |
| 15 | `/operator/tasks/[taskId]` | F3, stop or pause | needs the API | No route exists. |

- Branch: `fix/fleet-approval-and-agent-pages`, level with `origin/main` at the last push.
- Pull request: none, as the brief asks. Its text is below.

## Needs the API

- **Fleet figures (1):**
  - Deployments and maintenance windows: no page lists the rows that are counted.
  - Patches: the figure counts patches, the page lists them per device. The page links "devices with pending/failed patches" instead.
  - Automations and reports: the target lists hide or add some rows for some users, so only the page is linked, not the number.
  - "Non-compliant" counts results; no list shows them.
- **Approvals (6):** `/approvals/pending` takes neither a search text nor an organization.
- **Fix memory (10):** the answer has no playbook id.
- **Impact (11):** alerts judged, noise, triaged, drafts and fixes need a list filter by the same finished days and the same rule. "AI noise" on `/alerts` looks at the latest verdict only, so its number would differ.
- **Runs (13):** `/ai/agents/runs` needs `trigger`, `verdict`, `deviceId`, `from` and `to`.
- **Operator task (15):** needs a route to stop, and one to pause and resume.

## Decisions for the owner

1. **Stopping an operator task (15).** Recommendation: build Stop first, without Pause. Stop starts no further step, lets a running step finish, and lists what was already done. Pause needs a rule for approvals that expire meanwhile. Open question: may only the person who started the task stop it, or everyone who may start one? I recommend both the starter and administrators.
2. **`components/ai-risk/**` was changed** for finding 14, though it is not in the list of my pages. The link needs a target that can open one entry. It touches only which entry is open, the period and the status filter; no approval request changed.
3. **The baseline of `no-fixed-inset-overlay`** lost the fleet page, and the allowlist of `no-bare-hash-anchor` lost the impact band. Both tests demand it once a file is clean.
4. **The assistant's page context on `/fleet`** sends the count of alerts of every status as `activeAlerts`. Left, because it feeds the assistant. The right number is `data.alerts.active`, one word in `FleetOrchestrationPage.tsx`.

## Pages to look at in a browser

Each at 390, 1024 and 1280 px.

| Page | State |
|---|---|
| `/fleet` | Policies, alerts and groups present: follow each number. Also as a user without the right to use AI. |
| `/fleet`, open a finding | With evidence: labelled values, then "raw". With a run in its history: open it, reload, Back, Escape twice. |
| `/approvals` | An organization in the header and more than 25 requests waiting: the note, the loaded counts, a search with no match. |
| `/approvals` | API stopped after the first load: the age of the rows and Retry. |
| `/approvals`, Recent | A decided request with a device or ticket. |
| `/ai-agents/impact` | Any activity: the cards, and the explanation under them. |
| `/operator/tasks/[taskId]` | A new account with a password to reveal: "Reveal" opens its entry. In another organization: the entry is not found, then opens after switching. |

## Pull request text

Title: `fix(web): fleet findings, approvals and AI agent pages open what they show`

```
Refs #15008, #14905

**/fleet**
- The figures for policies, alerts and groups open the rows they count, for everyone. Asking Breeze AI is a separate control.
- A fix that ran opens from the finding's history and shows each device. The open run is in the address, so it survives a reload.
- The evidence is shown as labelled values; the whole raw text is one click away.
- The run panel is the shared Drawer.

**/approvals**
- Says when search and filter cover only the loaded requests, that all organizations are listed, and how old the rows are when a refresh failed.
- Recent says it holds the newest 20, and links the device, ticket and organization.

**/ai-agents/impact**
- The figures use the shared stat cards.

**/operator/tasks/[taskId]**
- "Reveal" opens the account's own entry in the approval history of AI governance, or says that it is not in the list.

Web only. New strings in all 8 locales. One sentence added to the Fleet Hygiene docs.

## Evidence
- `vitest run src/components/{fleet,approvals,ai-risk,aiAgents,aiOperator}`: 1646 passed
- `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx`: 3535 passed, 1 todo, 211 files
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped
- New tests were seen failing before each change.

Review run: in-session reviewer subagent

## Not verified
- Not looked at in a browser, so also not the layout at 390, 1024 and 1280 px.
- Playwright was not run. No spec uses a control that changed.
- The whole web suite is left to CI. The API suites were not run; no API code changed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEpRjMmWqMD3hzXHBr
```

## Release note

Fleet findings: figures open the rows they count, past fixes open with the result on each device, and an open fix survives a reload. Action approvals says what is loaded, whose requests are listed and how old they are. "Reveal" on an operator task opens the account's own entry.

## Review summary

Review run: in-session reviewer subagent. It found nothing severe.

Fixed, each with a failing test first unless noted:
- The "all organizations" note also showed while a third organization was filtered.
- After closing a run with Back, the finding's history was not read again.
- "Entry not in this list" showed although the list had not been read, and its reason did not cover a cut list.
- The link to an entry was lost when switching to the organization that has it.
- A failed second read of the history was silent; it now says so, with Retry.
- Focus was lost after "Show only (organization)".
- German "Wert" for a score, and a formal verb in Spanish (text only, no test).

Left:
- An old run can link a device that was deleted since; the device page then has to say so. The answer does not tell which devices still exist.
- After a reload with an open run, closing it does not put the focus into the finding's drawer (inferred, not tried). Tab and Escape should still reach it.
- The assistant's alert count (decision 4).
- Relative times on `/fleet` use the older English-only formatter, and the action of a run (`restart_service`) is shown as its code. Both were so before.

## Checks

| Check | Result |
|---|---|
| Tests of the changed folders | 1646 passed |
| `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, `pageFilterFieldLabels` | 3535 passed, 1 todo, 211 files |
| ESLint on the five changed component folders | clean, before the review fixes; `pre-pr` linted the changed files after them |
| `pnpm pre-pr`, with `astro check` for web and docs | 62 passed, 0 failed, 0 skipped |
| Docs search for renamed controls | none wrong; `fleet-hygiene.mdx` got one sentence on reload and history |
| Playwright | no spec uses a changed control; not run |

**Seen red first:**
- Fleet: 11 failed (no link, no dialog, nothing in the address, no button), and the evidence component missing.
- Approvals: 6 failed.
- Impact, operator link and the opened entry: 7 failed.
- Review fixes: 6 failed.

**Refused calls:** none.

## Not verified

- Nothing was looked at in a browser: no layout, focus or scrolling was seen on a real page.
- Playwright, the whole web suite and the API suites were not run.
- The translations were not read by native speakers.
