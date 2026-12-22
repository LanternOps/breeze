# Handoff: settings pages say "saved", "sent" and "connected" only when it is true

## Pull requests (base `main`, not merged, no issue closed)

| # | Branch | Content |
|---|---|---|
| [#15017](https://github.com/LanternOps/breeze/pull/15017) | `fix/settings-true-results` | Part 1 organization settings F1, F2 (text only), F5, F7, F8, F9, F11, F13; part 2 partner settings F1 (text only), F2, F3, F4, F6; part 3 custom fields F1 to F4 |
| [#15026](https://github.com/LanternOps/breeze/pull/15026) | `fix/settings-true-results-access` | Part 4: roles F1, F2; profile F1 to F3; API keys F1 to F3 |
| [#15031](https://github.com/LanternOps/breeze/pull/15031) | `fix/settings-true-results-integrations` | Part 5: integrations F5 to F11, F16; PSA F2, F4, F5. Part 6: access reviews F1 to F4; billing F3, F5; catalog F1, F2, F4, F5; variables F1, F2; users F1 |

None of the three contains a file of the "other work lands first" list.

Note: #15031 changes `services/psaAlertTicketing/config.ts` for Pause. It is not `psa.ts` or `services/psa/`, so it is not on the list; say so if it was meant.

## Held (branch pushed, no pull request, no comment, no Strix request)

- held: SSO F1, F2, F4, F5, `hold/settings-sso`, customers' providers with all organizations in view, no options without effect, the test says exactly what it tried.
- held: profile phone, `hold/settings-profile-phone`, `GET /users/me` also returns the last four digits of the phone used for text messages.
- held: tunnel device name, `hold/settings-tunnel-device-name`, `GET /tunnels` also returns the name of the device.
- held: webhooks F1, `hold/settings-webhook-test`, a test sends the data of the chosen event in the webhook's payload version, marked as a test.

All four are on `origin/main` and independent of each other and of the pull requests. Until `hold/settings-profile-phone` lands, the profile shows the text message factor without its number.

## Review

One in-session reviewer subagent per pull request.

- #15017: no blocking finding; five defects and two minor points, all fixed.
- #15026: 13 findings. Fixed, except: API key search and status are not kept in the URL, and `StateRegion` is not mounted on the roles, profile and API key pages.
- #15031: six findings, all fixed: the delete question missed scripts that use a secret variable; Resume creates tickets for recent open alerts (now said on the page, in the docs and the release note); connections that already read Paused stop at the upgrade (now in the release note); a default markup read during a distributor search was lost; an ended session read as "no variables"; the Pause help also showed where Pause stops nothing.

## Checks

| Check | #15017 | #15026 | #15031 |
|---|---|---|---|
| API suites named by the brief | 531 passed; 355 again after merging main | 225 passed; 259 again after merging main | 288 and 275 passed; 527 after merging main |
| Web suites of the pages, locales, guards | 2036 passed, 2 failed, both fixed; 1995 passed after merging main | 1351 passed; 917 again after merging main | 2022 passed; 2662 passed, 2 failed, both fixed; 4128 passed after merging main |
| `npx vitest run contract` | 9464 passed, 3 skipped | 9464 passed, 3 skipped | 9464 passed, 3 skipped |
| Integration suites, real database | custom fields: 153 passed | role inheritance, API keys: 57 passed | catalog, variables: 42 passed; Pax8, PSA alert tickets, variables: 49 passed |
| `pnpm pre-pr` | 58 passed, 2 failed: API type check (memory), web type check (one wrong prop, fixed, then 0 errors) | 59 passed, 1 failed: API type check (memory) | 59 passed, 2 failed: web lint (two stray comments, removed, then clean), API type check (memory) |
| API runtime type check and the changed API test files | no errors | no errors | no errors |

Hold branches: SSO API 324 passed, web 1070 passed; profile phone API 196 passed; tunnel device name API 221 passed; webhook test API 353 passed, web 686 passed. No contract suite, type check or `pre-pr` on them.

The integration suites ran against a locally installed PostgreSQL 16 with pgvector and Redis instead of `pnpm test-stack`, because the image registry refused the downloads.

## Seen red (new tests on the old sources)

- Organization settings: web 20, API 4. Partner settings: 12. Custom fields: API 12, web 11. Review fixes of #15017: API 4, web 3.
- Roles, profile, API keys (and SSO, now held): API 13, web 23.
- Integrations: API 7, web 19. Access reviews, billing, catalog, variables, users: API 14, web 61.
- Webhook test (held): API 2.

## Refused calls

- No GitHub write was refused.
- `pnpm test-stack up`: the image registry answered `429 Too Many Requests` for `redis:8-alpine` and `pgvector/pgvector:pg16`; retried once, same answer.

## Not verified

- No page was opened in a browser.
- The API type check of all tests in one program did not finish for lack of memory on any branch; the runtime half and the changed API test files were checked for the three pull requests. The hold branches had no type check.
- The whole API and web unit suites and the integration shards were left to CI. CI was still running at the handoff: #15017 had 71 checks passed, none failed and 3 running; the other two had just started.
- Translations were not read by native speakers.
- The PSA, Google, Microsoft 365, Pax8, EDR, backup and distributor changes were tested against stand-ins, never against the vendor.

## Decisions for the owner

1. **Notifications tabs** (organization and partner): nothing was removed or built. Both tabs say that the settings are not used yet; the partner note says that Pushover is used.
2. **PSA Pause** stops new alert tickets. Existing tickets are still updated and closed. After Resume, recent alerts that are still open get tickets. Is that catch-up wanted?
3. **"Auto-tax hardware items"** is applied to TD SYNNEX hardware imports only; Pax8 software imports stay taxable.
4. **Default markup** is also the first price in the distributor lookups of the quote editor.
5. **Custom fields:** a pattern matches anywhere in the value. Lookaround, back references and contradictory limits are refused on new rules; stored ones may stay. A request that names neither a scope nor an organization still creates a partner-wide field. The form has no input for the minimum length.
6. **Custom field import** in skip mode reports a kept value as skipped, also when the value in the file breaks a rule.
7. **Role clone** without a parent it may keep is still created, and lists the missing permissions.
8. **Profile:** text messages as second factor can be turned off there, not set up there.
9. **API key scopes** that open nothing are not offered, but the API still accepts them. `ai:execute_admin` is documented and not offered.
10. **SMTP password** field of the organization is disabled, because it was never stored. The policy block on Remote Access is a link to the site policies. The traffic column is gone, because no such value is sent.
11. **Variables:** the delete question covers the scripts the person can see, not software packages (it says so), and deleting stays possible when the check fails.
12. **Access reviews:** a review with yourself as reviewer sends no e-mail. Complete still uses the browser's own question.
13. **Webhook test (held):** the mark is `data.test`, and `data.details.test` in v2 alert data, whose contract allows no further top-level field. The AI webhook test is unchanged; it has no event to choose.
14. Search, page and order of the catalog and the API keys are not kept in the URL.
15. **SSO (held):** the API still allows a default role on partner-wide providers; the form does not offer it.

## Seen, not changed

- The event `migration.window_closed` is probably never published (read in the code, not run): `services/migrationWindows.ts` passes `<windowId>:<orgId>` as event ID, and `services/eventBus.ts` refuses an ID that is not a UUID.

private notes: yes
