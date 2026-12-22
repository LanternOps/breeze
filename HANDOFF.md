# Handoff: second round on #15026 (roles, profile, API keys)

Branch `fix/settings-true-results-access`, base `main`, not merged. `origin/main` was merged first; one commit per point. #15017 and #15031 were not touched in this round.

## Verdict per point

| # | Verdict | What was done |
|---|---|---|
| 1 | done | The window for a new, edited or cloned role shows the error with Retry in place of the permissions, keeps what was typed, and submits (button, Enter) only once the inherited permissions were read. |
| 2 | done | `POST /roles/:id/clone` takes `parentRoleId`, also `null`, with the checks of create; without the field it works as before. The window offers parents of the role's own scope. The second request carries no parent any more. When it fails, the window closes, the list shows the copy and the page says what it lacks. |
| 3 | done | With passkeys present the text message row says to remove those first, in place of "Disable". |
| 4 | done | `missingPermissions` is the inherited part of the source's own effective permissions. |
| 5 | done | One helper gives the status in the list, the details, and the answers to a change and a rotation. |
| 6 | done | "SMS codes are sent to your verified phone." when there are no digits; the step that turns SMS codes on does the same. |
| 7 | done | New integration suites `roleClone` (4 tests) and `apiKeyList` (2). `apiKeys.test.ts` uses the real columns of `api_keys` and `organizations` and compares the exact SQL. The counts in the PR body are new, and the controls are named. |
| 8 | done | `api-keys.mdx`, `users-and-roles.mdx`, the reader registry, `docsIndex.json`. |
| 9 | done | Retry repeats the page that was asked for. |

## Checks

| Command | Result |
|---|---|
| `cd apps/web && npx vitest run src/lib/__tests__ src/locales src/components/settings` | 5129 passed (318 files) |
| `cd apps/api && npx vitest run src/routes/roles src/routes/apiKeys src/services/role` | 339 passed (10 files) |
| `cd apps/api && npx vitest run contract` | 9464 passed, 3 skipped (284 files) |
| integration suites `roleClone`, `apiKeyList`, `roleInheritance`, `apiKey` on a real database | 63 passed (7 files) |
| `pnpm pre-pr` | 59 of 60 steps passed; `typecheck @breeze/api` was killed for lack of memory |
| `tsc --build tsconfig.src.json` and the changed API test files | no errors |

New tests on the sources of `main`: API 13 fail (and 3 older ones, whose mock follows the new join), web 29 fail and 2 controls pass, integration 6 fail.

## Decisions for the owner

- The window sends `parentRoleId` with the clone only when the person picked another parent (or none). An untouched parent is left out, so a parent the person may not assign still gives a copy without it and the list of what is missing, instead of a refusal.
- After a failed second request the window closes: submitting it again would make another copy.
- When SMS codes are no longer allowed and there are passkeys too, the row keeps the sentence about the administrator, because removing the passkeys would not help.
- The parent a role has now stays named in the field even when it is not one to pick.

## Not verified

- No page was opened in a browser.
- The new texts in the seven other locales were not read by a native speaker.
- The integration suites ran against a locally installed PostgreSQL 16 with pgvector and Redis, not `pnpm test-stack`.
- Left to CI: the whole API and web unit suites, all other integration shards, and the type check of all API tests in one program.

private notes: yes
