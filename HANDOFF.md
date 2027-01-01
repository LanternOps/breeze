# Keyboard and screen reader: custom fields, variables, single sign-on, connected apps

Code: branch `fix/keys-people-and-fields`, from `origin/fix/shared-parts-joined-24` (`a190ca14fc`). No pull request is open. Nothing under `apps/api`, no migration.

| Point | Where | Result |
|---|---|---|
| S13 | `CustomFieldsPage` (type) | **Fixed now.** Named group "Field Type", `aria-pressed` on each type. Pressing the chosen type again no longer empties its choices and limits. |
| S15 | `CustomFieldsPage` (choices) | **Fixed now.** "Label of choice 1", "Value of choice 1", "Remove choice 1: Small". After the bin the focus is on the bin of the next choice, after the last one on "Add Choice". |
| S17 | `TenantVariablesPage` | **Fixed now.** The reasons are read out from an alert that is in the page before the text comes; key, value and organization each carry their own reason. |
| S17 | `OrgAccessFields` | **Fixed now**, as far as this file goes: the reason is an alert and the description of the group around the picker. The search field is drawn by `AccessPicker`, which is not in "Yours": lines below. |
| S17 | `SsoProviderForm` | **Fixed now.** Name, issuer, email and display name attribute: `aria-invalid`, `aria-describedby`, `role="alert"`. The focus still goes to the first wrong field. |
| Decision | `SsoProviderForm` (client secret) | **Fixed now.** "Show client secret" / "Hide client secret". The button had no name at all. |
| S23 | `SsoProviderList` | **Fixed now.** "Edit: <provider>", "Test: …", "Activate: …" / "Deactivate: …", "Delete: …". |
| S23 | `ConnectedAppsList` | **Fixed now.** "Revoke: <app>". |
| S24 | `SsoProvidersPage` | **Fixed now** with `useListFocus`: next row, else the row before, else the heading "SSO Providers". The row goes before the window closes here; that case is the one tested. |
| S24 | `ConnectedAppsList` (not named in S24) | **Was fixed already** by the shared list (`shared/list/ObjectList.tsx:886`); there is a test for it now. |
| S13, S15, S17, S23, S24 | all other files named there | **Left**: given out already or waiting, as the brief says. |

## Deviations

- **Controls that save.** Save of a custom field, of a variable and of a provider, "Test Connection" and Activate/Deactivate are `aria-disabled` with a guard in the handler while a request runs. Save of a provider is still `disabled` when it can never work (no possible owner, organization gone).
- **Variables:** the box with the reasons stands directly above Save now, not at the top of the drawer: on a small screen it was out of sight when Save was pressed.
- **Custom fields:** the same finding as S17 was true of this form (its reason was not read out), so it is fixed too. What the server refuses is read by the toast only, for Save and for Delete; the text still stands in the form or the question.
- **Custom fields:** the device types are a named group, and the one with the focus has a visible ring. They had none, because their boxes are hidden.
- Refusing twice for the same reason is read twice (custom fields, variables, and Enter again in a single sign-on field).
- **Tests of others changed**, only where a name or the kind of "disabled" is asserted: one line in `settings/readOnlySettings.test.tsx`. In my own older tests: the names of the row buttons, two checks of "disabled", and one check of the alert in the question before a delete.

## Checks

- **Web tests:** 508 files ran: every test file under `components/settings`, every web test that reads the source from disk, and two that use these pages. 507 files and 10,255 tests passed, 1 test failed: `questionsCloseAfterTheChange.test.tsx`, "device groups: a list read before a second change…". It fails in the same way on `a190ca14fc` without this work, and is about a page that is not touched here.
- **`npx astro check`** in `apps/web`: 6,994 files, 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 70 steps passed, 1 failed: the type check of `@breeze/api` was killed by the system (most likely out of memory), without a type error. Run alone afterwards (`tsc --build apps/api/tsconfig.tests.json`): exit 0, no errors.
- **API, contract and integration tests:** not run. No route or service was changed.

## Seen red

- 24 new tests before any change, all failing.
- The focus after Delete of a provider once more with the names in place and without `useListFocus`: three tests red because the focus was on the body.
- The fixes from the review: 4 tests red before.
- The Connected apps test was red for the name only; its focus part was right already.

## Review

One reviewer read the difference, one round. Five small findings. Fixed: a change elsewhere took the reason of a field away; a repeated Enter in a refused single sign-on field was silent; a refused delete of a custom field was read twice; a choice put back as it was counted as unsaved. Left: a repeated Save in the two forms with `OrgAccessFields` is silent, since the reason is counted in files of others (lines below).

## To look at in a browser

Nothing of this was looked at in a browser or with a real screen reader.

1. /settings/sso with three providers: Delete the middle one by keyboard. The ring is on Edit of the next one. Delete down to none: the focus is on "SSO Providers", and Tab goes on from there.
2. /settings/sso, two inactive providers: press Activate by keyboard. The focus stays on the button, whose name becomes "Deactivate: …". Once more with the list sorted by status, where the row moves.
3. /settings/sso, Add provider, empty, Save: the focus is in "Provider name" and the screen reader says the reason once. With a wrong issuer address the browser's own message comes first; that is as before.
4. /settings/sso, Edit: "Test Connection" by keyboard keeps the focus; the result is read out.
5. /settings/custom-fields, Add, type Dropdown, three choices: go over the types with Tab and hear which one is pressed; remove the middle choice; remove the last one. Tab through the device types and look for the ring, light and dark.
6. /settings/custom-fields, Add, Save without a name, at a width of 375 pixels: the reason stands above the buttons and is read once.
7. /settings/variables with no organization selected, Add, Save empty: three reasons above Save, read once; press Save again: read again.
8. /settings/users, Invite and Edit user, "Specific organizations" with none chosen, Save: the reason is read; no extra gap under the picker while there is none.
9. /settings/connected-apps with three apps: Revoke the middle one by keyboard.

## Decisions for the owner

1. **Edit in the rows of custom fields and variables is still only "Edit".** S23 does not name these pages, and a test of others (`lib/__tests__/siteLimitPages.test.tsx`) looks for the exact word. Recommendation: do it, one line each (below).
2. **Two apps of one name** (the same client registered twice) still sound alike in "Revoke: <name>"; the row shows the client id. Recommendation: leave it until somebody meets it.

## Lines for files of others

`settings/AccessPicker.tsx` (then `SiteAccessFields` can use them too):

```tsx
  /** The id of the text that says why the choice was refused. */
  errorId?: string;
  // on the search <input>:
  aria-invalid={errorId ? true : undefined}
  aria-describedby={errorId}
```

`settings/OrgAccessFields.tsx`, once that is in (this file is mine; it waits for the prop), on `<AccessPicker>`; the `aria-describedby` of the group around it then goes:

```tsx
            errorId={orgIdsError ? `${idPrefix}-org-error` : undefined}
```

`settings/SiteAccessFields.tsx:84`, in place of the plain `<p>`:

```tsx
          <p id={`${idPrefix}-site-error`} role="alert" className="text-sm text-destructive empty:-mt-2">{siteIdsError}</p>
```

`settings/UsersPage.tsx` and `settings/UserInviteForm.tsx`: a second Save with the same reason is not read, because the text does not change. In `UsersPage.tsx:315`, clear it first:

```tsx
      setEditOrgIdsError(undefined);
      requestAnimationFrame(() => setEditOrgIdsError(t('userInviteForm.validation.orgRequired')));
```

`UserInviteForm`: move the focus to `#invite-org-search` when `errors.orgIds` is the only error (the field is not registered, so the form library moves no focus).

`settings/CustomFieldsPage.tsx` and `settings/TenantVariablesPage.tsx`, if decision 1 is yes, on the action `edit`; `siteLimitPages.test.tsx:255` and `:498` then look for `Edit: Rack`:

```tsx
accessibleName: (field) => `${t('common:actions.edit')}: ${field.name}`,     // custom fields
accessibleName: (variable) => `${t('common:actions.edit')}: ${variable.key}`, // variables
```

`settings/SsoTestResult.tsx`: each of its two states is a `role="status"` of its own that comes with its text. One status around both, always there, would be read more surely.

Documentation: no line needed. No page describes these controls by the names that changed.

## Release note

Settings are easier to use with the keyboard and a screen reader: custom fields, variables, single sign-on and connected apps say what is chosen, what a button acts on and why a form was not saved, and the focus stays in the list after a provider is deleted.

## Pull request text

**fix(web): custom fields, variables, single sign-on and connected apps by keyboard and screen reader**

Refs #14905

**What changes for a person**

- Custom fields: the chosen field type is announced, and each dropdown choice has named fields and a named remove button. Pressing the chosen type again keeps what was entered for it.
- A form that is not saved says why: the reason is read out and belongs to its field (custom fields, variables, single sign-on, the organizations of a user).
- Single sign-on and connected apps: each row button names what it acts on, such as "Delete: Okta".
- After a single sign-on provider is deleted, the focus is in the next row, or on the heading when the list is empty.
- The button beside the client secret says whether it shows or hides the secret.
- Save, Test Connection and Activate keep the focus while their request runs, and a second press sends nothing.

**How**

`aria-pressed` in named groups; `aria-invalid`, `aria-describedby` and alert regions that are in the page before their text; `useListFocus` around the list of providers; `aria-disabled` with a guard in the handler in place of `disabled`. Five new texts in all eight languages. Web only: no API change, no migration.

**Tests**

Key presses with `userEvent` and a look at `document.activeElement` in `SsoProvidersPage.keyboard.test.tsx`, `TenantVariablesPage.keyboard.test.tsx` and `CustomFieldsPage.keyboard.test.tsx`, and new cases in the tests of the other changed files.
