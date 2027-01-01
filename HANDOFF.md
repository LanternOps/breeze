# Tool sources and connections: each card says what happened and what to do next

Branch: `fix/tool-sources-and-connections` (from `origin/fix/shared-parts-joined-28`). No pull request is open.

| Point | Result | What it is now |
|---|---|---|
| C1 | fixed now | The page of a new source says "Looking for tools…", reads again quietly with a growing pause for about four minutes, then shows the tools, or "Not finished yet." with "Look again". A screen reader hears the change and the number of tools. |
| C2 | fixed now | A completed discovery always leaves the source Active. Its page names the enabled tools that are gone. A tool that is gone is still marked removed and switched off, exactly as before. |
| C3 | fixed now | "Connected Apps" says that OAuth sign-in is switched off on this server and to ask the server administrator. A platform administrator gets the name of the setting, `MCP_OAUTH_ENABLED=true`, and the page of the documentation. A check that failed for another reason says so and has "Retry". |
| C4 | fixed now | The button says "Re-consent" only when a tenant is stored with the connection, otherwise "Connect tenant". |
| C5 | fixed now | The note about MFA and both placeholders of the service-account key are translated in all 8 languages. |
| C6 | fixed now | Both cards use `connectionCard.notConnected` for "never made" and "removed". The error state with one "Retry" was there already in both; the spinner is now the shared loading state. |
| C7 | fixed now | The backup providers use the shared read and its states: loading, no permission, failed with one "Retry", and "could not refresh" over the list that is kept. "Add" appears only after the list was read. |

## Deviations

1. **The saved state for C2.** There is no field for "works, but a tool is gone". The nearest existing one is `tool_sources.last_error` on a source whose status is `active`. It holds a fixed note with the names of the tools. The next completed discovery clears it. No migration.
2. The button says "Retry", the word of the shared error state, not "Try again".
3. "Re-discover" keeps its wait of one minute and its "Check again". Only the first discovery has the long wait. An edit that starts a discovery is now followed on the page too.
4. A source that was never discovered and is older than ten minutes shows "Not finished yet." at once. Otherwise every visit to an old, never finished source would look like a running discovery.
5. After "Disconnect", or when the consent was revoked, the Microsoft 365 read card now also says "Connect tenant", because no consent is stored then. One existing test expected "Re-consent" and was changed.
6. Two existing discovery tests expected the status `error` for a gone tool. They now expect `active` and the note.
7. An answer of the backup providers that holds no list counts as a failed read. It used to look like "no providers".
8. The placeholder that is an address under `example.com` stays as it is; it is not a text.

## Checks

| Check | Result |
|---|---|
| Web tests: every test that reads files from disk (218 files), and the folders `shared`, `auth`, `toolSources`, `integrations` | 438 of 3544 files ran, 438 passed; 8540 tests passed, 1 todo |
| Web tests again after the last commit: `toolSources`, `integrations`, `shared`, `lib/i18n`, `locales` | 256 of 3544 files ran, 256 passed; 4853 tests |
| `npx astro check` in `apps/web` | 7019 files, 0 errors, 0 warnings |
| API tests: the tool source services, routes and worker, the contract tests of the unit configuration, and the tests next to them about what an agent may call | 253 of 8999 files ran, 253 passed; 8635 tests |
| API integration tests against a real database: `toolSourcesPartnerRls`, `endedJobReplaced`, `flowRunnerEndToEnd`, `flowBuiltinsEndToEnd`, `actionIntentsImmutabilityTrigger` | 5 files ran, 5 passed; 102 tests |
| API `test:rls-coverage` | 1 file, 117 tests passed |
| `pnpm pre-pr`, with the API type check in it | 71 passed, 0 failed, 0 skipped |

The first run of the API type check alone stopped because it ran out of memory with a limit of 8 GB. With the limit that CI uses, which `pnpm pre-pr` sets itself, it passed. The full web suite, the full API suite and the other integration tests did not run.

### Seen red first

- `discovery.test.ts`: 2 failed, 26 passed (`expected 'error' to be 'active'`).
- Five web files (`McpUrlCard`, `M365CustomerGraphReadCard`, `M365Integration`, `GoogleWorkspaceIntegration`, `BackupProvidersIntegration`): 14 failed, 193 passed. The reasons: no "Not connected", no "Connect tenant", no reason when OAuth is off, no "Retry", "Add" offered too early, English text in other languages.
- `ToolSourceDetail.test.tsx`: 8 failed, 47 passed; after the review 2 more failed, 55 passed.
- Three new tests are guards and were never red, because the behaviour was right already: a gone tool "stays off until a person enables it", "shows a source from before this change…", and "says nothing on the sign-in page".

### Review

One reviewer read the finished difference, one round. Fixed: a source that never worked went silent after the wait of one minute; a sentence said that the other tools keep working even when there are none; a browser clock that is some minutes ahead; a text that a screen reader read twice. Not changed: the two decisions below, and the lines for `ToolSourcesPage.tsx`.

## To look at in a browser

Nothing was looked at in a browser.

1. **New source, tools arrive.** Data: a user who may manage tool sources, an MCP server that answers with a few tools, the worker running. Settings → Tool Sources → add. Expect "Looking for tools…", then the table without a reload.
2. **New source, nothing arrives.** Data: the same, the worker stopped. Expect "Not finished yet." with "Look again" after about four minutes. Press it with the keyboard: the focus stays in the box.
3. **A tool goes away.** Data: a source with two enabled tools; take one off the server; "Re-discover". Expect Active, and a notice that names the tool. The other tool can still be used in the chat, the gone one cannot.
4. **Connected Apps with OAuth off.** Data: a server without `MCP_OAUTH_ENABLED`; one ordinary administrator and one platform administrator. Expect the sentence for each. The sign-in page shows nothing about it.
5. **Microsoft 365, wrong tenant.** Data: onboarding switched on, two Microsoft tenants. Start the consent with the wrong one, then "Cancel, wrong tenant". Expect "Connect tenant". After a correct consent: "Re-consent".
6. **Connections never made and removed.** Data: one organization without a Microsoft 365 and a Google connection, and one where each was disconnected. Expect "Not connected" in both.
7. **Google in another language.** Data: a user with German, one without MFA. Expect the note and both placeholders in German.
8. **Backup providers cannot be read.** Data: block the request for the list in the browser tools. Expect one error with "Retry" and no "Add". Release it, "Retry": the list and "Add". Block it again and refresh: the list stays with a notice.
9. **Small screen.** Steps 1, 3, 4 and 8 at 375 px. Data: a source whose gone tools have long names. Nothing runs out of its box.

## Decisions for the owner

1. **How long is a gone tool named?** Now: until the next completed discovery; a later failed one replaces the note with its error. To keep it longer needs a field of its own, or the tools route must send removed tools to the page. **Recommendation:** keep it as it is.
2. **Sources that are already in "Error" from the old behaviour.** They stay there until somebody presses "Re-discover" once. **Recommendation:** no migration; the release note says it.

## Lines for files of others

**`apps/docs/src/content/docs/features/tool-sources.mdx`**, step 5 of adding a source:

> 5. Choose the availability (see below), then save. Discovery is queued immediately. The detail page says **Looking for tools…** and shows the tools as soon as it finishes. If it takes longer than a few minutes, the page says **Not finished yet** and offers **Look again**.

The same file, "Removed upstream":

> - **Removed upstream** — the server no longer lists it. It is switched off and cannot be re-enabled while it is missing. The source stays **Active**, and its page names every enabled tool that the last discovery found missing. If the server offers the tool again, it comes back switched off.

The same file, "Troubleshooting", a new point:

> - **A source was in Error because one tool is gone** — this no longer happens. A source that is still in **Error** for this reason becomes Active with one **Re-discover tools**.

**`apps/docs/src/content/docs/features/mcp-server.mdx`**, after the line "Both cards resolve the URL…":

> If OAuth sign-in is switched off on the server, the card on **Connected Apps** says so instead of showing an address. Set `MCP_OAUTH_ENABLED=true` on the API server to switch it on.

**`apps/web/src/components/integrations/M365CustomerGraphActionsCard.tsx`**, about line 1006, has the same fault as C4. Its connection has `tenantId` too:

```tsx
{connection?.tenantId ? t("m365CustomerGraphActions.actions.reconsent") : t("m365CustomerGraphActions.actions.grant")}
```

**`apps/web/src/components/toolSources/DiscoveredToolsTable.tsx`** with the key `toolSources:tools.empty`: after a discovery that found nothing it still says that no discovery ran. Proposed English text: "The last discovery found no tools. Check that the provider offers some to this credential, then discover again."

**`apps/web/src/components/toolSources/ToolSourcesPage.tsx`**, about line 184: after saving, the whole page is loaded anew, so a warning that the discovery could not be queued can be lost. The new page then says "Looking for tools…" for about four minutes and offers "Look again". With `navigateTo` from `../../lib/navigation`, which `ToolSourceDetail.tsx` uses already, the warning should stay (not tried):

```tsx
void navigateTo(`/settings/tool-sources/${saved.id}`);
```

`ToolSourcesPage.test.tsx` about line 458 looks at the navigation and changes with it.

**The same file**, the status in the list: an Active source with a note in `lastError` shows only "Active". A small "tool missing" mark there would lead to the page that names it.

## Release note

- A new tool source now shows that Breeze is looking for its tools, and lists them without a reload.
- A tool source stays usable when its provider withdraws one of its tools. The page names the tool, and the tool stays switched off. A source that is in "Error" for this reason from before needs one "Re-discover".
- "Connected Apps" says when AI sign-in is switched off on the server and whom to ask.
- Microsoft 365 and Google Workspace say "Not connected" for a connection that does not exist, and Microsoft 365 offers "Re-consent" only when there is a consent.
- When the backup providers cannot be read, the page offers "Retry", and no longer invites you to add one before the list is known.

## Pull request text

**fix(integrations): each connection card says what happened and what to do next**

### What changes

- **Tool sources.** The page of a new source says "Looking for tools…" and reads again quietly with a growing pause. It ends with the tools, or with "Not finished yet." and "Look again".
- **Discovery.** A completed discovery leaves the source `active`, also when an enabled tool is gone. The names of the gone tools are kept in `last_error`, and the page shows them. The gone tool is still marked removed and disabled, so nothing more can be called than before.
- **Connected Apps.** With OAuth off, the card gives the reason and whom to ask. A platform administrator sees the name of the setting. A failed check has "Retry".
- **Microsoft 365 and Google Workspace.** "Not connected" replaces a word that read like a fault. "Re-consent" appears only with a stored consent. One note and two placeholders of Google are translated.
- **Backup providers.** The page uses the shared read states with one "Retry", and offers "Add" only after the list was read.

All new texts are in the 8 languages. No migration, no new setting, no new route.

### How it was checked

- Web: 438 test files passed: every test that reads source from disk, and the changed folders. `astro check` has 0 errors.
- API: 253 test files passed: tool sources and the contract tests. 5 integration files and the RLS coverage passed against a real database.
- `pnpm pre-pr`: 71 passed, 0 failed.
- Not looked at in a browser yet.

### After the merge

A source that is in "Error" only because a tool was gone becomes active with one "Re-discover".

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCQU2GcMWddAs7WAF8
