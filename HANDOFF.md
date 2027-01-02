# A browser test that no page is wider than a phone

Branch `fix/guard-narrow-windows`, from `fix/shared-parts-joined-35`.

| Point | Result |
|---|---|
| A spec that opens the most used pages at 360 and 1280 px, with made-up answers full of long names | fixed now: `e2e-tests/playwright.narrow-windows.config.ts` and `e2e-tests/narrow-windows/`; 67 addresses at two widths and 2 checks of the spec itself, 136 tests |
| The page is not wider than the window | fixed now, and measured in more places than the document (see Deviations, 1) |
| A dialog that opens by itself is not wider | fixed now: every open dialog is measured on every page; one address opens one by itself (`/devices/unassigned#<device>`) |
| The title and the first button can be seen | fixed now |
| Runs on the production build, every API request answered by the spec, an unknown one empty but valid and in the report | fixed now; six addresses are still answered empty (listed under Deviations) |
| A short list of the pages that fail today, which may only get shorter | fixed now: `knownTooWide.ts`, 62 entries on 55 pages. A page that gets wider, one that fits again and one that got better all fail until the list is corrected |
| Under 5 minutes on 4 processors | fixed now: 2:01 and 2:03 for the last two full runs, without the build of the web application |
| Proof by a style that makes a page too wide | fixed now: a test in the spec does it on every run; also done by hand, see "Seen red" |
| A line in `docs/agents/testing.md` | fixed now |
| The CI job | left (not my file): exact lines below. **Until they are added, nothing runs this spec by itself** |
| Correct the pages | left (the brief says so): table below |

## The pages that are too wide today

Pixels beyond the right edge, and the innermost elements that are too wide by themselves. `<id>` and `<name>` stand for the made-up values. The made-up words are 50 to 60 letters long, so a real page is often less wide than this.

Many rows share a cause. Correcting these four places first should shorten the list most; the files were found by reading, no correction was tried:

1. `components/shared/EntityLink.tsx`, `span.min-w-0.truncate`, as the site in the head of a device: the device tabs (at least 66 px on each of the 10), both addresses of configuration policies, backup.
2. `components/shared/ResponsiveTable.tsx` (`CardField`, the value cell of a list card) and `components/shared/list/ListCards.tsx` (the title of a card): sites, users, roles, variables, custom fields, unassigned devices, scripts, flows, software inventory and the sites and users of an organization.
3. Names in lists without a break: `contracts/contractColumns.tsx`, `billing/invoiceColumns.tsx`, `tickets/ticketRowCells.tsx`, `settings/CatalogItemsTab.tsx`.
4. Free text without a break: `tickets/TicketAttachments.tsx` and the messages of a ticket, `organizations/record/OrgKeyDatesCard.tsx`, `dashboard/DashboardGroupsCard.tsx`. These are too wide at 1280 px as well.

| Page | 360 px | 1280 px | Element that is too wide |
|---|---|---|---|
| `/` | 78 | 89 | `[data-testid="dashboard-group-count-<id>"]` |
| `/alerts/<alert>` | 217 | fits | `[data-testid="alert-detail-facts"] > div.contents > p.max-w-2xl.basis-full.text-sm.text-muted-foreground`; also `[data-testid="alert-details-monitor"] > a.flex.items-center.gap-1.text-sm`, `div.flex.items-center.justify-between.rounded-md > div.flex.items-center.gap-3 > div > p.text-sm.font-medium`, `div.flex.items-center.justify-between.rounded-md > div.flex.items-center.gap-3 > div > p.text-xs.text-destructive` and 2 more |
| `/alerts/delivery` | 260 | fits | `div.rounded-lg.border.bg-card.p-6 > div.mt-6.grid.gap-4.sm:grid-cols-2 > div.rounded-lg.border.p-4.transition > p.mt-3.text-sm.text-muted-foreground.truncate`; also `[data-testid="delivery-inherited-channel-<id>"] > div.flex.items-center.justify-between.gap-2 > span.font-medium`, `div.flex.items-start.gap-3 > div > div.flex.items-center.gap-2 > h3.text-sm.font-semibold`, `[data-testid="notification-channel-last-test-error"]` and 4 more |
| `/alerts/monitors` | 123 | fits | `div.focus:outline-none.space-y-3 > ul > li > p`; also `li > ul > li > a`, `div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium > a.inline-flex.min-w-0.max-w-full.min-h-[24px]`, `[data-testid="recommended-not-attached"]` |
| `/backup` | 186 | 108 | `[data-testid="device-record-link"] > span.min-w-0.truncate`; also `div.mt-4.space-y-4 > div.space-y-2 > div.flex.items-center.justify-between.text-sm > span.font-medium.text-foreground`, `div.mt-4.space-y-3 > div.flex.items-center.justify-between.gap-3 > div > p.text-xs.text-muted-foreground` |
| `/billing/invoices` | 78 | fits | `[data-testid="invoices-row-link-<id>"]` |
| `/billing/invoices/<invoice>` | 139 | 142 | `[data-testid="invoice-detail-from-email"]`; also `[data-testid="invoice-detail-terms"] > p.whitespace-pre-wrap.text-sm.text-muted-foreground`, `[data-testid="invoice-detail-from-name"]`, `[data-testid="invoice-detail-from"] > div.space-y-0.5.text-sm > p.text-muted-foreground` and 2 more |
| `/billing/quotes/<quote>` | 311 | fits | `[data-testid="quote-outline-item-<id>"]`; also `[data-testid="quote-block-callout-content-<id>"] > div.quote-rich-text.prose.prose-sm.max-w-prose > p`, `[data-testid="quote-block-callout-content-<id>"] > p.mb-1.text-sm.font-semibold.text-foreground` |
| `/configuration-policies` | 135 | fits | `[data-testid="device-group-link"] > span.min-w-0.truncate`; also `div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium > a.font-medium.text-foreground.hover:underline`, `[data-testid="site-record-link"] > span.min-w-0.truncate`, `[data-testid="config-policy-applies-to-cell"] > div.flex.flex-col.gap-1 > div.flex.flex-wrap.items-center.gap-1 > span.inline-flex.items-center.gap-1.rounded-full` |
| `/configuration-policies/<policy>` | 292 | fits | `[data-testid="device-group-link"] > span.min-w-0.truncate`; also `[data-testid="site-record-link"] > span.min-w-0.truncate`, `[data-testid="reboot-preview-body"]`, `[data-testid="config-policy-record-facts"] > div.contents > p.basis-full.text-sm.text-muted-foreground` and 2 more |
| `/contracts` | 102 | fits | `[data-testid="contract-row-link-<id>"]` |
| `/devices/<device>#activities` | 66 | fits | `[data-testid="site-record-link"] > span.min-w-0.truncate`; also `div.flex-1.min-w-0 > div.flex.items-start.justify-between.gap-2 > div.min-w-0.flex-1 > p.text-sm.font-medium.leading-snug` |
| `/devices/<device>#alerts` | 66 | fits | `[data-testid="site-record-link"] > span.min-w-0.truncate` |
| `/devices/<device>#details` | 221 | 40 | `div.rounded-lg.border.bg-card.p-6 > dl.divide-y > div.flex.justify-between.py-2 > dd.text-sm.font-medium.text-right`; also `[data-testid="device-vpn-row-wireguard"] > dl.divide-y > div.flex.justify-between.py-2 > dd.text-sm.font-medium.text-right`, `[data-testid="device-warranty"] > dl.divide-y > div.flex.items-center.justify-between.gap-4 > dd.text-right.text-sm.font-medium`, `[data-testid="control-plane-block-notice"] > p` and 49 more |
| `/devices/<device>#hardware` | 148 | fits | `[data-testid="hardware-controller-card"] > header.flex.flex-wrap.items-start.justify-between > div > h4.font-semibold`; also `[data-testid="site-record-link"] > span.min-w-0.truncate`, `[data-testid="hardware-controller-card"] > header.flex.flex-wrap.items-start.justify-between > div > p.text-sm` |
| `/devices/<device>#overview` | 66 | fits | `[data-testid="site-record-link"] > span.min-w-0.truncate` |
| `/devices/<device>#patches` | 66 | fits | `[data-testid="site-record-link"] > span.min-w-0.truncate`; also `[data-testid="device-patch-approval-ring"]` |
| `/devices/<device>#performance` | 66 | fits | `[data-testid="site-record-link"] > span.min-w-0.truncate` |
| `/devices/<device>#scripts` | 66 | fits | `[data-testid="site-record-link"] > span.min-w-0.truncate` |
| `/devices/<device>#security` | 108 | fits | `div > div.flex.items-center.gap-3 > div > p.text-sm.text-muted-foreground`; also `[data-testid="site-record-link"] > span.min-w-0.truncate` |
| `/devices/<device>#software` | 66 | fits | `[data-testid="site-record-link"] > span.min-w-0.truncate` |
| `/devices/groups` | 77 | fits | `[data-testid="unconverted-saved-filter-<id>"] > div.min-w-0 > p.text-sm.font-medium > span.ml-2.text-xs.font-normal.text-muted-foreground`; also `[data-testid="device-group-<id>"] > div.mt-4.rounded-md.border.bg-muted/20 > div.mt-3.flex.flex-wrap.gap-2 > span.rounded-full.border.bg-background.px-3`, `[data-testid="unconverted-saved-filter-<id>"] > div.min-w-0 > p.text-xs.text-muted-foreground` |
| `/devices/unassigned#<device>` | 154, dialog 133 | fits | `div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right > a.inline-flex.min-w-0.max-w-full.min-h-[24px]`; also `div.rounded-md.border.bg-card.p-4 > div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right`, `div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium > span.font-medium` **dialog:** `div.dialog-panel.w-full.max-w-lg.rounded-lg > div.flex.gap-4 > div.min-w-0.flex-1 > h3.text-base.font-semibold.text-foreground`; also `[data-testid="assign-parked-identity"] > dl.mt-2.grid.grid-cols-[auto,1fr].gap-x-4 > dd` |
| `/devices/unassigned` | 154 | fits | `div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right > a.inline-flex.min-w-0.max-w-full.min-h-[24px]`; also `div.rounded-md.border.bg-card.p-4 > div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right`, `div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium > span.font-medium` |
| `/flows` | 102 | fits | `div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium > a.font-medium.hover:underline` |
| `/integrations` | 98 | fits | `[data-testid="connection-health-open-row"] > div.min-w-0.flex-1 > div.flex.flex-wrap.items-center.gap-2 > span.font-medium` |
| `/jobs` | 87 | fits | `div.min-w-0 > div.flex.flex-wrap.items-center.gap-2 > a.inline-flex.min-w-0.max-w-full.min-h-[24px] > span.break-words` |
| `/login` | 119, title cut | fits | `div.flex.min-h-screen > div.flex.flex-1.flex-col.items-center > div.w-full.max-w-md`; also `[data-testid="login-page"] > div.mb-8 > p.text-sm.font-medium.text-muted-foreground`, `[data-testid="login-heading"]`, `[data-testid="partner-sso-button"]` and 4 more |
| `/organizations` | 85 | fits | `[data-testid="org-board-badge-<id>-external-<name>"]` |
| `/organizations/<org>#billing` | 119 | fits | `[data-testid="contract-row-link-<id>"]`; also `[data-testid="invoices-row-link-<id>"]` |
| `/organizations/<org>#overview` | 135 | 63 | `[data-testid="key-date-row-<id>"] > div.min-w-0 > div.flex.flex-wrap.items-center.gap-1.5 > span.truncate.font-medium`; also `[data-testid="key-date-row-<id>"] > div.min-w-0 > p.mt-0.5.whitespace-pre-wrap.text-xs.text-muted-foreground`, `[data-testid="org-overview-critical-alert-<id>"] > a.font-medium.hover:underline` and 2 more |
| `/organizations/<org>#service` | 102 | fits | `[data-testid="deliverable-name-<id>"]`; also `[data-testid="org-service-upcoming"] > ul.divide-y > li.flex.items-center.justify-between.gap-3 > span.shrink-0.text-xs.text-muted-foreground` |
| `/organizations/<org>#sites` | 137 | fits | `div.rounded-md.border.bg-card.p-4 > div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right`; also `div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right > span.flex.flex-col > span` |
| `/organizations/<org>#tickets` | 26 | fits | `[data-testid="ticket-priority-chip-<id>"]` |
| `/organizations/<org>#trust` | 220 | fits | `[data-testid="trust-declaration-incident_response_plan"] > div.space-y-1 > p.whitespace-pre-wrap`; also `[data-testid="trust-doc-linked-<id>"] > div.min-w-0 > div.truncate.font-medium`, `[data-testid="trust-declaration-incident_response_plan"] > div.space-y-1 > p.text-xs.text-muted-foreground` |
| `/organizations/<org>#users` | 129 | fits | `div.rounded-md.border.bg-card.p-4 > div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right`; also `div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium > span.font-medium` |
| `/profile` | 219 | fits | `[data-testid="remote-tool-settings"] > select.rounded-md.border.bg-background.px-3`; also `[data-testid="connect-sso-card"] > ul.space-y-2 > li.flex.items-center.justify-between.rounded-md > span.font-medium` |
| `/scripts` | 147 | fits | `div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right > span.text-sm` |
| `/scripts/<script>` | 105, title cut | fits | `div.flex.flex-col.gap-4.md:flex-row > div.flex.min-w-0.items-start.gap-3 > div.min-w-0 > h1.text-xl.font-semibold.tracking-tight` |
| `/security` | 214 | 32 | `div.rounded-md.bg-muted/30.p-4 > div.flex.items-start.justify-between.gap-4 > div > p.text-sm.font-medium`; also `div.rounded-md.bg-muted/30.p-4 > div.flex.items-start.justify-between.gap-4 > div > p.mt-1.text-xs.text-muted-foreground`, `div.divide-y > a.-mx-2.flex.items-center.justify-between > div.min-w-0 > p.font-medium`, `[data-testid="security-overview-admin-card"] > div.mt-4.space-y-2 > div.divide-y > a.-mx-2.flex.items-center.justify-between` |
| `/security/scans` | 225 | fits | `div.mt-4.grid.gap-4.lg:grid-cols-3 > div.rounded-md.border.bg-muted/20.p-4 > div.space-y-3.mt-3 > div.max-h-64.space-y-1.overflow-y-auto` |
| `/settings/api-keys` | 87 | fits | `div.min-w-0.flex-1 > div.font-medium > span.flex.flex-wrap.items-center.gap-2 > span.break-words` |
| `/settings/billing#documents` | 25 | fits | `section.rounded-lg.border.bg-card.p-6 > div.mt-4 > div > p.mt-1.text-xs.text-muted-foreground` |
| `/settings/catalog` | 70 | fits | `[data-testid="catalog-open-<id>"]` |
| `/settings/custom-fields` | 81 | fits | `div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right > code.rounded.bg-muted.px-1.5.py-0.5`; also `div.rounded-md.border.bg-card.p-4 > div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium` |
| `/settings/partner` | 110 | fits | `[data-testid="partner-settings-header"] > div.flex.min-w-0.items-start.gap-3 > div.min-w-0 > p.mt-1.max-w-prose.text-muted-foreground` |
| `/settings/roles` | 173 | fits | `div.rounded-md.border.bg-card.p-4 > div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right`; also `div.min-w-0.flex-1 > div.font-medium > span.block.min-w-0 > button.rounded-sm.text-left.font-medium.underline`, `div.min-w-0.flex-1 > div.font-medium > span.block.min-w-0 > span.block.text-xs.text-muted-foreground` |
| `/settings/ticketing` | 186 | fits | `[data-testid="status-row-<id>"] > td.px-4.py-2.text-sm` |
| `/settings/users` | 129 | fits | `div.rounded-md.border.bg-card.p-4 > div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right`; also `div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.font-medium > span.font-medium` |
| `/settings/variables` | 163 | fits | `div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right > span.text-muted-foreground` |
| `/sites` | 137 | fits | `div.rounded-md.border.bg-card.p-4 > div.mt-2.space-y-1 > div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right`; also `div.flex.items-start.justify-between.gap-3 > div.min-w-0.text-right > span.flex.flex-col > span` |
| `/software-inventory` | 146 | fits | `div.min-w-0.text-right > div.flex.flex-wrap.gap-1 > button.inline-flex.items-center.rounded-full.border > span.ml-1.text-muted-foreground`; also `[data-testid="software-title-name-<names>"]`, `div.rounded-md.border.bg-card.p-4 > div.flex.items-start.gap-3 > div.min-w-0.flex-1 > div.text-xs.text-muted-foreground` |
| `/tickets` | 67 | fits | `[data-testid="ticket-priority-chip-<id>"]` |
| `/tickets/<ticket>` | 391 | 103 | `[data-testid="ticket-attachment-file-<id>"] > span.font-medium`; also `[data-testid="ticket-description-message"] > p.max-w-[72ch].whitespace-pre-wrap.text-sm`, `[data-testid="ticket-comment-<id>"] > p.max-w-[72ch].whitespace-pre-wrap.text-sm` and 4 more |
| `/timesheet` | 294 | fits | `[data-testid="timesheet-entry-<id>"] > div.flex.min-w-0.flex-1.flex-col > div.flex.flex-wrap.items-center.gap-2 > span.text-sm`; also `[data-testid="timesheet-tech-select"]` |

## Deviations

1. **The document alone is not measured, because that would always pass.** The frame of the signed-in pages clips and `<main>` scrolls by itself, so the document never grows. The spec measures the document, `<main>`, every pane that scrolls down by itself (tickets), every dialog, and the top bar apart.
2. Device and organization tabs count as pages of their own, so there are 67 addresses instead of about 40.
3. The list is longer than "short": 55 of the 67 addresses fail with these names at 360 px, 7 at 1280 px.
4. **A limit:** on a page in the list, a new overflow smaller than its listed pixels is not noticed. Each correction lowers that number, and the spec demands that the list follows (8 px of slack for other fonts).
5. Answered empty and reported by each run: `/configuration-policies/assignments/target`, `/configuration-policies/effective/:id`, `/devices/:id/broken-installs`, `/devices/:id/patches/history`, `POST /tickets/:id/reply-notifications/read`, `POST /software-inventory/removals/summary`. What those would draw is not measured.
6. The clock of the browser is fixed at one day and the server renders with the real one, so the message of React about that difference is not counted as an error of the page.
7. No text was added, so no translation. No file in `apps/` changed.

## Checks

- The spec, final code, against the list: 136 of 136 passed, in 2:01 (4 workers, 4 processors).
- Type check of the new folder: green.
- `pnpm pre-pr`: 73 passed, 0 failed, 0 skipped (`astro check` of the web application and the type checks of the API, portal, viewer, docs and shared among them). It ran on the first commit of the branch. The later commits change only `e2e-tests/narrow-windows/`.
- Contract tests in `.github/scripts`, on the final code: 1715 of 1715 passed.
- API contract tests that read `e2e-tests/` from disk: 2 files of 2, 15 tests.
- Unit tests of `e2e-tests`: 6 files of 8 passed (52 tests, 19 skipped). `ui-audit/crops.test.ts` and `ui-audit/detectors.test.ts` failed: they start a browser version that is not installed here. Neither is touched by this branch.
- Not run: the web tests, and the unit and integration tests of the API, because nothing in `apps/` changed. The steps for CI below were not run in CI.
- One reviewer read the difference and had 10 findings: 9 corrected (one of them leaves the limit in Deviations 4), one is the missing CI job.

## Seen red

- A style on `/patches`, which fits today: "`/patches` at 360 px: the page is 256 px too wide: … h1 … "Patch Management"", and the check of the title.
- The same style on `/tickets`, which is in the list: "272 px too wide, more than the known 67: [data-testid="tickets-heading"]".
- A wrong list: `/sites` listed with too few pixels fails as wider, `/contracts` with too many as "lower its 400 px", `/patches` as "fits now, take its 50 px out", and an address that is not opened as unknown.

## To look at in a browser

Nothing in the product changed, so nothing has to be looked at before merging. To see a finding of the table for yourself:

1. At 360 px, open a device whose site has one unbroken name of about 50 letters: the head can be pushed sideways.
2. At 360 px and at 1280 px, open a ticket with an attachment whose file name has about 50 letters without a space: the conversation can be pushed sideways.
3. At 360 px, open the sign-in page of a partner whose single sign-on has such a name: the title and the first button are cut.

## Decisions for the owner

1. **Where does the spec run in CI?** Recommended: as steps in `build-web`, which has the build already and blocks a pull request. A job of its own costs more lines and a second set-up.
2. **Which pages are corrected first?** Recommended: the two shared parts (1 and 2 above), then the ticket, because it is too wide on a desktop as well.
3. **Are words of 50 letters too strict?** Recommended: keep them, as the brief asks. File names and addresses of that length do occur.

## Lines for files of others

### `.github/workflows/ci.yml`, job `build-web`

That job already builds `apps/web/dist` and installs a browser on every change of the web application, and it blocks a pull request. Steps there need no new gate output, no new entry in `ci-success` and no change in the queue scripts. Put them after "CSP drift guard (real-browser)", and raise the job's `timeout-minutes` from 20 to 30:

```yaml
      # e2e-tests is outside the pnpm workspace and carries its own lockfile and Playwright version.
      - name: Install e2e dependencies
        working-directory: e2e-tests
        run: npm ci

      - name: Install Chromium for the narrow-window guard
        uses: ./.github/actions/install-chromium
        with:
          working-directory: e2e-tests

      - name: No page is wider than a phone
        run: pnpm --dir e2e-tests exec playwright test --config=playwright.narrow-windows.config.ts

      - name: Upload narrow-window report
        if: failure()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7
        with:
          name: narrow-windows-report
          path: |
            e2e-tests/playwright-report
            e2e-tests/test-results
          if-no-files-found: ignore
          retention-days: 7
```

If a job of its own is preferred, it is this. It then also needs its id in `needs` of `ci-success`, a `NARROW_WINDOWS_RESULT` line and a condition there, and its id in `JOB_CLASSES` of `.github/scripts/queue-selection.mjs`:

```yaml
  narrow-windows:
    name: No page is wider than a phone
    runs-on: ubuntu-latest
    needs: [build-web, changes]
    if: needs.changes.outputs.web == 'true'
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
        with:
          version: ${{ env.PNPM_VERSION }}
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7
        with:
          node-version-file: .node-version
      - uses: ./.github/actions/restore-pnpm-cache
      # The built server loads its packages from node_modules.
      - run: pnpm install --frozen-lockfile
      - uses: actions/download-artifact@REPLACE_WITH_THE_PIN_IN_USE
        with:
          name: web-dist
          path: apps/web/dist
      # Then the four steps above.
```

### `.github/scripts/ci-policy.mjs` and `ci-policy.test.mjs` (both are needed as soon as `ci.yml` names the configuration)

In `POLICY_FILES`, after the line of `playwright.auth-browser-transition.config.ts`:

```js
  'e2e-tests/playwright.narrow-windows.config.ts',
```

In the test "POLICY_FILES is W4's seven plus ...", the expected list becomes:

```js
  assert.deepEqual(configs.sort(), ['e2e-tests/playwright.auth-browser-transition.config.ts',
    'e2e-tests/playwright.narrow-windows.config.ts',
    'e2e-tests/playwright.topology-worker.config.ts']);
```

No line for the public documentation: nothing changes for a user.

## Release note

None. Only a test and a line for developers.

## Pull request text

test(e2e): no page is wider than a phone

A long name pushes a page sideways on a phone. Many pages were corrected by hand, and nothing noticed when it came back.

This adds a Playwright configuration that opens the 67 most used addresses of the built web application at 360 and 1280 px. Every answer of the API is made up and full of long names, so no database or API is needed. Each page is checked for three things: neither the page nor an open dialog is wider than the window, and the title and the first button can be seen. A failure names the page, the pixels and the element.

The frame of the application clips, so the width of the document never grows. The spec therefore measures `<main>`, the panes that scroll by themselves, dialogs and the top bar.

55 addresses are too wide today. They are in `knownTooWide.ts` with their pixels, and that list may only get shorter: a page that gets wider fails, and so does one that improved until its number is lowered or removed. On a listed page, a new overflow smaller than its listed pixels is not noticed.

Checked: 136 of 136 tests pass in about two minutes on 4 processors, and the spec was seen red with a style that widens a page and with a wrong list.

Refs #14905

## Round 2

`origin/fix/shared-parts-joined-37` is merged into `fix/guard-narrow-windows`, nothing else. The numbers, the list, the CI lines and the pull request text below replace those of round 1.

| Point | Result |
|---|---|
| 1. Pages that pass although their part is empty | fixed now. `#devices`, `#tickets` and `#billing` wait for `harbour-03`, `T-2026-1234569`, and for `INV-2026-1234567`, `Q-2026-1234568`, `12.50` and the name of a signed document. The same question was put to all 67 entries, by comparing what each page shows with the answers that hold it. About half waited for a name that several answers share, for example `/devices/groups`, the dashboard, alerts, delivery and the partner settings. They now wait for words of their own parts, and some answers got one more row with a name of its own. The tabs of a record look for their words inside the open tab only |
| 2. A page that led somewhere else | fixed now. The path is compared for every entry, before and after measuring. One entry leads elsewhere on purpose: `/profile` names `/settings/profile`. A new test in the guard refuses the sign-in and expects "led to /login" |
| 3. The list on the merged state | fixed now: 38 entries on 33 addresses, before 62 on 55. 33 at 360 px and 5 at 1280 px; table below |
| 4. The step for CI | written out below, not committed, and tried on a copy |
| 5. The pull request text | corrected, below as a whole |

Also changed: the line in `docs/agents/testing.md` says "67 addresses" instead of "the most used pages", and asks for words that only the page's own answer brings.

### What stays as it is

- `/settings` is filled by no answer, so it waits for a fixed word of its own.
- `/tickets/new` shows its long names only in closed lists. It waits for the chosen organization, which is the only name a person can read there.
- On a ticket, an invoice, an alert and the monitors, some answers are not drawn when the page opens (for example the checklist and the links of a ticket). Their words cannot be waited for.

### Checks

- The whole guard, final code, against the list: 137 of 137 passed. **It takes 2 minutes 13 seconds** on 4 processors with the browser installed and the web application built.
- Unit tests of `e2e-tests`: 8 files of 8, 71 tests of 71. The two files that failed in round 1 needed a browser version that is not installed here; they ran with the installed one.
- Script tests: 1749 of 1749 on the branch, and 1749 of 1749 on a copy with the difference below. That is all 31 files of `.github/scripts/*.test.mjs` and two of `scripts/security` (pinned actions, pinned e2e installation).
- Type check of `e2e-tests/narrow-windows`: green.
- Not run again: `pnpm pre-pr`. Of this round's own changes, all are in `e2e-tests/narrow-windows/` and `docs/agents/testing.md`. The steps below were not run in CI itself.

### Seen red

- With the answer of the part emptied: `#devices`, `#tickets`, `#billing`, `/devices/groups` and `/alerts/delivery` all fail, for example "does not show "T-2026-1234569"".
- With a refused sign-in: `/organizations`, its `#sites` tab, `/settings/partner` and `/settings/billing#documents` all fail with "led to /login".

### The pages that are too wide today

Pixels beyond the right edge, and the innermost elements that are too wide by themselves.

| Page | 360 px | 1280 px | Element that is too wide |
|---|---|---|---|
| `/alerts/<alert>` | 217 | fits | `[data-testid="alert-detail-facts"] > div.contents > p.max-w-2xl.basis-full.text-sm.text-muted-foreground`; also `[data-testid="alert-details-monitor"] > a.flex.items-center.gap-1.text-sm`, `div.flex.items-center.justify-between.rounded-md > div.flex.items-center.gap-3 > div > p.text-sm.font-medium`, `div.flex.items-center.justify-between.rounded-md > div.flex.items-center.gap-3 > div > p.text-xs.text-destructive` and 2 more |
| `/alerts/delivery` | 260 | fits | `div.rounded-lg.border.bg-card.p-6 > div.mt-6.grid.gap-4.sm:grid-cols-2 > div.rounded-lg.border.p-4.transition > p.mt-3.text-sm.text-muted-foreground.truncate`; also `[data-testid="delivery-inherited-channel-<id>"] > div.flex.items-center.justify-between.gap-2 > span.font-medium`, `div.flex.items-start.gap-3 > div > div.flex.items-center.gap-2 > h3.text-sm.font-semibold`, `[data-testid="notification-channel-last-test-error"]` and 4 more |
| `/alerts/monitors` | 123 | fits | `div.focus:outline-none.space-y-3 > ul > li > p`; also `li > ul > li > a`, `[data-testid="recommended-not-attached"]` |
| `/backup` | 186 | 108 | `[data-testid="device-record-link"] > span.min-w-0.truncate`; also `div.mt-4.space-y-4 > div.space-y-2 > div.flex.items-center.justify-between.text-sm > span.font-medium.text-foreground`, `div.mt-4.space-y-3 > div.flex.items-center.justify-between.gap-3 > div > p.text-xs.text-muted-foreground` |
| `/billing/invoices` | 78 | fits | `[data-testid="invoices-row-link-<id>"]` |
| `/billing/invoices/<invoice>` | 139 | 142 | `[data-testid="invoice-detail-from-email"]`; also `[data-testid="invoice-detail-terms"] > p.whitespace-pre-wrap.text-sm.text-muted-foreground`, `[data-testid="invoice-detail-from-name"]`, `[data-testid="invoice-detail-from"] > div.space-y-0.5.text-sm > p.text-muted-foreground` and 2 more |
| `/billing/quotes/<quote>` | 311 | fits | `[data-testid="quote-outline-item-<id>"]`; also `[data-testid="quote-block-callout-content-<id>"] > div.quote-rich-text.prose.prose-sm.max-w-prose > p`, `[data-testid="quote-block-callout-content-<id>"] > p.mb-1.text-sm.font-semibold.text-foreground` |
| `/configuration-policies` | 135 | fits | `[data-testid="device-group-link"] > span.min-w-0.truncate`; also `[data-testid="site-record-link"] > span.min-w-0.truncate`, `[data-testid="config-policy-applies-to-cell"] > div.flex.flex-col.gap-1 > div.flex.flex-wrap.items-center.gap-1 > span.inline-flex.items-center.gap-1.rounded-full` |
| `/configuration-policies/<policy>` | 292 | fits | `[data-testid="device-group-link"] > span.min-w-0.truncate`; also `[data-testid="site-record-link"] > span.min-w-0.truncate`, `[data-testid="reboot-preview-body"]`, `[data-testid="config-policy-record-facts"] > div.contents > p.basis-full.text-sm.text-muted-foreground` and 2 more |
| `/devices/<device>#activities` | 21 | fits | `div.flex-1.min-w-0 > div.flex.items-start.justify-between.gap-2 > div.min-w-0.flex-1 > p.text-sm.font-medium.leading-snug` |
| `/devices/<device>#details` | 160 | fits | `[data-testid="device-warranty"] > dl.divide-y > div.flex.items-center.justify-between.gap-4 > dd.text-right.text-sm.font-medium`; also `[data-testid="control-plane-block-notice"] > p`, `dl.divide-y > div.flex.items-center.justify-between.gap-4 > dd.text-sm.font-medium.text-right.flex > button.inline-flex.h-7.w-7.items-center`, `[data-testid="device-custom-field-value-supercalifragilisticexpialidociousantidisestablish"]` and 16 more |
| `/devices/<device>#hardware` | 148 | fits | `[data-testid="hardware-controller-card"] > header.flex.flex-wrap.items-start.justify-between > div > h4.font-semibold`; also `[data-testid="hardware-controller-card"] > header.flex.flex-wrap.items-start.justify-between > div > p.text-sm` |
| `/devices/<device>#patches` | 18 | fits | `[data-testid="device-patch-approval-ring"]` |
| `/devices/<device>#security` | 108 | fits | `div > div.flex.items-center.gap-3 > div > p.text-sm.text-muted-foreground`; also `div > div.mt-6.grid.gap-4.sm:grid-cols-3 > div.rounded-md.border.bg-muted/30.p-4 > p.mt-1.text-xs.text-muted-foreground` |
| `/devices/groups` | 77 | fits | `[data-testid="unconverted-saved-filter-<id>"] > div.min-w-0 > p.text-sm.font-medium > span.ml-2.text-xs.font-normal.text-muted-foreground`; also `[data-testid="device-group-<id>"] > div.mt-4.rounded-md.border.bg-muted/20 > div.mt-3.flex.flex-wrap.gap-2 > span.rounded-full.border.bg-background.px-3`, `[data-testid="unconverted-saved-filter-<id>"] > div.min-w-0 > p.text-xs.text-muted-foreground` |
| `/devices/unassigned#<device>` | dialog 133 | fits | in the dialog: `div.dialog-panel.w-full.max-w-lg.rounded-lg > div.flex.gap-4 > div.min-w-0.flex-1 > h3.text-base.font-semibold.text-foreground`; also `[data-testid="assign-parked-identity"] > dl.mt-2.grid.grid-cols-[auto,1fr].gap-x-4 > dd` |
| `/integrations` | 98 | fits | `[data-testid="connection-health-open-row"] > div.min-w-0.flex-1 > div.flex.flex-wrap.items-center.gap-2 > span.font-medium` |
| `/login` | 119, title cut | fits | `div.flex.min-h-screen > div.flex.flex-1.flex-col.items-center > main.w-full.max-w-md`; also `[data-testid="login-page"] > div.mb-8 > p.text-sm.font-medium.text-muted-foreground`, `[data-testid="login-heading"]`, `[data-testid="partner-sso-button"]` and 5 more |
| `/organizations` | 85 | fits | `[data-testid="org-board-badge-<id>-external-<name>"]` |
| `/organizations/<org>#billing` | 95 | fits | `[data-testid="invoices-row-link-<id>"]` |
| `/organizations/<org>#overview` | 58 | 63 | `[data-testid="key-date-row-<id>"] > div.min-w-0 > p.mt-0.5.whitespace-pre-wrap.text-xs.text-muted-foreground` |
| `/organizations/<org>#tickets` | 26 | fits | `[data-testid="ticket-priority-chip-<id>"]` |
| `/organizations/<org>#trust` | 135 | fits | `[data-testid="trust-declaration-incident_response_plan"] > div.space-y-1 > p.whitespace-pre-wrap`; also `[data-testid="trust-declaration-incident_response_plan"] > div.space-y-1 > p.text-xs.text-muted-foreground` |
| `/profile` | 219 | fits | `[data-testid="remote-tool-settings"] > select.rounded-md.border.bg-background.px-3`; also `[data-testid="connect-sso-card"] > ul.space-y-2 > li.flex.items-center.justify-between.rounded-md > span.font-medium` |
| `/scripts/<script>` | 105, title cut | fits | `div.flex.flex-col.gap-4.md:flex-row > div.flex.min-w-0.items-start.gap-3 > div.min-w-0 > h1.text-xl.font-semibold.tracking-tight` |
| `/security` | 214 | 32 | `div.rounded-md.bg-muted/30.p-4 > div.flex.items-start.justify-between.gap-4 > div > p.text-sm.font-medium`; also `div.rounded-md.bg-muted/30.p-4 > div.flex.items-start.justify-between.gap-4 > div > p.mt-1.text-xs.text-muted-foreground`, `div.divide-y > a.-mx-2.flex.items-center.justify-between > div.min-w-0 > p.font-medium`, `[data-testid="security-overview-admin-card"] > div.mt-4.space-y-2 > div.divide-y > a.-mx-2.flex.items-center.justify-between` |
| `/security/scans` | 225 | fits | `div.mt-4.grid.gap-4.lg:grid-cols-3 > div.rounded-md.border.bg-muted/20.p-4 > div.space-y-3.mt-3 > div.max-h-64.space-y-1.overflow-y-auto` |
| `/settings/billing#documents` | 25 | fits | `section.rounded-lg.border.bg-card.p-6 > div.mt-4 > div > p.mt-1.text-xs.text-muted-foreground` |
| `/settings/partner` | 110 | fits | `[data-testid="partner-settings-header"] > div.flex.min-w-0.items-start.gap-3 > div.min-w-0 > p.mt-1.max-w-prose.text-muted-foreground` |
| `/settings/ticketing` | 186 | fits | `[data-testid="status-row-<id>"] > td.px-4.py-2.text-sm` |
| `/software-inventory` | 146 | fits | `div.min-w-0.text-right > div.flex.flex-wrap.gap-1 > button.inline-flex.items-center.rounded-full.border > span.ml-1.text-muted-foreground` |
| `/tickets` | 67 | fits | `[data-testid="ticket-priority-chip-<id>"]` |
| `/tickets/<ticket>` | 391 | 103 | `[data-testid="ticket-attachment-file-<id>"] > span.font-medium`; also `[data-testid="ticket-description-message"] > p.max-w-[72ch].whitespace-pre-wrap.text-sm`, `[data-testid="ticket-comment-<id>"] > p.max-w-[72ch].whitespace-pre-wrap.text-sm` and 4 more |

### The step for CI

One difference for four files. All four belong in one commit: the script tests fail when `ci.yml` names the configuration and the others do not.

```diff
diff --git a/.github/scripts/ci-policy.mjs b/.github/scripts/ci-policy.mjs
index 8a65f1a956..c5590b8982 100644
--- a/.github/scripts/ci-policy.mjs
+++ b/.github/scripts/ci-policy.mjs
@@ -24,6 +24,7 @@ export const POLICY_FILES = Object.freeze([
   // Route a changed own test to the job that runs it (routeOwnTest).
   'apps/api/vitest.integration.config.ts',
   'e2e-tests/playwright.auth-browser-transition.config.ts',
+  'e2e-tests/playwright.narrow-windows.config.ts',
   'e2e-tests/playwright.topology-worker.config.ts',
   // Named integration suites (W07b1) and the selector that reads them on PR
   // runs and in the integration sequencer (W07b2, shadow).
diff --git a/.github/scripts/ci-policy.test.mjs b/.github/scripts/ci-policy.test.mjs
index 8696bc3a88..cd33f94640 100644
--- a/.github/scripts/ci-policy.test.mjs
+++ b/.github/scripts/ci-policy.test.mjs
@@ -34,6 +34,7 @@ test('POLICY_FILES is W4\'s seven plus the gate, mobile closure, integration and
   const configs = playwrightConfigs();
   // A parse miss (or a new --config= job) must fail here, not silently shrink the list.
   assert.deepEqual(configs.sort(), ['e2e-tests/playwright.auth-browser-transition.config.ts',
+    'e2e-tests/playwright.narrow-windows.config.ts',
     'e2e-tests/playwright.topology-worker.config.ts']);
   for (const path of [...W4_FILES, '.github/scripts/ci-policy.mjs', '.github/scripts/ci-gate.mjs', '.github/scripts/ci-gate-thin.mjs',
     '.github/workflows/ci-gate.yml', '.github/scripts/mobile-lockfile-closure.mjs',
diff --git a/.github/scripts/queue-selection.test.mjs b/.github/scripts/queue-selection.test.mjs
index c086588b2c..257958d826 100644
--- a/.github/scripts/queue-selection.test.mjs
+++ b/.github/scripts/queue-selection.test.mjs
@@ -85,10 +85,11 @@ test('never-thinned jobs keep the full value', () => {
 });
 test('e2e specs: named → that job; config-selected → that job; otherwise unrun, not a fallback', () => {
   assert.deepEqual(queue.configRoutes(context).map(r => r.config).sort(), [
-    'playwright.auth-browser-transition.config.ts', 'playwright.topology-worker.config.ts',
+    'playwright.auth-browser-transition.config.ts', 'playwright.narrow-windows.config.ts', 'playwright.topology-worker.config.ts',
   ]);
   for (const [path, name] of [
     ['browser-contracts/auth-browser-transition.spec.ts', 'auth-browser-transition-browser-contract'],
+    ['narrow-windows/narrow-windows.spec.ts', 'build-web'],
     ['tests/topology-worker.spec.ts', 'topology-browser-gate'],
     ['tests/topology-baseline.spec.ts', 'topology-browser-gate'],
   ]) assert.deepEqual(queue.routeOwnTest(`e2e-tests/${path}`, context).jobs, [name]);
diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml
index 861b772176..e967b6d011 100644
--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -2379,7 +2379,7 @@ jobs:
   build-web:
     name: Build Web
     runs-on: ubuntu-latest
-    timeout-minutes: 20
+    timeout-minutes: 30
     needs: [lint, typecheck, changes]
     if: needs.changes.outputs.code == 'true' && needs.changes.outputs.app == 'true' && needs.changes.outputs.web == 'true' && !contains(needs.changes.outputs.thin_skip, ',build-web,')
     steps:
@@ -2415,6 +2415,31 @@ jobs:
       - name: CSP drift guard (real-browser)
         run: pnpm --filter @breeze/web run csp:guard
 
+      # No page is wider than a phone. Runs on the build above; every answer of the API is made up.
+      # e2e-tests is outside the pnpm workspace and carries its own lockfile and Playwright version.
+      - name: Install e2e dependencies
+        working-directory: e2e-tests
+        run: npm ci
+
+      - name: Install Chromium for the narrow-window guard
+        uses: ./.github/actions/install-chromium
+        with:
+          working-directory: e2e-tests
+
+      - name: Narrow-window guard (real-browser)
+        run: pnpm --dir e2e-tests exec playwright test --config=playwright.narrow-windows.config.ts
+
+      - name: Upload narrow-window report
+        if: failure()
+        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7
+        with:
+          name: narrow-windows-report
+          path: |
+            e2e-tests/playwright-report
+            e2e-tests/test-results
+          if-no-files-found: ignore
+          retention-days: 7
+
       - name: Upload Web artifact
         uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7
         with:
```

### Pull request text

test(e2e): no page is wider than a phone

A long name pushes a page sideways on a phone. Many pages were corrected by hand, and nothing in CI would see it come back.

This adds a Playwright configuration that opens 67 addresses of the built web application at 360 and 1280 px. Every answer of the API is made up and full of long names, so no database or API is needed.

Each address is checked for three things:

- the page is not wider than the window;
- a dialog that is open is not wider than the window;
- the title and the first button can be seen.

Three addresses are checked for fewer. On `/devices/unassigned#<device>` a dialog covers the title and the button, so they are not checked. On `/login` and on a script (`/scripts/<id>`) the title is cut off at 360 px today, so that check waits until they are corrected.

An address counts as opened once it shows words that only its own answers bring, at the path that was asked for. A page that stays empty or leads to the sign-in page fails.

The frame of the application clips, so the width of the document never grows. The guard therefore measures `<main>`, the panes that scroll by themselves, open dialogs and the top bar. A failure names the page, the pixels and the element.

33 of the 67 addresses are too wide today: all 33 at 360 px, and 5 of them at 1280 px as well. They are in `knownTooWide.ts` with their pixels, and that list may only get shorter. A page that gets more than 8 px wider fails. So does a page that improved by more than 8 px, or fits again, until its line is corrected.

No job runs the guard until the step for `build-web` is added to `ci.yml`.

Checked: 137 of 137 tests pass in 2 minutes 13 seconds on 4 processors. The guard was seen red with a style that widens a page, with a wrong list, with empty answers and with a sign-in that is refused.

Refs #14905
