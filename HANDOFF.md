# Handoff: settings and integrations keep stored values that could not be read

- **Pull request:** #15014, https://github.com/LanternOps/breeze/pull/15014
- **Branch:** `fix/settings-no-silent-loss`, one commit per area, then documentation and review fixes.
- **Second pull request:** none. The branch passes 1,800 changed lines without locales (about 4,000, of them about 1,700 in tests). It stays one pull request, because a split is optional and the areas share the locale files and the release note.
- **Held parts:** none. No file on the held list is changed, and neither are their services. The SSO and PSA parts are web only and work against today's API, so there is no `hold/settings-*` branch.
- private notes: no

## What was done

1. **Failed read, then Save.** No form without its own successful read, for the TD SYNNEX, UniFi, Microsoft 365, Google and Jira cards, organization branding and log forwarding, SSO providers and inherited role permissions. A blank Google key or Microsoft 365 secret keeps the stored one.
2. **Deletes and rotations.** "Delete expired" takes the organization in view and names the number and the organizations. A rotated expired key gets a new end date, shown. Disconnects, moving a backup account, archiving a billing profile, resetting an email template and service principal actions ask first. A repeated Link retries only the link.
3. **Ticketing.** SLA targets read hours and minutes or are refused at the field. Earlier inbound addresses cannot all be kept without a migration, so the question says which address stops and which always works.

API changes are additive; there is no migration.

## Review

Run: in-session reviewer subagent, one round. A first reviewer was stopped because it waited on a permission prompt; its replacement read the whole diff. Fixed:

- **High:** a late "Edit" answer (SSO, PSA) could make Save write one record's values onto another. The new tests showed the request going to the wrong record before the fix.
- **High:** an organization section save could put back an older value that another card had stored since. Each save now reads the stored settings first and changes one section.
- **Medium:** overlapping section saves; the text for "Unmapped (kept)"; Google requests now name the organization that the card was read for; the unsaved marker is per card.
- **Low:** the TD SYNNEX SFTP comparison base; selects locked while a link runs; late Edit or Clone on the roles page; stronger API tests for the kept key.

Left as is: `OrgSettingsPage` has no guard for an `orgId` that changes while mounted (its only page gives a fixed one); UniFi mappings can show the earlier state for a moment after a reconnect.

## Checks

| Check | Result |
|---|---|
| Web `src/components/settings` | 2,829 passed (184 files) and 1,433 passed (101 files) |
| Web integrations and billing | 1,050 passed (59 files) |
| Web guards, i18n and locales | 1,924 passed, 1 todo (105 files), after fixing the 7 failures of the first run |
| Web files changed after the review | 3,484 passed, 1 todo (194 files, with the guards again); `OrgSettingsPage` once more after its last fix: 62 passed |
| API contract tests (`npx vitest run contract`) | 9,464 passed, 3 skipped (284 files) |
| API enrollment keys, billing profiles, Google, M365, UniFi, roles, ticketing | 1,568 passed (30 files) |
| Integration on real Postgres: purge expired, billing profiles | 39 passed (2 files) on the final API code |
| Integration on real Postgres: `enrollmentKey*` with the purge suite | 16 passed, before the later areas |
| `pnpm pre-pr` | 58 passed, 2 failed (below) |
| Web typecheck | 1 error in `pre-pr`, a real one: edits of the organization defaults did not mark the page unsaved. Fixed with a test; `astro check` then reported 0 errors |
| API typecheck | **not passed here:** the test half ran out of memory; left to CI. The source half built, and the 6 changed test files have no type errors |

## Seen red first

- API: Google and M365 9; enrollment keys 8; billing profiles 3.
- Real Postgres: 3. One case is a caller with two organizations who chooses one.
- Web: integrations 25; organization, SSO and roles 12 and 4; enrollment keys 10; principals, billing and email 11; ticketing 6 and one missing module; review findings 9; the defaults marker found by the typecheck 1.
- The stronger "changed while verified" API tests: 2, by removing the condition.

## Not verified

- No page was looked at in a browser.
- Not seen red: "a section save refreshes the page without a remount", and the integration case that lists the organizations of a billing profile.
- The whole API unit suite and the whole web suite are left to CI.
- No real vendor account was used.
- The translations are machine-drafted.
- The CI of the pull request was still queued when this was written.
- Refused calls: none.

## Decisions for the owner

- **Inbound address history:** keeping every earlier address needs a migration and a uniqueness guarantee across partners. Wanted?
- **Unmapped backup account:** its devices are deleted at once. The question now says so; the behaviour is unchanged.
- **Enrollment keys:** with no organization selected, "Delete expired" preselects nothing and needs the explicit "All organizations". `expiredBefore` in the future is held to now.
- **Service principals:** enabling does not ask first and is offered to the owner only.
- **Microsoft 365:** a changed client id still needs its secret.
- **TD SYNNEX SFTP:** the region is always sent, because the route falls back to US without it.
- **UniFi, self-hosted:** a save deletes only mappings that were cleared by hand.
- **Log forwarding and SSO:** a save still sends all form values, after a successful read, because of how the routes take them.
- **Contract line:** a lost answer to "add line" cannot be told from a failure; that needs an idempotency key.
- **Organization settings:** each section save makes one more read. A route that merges one section would be cleaner.
- **Billing menu text** "Organization usage is unavailable." (`settings-billing.md` F2) was left; it is not in the brief.
