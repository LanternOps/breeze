---
tracking_issue: LanternOps/breeze#14905
---

# UI Coherence Review of Existing Pages — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to do one wave of this plan task by task. Read `docs/agents/ui-coherence.md` in
> full, this plan's rules, and your area. Do not read ahead into other areas.

**Problem.** `ui-coherence.md` has fifteen rules, and nobody has checked the pages that existed before them. We do
not know which pages fail, where it costs a technician time, or which findings one shared part would fix.

**Goal.** Every console page has one file with fifteen marks and evidence, every finding is filed once in the right
place, and small findings are fixed.

**Spec.** `docs/superpowers/specs/web-ui/2026-12-19-shared-filter-bar-record-layout-states-spec.md` §5, with
amendments A3 and A4, which win. The rulings are final. The review starts now (OD-8) and does not wait for the
shared parts, which are the first plan: `2026-12-22-shared-ui-parts.md`.

**Written against.** `main` at `6c074828ef`. "Verified" means the author read it there; "inferred" means it is a
conclusion to confirm.

## What exists

- 228 route files under `apps/web/src/pages`, 42 of them with a `[param]`, 47 under `settings/` (verified). The spec
  counted 227; `ui-coherence.md` §5 says 224.
- The lens (§3), the acceptance scenarios (§4) and the guard baselines in
  `apps/web/src/lib/__tests__/baselines/`.
- No folder `docs/testing/ui-coherence/` yet, and no page has marks (verified).
- Two sweep skills, `ui-qa-sweep` and `pre-release-sweep`, for running a stack and for the "fix small" rule.

**A correction to the spec.** It says the `no-orphan-pages` scan already detects redirects. That scan treats any file
containing `Astro.redirect(` as one. Several real pages contain it only as a guard for a missing id:
`devices/[id]`, `organizations/[id]`, `settings/sites/[id]`, `scripts/[id]`, `reports/[id]/edit`,
`reports/series/[id]`, `extensions/[name]/[...path]` and three `remote/` pages. And `automations/index` redirects from
a component, without that call. The lists below were made by reading each file, not by that scan.

## Rules for every wave

**Marking and fixing are separate PRs** (A3).

| PR | Contains | Runs |
|---|---|---|
| Marking | Only files in the area's own folder | All areas in parallel, after R0 |
| Browser step (R1 to R7) | Only the same folder: updated marks. Plus the "today" column of `ui-coherence.md` §4, in one PR at a time | After the area's marking PR |
| Fix | The area's small items, their tests, baseline lines, and the ticks in the page files | One area at a time, never two open together |

**Never describe a possible security gap** (A4). These files are public, and so are issues, PRs, commit messages and
screenshots. If an action, a field or a page looks as if it lacks a permission, organization or site check:

1. Write nothing about it in the page file, the inventory, the PR, an issue or a commit. Do not write "withheld" or
   "see private note" either: that points at the page.
2. Give the mark the rule earns from its *other* evidence.
3. Report it privately to the maintainers, by the reporting route in `SECURITY.md`, with the file and line. An agent
   gives it to the person who dispatched it, in the private session, and stops there.
4. Do not test it on a hosted system, and do not fix it in the area's fix PR.

**No customer data.** Evidence comes from code or from a local stack with seeded data. No names of people or
customers, hosts, addresses or screenshots of real tenants.

**What to look at.** The page, its tabs, its overlays and its five states. A shared part is not marked again on each
page: check that the page uses it.

## Layout

```
docs/testing/ui-coherence/
  README.md             index: one link per area, the dropped pages, how to mark. Written once, by R0
  TEMPLATE.md           the page file template. Written once, by R0
  <area>/README.md      the area's inventory. Only that area's PRs edit it
  <area>/<page>.md      one file per page
```

`<page>` is the route without the leading slash, with `/` as `-` and without brackets or dots: `/devices/[id]` is
`devices-id.md`, `/` is `home.md`. The 178 names are unique (verified by script).

**The index has no status and no counts,** so no area ever needs to edit it.

### Area inventory (`<area>/README.md`)

```markdown
# <Area>

Marked in code at `<commit>` on <date>. Checklist issue: #<n>.

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/alerts`](alerts.md) | `AlertsPage` | List | done | 2027-01-12 | 3 |

## Findings by order of work
| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | `/alerts` | 12 | … | A | S | #<n> |

## Scenarios
One line per scenario of `ui-coherence.md` §4 that touches this area: result, and how it was checked.
```

"Marks in code" is `todo`, `done` or `same as <page>`. "In the app" is a date, `not run` or `blocked: <why>`.

### Page file (`TEMPLATE.md`)

```markdown
# `<route>`: <page name as the user sees it>

- Component: `<path>`. Type: List | Record | Editor | Overview | none of the four.
- Marked in code at `<commit>`, <date>. In the app: not run | <date>, local stack at `<commit>`.
- Not looked at: <tabs, roles or states that were skipped, and why>

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass / Partial / Fail / n/a | code / app |
| 2 | Everything named is a link | | |
| 3 | An object carries its actions | | |
| 4 | One name per thing | | |
| 5 | Act on the set you see | | |
| 6 | One filter language | | |
| 7 | A view before a page | | |
| 8 | One action, one dialog | | |
| 9 | Every action answers | | |
| 10 | The customer is the spine | | |
| 11 | One home, reachable by search | | |
| 12 | State lives in the URL | | |
| 13 | One skeleton per page type | | |
| 14 | One overlay grammar | | |
| 15 | Every state is designed | | |

## Findings

### F1. <one sentence: what the user cannot do, or does twice>
- Rule: 12. Mark: Partial.
- Evidence: `components/x/Y.tsx:120`, verified in code. Or: Alerts → Severity → High → reload → the filter is
  gone; verified in the app.
- Cost: A | B | C. Size: S | M | L.
- Fix: <the shared part to use, or what it lacks>. Filed: #<n>. Fixed: #<PR>.
```

The rule names are those of `ui-coherence.md` §1; copy them from there if they changed.

### How evidence is written

- One finding, one fact, with `file:line` at the commit named on top, or a click path anyone can repeat on a seeded
  stack: page → control → what happened.
- Say which: **verified in code** or **verified in the app**. A guess is not evidence. Leave it out, or list it under
  "Not looked at".
- "Fail" for something that is *absent* names the search that found nothing.
- A page that is a tool (chat, a remote session, an extension host) is none of rule 13's four types: rule 13 is n/a
  there, and OD-R5 asks whether it needs a type.
- `n/a` needs a reason of a few words. **Pass** needs none, but the test of the rule was run.
- Rules 3, 5 to 10 and 15 cannot be settled by code alone. Mark what the code shows and leave "Checked" at `code`.
- Rule 4 covers words and formats: compare with the glossary (§2) and the shared formatters.

### What is filed where

| Finding | Goes to |
|---|---|
| A shared part fixes it: list, filter bar, record layout, state parts | **That part's issue**, as one line with the page and evidence. No issue per page |
| It belongs to this page | **The area's one checklist issue**, labelled `qa-sweep`: one heading per page, one line per finding with where to see it. The PR that fixes it ticks the line |
| Cost A on an acceptance scenario (§4) | The same place, even when the size is L, and named in the PR |
| It needs a spec (size L) | One issue of its own, linked from the checklist |
| It may be a security gap | Privately. See above |

Before filing, search open issues for the same page and symptom. Order of work: A and S, then A and M, then B and S,
then the rest (§3).

**Small, and fixed by the area's fix PR:** size S, one file, a swap to a shared part that *exists on `main`*, nothing
on tenancy, sign-in, migrations, billing or the agent. Red test first. Everything else is filed. The fix PR also
removes the page from each guard baseline it now passes.

---

## Waves

| Wave | Area | Folder | Pages | Marking tasks (lots) | Size | Browser step |
|---|---|---|---|---|---|---|
| R1 | Devices | `devices/` | 5 | 2 | S | yes |
| R2 | Alerts | `alerts/` | 7 | 3 | M | yes |
| R3 | Tickets | `tickets/` | 5 | 2 | M | yes |
| R4 | Scripts and automations | `automations/` | 13 | 5 | M | yes |
| R5 | Patches and software | `patches-software/` | 4 | 2 | M | yes |
| R6 | Configuration policies | `configuration-policies/` | 7 | 3 | M | yes |
| R7 | Organizations and sites | `organizations/` | 4 | 2 | S | yes |
| R8 | Dashboard and reports | `dashboard-reports/` | 14 | 5 | M | no |
| R9 | Security | `security/` | 21 | 7 | L | no |
| R10 | Monitoring and discovery | `monitoring-discovery/` | 5 | 2 | S | no |
| R11 | Backup | `backup/` | 3 | 1 | S | no |
| R12 | Billing | `billing/` | 10 | 4 | M | no |
| R13a | Settings | `settings/` | 24 | 8 | L | no |
| R13b | Administration and account | `administration/` | 23 | 8 | L | no |
| R14a | AI and Wisp | `ai/` | 21 | 7 | L | no |
| R14b | Remote access and leftovers | `remote/` | 12 | 4 | M | no |

R13 and R14 are split, because each would pass eight tasks. Each half has its own folder, so A3 still holds: one
inventory per PR. A **lot** is up to three pages, one task and one commit.

**Size and model.** Marking: opus for R1 to R7 and R9, where the judgement on rules 3, 5 and 10 matters most; sonnet
for the rest. Fix PRs: sonnet. Browser step: opus.

### What may run together

- **R0 first.** Then every marking PR, in any number: each writes only in its own folder.
- **Browser steps** can run side by side on separate stacks. Their edits to the §4 table land one at a time.
- **Fix PRs one after another.** They meet in the guard baselines and in the eight locale files. A fix PR also waits
  for an open wave of the first plan that owns the same page: F1b and C3 for R1; F2 and F4d for R2; F3 and C4a for R3; F4a, F4e and
  C2b for R4; F4b and F4f for R5; C4b for R6; C1 and C2a for R7; F4g for R9; F4c for R11; F4h for R14a.
- **R1's marking can start with S1.** Until the shared parts land, most findings of R1 to R7 are filed, not fixed.

## R0 — Index and template

**Files.** `docs/testing/ui-coherence/README.md`, `TEMPLATE.md`, and one `<area>/README.md` per area with its rows
from the tables below at `todo`.

1. List the pages again and compare with this plan:

   ```bash
   P=docs/superpowers/plans/web-ui/2026-12-22-ui-coherence-page-review.md
   comm -3 <(git ls-files 'apps/web/src/pages/*.astro' | sed 's#^apps/web/src/##' | sort) \
           <(sed -n '/^## Pages per area/,$p' "$P" | grep -oE 'pages/[^`]+\.astro' | sort)
   ```

   It prints nothing when every page is listed exactly once. It printed nothing when this was written. Give a new page
   to one area, by its place in the sidebar.
2. Write the files. Confirm each page's **type**; the types below are inferred from the component's name and use.
3. Leave the checklist issue number empty in each area's README (OD-R4). The orchestrator opens the issues.

**Done when** the command is silent against the new inventories. **Size** S, sonnet. **Person:** registers the
feature with one wave per area (D8), and approves the issues before they are opened.

## A review wave, step by step

The same for each area. There is no code to test in a marking PR; its check is the one at the end of each task.

**Marking PR** (`docs(testing): UI coherence marks, <area>`)

1. *One task per lot.* For each page: read the page file, the component, its tabs and overlays. Run each rule's *Test*
   question. Write the page file. **Check:** fifteen marks, no empty cell, each Partial or Fail has a finding with
   evidence, cost and size; re-open every `file:line`.
2. Run the guards and note which baselines still name the area's files:
   `cd apps/web && npx vitest run src/lib/__tests__/no-`, then `grep -rn "components/<folder>" src/lib/__tests__/baselines/`.
3. Fill the inventory, the findings in order of work and the scenarios.
4. File the findings, then put the numbers in the files.
5. Read the diff once for A4 and for names. **Done when** no row is `todo` and the PR touches one folder.

**Browser step, R1 to R7 only.** After the marking PR, on a local stack built from `main` (`worktree-stack` skill;
traps in `pre-release-sweep` Phase 1).

1. Bring the stack up and log in once yourself. Seed two organizations, two sites and a read-only role.
2. For every page: open it, set a filter and a tab, reload, go back; empty data; a stopped API; the read-only role; the
   keyboard; 375 px. Update each mark, set "Checked" to `app`, add what the code did not show.
3. Run the area's scenarios from §4, and update the "today" column with the date and commit.
4. When the app contradicts a mark from code, the app wins, and the finding says so.
5. Tear the stack down and say so in the PR.

**Done when** every page has a date or `blocked: <why>`. What needs a live agent (remote tools, a running script, an
isolation) is `blocked` and goes to a lab run by a person.

**Fix PR** (`fix(web): UI coherence, <area> small items`)

1. *One task per finding.* The red test first, named in the commit. Then the swap to the shared part.
2. Remove the page's lines from the baselines it now passes. A stale line fails the guard.
3. New words go into all eight locales.
4. `cd apps/web && npx vitest run src/components/<folder> src/lib/__tests__ src/lib/i18n src/locales`, then `pnpm pre-pr`.
5. Tick the checklist lines, set "Fixed" in the page files, and rerun the scenarios the fixes touch.

More than eight findings: split into two PRs, one after the other. **Release note:** one line per change a user can
see. Marking PRs have none.

**Tenant and permission rules.** A fix changes what is drawn, never which rows are asked for: it keeps every
organization and site parameter the page sends today. A swap to a shared list or record keeps each control's
permission.

## Pages per area

228 files: 178 to review, 34 redirects, 16 pages before sign-in or for errors.

### R1 — Devices

**Folder** `devices/`. **Pages** 5. **Lots** 2. **Scenarios** (`ui-coherence.md` §4) S1, S4, S5, S7, S8, S13. F1b and C3 change the list and the record. Mark them before F1b merges, or after; name the commit. `devices/network/[id]` belongs to R10, posture and time to R8.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/devices/[id].astro` | `DeviceDetailPage` | Record |
| `pages/devices/compare.astro` | `DeviceCompare` | Overview |
| `pages/devices/groups.astro` | `DeviceGroupsPage` | List |
| `pages/devices/index.astro` | `DevicesPage` | List |
| `pages/devices/unassigned.astro` | `UnassignedDevicesPage` | List |

### R2 — Alerts

**Folder** `alerts/`. **Pages** 7. **Lots** 3. **Scenarios** (`ui-coherence.md` §4) S2, S4. Alert rules now live as monitors: `/alerts/rules*` only redirects. `MonitorEditor` serves two routes: mark it once.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/alerts/[id].astro` | `AlertDetailPage` | Record |
| `pages/alerts/correlations.astro` | `CorrelatedAlertGroups` | List |
| `pages/alerts/delivery.astro` | `DeliveryPage` | Editor |
| `pages/alerts/index.astro` | `AlertsPage` | List |
| `pages/alerts/monitors/[id].astro` | `MonitorEditor` | Editor |
| `pages/alerts/monitors/index.astro` | `MonitorsListPage` | List |
| `pages/alerts/monitors/new.astro` | `MonitorEditor` | Editor |

### R3 — Tickets

**Folder** `tickets/`. **Pages** 5. **Lots** 2. **Scenarios** (`ui-coherence.md` §4) S2. One component serves the queue and `/tickets/[id]`; mark the queue and the open ticket as two page files, because one is a list and the other a record inside it.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/tickets/[id].astro` | `TicketsPage` | Record, inside the queue |
| `pages/tickets/import.astro` | `TicketImportPage` | Editor |
| `pages/tickets/index.astro` | `TicketsPage` | List |
| `pages/tickets/new.astro` | `CreateTicketPage` | Editor |
| `pages/timesheet.astro` | `TimesheetPage` | List |

### R4 — Scripts and automations

**Folder** `automations/`. **Pages** 13. **Lots** 5. **Scenarios** (`ui-coherence.md` §4) S3, S7, S8, S10. Jobs are being retired into Flows (#12433). File Jobs findings only at cost A.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/ai-script-proposals/[proposalId].astro` | `ScriptProposalDetail` | Record |
| `pages/flows/[id].astro` | `FlowDetailPage` | Record |
| `pages/flows/[id]/edit.astro` | `FlowEditorPage` | Editor |
| `pages/flows/index.astro` | `FlowsPage` | List |
| `pages/flows/new.astro` | `FlowEditorPage` | Editor |
| `pages/flows/runs/[runId].astro` | `FlowRunPage` | Record |
| `pages/jobs/[id].astro` | `AutomationEditPage` | Editor |
| `pages/jobs/index.astro` | `AutomationsPage` | List |
| `pages/jobs/new.astro` | `AutomationEditPage` | Editor |
| `pages/scripts/[id].astro` | `ScriptEditPage` | Editor |
| `pages/scripts/[id]/executions.astro` | `ScriptExecutionsPage` | List |
| `pages/scripts/index.astro` | `ScriptsPage` | List |
| `pages/scripts/new.astro` | `ScriptEditPage` | Editor |

### R5 — Patches and software

**Folder** `patches-software/`. **Pages** 4. **Lots** 2. **Scenarios** (`ui-coherence.md` §4) S3, S12. `/patches` has seven tabs and `SoftwarePage` serves two routes. One page file each, with one line per tab where the marks differ.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/patches/index.astro` | `PatchesPage` | List |
| `pages/software-inventory/index.astro` | `SoftwarePage` | List |
| `pages/software-policies/index.astro` | `SoftwarePage` | List |
| `pages/software/index.astro` | `SoftwareCatalog` | List |

### R6 — Configuration policies

**Folder** `configuration-policies/`. **Pages** 7. **Lots** 3. **Scenarios** (`ui-coherence.md` §4) S5, S13. C4b changes the policy header.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/audit-baselines/[id].astro` | `BaselineDetailPage` | Record |
| `pages/audit-baselines/index.astro` | `AuditBaselinesPage` | List |
| `pages/cis-hardening/index.astro` | `CisHardeningPage` | List |
| `pages/configuration-policies/[id].astro` | `ConfigPolicyDetailPage` | Record |
| `pages/configuration-policies/defaults.astro` | `BreezeDefaultsPage` | Editor |
| `pages/configuration-policies/index.astro` | `ConfigurationPoliciesPage` | List |
| `pages/configuration-policies/new.astro` | `ConfigPolicyDetailPage` | Editor |

### R7 — Organizations and sites

**Folder** `organizations/`. **Pages** 4. **Lots** 2. **Scenarios** (`ui-coherence.md` §4) S2, S11. C1 and C2a change both records. The organization *settings* page is in R13a.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/organizations/[id].astro` | `OrganizationRecordPage` | Record |
| `pages/organizations/index.astro` | `OrganizationsBoardPage` | List |
| `pages/settings/sites/[id].astro` | `SiteDetailPage` | Record |
| `pages/settings/sites/index.astro` | `SitesPage` | List |

### R8 — Dashboard and reports

**Folder** `dashboard-reports/`. **Pages** 14. **Lots** 5. **Scenarios** (`ui-coherence.md` §4) S6, S12. Overviews: rule 13 asks that each tile opens the list it counts.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/analytics/index.astro` | `AnalyticsPage` | Overview |
| `pages/audit/index.astro` | `AuditLogViewer` | List |
| `pages/devices/posture.astro` | `FleetPostureReport` | Overview |
| `pages/devices/time.astro` | `FleetTimeSyncReport` | Overview |
| `pages/index.astro` | `DashboardPage` | Overview |
| `pages/logs/index.astro` | `LogSearch` | List |
| `pages/partner/index.astro` | `PartnerDashboard` | Overview |
| `pages/reports/[id]/edit.astro` | `ReportEditPage` | Editor |
| `pages/reports/adhoc.astro` | `ReportBuilderPage` | Editor |
| `pages/reports/builder.astro` | `ReportBuilder` | Editor |
| `pages/reports/index.astro` | `ReportsPage` | List |
| `pages/reports/new.astro` | `ReportBuilder` | Editor |
| `pages/reports/series/[id].astro` | `SeriesEditPage` | Editor |
| `pages/reports/templates.astro` | `ReportTemplates` | List |

### R9 — Security

**Folder** `security/`. **Pages** 21. **Lots** 7. **Scenarios** (`ui-coherence.md` §4) S11. Three components show threats: the Threats page, the Threats tab of IOC Scans and the EDR list. Judge under rules 7 and 11. An in-app notice links to `/security/incidents` (`apps/api/src/jobs/callerVerificationPublisher.ts:126, 176`), and no page file has that route: confirm in the app, rule 11.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/dns-security.astro` | `DnsSecurityPage` | List |
| `pages/incidents/[id].astro` | `IncidentDetailPage` | Record |
| `pages/incidents/index.astro` | `IncidentsPage` | List |
| `pages/pam.astro` | `PamPage` | List |
| `pages/peripherals/index.astro` | `PeripheralPage` | List |
| `pages/security/admin-audit.astro` | `AdminAuditPage` | List |
| `pages/security/antivirus.astro` | `AntivirusPage` | List |
| `pages/security/detection-rules.astro` | `DetectionRulesPage` | List |
| `pages/security/edr.astro` | `EdrPage` | List |
| `pages/security/encryption.astro` | `EncryptionPage` | List |
| `pages/security/firewall.astro` | `FirewallPage` | List |
| `pages/security/index.astro` | `SecurityDashboard` | Overview |
| `pages/security/password-policy.astro` | `PasswordPolicyPage` | List |
| `pages/security/recommendations.astro` | `RecommendationsPage` | List |
| `pages/security/scans.astro` | `SecurityScansPage` | List |
| `pages/security/score.astro` | `ScoreDetailPage` | Overview |
| `pages/security/trends.astro` | `TrendsPage` | Overview |
| `pages/security/user-risk.astro` | `UserRiskPage` | List |
| `pages/security/vulnerabilities.astro` | `VulnerabilitiesPage` | List |
| `pages/sensitive-data/index.astro` | `SensitiveDataPage` | List |
| `pages/vulnerabilities.astro` | `VulnerabilityLandingPage` | List |

### R10 — Monitoring and discovery

**Folder** `monitoring-discovery/`. **Pages** 5. **Lots** 2. **Scenarios** (`ui-coherence.md` §4) S2, S9. `DiscoveryPage` holds the network map, assets and changes as tabs. The network asset record is not in the first plan: file its layout as a record-part finding.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/devices/network/[id].astro` | `NetworkDeviceDetailPage` | Record |
| `pages/discovery/index.astro` | `DiscoveryPage` | List |
| `pages/monitoring/index.astro` | `MonitoringPage` | List |
| `pages/monitoring/printers.astro` | `PrintersPage` | List |
| `pages/onedrive.astro` | `OneDriveFleetPage` | List |

### R11 — Backup

**Folder** `backup/`. **Pages** 3. **Lots** 1. **Scenarios** (`ui-coherence.md` §4) S12. Three hubs with many tabs. One line per tab.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/backup/index.astro` | `BackupDashboard` | Overview |
| `pages/c2c/index.astro` | `C2CDashboard` | Overview |
| `pages/dr/index.astro` | `DRDashboard` | Overview |

### R12 — Billing

**Folder** `billing/`. **Pages** 10. **Lots** 4. **Scenarios** (`ui-coherence.md` §4) —. Fixes here touch billing, so none counts as small unless it changes layout or copy only.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/agreements/signed/index.astro` | `SignedAgreementsPage` | List |
| `pages/agreements/templates/[id].astro` | `TemplatesPage`, `AgreementTemplateEditor` | Editor |
| `pages/agreements/templates/index.astro` | `TemplatesPage` | List |
| `pages/billing/autopay.astro` | `AutopayListPage` | List |
| `pages/billing/invoices.astro` | `InvoicesPage` | List |
| `pages/billing/invoices/[id].astro` | `InvoiceWorkspace` | Record |
| `pages/billing/quotes.astro` | `QuotesPage` | List |
| `pages/billing/quotes/[id].astro` | `QuoteWorkspace` | Record |
| `pages/contracts/[id].astro` | `ContractWorkspace` | Record |
| `pages/contracts/index.astro` | `ContractsTabs` | List |

### R13a — Settings

**Folder** `settings/`. **Pages** 24. **Lots** 8. **Scenarios** (`ui-coherence.md` §4) S10, S11. `docs/agents/settings.md` also applies. A settings page judged against rule 6 is mostly n/a.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/integrations/index.astro` | `IntegrationsPage` | Editor |
| `pages/integrations/psa/index.astro` | `PsaConnectionsPage` | List |
| `pages/integrations/webhooks/index.astro` | `WebhooksPage` | List |
| `pages/settings/access-reviews.astro` | `AccessReviewPage` | List |
| `pages/settings/api-keys.astro` | `ApiKeysPage` | List |
| `pages/settings/billing.astro` | `PartnerBillingSettingsPage` | Editor |
| `pages/settings/catalog.astro` | `CatalogSettingsPage` | List |
| `pages/settings/connected-apps.astro` | `McpUrlCard`, `ConnectedAppsList` | List |
| `pages/settings/custom-fields.astro` | `CustomFieldsPage` | List |
| `pages/settings/deliverable-templates.astro` | `DeliverableTemplatesPage` | List |
| `pages/settings/enrollment-keys.astro` | `EnrollmentKeyManager` | List |
| `pages/settings/flow-limits.astro` | `FlowLimitsSettings` | Editor |
| `pages/settings/index.astro` | `SettingsCatalog` | Overview |
| `pages/settings/office-addin-bindings.astro` | `OfficeAddinBindingsPage` | List |
| `pages/settings/organizations/[id].astro` | `OrgSettingsPage` | Editor |
| `pages/settings/partner-service-principals.astro` | `PartnerServicePrincipalsPage` | List |
| `pages/settings/partner.astro` | `PartnerSettingsPage` | Editor |
| `pages/settings/plan.astro` | `PlanAndFeaturesPage` | Editor |
| `pages/settings/profile.astro` | `ProfilePage` | Editor |
| `pages/settings/roles.astro` | `RolesPage` | List |
| `pages/settings/sso.astro` | `SsoProvidersPage` | List |
| `pages/settings/ticketing.astro` | `TicketingHubPage` | Editor |
| `pages/settings/users.astro` | `UsersPage` | List |
| `pages/settings/variables.astro` | `TenantVariablesPage` | List |

### R13b — Administration and account

**Folder** `administration/`. **Pages** 23. **Lots** 8. **Scenarios** (`ui-coherence.md` §4) —. Most of these pages need a platform administrator. Mark in code only.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/account/connected-apps.astro` | `MyConnectedAppsPage` | List |
| `pages/account/delete.astro` | `AccountDeletionPage` | Editor |
| `pages/account/devices.astro` | `MobileDevicesPage` | List |
| `pages/account/inactive.astro` | `AccountInactiveScreen` | Overview |
| `pages/account/test-approval.astro` | `TestApprovalPage` | Editor |
| `pages/admin/account-deletion-requests/[id].astro` | `AccountDeletionRequestDetail` | Record |
| `pages/admin/account-deletion-requests/index.astro` | `AccountDeletionRequestsList` | List |
| `pages/admin/ai-kill-switch.astro` | `AiKillSwitch` | Editor |
| `pages/admin/ai-models.astro` | `AiModels` | List |
| `pages/admin/connected-apps.astro` | `OrgConnectedAppsPage` | List |
| `pages/admin/llm-provider-catalog.astro` | `LlmProviderCatalog` | List |
| `pages/admin/monitor-conversion.astro` | `MonitorConversionAdmin` | List |
| `pages/admin/patch-advisories.astro` | `PatchAdvisoriesAdmin` | List |
| `pages/admin/preview-features.astro` | `PreviewFeaturesAdmin` | List |
| `pages/admin/quarantined.astro` | `QuarantinedDevices` | List |
| `pages/admin/sending-domains.astro` | `SendingDomainsAdmin` | List |
| `pages/admin/system.astro` | `SystemPage` | Overview |
| `pages/admin/third-party-catalog.astro` | `ThirdPartyCatalog` | List |
| `pages/admin/trust-queue.astro` | `TrustQueue` | List |
| `pages/admin/trust/act.astro` | `TrustActionPage` | Editor |
| `pages/admin/users/[id]/devices.astro` | `UserDevicesPage` | List |
| `pages/admin/wisp.astro` | `WispAdminPage` | Overview |
| `pages/setup.astro` | `SetupWizard` | Editor |

### R14a — AI and Wisp

**Folder** `ai/`. **Pages** 21. **Lots** 7. **Scenarios** (`ui-coherence.md` §4) —. Read `docs/agents/wisp-experience.md` first.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/ai-agents/fix-memory.astro` | `FixMemoryPage` | List |
| `pages/ai-agents/fleet-design.astro` | `FleetDesignPage` | Overview |
| `pages/ai-agents/impact.astro` | `ImpactPage` | Overview |
| `pages/ai-agents/runs/[id].astro` | `RunDetailPage` | Record |
| `pages/ai-agents/runs/index.astro` | `RunsListPage` | List |
| `pages/ai-for-office.astro` | `AiForOfficePage` | Overview |
| `pages/ai-risk.astro` | `AiRiskDashboard` | Overview |
| `pages/ai/chat.astro` | `WorkspacePage` | None of the four |
| `pages/ai/wisp/thread/[threadId].astro` | `WispThreadPage` | None of the four |
| `pages/approvals.astro` | `ApprovalsInbox` | List |
| `pages/fleet/index.astro` | `FleetOrchestrationPage` | List |
| `pages/operator/index.astro` | `OperatorWorkspace` | List |
| `pages/operator/tasks/[taskId].astro` | `OperatorTaskDetail` | Record |
| `pages/settings/ai-agents.astro` | `AiAgentsPage` | List |
| `pages/settings/ai-script-authoring.astro` | `ScriptAuthoringPage` | Editor |
| `pages/settings/ai-usage.astro` | `AiUsagePage` | Overview |
| `pages/settings/ai.astro` | `SettingsCatalog` | Overview |
| `pages/settings/tool-sources.astro` | `ToolSourcesPage` | List |
| `pages/settings/tool-sources/[id].astro` | `ToolSourceDetail` | Record |
| `pages/settings/wisp-memory.astro` | `WispMemoryPage` | List |
| `pages/wisp/index.astro` | `WispHomePage` | Overview |

### R14b — Remote access and leftovers

**Folder** `remote/`. **Pages** 12. **Lots** 4. **Scenarios** (`ui-coherence.md` §4) S9. Never open a real session to a customer device for a mark.

| Page file (under `apps/web/src/`) | Component | Type |
|---|---|---|
| `pages/endpoint-messages.astro` | `EndpointMessagesPage` | List |
| `pages/extensions/[name]/[...path].astro` | `ExtensionPageHost` | None of the four |
| `pages/remote/files/[deviceId].astro` | `RemoteFilesPage` | None of the four |
| `pages/remote/files/index.astro` | `RemoteDeviceLauncherPage` | List |
| `pages/remote/index.astro` | `RemoteAccessPage` | Overview |
| `pages/remote/proxy/[tunnelId].astro` | `ProxyTunnelPage` | None of the four |
| `pages/remote/quick-support.astro` | `QuickSupportPage` | None of the four |
| `pages/remote/sessions.astro` | `SessionHistoryPage` | List |
| `pages/remote/terminal/[deviceId].astro` | `RemoteToolsPage` | None of the four |
| `pages/remote/terminal/index.astro` | `RemoteDeviceLauncherPage` | List |
| `pages/remote/tools.astro` | `RemoteToolsPage` | None of the four |
| `pages/remote/vnc/[tunnelId].astro` | `VncViewerPage` | None of the four |

### Dropped: redirects (34)

`pages/alerts/channels/index.astro`, `pages/alerts/routing-rules.astro`, `pages/alerts/rules/[id].astro`, `pages/alerts/rules/index.astro`, `pages/alerts/rules/new.astro`, `pages/automations/[id].astro`, `pages/automations/index.astro`, `pages/automations/new.astro`, `pages/policies/[id].astro`, `pages/policies/compliance.astro`, `pages/policies/index.astro`, `pages/policies/new.astro`, `pages/profile.astro`, `pages/register.astro`, `pages/settings/alert-templates/[id].astro`, `pages/settings/alert-templates/index.astro`, `pages/settings/filters.astro`, `pages/settings/integrations/backup.astro`, `pages/settings/integrations/communication.astro`, `pages/settings/integrations/huntress.astro`, `pages/settings/integrations/monitoring.astro`, `pages/settings/integrations/psa.astro`, `pages/settings/integrations/security.astro`, `pages/settings/integrations/ticketing.astro`, `pages/settings/organization.astro`, `pages/settings/organizations/[id]/billing.astro`, `pages/settings/organizations/index.astro`, `pages/settings/security.astro`, `pages/settings/system/deprecations.astro`, `pages/settings/ticket-checklist-templates.astro`, `pages/settings/webhooks/index.astro`, `pages/snmp/index.astro`, `pages/wisp/chat.astro`, `pages/workspace.astro`

### Dropped: sign-in, public and error pages (16)

They have no console shell, so most rules do not apply.

`pages/404.astro`, `pages/500.astro`, `pages/accept-invite.astro`, `pages/auth.astro`, `pages/auth/connect-sso.astro`, `pages/auth/mfa/setup.astro`, `pages/auth/verify-email.astro`, `pages/forgot-password.astro`, `pages/login.astro`, `pages/login/[slug].astro`, `pages/oauth/consent.astro`, `pages/oauth/consent/error.astro`, `pages/quick.astro`, `pages/register-partner.astro`, `pages/reset-password.astro`, `pages/verify/[token].astro`

---

## Rollout

Documents first: a marking PR cannot break anything. Fix PRs are small and can be reverted one by one. After each
area's fix PR, its scenarios are run again.

## Out of scope

- Building or changing a shared part (first plan).
- The portal, the mobile app and Breeze Assist. Rules 2, 4, 9 and 15 apply there too (D7), but D8 is the console.
- Findings of size M and L, beyond filing them.
- Pages an extension draws. The host page is reviewed (R14b); an extension's own pages are not in the repository's
  route list.

## Open decisions

**Ruled on 2026-12-22:** R1 A, R2 B, R3 A, R5 A as recommended. **R4 is B for cloud reviewers:** they may not read or
write issues, so they list the findings in the pull request, grouped by where each belongs, and the orchestrator files
them after the merge and puts the numbers in. For the same reason R0 opens no issues. The text below is kept as the
record of the options.

**OD-R1. One file per page, or per component?** Several routes mount one component: a new and an edit form, two tabs
of one page.
- A: one file per component. The other routes have a row "same as".
- B: one file per route, as `ui-coherence.md` §5 says. Eleven would be near copies.
- Now: A, with an inventory row for every route. The ticket queue and the open ticket keep two files. **Recommend A**:
  copies go stale.

**OD-R2. How far to review the administration pages (R13b)?** Only platform administrators see them.
- A: all fifteen marks, like other pages.
- B: only rules 4, 9, 14 and 15; the rest n/a.
- Now: A. **Recommend B**: a technician never opens these pages, and 23 pages is the second largest area.

**OD-R3. When does R8 to R14 get a browser step?** The spec leaves it open where the code is enough.
- A: never as a wave. A page gets one when a fix lands on it.
- B: a browser step for every area.
- Now: A. **Recommend A**: spend the browser time on the pages used every day.

**OD-R4. Who files the issues?** A marking PR may produce many lines for a shared part's issue.
- A: the reviewer edits the part's issue and the checklist directly.
- B: the reviewer lists them in the PR, and one person files them after the merge.
- Now: B for agents without write access to issues, A otherwise. **Recommend A**: a number in the page file at merge
  time keeps the two in step.

**OD-R5. Pages that are tools.** Nine pages are neither list, record, editor nor overview: chat, a remote session,
the extension host. Rule 13 has four types.
- A: mark rule 13 n/a and say why.
- B: add a fifth type, "Tool", to rule 13 with its own skeleton.
- Now: A. **Recommend A**: they share no layout, so a skeleton would describe nothing.
