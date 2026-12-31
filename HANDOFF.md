# Handoff: organizations with their own AI default, and a question before a portal user is disabled

- **Branch:** `fix/settings-ai-default-orgs-and-portal-disable`, level with `origin/main` at the last push
- **PR:** none opened, as the brief asks. The text is below under "Pull request text".

## What the brief asked for

| Item | State |
|---|---|
| `orgOverrides` (id, name; sorted by name; at most 200; count unchanged) on each `defaults` entry | Done |
| Only organizations the caller can see are named; "and x more" for the rest | Done |
| Test with a person who has some of the partner's organizations | Done: the route answers 403 (it needs access to all organizations, as before), and the read model is tested with a narrower access |
| The switch-off question names surfaces and organizations from the same data | Done |
| The page uses the field; the guessing function is gone; an older server shows plain text | Done |
| "Disable" for a portal user asks first; button locked; a failure keeps the dialog open with the reason | Done |
| Enabling asks nothing | Done |
| `ContactsCard.tsx` and the organization record | Checked, no change needed: `ContactsCard` can give access and resend an invitation but not disable, and the record page shows `ContactsCard`, not the portal users editor |
| Texts in eight locales | Done |

## Deviations

1. The dialog speaks of **the account** ("This account can't be used to sign in ..."), not of the person, because the account is what the action changes.
2. A reason for a failed disable is shown in the dialog only, without a second toast.
3. When the server refuses a switch-off because the page was out of date, the page now reads the snapshot again quietly, so the question can name the organizations.
4. Small fix in the same component, found in review: a row's request that ends no longer unlocks another row whose request is still running.
5. If no organization can be named, the number is plain text, without "and x more".
6. No PR, so no review-summary comment and no `@strix-security review` comment.

## Checks

| Check | Result |
|---|---|
| API unit: registry view + `routes/aiModels` | 4 files, 377 passed |
| Integration (real Postgres): `aiModelsRoutes`, `offeringVerificationRoundTrip` | 2 files, 51 passed |
| API contract tests (`npx vitest run contract`) | 292 files, 9651 passed, 3 skipped |
| Web: AI models, portal users, contacts, organization settings, record page, locales, i18n, two lib guards | 82 files, 2028 passed (before the review fixes) |
| Web after the review fixes: portal users, locales, i18n, `src/lib/__tests__` | 108 files, 1894 passed, 1 todo |
| `pnpm pre-pr` | 63 passed, **1 failed**: the API typecheck was killed for lack of memory. Web and shared typecheck and both ESLint runs passed |
| Narrow API typecheck: the six changed API files and all they import | 0 errors |

## Seen red

- Registry view: 3 new tests (`orgOverrides` undefined). Route: 1 (called without the caller's access).
- Feature defaults card: 5 (no links, no "more", a list where plain text was due).
- Models card: 3 (no names from the snapshot, names from the wrong source, no re-read).
- Portal users: 5 new tests (no dialog), then 1 for the review fix, red for each of its two halves.
- For the registry view, feature defaults and models card, the first run failed on the test mocks. The old mocks were put back for one run to see each test fail for its own reason.
- Not seen red: the new integration tests (first run after the change), and the guards "enabling needs no question" and "shows nothing for a surface that no organization has changed", which describe behaviour that was already right.

## Review

Review run: in-session reviewer subagent. Three findings:
1. The first dialog text promised too much: reworded in all eight locales.
2. The test did not cover the whole text: it now checks the full sentence.
3. The shared lock between rows: fixed, with a test.

## Not verified

- The full API typecheck (out of memory): left to CI.
- The whole API unit suite, the whole web suite and the other integration suites: left to CI.
- No check in a browser, and no E2E run.
- The translations have not been read by native speakers.

## Refused calls

None.

## Decisions for the owner

1. Is "Reactivate" the right word in the question? It matches the button; the brief says "enable".
2. "Remove" in the same list still closes its dialog on a failure and shows a toast. It was outside this brief. Should it work like "Disable"?

## One private note for the orchestrator

File to look at: `apps/api/src/services/clientAiExchange.ts`.

## Release note

Partner AI settings now list the organizations that have their own default model, and name them before you switch off a model they use. Disabling a portal user asks for confirmation first.

## Pull request text

Title: `fix(settings): name the organizations with their own AI default, and ask before a portal user is disabled`

```markdown
## Summary

- **AI models page:** each default lists the organizations that have their own setting for it, by name and linked to their AI settings. `GET /ai/models` gives them in a new field, `defaults[].orgOverrides` (id and name, sorted by name, at most 200, only organizations the caller can see). `orgOverrideCount` is unchanged, and the page says "and x more" when the list is shorter. With an older server the number is plain text.
- **Switching off a model in use:** the question names the features and the organizations that use it, from the same data.
- **Portal users:** "Disable" asks first. The question names the person and says what happens to the account. The button is locked while the request runs, and a failure keeps the dialog open with the reason. Reactivating asks nothing.

## Linked Issues

Refs #15009, #14920

## Merge Danger

**Door:** two-way

**Blast radius:** the partner AI models page and the portal users list of an organization

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- API unit, registry view and `routes/aiModels`: 377 passed
- Integration on real Postgres, `aiModelsRoutes` and `offeringVerificationRoundTrip`: 51 passed
- API contract tests: 292 files, 9651 passed, 3 skipped
- Web, affected suites: 82 files, 2028 passed; after the review fixes, portal users, locales, i18n and lib guards: 108 files, 1894 passed
- `pnpm pre-pr`: 63 passed, 1 failed. The API typecheck ran out of memory; a narrow typecheck of the changed API files and their imports has 0 errors

**Not verified**

- The full API typecheck, the whole API unit and web suites and the other integration suites: left to CI
- No browser or E2E check
- Translations not read by native speakers

## Checklist

- [x] I have reviewed my own changes (in-session reviewer subagent)
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: no setting is added. Places where an AI default is configured: the same before and after.
- [x] UI coherence: no new page, list, table, filter or tab strip. Uses `ConfirmDialog`; 0 hand-written tables, overlays, tab strips, search boxes or formatters added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCmxatojYadkuR5wNh
```
