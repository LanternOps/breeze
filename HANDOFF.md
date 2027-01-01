# Handoff: settings that nothing uses go off the pages

Branch: `fix/settings-without-effect` (pushed, level with `main` at the last check). No pull request was opened, as the brief asks.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Partner settings, Notifications | no code given: sender, reply address, mail server, Slack webhook and channel are stored and unused | fixed | The tab is called **Pushover** ("Default keys, sound and priority") and keeps its address `#notifications`. One line links `/alerts/delivery`, and the Sender Addresses tab for people who can see it. |
| 2 | Partner settings, Branding | no code given: the theme choice is stored and unused | fixed | Logo, tray icon, colors and custom CSS stay. |
| 3 | Organization settings, Notifications | no code given: the whole section is stored and unused | fixed | The section and its palette entry are gone. An old `#notifications` address opens General with one line that names `/alerts/delivery`. |

## Who writes and who reads each field (done before anything was removed)

Searched: `apps/api/src`, `apps/web/src`, `apps/mobile/src`, `apps/portal/src`, `apps/helper/src`, `ee`, `agent`, `packages`, by name and through whole settings objects that are passed on. The reviewer repeated the search independently and came to the same result. No field had a reader, so none had to stay.

| Field | Written by | Read by |
|---|---|---|
| `notifications.fromAddress`, `replyTo` | partner page, organization page, settings API | nobody. The fields of the same name in the mail code come from sender identities, ticket mail and billing addresses. |
| `notifications.useCustomSmtp`, `smtpHost`, `smtpPort`, `smtpUsername`, `smtpEncryption` | partner page, organization page, settings API | nobody. The mail transport reads the server's own configuration. |
| `notifications.slackWebhookUrl` | partner page, organization page, settings API | nobody sends with it. Only sealing at rest and masking touch it. |
| `notifications.slackChannel` | partner page, organization page, settings API | nobody. Alert delivery has fields of the same name that live on the channel. |
| `notifications.webhooks` | organization page, settings API (partner: API only) | nobody sends with it. Only sealing and masking touch it. |
| `notifications.preferences` (table per alert type) | organization page, settings API (partner: API only) | nobody. `users.preferences` is a different column. |
| partner `branding.theme` | partner page, settings API | nobody. The document theme comes from its own partner column. |
| `notifications.pushover*` (stays) | partner page, settings API | `partnerPushoverDefaults.ts`, `ticketNotifyWorker.ts`, the alert channel routes, the inheritance line |

Generic code that handles all settings alike still carries the fields: validation, the effective-settings merge, partner locks, and the settings catalog (where they are `unclassified`, so no badge is shown).

## Nothing stored is lost

- **Partner save:** the page sends only changed blocks, but the API replaces a changed `notifications` or `branding` block as a whole. The tabs therefore carry the removed fields along unchanged.
- **Masked values:** the Slack webhook goes back as the marker the page received, and the server puts the stored secret back for it. A webhook list goes back as its keyed markers, with the same result. The server neither clears nor stores a mask here, so the stop condition did not apply.
- **Proof:** `PartnerSettingsPage.unusedSettings.test.tsx` checks the exact request body of a Pushover save and of a branding save, and that Save is disabled when the page opens with stored values in the removed fields.
- **Organization:** nothing on the page writes `notifications` any more.
- **Locks:** `OrgSettingsPage` read the effective notification settings only for the removed section; that state is gone. The list of locked fields still goes to the other editors, which look only at their own fields.
- **One limit, as before:** if a script changes the webhook list while a partner has the page open, that partner's Pushover save is refused with "reload and save again". Nothing is lost.

## Pull request text

Title: `fix(web): settings that nothing uses go off the partner and organization pages`

```markdown
## Summary

- The partner settings no longer offer a sender, reply address, mail server, Slack webhook and channel, or a theme. Breeze stored them and nothing read them. The Notifications tab is now **Pushover** and keeps the Pushover defaults, which are used.
- The organization settings no longer have a Notifications section, for the same reason. An old `#notifications` address opens the first section, with one line that names alert delivery.
- What is stored stays stored: a partner save sends the removed fields exactly as they came. The API is unchanged and goes on accepting and returning them.

## Linked Issues

Refs #15009, #14905

## Merge Danger

**Door:** two-way. No migration, no API change, no stored value touched.

**Blast radius:** two tabs of the partner settings and one section of the organization settings

## Type of Change

- [x] Bug fix

## Settings rule 9

This adds no setting. Pages on which each concept was set, before and after:

| Concept | Before | After | Where it lives now |
|---|---|---|---|
| Sender and reply address of emails | 3 (partner Notifications, organization Notifications, Sender Addresses) | 1 | Partner settings, Sender Addresses |
| Own mail server | 2 (partner, organization) | 0 | The mail transport is part of the server's own configuration |
| Slack for alerts | 3 (partner, organization, alert delivery) | 1 | Alerts, Delivery |
| Webhooks for alerts | 2 (organization, alert delivery) | 1 | Alerts, Delivery. Event webhooks under Integrations are a separate feature. |
| Theme of the partner | 1 | 0 | Nothing used it |

Levels and resolvers do not change. The Pushover defaults keep their home (partner settings) and their resolver (`partnerPushoverDefaults.ts`).

## UI coherence

Page type: editor (settings). Shared parts used: `SettingsSectionNav`, `SavedSecretInput` and the existing note component. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. One hand-written table removed.

## Testing

- [x] Added new tests, each seen failing first except the two named below
- Settings, shared, `lib/__tests__`, i18n, locale and palette tests: 627 files, 11,265 tests passed, 1 todo. This includes all 198 web test files that read the source from disk.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped. It includes ESLint and `astro check` for web.
- Two tests passed on their first run: the refused and the later-left `#notifications` address. They were added after review for behaviour that already worked.

Left to CI: the rest of the web suite, and the API, agent, portal and end-to-end suites.

### Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- No save was made against a running API. The request body is tested, and how the server merges it was read in the code.
- Playwright was not run. No spec uses a removed control.
- The translations were not checked by native speakers.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9 and the UI coherence statement are above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburyPVMoewnJ8deegax
```

## Release note

Partner and organization settings no longer show sender, mail server, Slack, webhook, alert type and theme fields that Breeze stored but never used. Alerts are set up under **Alerts > Delivery**, and the partner's Pushover defaults are now on the **Pushover** tab of the partner settings.

## Decisions for the owner

1. **Stored secrets have no remove button any more.** A Slack webhook URL or an organization's webhook URLs stay sealed in the database, and removing one now takes an API call. This follows from "what is stored stays stored". Decide whether a later change should delete them.
2. **The tab is called "Pushover" in all 8 languages.** The brief asked for a title that says what is left. Its address stays `#notifications`.
3. **Palette words moved.** "sms", "teams" and "email notifications" pointed to the partner tab; they now find Alerts > Delivery, as "slack" already did. "theme" no longer finds partner Branding.
4. **The docs search of the AI is out of date.** `apps/api/src/data/docsIndex.json` is generated from the docs and still has the old text about the theme. It is under `apps/api`, so it was left. `npx tsx scripts/build-docs-index.ts` renews it.

## Review

Review run: in-session reviewer subagent. No correctness bug and no data loss found. Four low findings:

| Finding | Result |
|---|---|
| No test for a refused or later-left `#notifications` address | fixed, two tests added |
| `docsIndex.json` is out of date | left, decision 4 |
| `SavedSecretInput` has two options (`saved`, `disabled`) that no caller uses now | left, outside the files of this brief |
| A comment in `OrgDefaultsEditor.tsx` names the deleted component | left, the brief excludes that file |

## Checks

| Check | Result |
|---|---|
| Web tests after the last merge of `main` | 627 files of 627 passed; 11,265 tests passed, 1 todo |
| of these, tests that read the source from disk | 198 files of 198 ran and passed |
| `pnpm pre-pr`, complete, after the last code change and merge | 62 passed, 0 failed, 0 skipped (ESLint web, `astro check` web, docs typecheck) |
| Docs search for the changed controls | `branding.mdx` (theme) and `notifications.mdx` (where the Pushover defaults are) changed |
| Playwright | not run; no spec uses a removed control |
| API suites and contract tests | not run; no API file changed |

**Seen red first:** the partner page tests (title, missing theme, where things are set now), the organization page tests (section gone, old address, the line going away, the question before an edit is lost) and the palette test. In the partner page tests, the ones that open the Pushover tab first failed on its new title, so the removal of the single notification fields was not seen red on its own. The branding body test was green from the start: it guards what already worked.

**Refused calls:** none. One read-only command waited for an approval that never came and ended the first run; it was replaced.

**This branch** has more than one commit of its own, because the interim handoff was already pushed and nothing was force-pushed. Compared with the work branch it adds only this file.

## Pages to look at in a browser

| Page | State that shows the change |
|---|---|
| `/settings/partner#notifications` | a partner with stored sender and Slack values: only Pushover, Save disabled; with and without sending domains configured, for the second link |
| `/settings/partner#branding` | the grid of two colors and the logo, without the theme |
| `/settings/organizations/<id>#notifications` | General with the line above it; click General or another section and the line goes |
| the same address while another section has an unsaved edit | the question comes first |
| Command palette | "slack" and "sms" open alert delivery; "pushover" opens the partner tab |

Look at each at 390, 1024 and 1280 px.

## Not verified

Nothing was looked at in a browser, and no save was made against a running API.
