# Handoff: third round on #15017 (settings pages, with #15014)

Branch `fix/settings-true-results`, base `main`, not merged. It contains `origin/main` and #15014 (`fix/settings-no-silent-loss`) through merge commits, and merges after #15014. That branch was not changed.

## How each conflict was solved

| File | Solution |
|---|---|
| `OrgBrandingEditor` | #15014's version as it is: no form and no Save before the read ended or after it failed. The own Save guard is dropped. |
| `OrgEventLogSettings` | #15014's version as it is: error with Retry, a late answer is dropped. The own error branch is dropped. |
| `OrgNotificationSettings` | #15014's draft form (a save sends only what was changed, no SMTP password field). On top of it: the note that the settings are not used yet, no Slack test button, empty fields where nothing is stored, the partner's value in a locked field. A field locked after it was edited is not sent. |
| `OrgSettingsPage` | Both: the partner's notification values and the partner's security values are read. |
| Tests | Both sides stay. Where two said the same, the stricter one: branding and event log failure tests are #15014's; the event log one also asserts what the own one did. The own test of a disabled password field is dropped, because the field is gone. One of #15014's tests now stores port 587 instead of relying on an invented default. |
| Locales (8) | `orgEventLogSettings.errors.load` is back, because #15014 uses it; `orgNotificationSettings.email.passwordNotStored` is removed, because nothing uses it. |
| `next-release-draft.md` | As on `main`; the lines are below. |
| `docsIndex.json` | Regenerated. |

The comment in `patternEngine.ts` has the wording that was asked for.

## Checks

| Check | Result |
|---|---|
| web: `src/lib/__tests__`, locales, settings, custom fields, billing, integrations, PSA | 7983 passed (523 files) |
| API: custom fields, tunnels, OpenAPI, process state, agent socket, and the suites #15014 touches | 2278 passed (49 files) |
| `npx vitest run contract` in `apps/api` | 9464 passed, 3 skipped (284 files) |
| `npx eslint` on every changed web and API file | no errors |
| `pnpm pre-pr` | 59 of 60 steps passed; `typecheck @breeze/api` was killed for lack of memory. The API sources and the 26 changed API test files were type checked on their own: no errors |
| `OrgNotificationSettings.test.tsx` on #15014's component | 4 of 16 fail: the note, the empty fields, the partner's value, the field locked after an edit |

`@strix-security review` was requested after the last push.

## Not verified

- No page was opened in a browser.
- No integration suite ran on a real database in this round.
- The new tests were not run again on the sources of `main` after this merge; the counts in the pull request body are from before it and say so.

## Release note

- **Organization settings say what happened** (#14919). Clearing an AI limit or setting the approval mode back to Default now clears it. "Resend" for a portal invitation says when the email was not sent. The Slack "Test" button is gone, because it sent nothing. Remote Access lists every site, links each open tunnel to its device and links to the policies of a site; the traffic column is gone, because traffic is not measured. Deleting a rule and closing a tunnel ask first, and every change there says how it ended. The Notifications tabs of an organization and of the partner say that their settings are not used yet. API: `PUT /ai/budget` accepts `null` for every field.
- **Partner settings keep what is typed** (#14919). An empty company name is refused at the field, dollar amounts and the IP allowlist can be typed without jumping, and the test message of a sending domain that is verified by a message is offered while the domain waits.
- **The rules of a custom field are checked** (#14919). Minimum and maximum length, the pattern and "Required" are now checked each time a value is written: on the device page, through the API, by an import, by a script and by the assistant. A stored value stays valid until it is changed. New rejection reasons: `too_short`, `pattern_mismatch` and `required`; `too_long` now also covers the field's own maximum. A new pattern with lookaround, backreferences, more than 500 characters or a repeat count above 255 is refused. The form has a field for the minimum length, and an import names the row whose rules cannot be saved instead of refusing the file. **Check scripts and integrations that write custom fields with these rules.**
- **A custom field for one organization needs that organization** (#14919). With all organizations open, the form asks which one. `POST /custom-fields` accepts `ownerScope` and refuses `organization` without an `orgId`.
