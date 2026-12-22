# UI coherence review

A review of every existing console page against the fifteen rules of
[`docs/agents/ui-coherence.md`](../../agents/ui-coherence.md). Read that file first: it holds the rules and their
tests (§1), the names (§2), the marks, costs and sizes (§3) and the acceptance scenarios (§4).

The plan, with the waves and their order, is
`docs/superpowers/plans/web-ui/2026-12-22-ui-coherence-page-review.md`.

This index has no status and no counts, so no area needs to edit it. Progress is in each area's inventory.

## Areas

Each folder has a `README.md` with one row per page, and gets one file per page as the pages are marked.

- [Devices](devices/README.md)
- [Alerts](alerts/README.md)
- [Tickets](tickets/README.md)
- [Scripts and automations](automations/README.md)
- [Patches and software](patches-software/README.md)
- [Configuration policies](configuration-policies/README.md)
- [Organizations and sites](organizations/README.md)
- [Dashboard and reports](dashboard-reports/README.md)
- [Security](security/README.md)
- [Monitoring and discovery](monitoring-discovery/README.md)
- [Backup](backup/README.md)
- [Billing](billing/README.md)
- [Settings](settings/README.md)
- [Administration and account](administration/README.md)
- [AI and Wisp](ai/README.md)
- [Remote access and leftovers](remote/README.md)

## Before you write anything

**Never describe a possible security gap**. These files are public, and so are issues, PRs, commit messages and
screenshots. If an action, a field or a page looks as if it lacks a permission, organization or site check:

1. Write nothing about it in the page file, the inventory, the PR, an issue or a commit. Do not write "withheld" or
   "see private note" either: that points at the page.
2. Give the mark the rule earns from its *other* evidence.
3. Report it privately to the maintainers, by the reporting route in `SECURITY.md`, with the file and line. An agent
   gives it to the person who dispatched it, in the private session, and stops there.
4. Do not test it on a hosted system, and do not fix it in the area's fix PR.

**No customer data.** Evidence comes from code or from a local stack with seeded data. No names of people or
customers, hosts, addresses or screenshots of real tenants.

## How to mark a page

1. Take a row that says `todo` in your area's inventory. Copy [`TEMPLATE.md`](TEMPLATE.md) to the page's file.
2. Read the page, its component, its tabs, its overlays and its five states. Do not mark a shared part again on each
   page: check that the page uses it.
3. Run each rule's *Test* question and fill in all fifteen marks.
4. Write a finding for every Partial and every Fail, with evidence, cost and size.
5. Update the row, the findings table and the scenarios in the area's inventory.

A marking pull request edits only its own area's folder. Fixes go in a separate pull request.

**File name.** The route without the leading slash, with `/` as `-` and without brackets or dots: `/devices/[id]` is
`devices-id.md`, `/` is `home.md`.

**Inventory columns.**

| Column | Values |
|---|---|
| Page | the route, then its page file under `apps/web/src/`. Link the route to its file here once that file exists |
| Type | List, Record, Editor, Overview or None of the four. Correct it if the component says otherwise |
| Marks in code | `todo`, `done` or `same as <page file>` |
| In the app | a date, `not run` or `blocked: <why>` |
| Open findings | a number, or `–` before the page is marked |

**Marks.** Pass, Partial, Fail or n/a.

- `n/a` needs a reason of a few words. **Pass** needs none, but the test of the rule was run.
- Rules 3, 5 to 10 and 15 cannot be settled by code alone. Mark what the code shows and leave "Checked" at `code`.
- Rule 4 covers words and formats: compare with the glossary (§2) and the shared formatters.

**Special cases.**

- **One file per component.** When several routes mount one component, one route has the page file and the others have
  a row "same as". Cover every route's state in that file. The ticket queue and the open ticket keep two files.
- **Administration pages** (the [administration](administration/README.md) folder) get rules 4, 9, 14 and 15 only.
  The other eleven are n/a.
- **A tool page** (chat, a remote session, the extension host) is none of the four types. Rule 13 is n/a there; say why.
- **A hub of tabs** has the type of the tab it opens on. Judge each tab against its own type, and write one line per
  tab where the marks differ.

## Evidence

- One finding, one fact, with `file:line` at the commit named on top, or a click path anyone can repeat on a seeded
  stack: page → control → what happened.
- Say which: **verified in code** or **verified in the app**. A guess is not evidence. Leave it out, or list it under
  "Not looked at".
- "Fail" for something that is *absent* names the search that found nothing.
- When the app contradicts a mark from code, the app wins, and the finding says so.

## Where a finding goes

| Finding | Goes to |
|---|---|
| A shared part fixes it: list, filter bar, record layout, state parts | that part's issue, as one line with the page and evidence |
| It belongs to this page | the area's one checklist issue, labelled `qa-sweep` |
| Cost A on an acceptance scenario (§4) | the same place, even when the size is L, and named in the pull request |
| It needs a spec (size L) | one issue of its own, linked from the checklist |
| It may be a security gap | privately, as above |

**A cloud reviewer files nothing.** It lists its findings in the pull request, grouped by where each belongs. The
orchestrator files them after the merge and puts the numbers in the files.

Order of work: cost A and size S first, then A and M, then B and S, then the rest.

## Pages that are not reviewed

### Redirects

- `pages/alerts/channels/index.astro`
- `pages/alerts/routing-rules.astro`
- `pages/alerts/rules/[id].astro`
- `pages/alerts/rules/index.astro`
- `pages/alerts/rules/new.astro`
- `pages/automations/[id].astro`
- `pages/automations/index.astro`
- `pages/automations/new.astro`
- `pages/policies/[id].astro`
- `pages/policies/compliance.astro`
- `pages/policies/index.astro`
- `pages/policies/new.astro`
- `pages/profile.astro`
- `pages/register.astro`
- `pages/settings/alert-templates/[id].astro`
- `pages/settings/alert-templates/index.astro`
- `pages/settings/filters.astro`
- `pages/settings/integrations/backup.astro`
- `pages/settings/integrations/communication.astro`
- `pages/settings/integrations/huntress.astro`
- `pages/settings/integrations/monitoring.astro`
- `pages/settings/integrations/psa.astro`
- `pages/settings/integrations/security.astro`
- `pages/settings/integrations/ticketing.astro`
- `pages/settings/organization.astro`
- `pages/settings/organizations/[id]/billing.astro`
- `pages/settings/organizations/index.astro`
- `pages/settings/security.astro`
- `pages/settings/system/deprecations.astro`
- `pages/settings/ticket-checklist-templates.astro`
- `pages/settings/webhooks/index.astro`
- `pages/snmp/index.astro`
- `pages/wisp/chat.astro`
- `pages/workspace.astro`

### Sign-in, public and error pages

They have no console shell, so most rules do not apply.

- `pages/404.astro`
- `pages/500.astro`
- `pages/accept-invite.astro`
- `pages/auth.astro`
- `pages/auth/connect-sso.astro`
- `pages/auth/mfa/setup.astro`
- `pages/auth/verify-email.astro`
- `pages/forgot-password.astro`
- `pages/login.astro`
- `pages/login/[slug].astro`
- `pages/oauth/consent.astro`
- `pages/oauth/consent/error.astro`
- `pages/quick.astro`
- `pages/register-partner.astro`
- `pages/reset-password.astro`
- `pages/verify/[token].astro`

## Check that no page is missing

Run this from the repository root. It prints nothing when every page file is listed exactly once, in an inventory or
in the lists above.

```bash
comm -3 <(git ls-files 'apps/web/src/pages/*.astro' | sed 's#^apps/web/src/##' | sort) \
        <(grep -rohE '`pages/[^`]+\.astro`' docs/testing/ui-coherence --include=README.md | tr -d '`' | sort)
```

A new page goes to one area, by its place in the sidebar. Delete the row of a page that was removed.
