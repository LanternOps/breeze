Branch `fix/loose-ends-people-and-admin`, from `origin/fix/shared-parts-joined-32`. No pull request is open.

| Point | Result |
|---|---|
| 1. People: the reason of a refused choice | Fixed now |
| 2. Names of row buttons | Fixed now, for custom fields and variables |
| 3. Result of a single sign-on test | Fixed now in `SsoTestResult.tsx`. It has its full effect only with the two lines for its callers, below |
| 4. Role of a person, when editing | Fixed now |
| 5. AI governance, "Tool discovery" | Fixed now |
| 6. Trust queue: sign in again | Fixed now |
| 7. Toasts | Fixed now, (a) and (b) |
| 8. Alerts | Fixed now, both buttons |
| 9. Onboard and offboard a person | Was fixed already, in commit `f377132c38`: both launchers call `useMayStartIdentityRecipe()` (`StartRecipeForm.tsx:92`), which asks for `ai_agents:write` and `organizations:write`. `OffboardPersonLauncher.test.tsx:87` covers the person without `organizations:write` |
| 10. Two lines in a choice | Fixed now |
| 11. Custom fields in the documentation and the form | Left: the point is not right. The form asks for neither a help text nor a default value. There is no column for a help text. A default that was set through the API is kept by the form and shown on the Details tab of a device (`DeviceInfoTab.tsx:1724`), and `custom-fields.mdx:51` says so |
| 12. Documentation | Fixed now, index built again |

## Deviations

- Point 1: the focus also goes to the search field of the sites when that is the only error. It is the same gap.
- Point 2: `siteLimitPages.test.tsx` is not changed. It finds the rows by the text on the button, which is still "Edit". The new names are checked in the tests of the two pages.
- There is no file `CustomFieldForm.tsx`; the form is in `CustomFieldsPage.tsx`.
- Point 6: the line about the reason belongs to the alert that holds the button, so it is read with it. It is shown only where the window asks for a reason and the button is offered.
- Point 7: on screen, toasts keep the order in which they came. With the keyboard, error toasts come first when errors and others are on screen together, because they stand in two regions.
- Point 7: `BrowserDesktopPage.test.tsx` is not in my list. Three checks in it looked for no alert at all on the page, or for no element whose name starts with "toast". The regions are always there now, so the checks look for an alert with text and for a toast.
- Point 10: the closed field and its tooltip show "Name (email)" on one line; the two lines are in the list.
- Point 12: `setup-wizard.mdx` step 4 keeps its longer text of today. Only "expire in 24 hours" is replaced, because the lifetime can be set. In `ticketing.mdx` two more places quoted raw reasons that the page no longer shows; they now agree with the new sentence.

## Checks

| Check | Result |
|---|---|
| Web tests of the ten folders that changed, every web test that reads the source from disk (216 files), and every test that uses the toasts or the combobox | 1477 files of 3584 in `apps/web`: 1475 green, 2 red. 25,906 tests green, 5 red. All 5 are red on the base too, see below |
| `npx astro check` in `apps/web` | 7073 files, 0 errors, 0 warnings |
| API tests that read the documentation or its index | 8 of 8 files, 385 tests green |
| `packages/shared/src/utils/docsMapping.test.ts` | 1 of 1 file, 223 tests green |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| Chromium, a small page with the same two regions | Empty regions are in the accessibility tree; three mixed toasts keep their order on screen |
| One reviewer | Five findings. Two sentences in `ticketing.mdx` corrected. The single sign-on callers are under "Lines for files of others" (two findings), the order of the keyboard under "Decisions" |

The large run came before the last correction of two sentences in `ticketing.mdx`; the API and shared tests, and `pnpm pre-pr`, came after it. No route or service changed, so no integration tests were run.

Red on the base and here, with the lines that make them green under "Lines for files of others":
- `lib/__tests__/siteLimitPages.test.tsx`: 4 tests about channels
- `admin/LlmProviderCatalog.test.tsx`: 1 test, "a refused request is one alert"

## Seen red

The new and changed tests were run before any source was changed: 19 files, 15 red, 41 tests red. They were red for the missing behaviour (no description on the search field, no region before the text, the old button name, the tab that was still offered, the missing sign-in button, `disabled` in place of `aria-disabled`, one line in place of two), except seven in `siteLimitPages.test.tsx`: four are red on the base, and three came from a change of mine to that file that was wrong and is taken back.

Three old tests were changed after the code, because they held the old behaviour: `OrgAccessFields.test.tsx`, `AuditLogViewer.hash.test.tsx` and `BrowserDesktopPage.test.tsx`.

## To look at in a browser

1. **Settings → Users → Invite**, a company with two organizations. Choose "selected organizations", pick none, save twice with a screen reader on. The focus is in the search field and the reason is read both times.
2. **Settings → Users → Edit** on a person, two roles with a description and one without. Change the role: the description follows, and nothing overlaps at 375 px.
3. **Settings → single sign-on**, one provider that answers and one that does not. Test each twice with a screen reader on.
4. **AI → AI governance** as a person without `ai_sessions:read_all`. "Tool discovery" is missing, and the address with `#discovery` shows the same line as `#analytics`.
5. **Trust queue** as a platform admin whose session has no second factor, one waiting company. Suspend it: the window shows the button to sign in again and the line about the reason.
6. An **error toast with an action**, for example a bulk action that fails for some devices, in the light and the dark theme. The action can be read, and Tab reaches it.
7. A success toast with VoiceOver and with NVDA: it is read once. Then an error while a success is still shown: only the error is read.
8. **Alerts**, one active alert, slow network. Press Resolve with the keyboard: the focus stays, a second press does nothing, and the alert does not open. The same for "Show more" on a device with more alerts than one page.
9. **Audit log → filter by user**, a person with a long name and a long email at 375 px. Two lines in the list, one in the closed field. Then the organization choice of an invoice: it looks as before.

## Decisions for the owner

1. **Keyboard order of toasts.** Errors first when both kinds are on screen. Recommendation: keep it. A single region would have to read errors as politely as successes.

## Lines for files of others

**`settings/SsoProviderForm.tsx:803`** and **`settings/SsoProvidersPage.tsx:839`** put the result into the page only with the answer, so the region is not there before the text. Not run:

```tsx
// SsoProviderForm.tsx
<div className={connectionTest?.answer ? 'border-t pt-6' : undefined}>
  <SsoTestResult test={connectionTest?.answer ? connectionTest : null} unsaved={isDirty} />
</div>
// SsoProvidersPage.tsx
<SsoTestResult test={connectionTest} />
```

In the form, look at the distance that an empty `<div>` adds. In the window of the list, the waiting text still comes together with its region; the result after it does not.

**`lib/__tests__/siteLimitPages.test.tsx`** is red on the base, because the buttons of a channel got the name of the channel. Run on the base together with the next one, then 220 of 220 tests green:

```tsx
// line 233
button('Test: Ops mail'), button('Edit: Ops mail'), button('Delete: Ops mail'),
// lines 491 and 492
click('Edit: Ops mail')
click('Delete: Ops mail')
```

**`admin/LlmProviderCatalog.test.tsx:442`** is red on the base: the text is now inside the alert, not the alert itself. Run, green:

```tsx
expect(await form.findByRole('alert')).toHaveTextContent('Refused');
```

**`alerts/NotificationChannelList.tsx`**, the Test button, still goes `disabled` while it waits. Not run: `aria-disabled={isTesting || undefined}`, a guard on `isTesting` in its click handler, and `aria-disabled:opacity-50` in place of `disabled:opacity-50`.

Documentation: none.

## Release note

- Forms for people say why a choice of organizations or sites was refused at the search field, and the window "Edit user" describes the chosen role.
- Edit buttons of custom fields and variables carry the name of their row for screen readers.
- AI governance no longer offers "Tool discovery" to people whose role may not read it.
- The trust queue offers to sign in again when the second factor is missing.
- Notifications are read out reliably, and the action on an error notification can be read on red.
- Resolve and Show more keep the keyboard focus while they wait.

## Pull request text

**fix(web): loose ends in people, platform administration, alerts and their documentation**

Small ends that earlier packages left.

- **People.** The search field of an organization or site choice carries the reason of a refusal, and a second Save reads it again. In an invitation the focus goes there when it is the only error. "Edit user" shows the description of the chosen role. Edit buttons of custom fields and variables name their row. The result of a single sign-on test has one status region.
- **AI governance.** "Tool discovery" is hidden without `ai_sessions:read_all`, like the three tabs beside it.
- **Trust queue.** A missing second factor shows the button to sign in again, with a line that the reason must be typed again.
- **Toasts.** Two regions stay on the page, and toasts are drawn in them. The action of an error toast is readable on red.
- **Alerts.** Resolve and "Show more" wait with `aria-disabled`, so they keep the focus.
- **Choices.** An option can have a second line; the user filter of the audit log uses it.
- **Documentation.** AI roles, setup wizard, regional settings and support mail say what the product does.

Checked: 1477 web test files, 1475 green; the 5 red tests in the other two are red on the base as well. `astro check` and `pnpm pre-pr` are green. Not yet looked at in a browser with a screen reader.

Refs #14905
