---
tracking_issue: LanternOps/breeze#13085
---
# Printer Supplies Dashboard — Plan Index

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement a wave plan task by task. Read the spec, this index, and
> then your wave's plan. Steps use checkbox (`- [ ]`) syntax.

**Goal:** One page where an MSP sees every network printer it manages (supplies, page volume, run-out
estimate, coverage gaps) and a usage report for a date range, backed by durable daily readings.

**Architecture:** When an SNMP poll result is ingested, a separate phase decodes Printer-MIB rows and
upserts current state and one daily reading per printer and per supply into four org-scoped tables keyed
on the SNMP enrollment. Two tenant-scoped reads under `/monitoring` join those tables to discovered
assets and compute state, run-out estimates and page totals with pure functions in `packages/shared`.
A read-only Astro + React page renders them.

**Tech stack:** PostgreSQL + Drizzle (forced RLS), Hono/TypeScript API, BullMQ, `packages/shared`,
Astro + React web. No agent change.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-printer-supplies-dashboard-design.md` (approved
2026-12-03). Section numbers below (§) refer to it. Source request: #13018. Tracking issue: #13085.

One plan document per wave. Each wave is one PR on its own branch
`feature/<parent#>-printer-supplies/wave-<sub-issue#>` with `Closes #<sub-issue#>` in the PR body. State
lives on GitHub (feature-lifecycle); the wave issue is the source of truth for status, never this index.

| Wave | GitHub wave | Plan | Depends on | Ships |
|---|---|---|---|---|
| W01a | W01 | [Schema and tenancy: four tables, RLS, registrations, org-merge proof](2026-12-03-printer-supplies-w01a-schema-tenancy.md) | — | schema only, no behavior |
| W01b | W02 | [Decode module, ingest writer, retention job](2026-12-03-printer-supplies-w01b-ingest-writer.md) | W01a | **readings start accruing** |
| W02 | W03 | [Derivations and the fleet and usage reads](2026-12-03-printer-supplies-w02-api-reads.md) | W01b | API only |
| W03 | W04 | [Web page, sidebar, locales, docs, Playwright spec](2026-12-03-printer-supplies-w03-web.md) | W02 | the visible feature |

The feature tool accepts wave keys of the form `W01` only, so the tracking issue numbers the four PRs
W01 to W04 ("GitHub wave" above, the key to pass to `start_wave` and `complete_wave`). The plan key
(W01a …) is what every plan document uses.

## Sequencing rules

1. **W01a and W01b merge and deploy before anything else is reviewed for polish.** Every day they are not
   in production is a day of page history that cannot be recovered (§5.6).
2. W02 and W03 can be built on a stack with W01b running, but W03 needs real readings to look right:
   give the stack a few polls of a real or simulated printer first.
3. The registered report type (spec W04, §11) is **not planned and not registered**. It needs the
   owner's go (§15 O1).

## Deviations from the spec

| Spec | Plan | Why |
|---|---|---|
| §11 W01 is one wave | Split into W01a (schema) and W01b (writer) | One reviewable risk per PR: tenancy, then the ingest path. |
| §5.5 retention "follows `jobs/snmpRetention.ts`" | Uses `runRetentionTarget` and ships report-only behind `PRINTER_READINGS_RETENTION_ENFORCE` | That is the convention for every retention target added since #4342 (`jobs/retentionTarget.ts` header). Nothing is eligible for 26 months either way. |
| §6.1 the device card's `-3` change lands with the shared module (W01) | The card keeps today's rendering in W01b and adopts "ok" in W03 | The change needs a new string in eight locales, which belongs with the web wave. |
| §6.4 a reset counts the new value | A reset whose new value is itself over the 200,000-pages-per-day cap counts zero and is flagged as a jump | A count that drops by a handful (a service correction) would otherwise add the whole lifetime count. Same anti-goal (§3). |
| §6.4 pooling by serial | Rows with no serial join the asset's only serial when there is exactly one | A printer that starts reporting its serial part-way through must not split into two series. |
| §7 baseline is "the last reading before the window" | Looked up at most 35 days before the window | Bounds the read. A printer silent for longer is marked partial. |
| §7 the usage response has no `truncated` | It has one, with the same 2,000-row cap as the fleet read | A partner-wide year of usage needs a bound too. |
| §4 the run-out tooltip says how many more days of readings are needed | It says at least 7 days are needed | The count would need history the response does not carry. |
| §7 the web sorts client-side | One fixed order (most urgent first), no sortable headers | Sortable headers need their own string catalog; the cards and filters cover the questions in §1. |

## Contracts shared between waves

Names every wave relies on. A wave plan's Interfaces blocks repeat only what that wave produces or
consumes.

- **Tables** (W01a): `network_printers`, `network_printer_supplies`, `network_printer_daily_readings`,
  `network_printer_supply_daily_readings`. Drizzle exports `networkPrinters`, `networkPrinterSupplies`,
  `networkPrinterDailyReadings`, `networkPrinterSupplyDailyReadings` from `apps/api/src/db/schema/networkPrinters.ts`.
- **Decode** (W01b): `packages/shared/src/utils/printerMib.ts`, imported as `@breeze/shared`.
- **Derivations** (W02): `packages/shared/src/utils/printerDerivations.ts`.
- **Response types** (W02): `packages/shared/src/types/networkPrinters.ts`.
- **Routes** (W02): `GET /monitoring/printers`, `GET /monitoring/printers/usage`.

## Local test commands

```bash
cd packages/shared && npx vitest run src/utils/<file>.test.ts          # one shared test file
cd apps/api && npx vitest run src/<path>.test.ts                        # one API unit test file
pnpm test-stack up                                                       # private Postgres + Redis for this worktree
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/<file>
DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
pnpm test-stack down                                                     # nothing tears it down for you
```

Never `pnpm --filter <pkg> test -- --run <path>`: the `--` makes it run the whole suite
(`docs/agents/testing.md`). Run the **whole** API unit suite before each PR; several registry contract
tests (`orgMerge.test.ts`, `mcp-coverage.test.ts`) only go red in the full run.
