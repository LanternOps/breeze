| Point | State | In short |
|---|---|---|
| **N11** The technician role has no remote access, and the advice leads to a dead end | **fixed now** | The invitation shows the description of the chosen role under the field. The refusal at Connect, in the browser session and from the API says that a built-in role cannot be changed, and to clone it, add Remote Access and assign the copy. The sentence for `remote-access.mdx` is below. |
| **N23** Help opens the wrong page | **fixed now** | `/`, `/ai-risk` and `/operator` corrected; `/flows`, `/endpoint-messages`, `/onedrive` and `/ai-for-office` added. A test checks every target and every heading of the list against the files in `apps/docs`. |
| **N24** AI governance shows three tabs that refuse | **fixed now** | Analytics, Approvals and Denials are not drawn without `ai_sessions:read_all`. An address that names one shows the first tab with one line that says why. The sentences for `ai.mdx` are below. |

Branch: `fix/roles-help-first-weeks`, from `origin/fix/shared-parts-joined-23`. No pull request is open. No permission, role or route changed.

## Deviations

1. **Files outside the list.** `security.json` in 8 languages holds the one new line of N24. `W/devices/deviceActionsTable.fixture.ts` is a test table that holds the Connect sentence word for word; its one line follows the new sentence. New tests: `W/ai-risk/AiRiskDashboard.auditTabs.test.tsx` and `apps/web/src/locales/remoteAccessRoleCopy.test.ts`.
2. **The address of a refused tab stays as it is** (`#approvals`) while the first tab is shown. Back, reload and a switch of the organization then show the same thing, and the tab opens as soon as the role allows it.
3. **A refused tab reads the person's own permissions once more** (`/users/me`, the function that is there). The browser stores them, so somebody who was given the permission a minute ago would otherwise be refused until the next sign-in.
4. **While the permissions are not known**, a tab named by the address stays open and reads as before, so the server decides. The other two appear once the permissions are known.
5. **`/operator/tasks` has no entry of its own any more**: it opened the same page as `/operator`. The labels in the help panel follow the left menu: "AI Governance", "AI Tasks", "Flows", "Messages", "OneDrive", "Breeze AI for Office".
6. **`docsMapping.ts` has a new export, `docsTargets()`**, so that the test can read the whole list.
7. **The German sentence said "Remotezugriff"; the role editor says "Fernzugriff".** The sentence now uses the word of the editor, and a test compares the two in all 8 languages.
8. **Tests of `AiRiskDashboard` that had a person without permissions** now have one who may read the three tabs. What they check is unchanged.

Descriptions of built-in roles are **English only** (`A/db/seed.ts`, stored in the database). They are shown in English in all 8 languages.

## Checks

All on the final state of the branch. Nothing was red at the end.

| What | Files that ran | Result |
|---|---|---|
| `packages/shared`, the whole suite | 437 of 437 | 10,331 passed, 1 skipped |
| `apps/web`: every test that reads files from disk (233), and all of `settings`, `ai-risk`, `remote`, `locales`, `lib/i18n`, plus the table of device actions and the help store | 613 of 3,528 | 12,387 passed, 1 todo |
| `apps/api`: `routes/remote`, tunnels, the device routes with the launcher, users, roles, AI administration, and every contract test of the unit suite | 268 | 9,402 passed |
| `apps/api` integration tests that touch the remote routes, on a private database | 12 | 238 passed |
| Site scope coverage, which has a configuration of its own | 1 | 15 passed |
| `npx astro check` | 6,990 | 0 errors, 0 warnings |
| `pnpm pre-pr` | 70 checks | 70 passed, 0 skipped |

Not run: the rest of the web, API and integration suites, and the end-to-end tests. One reviewer read the finished difference; its findings were fixed in one round or stand under "Decisions" and "Lines for files of others".

### Seen red first

- **N23:** 11 of 220 tests: the wrong or missing pages, and exactly one missing heading, `/features/ai-agents/#ai-operator-preview`.
- **N11:** the form (2) and the page (1) without a description; the sentence in all 8 languages; the two French (Canada) sentences that differed; the API sentence (2); later the German word (1).
- **N24:** 7 tests: tabs drawn for a technician, no line, a read that is refused. Later 2: the line was not announced, and the permissions were not read again.
- The anchors that the help test makes were compared once with the slugger of the documentation site: 4,855 headings, 0 differences.

## To look at in a browser

Nothing was looked at in a browser.

1. `/settings/users` → Invite, as a partner administrator. Data: the built-in roles, one own role with a long description, one without any. Choose each: the description follows, no empty line stays, the window does not jump. Also at 375 px.
2. The same window with a screen reader: changing the role reads the new description.
3. A device → Connect, as a "Partner Technician". Data: one online Windows device. The sentence is longer now: look at the record page (visible text) and at the small button in the list (tooltip), also in German and at 375 px.
4. The browser session of the same device, same person: the refusal has the same sentence and does not overflow.
5. `/ai-risk` as a technician: Guardrails, Rate Limits, Proposals and Tool discovery are there, the three others are not.
6. `/ai-risk#approvals` as the same person: Guardrails with the line above it. Click Guardrails: the line goes. Back: it returns.
7. `/ai-risk#analytics` as a partner administrator, reload: the tab stays open, without a flash of Guardrails.
8. Help on `/`, `/ai-risk`, `/operator`, `/flows`, `/endpoint-messages`, `/onedrive` and `/ai-for-office`: the panel opens the page about it. Data: the features for messages, AI tasks and AI for Office switched on.

## Decisions for the owner

1. **Tool discovery refuses technicians too.** It asks for the same permission as the three tabs, but the decision named three. **Recommend: hide it too.** One word: add `"discovery"` to `AUDIT_TABS` in `AiRiskDashboard.tsx`. Script Proposals asks for `organizations:read`, which some roles do not have either.
2. **The description of "Partner Technician" does not mention remote access.** It reads "Access to assigned organizations, can execute scripts", so the new line under the field does not warn the person who invites. **Recommend:** add "no remote access" to it, or settle it with D6.
3. **The person who asked for a Microsoft 365 password reset is the only one who can reveal the password, in a tab that technicians cannot open.** It was so before. **Recommend:** a place for the reveal outside AI governance, as a task of its own.
4. **The window "Edit user" has the same role field without a description.** It was outside this brief. **Recommend:** the same line there; see below.
5. **The list of roles calls built-in roles "System".** The sentence says "built-in", as decided. **Recommend:** one word for both, in the list of roles.

## Lines for files of others

**`D/features/remote-access.mdx`**, near line 953, in place of the paragraph under "Access denied" when creating a session:

```mdx
The user's role does not include the `remote:access` permission. Of the built-in roles for partner staff, only **Partner Admin** includes it; **Partner Technician** does not. A built-in role cannot be changed. In **Settings → Roles**, select **Clone** on the role, add **Remote Access** to the copy, and save it. Then open **Settings → Users**, edit the person and choose the copy as their role. Giving somebody a new role signs them out everywhere, so they sign in again. If the person already has a custom role, add **Remote Access** to that role instead.
```

**`D/features/ai.mdx`**, line 197, in place of the sentence about the password reset:

```mdx
When an approved Microsoft 365 **password reset** executes this way, the technician who requested it retrieves the temporary password afterwards with a one-time **Reveal temporary password** action in **AI → AI governance → Approvals**. That tab needs the `ai_sessions:read_all` permission, which of the built-in roles only **Org Admin** and **Partner Admin** have. See [Identity Console → Retrieving a reset password](/features/identity-console/#retrieving-a-microsoft-365-reset-password).
```

**`D/features/ai.mdx`**, after the sentence "Navigate to it via **AI → AI governance** in the sidebar." (line 57):

```mdx
The **Analytics**, **Approvals** and **Denials** tabs show other people's AI sessions. They appear only for people whose role includes `ai_sessions:read_all`.
```

**`.github/scripts/path-reader-map.txt`**, so that a change of the documentation alone runs the new check. The scan in `ci-pr-selection.test.mjs` does not ask for it, because the test builds the path from a URL. Until the line is there, a renamed page or heading is noticed only by the next change of code:

```
packages/shared/src/utils/docsMapping.test.ts apps/docs/src/content/docs/*
```

**`W/settings/UsersPage.tsx`**, window "Edit user", if decision 4 is yes. Under the `edit-role` select, with `edit-role-description` added to its `aria-describedby`:

```tsx
<div aria-live="polite">
  {editRoleDescription && (
    <p id="edit-role-description" className="break-words text-xs text-muted-foreground">{editRoleDescription}</p>
  )}
</div>
```

with `const editRoleDescription = roles.find(r => r.id === (editRoleId ?? currentRoleId))?.description?.trim();`

## Release note

- The invitation shows what the chosen role is for.
- When a role has no remote access, Breeze now says how to get it: clone the built-in role, add Remote Access and assign the copy.
- Help opens the right page on the dashboard, AI governance, AI tasks, Flows, Messages, OneDrive and Breeze AI for Office.
- AI governance no longer shows Analytics, Approvals and Denials to people whose role cannot read them.

## Pull request text

**Title:** fix(web): roles explain themselves, help opens the right page, and AI governance hides tabs a role cannot read

**Body:**

Refs #14905

Three things that stop people in their first weeks.

**Roles.** The invitation shows the description of the chosen role under the field. Connect, the browser session and the API used to say "Ask an administrator to add it to your role", which fails for a built-in role because those cannot be changed. They now say to clone the role, add Remote Access and assign the copy.

**Help.** The dashboard, AI governance and AI tasks opened a page about something else; Flows, Messages, OneDrive and Breeze AI for Office opened the front page of the documentation. A test now checks every target and heading of the list against `apps/docs`. It found one heading that did not exist, which an older test had fixed as correct.

**AI governance.** Analytics, Approvals and Denials ask for `ai_sessions:read_all`, which technicians and viewers do not have. They are no longer drawn for them. An address that names one shows the first tab and one line that says why, after asking once whether the stored permissions are out of date.

No permission, role or route changes. No migration. No new setting.

Page type: `/ai-risk` stays an overview with its own tab strip. This adds no table, overlay, tab strip, search box or formatter.

**Checks**

- `packages/shared`: 437 of 437 files
- `apps/web`: 613 files, among them every test that reads files from disk
- `apps/api`: 268 unit and contract files, 12 integration files and the site scope coverage
- `npx astro check`: 0 errors; `pnpm pre-pr`: 70 passed
- Not looked at in a browser yet

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburwTAJALbHCL8LrDbA
