# Playbook runs, the webhook of a job and the catalog: handoff

Branch `fix/playbook-and-job-form`, from `origin/fix/shared-parts-joined-28`. No pull request is open.

| Point | Result | In short |
|---|---|---|
| P1 playbook run from a chat | fixed now | The device page shows it as "Started in a chat", with "Breeze does not record when a run in a chat is finished." and, when it may be opened, a link to the conversation. The clean-up keeps the state `cancelled` and stores "Started in a chat; its end is not recorded." |
| P2 secret of a webhook job | fixed now | Required, and the field says so. "Make one" fills in 32 random bytes from the browser's `crypto` (64 characters), to be seen and copied before the save. On a saved webhook job, empty keeps the present one, and the field says so |
| P3 field for `osvEcosystem` | fixed now | A choice with the ecosystems of OSV.dev, a hint, and "None" |
| P4 "Try again" in the list of organizations | left (the file is another one) | `organizations/OrganizationsPage.tsx` does not exist. Its successor has "Try again" on the full-page error already; only the banner above older rows has none. Exact lines below |
| P5 links of the device groups card | was fixed already | A group's row opens the device list of that group: `deviceGroupDevicesHref(groupId)` in `dashboardLinks.ts:431-437`, tested at `DashboardGroupsCard.test.tsx:139`. Only the empty state links to `/devices/groups`, which is right, because groups are made there |

## Deviations and limits

1. **Which runs count as "from a chat".** AI-triggered, no start, no steps, and a person or a conversation on the run. A run made through `POST /playbooks/:id/execute` stores exactly the same facts, so it is shown as "Started in a chat" too until the line for `routes/playbooks.ts` below is in. A run made by an outside AI client (MCP) is counted as a chat on purpose, without a link.
2. **Conversation of a run.** `execute_playbook` used to store a `conversationId` that the model itself named. It now drops that and stores the session that the server knows, for chats only. Older runs mostly have no conversation, so they have no link.
3. **The link.** It appears only after the row is opened and the server has confirmed that the person may open the conversation. That question reads the whole conversation; there is no lighter one. A conversation opens only for the person who held it and only while it is active.
4. **Saved webhook job without a secret** (old rows). The form accepts an optional `webhookSecretStored`, but the edit page is not in "Yours" and does not pass it yet. Until then such a job is told "keep the present one", and the server refuses the save, as it does today.
5. **Ecosystem names** are from knowledge, not compared with the live service, which was not reachable from here. A stored value that is not on the list stays a choice and is saved unchanged.
6. **`adminActionRequests.test.tsx`** pinned the exact request of the catalog form. It now expects `osvEcosystem: null` too.
7. The text of the key `automationForm.fields.webhookSecret` changed (no "optional") and `automationForm.placeholders.webhookSecret` is removed, in all 8 languages.

## Checks

| Check | Result |
|---|---|
| Web: devices, automations, admin, locales, i18n, `lib/__tests__`, and every test that reads the source from disk | 771 files of 771 ran. 769 passed; 2 files had 5 failures: 2 tests pinned the old catalog request (corrected), 3 were new tests that were to be red at that moment |
| Web again after the last change: admin, automations, locales, i18n, `lib/__tests__`, playbook history | 204 files of 204 passed, 3969 tests |
| `npx astro check` | 7022 files, 0 errors |
| API unit: playbooks, retention, contract tests, and every test that reads the source from disk | 829 files of 829 ran (1 of them is skipped by its own condition): 825 passed, 3 failed, see below |
| API integration against a real Postgres: `playbookRetentionChatRuns` (new), `aiToolsPlaybookHistorySiteScope` | 2 files of 2 passed |
| API type check, `tsc --build apps/api/tsconfig.tests.json` | passed in all its parts, as a step of `pnpm pre-pr` (an earlier run of it alone was stopped for lack of memory and does not count) |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped; run with one variable of this session unset (see below) |

The 3 failed API files, none caused by this branch:

- `config/validate.test.ts`: a variable set on the machine of this session. With it unset, all 932 tests pass.
- `services/mcpGuidancePromptTools.test.ts`, "publishes every domain…": **fails on the base too** (run with the base's versions of the changed API files). `apps/docs/src/content/docs/features/ai-tools.mdx` does not hold the present text of the sensitive-data settings. Somebody has to bring that page up to date.
- `services/quotePdf.classicRegression.test.ts`: fails on the base too. It compares pixels; the likely cause is the fonts here (not proven).

Not run: the other integration suites (no table, no policy and no route changed), the full API unit suite (only the 829 files above) and anything in a browser.

### Seen red first

- `aiToolsPlaybooks.test.ts`: 4 new tests (a conversation named by the model was stored; the real one was not).
- `playbookRetentionChatRuns.integration.test.ts`: with the SQL changed to give always the old sentence, it failed on exactly the 3 chat rows.
- Web: 23 new tests, because the texts, the button, the field and the link were missing.
- After the review: 3 more (`********` accepted as a new secret; the copy held the blanks; a job known to have no secret was not asked for one).

### Review

One reviewer, one round, 7 findings. Fixed: the copy and its blanks, asterisks as a secret, the optional `webhookSecretStored`, the hint now says "smoke test" as the page does, 5 more ecosystems. In files of others, so written below: the REST runs, the start of a running run, the edit page, the documentation.

## To look at in a browser

1. Device page, playbook history. Data: a run that Breeze AI started in a chat, less than 2 hours old. It says "Started in a chat" with a muted icon and the sentence, no "Pending", no duration. Open the row as the person who chatted: the link "Open the conversation" opens that chat.
2. The same row as another person, and as somebody without the permission for AI chats: no link.
3. The same page with a chat run that the clean-up marked, one with the old sentence and one with the new: both look like step 1, with no red banner.
4. The same page with a run that an automatic process carried out, with steps: looks as before.
5. New job, "HTTP webhook", save without a secret: the field gets the focus and says why. "Make one", copy, paste it somewhere, save.
6. The same over plain HTTP, where the browser has no clipboard: the text says to copy by hand.
7. A saved webhook job: the field is empty, says that empty keeps the present secret, and saves without one. A call signed with the old secret still works.
8. Steps 5 and 7 at a width of 375 pixels: the two buttons go under the field, and nothing runs out of the page.
9. Third-party catalog (platform admin), add and edit: choose an ecosystem, save, open again: it is kept. Choose "None", save, open again: it is empty.
10. Third-party catalog with a stored ecosystem that is not on the list: it is shown and survives a save.
11. Steps 1, 5 and 9 with keyboard only and with a screen reader, and once in German.

## Decisions for the owner

1. **Should a run made through the REST route be told apart from a chat?** Recommended: yes, with the one line below.
2. **The tool `execute_playbook` tells the assistant to "update status as you progress", but no tool can do that.** Recommended: remove that half sentence (`aiToolsPlaybooks.ts:155` and `:299`) in a change of its own, together with the evaluation of the assistant, because it is text for the model. Left as it is here.
3. **Old webhook jobs without a secret.** Recommended: take the lines for the edit page below; no migration.

## Lines for files of others

**`apps/web/src/components/organizations/board/OrganizationsBoardPage.tsx`, line 611** (P4), in place of the `{error && <div …>{error}</div>}` banner:

```tsx
{error && (
  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
    <span>{error}</span>
    <button type="button" onClick={() => void fetchOrganizations()} className="font-medium underline">
      {t('orgBoard.actions.tryAgain')}
    </button>
  </div>
)}
```

The key exists in all languages.

**`apps/web/src/components/automations/AutomationEditPage.tsx`** (P2, old jobs without a secret):

```tsx
// after line 78
const [webhookSecretStored, setWebhookSecretStored] = useState<boolean>();
// after line 208, beside setWebhookUrl(...)
setWebhookSecretStored(triggerType === 'webhook' && (isPlainRecord(trigger.secret) ? trigger.secret.hasSecret === true : Boolean(trigger.secret ?? trigger.webhookSecret)));
// at <AutomationForm …>, beside webhookUrl={webhookUrl}
webhookSecretStored={webhookSecretStored}
```

**`apps/api/src/routes/playbooks.ts`** (P1):

```ts
// POST /:id/execute, line 330: a person or a script made this run, not the assistant.
// The column is free text, and the documentation names "manual" already.
triggeredBy: 'manual',

// PATCH of a run, after `updateData.status = body.status;`: a run that runs has a start
if (body.status === 'running' && !existing.startedAt && body.startedAt === undefined) {
  updateData.startedAt = new Date();
}
```

The `select` above the PATCH must then read `startedAt` too. Anyone who calls the route and filters on `triggeredBy: 'ai'` will notice the first change.

**Documentation**

- `apps/docs/src/content/docs/features/automations.mdx:77`: in place of "Optionally set a webhook secret for authentication.": "A webhook secret is required: type one, or choose **Make one**, and copy it before you save, because it is not shown again. On a saved job, leave the field empty to keep the present secret."
- `apps/docs/src/content/docs/features/playbooks.mdx:55`, added to the status: "A run that Breeze AI started in a chat shows **Started in a chat** instead, because Breeze does not record when it is finished."
- `playbooks.mdx:92`, `cancelled`: "Execution was cancelled by a user or system before completion, or Breeze AI started it in a chat and its end is not recorded".
- `playbooks.mdx:289`, in place of "The AI then monitors execution progress and updates step results as each step completes.": "The AI then carries out the steps in the conversation. Their results stand in the conversation, not in the playbook history." The sentence before it says that the AI calls the execute endpoint; it uses its tool, and Breeze adds the conversation itself.
- `apps/docs/src/content/docs/features/ai-tools.mdx`: out of date on the base, see "Checks".

## Release note

- A playbook run that Breeze AI started in a chat is now shown as "Started in a chat", with a link to the conversation when you may open it. Before, it stayed "Pending" and was later shown as cancelled.
- A webhook job says that it needs a secret, and "Make one" makes a strong one for you to copy. On a saved job, an empty field keeps the present secret.
- The third-party catalog has a field for the OSV ecosystem, which Breeze needs to look up known vulnerabilities for a package.

## Pull request text

**Title:** fix: playbook runs from a chat, the webhook secret and the catalog tell the truth

Refs #14905

**Playbook runs.** A run that Breeze AI starts in a chat is carried out by the assistant, so nothing records its start or its end. It stood as "Pending" for two hours and then as "Cancelled" with a reason that was not true. The device page now says "Started in a chat" and that its end is not recorded, with a link to the conversation for the person who may open it. The clean-up keeps the state and stores a true reason. `execute_playbook` stores the conversation that the server knows, not one that the model names. Runs that Breeze carries out itself are unchanged. No migration.

**Webhook secret of a job.** The form called it optional, and the server refused the job without one. The form now asks for it, can make a random one, and lets you copy it before the save. On a saved webhook job, empty keeps the present secret. What the server accepts is unchanged.

**Third-party catalog.** The form has a field for the OSV ecosystem, without which no vulnerabilities are looked up.

**Tested:** web tests of the changed folders and all tests that read the source, `astro check`, API unit and contract tests, two integration tests against Postgres, API type check, `pnpm pre-pr`. New texts are in all 8 languages.

**Known red on the base:** `mcpGuidancePromptTools.test.ts` (the page `ai-tools.mdx` is out of date).

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutAyHPkrULFtqYnkFU
