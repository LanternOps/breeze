---
title: Critical patch alerts and fast fleet remediation
date: 2026-12-14
status: proposed
issue: 14109
review: 2026-12-14, revise before planning (see Review findings and Open Decisions)
baseline_commit: 8329045244
scope: vulnerability management, AI patch agent, AI Operator, patching, notifications, agent, web
---

# Critical patch alerts and fast fleet remediation

**One timely MSP email, a prepared plan per customer, and the least disruptive effective fix.** This is an everyday vulnerability management feature. It works with [Outbreak Mode](../ai-mcp/2026-12-14-outbreak-mode-design.md) disabled. No advisory, score, recommendation, failed patch, email click or plan approval can activate emergency authority.

[Try the offline walkthrough](assets/2026-12-14-outbreak-mode.html) by opening the HTML file locally. It uses synthetic customers, times and outcomes. This proposal changes no live permissions or schedules.

## What the technician sees

At 09:00 Breeze correlates a new vendor update with an existing advisory. At 09:04 an on-call technician sees this message. Times illustrate the intended experience.

> **IIS and ASP.NET under active exploitation · 18 affected servers across 3 customers**
>
> Six are already scheduled by existing update rings. Your approval can protect 10 more. Two need manual review. Four additional servers have stale inventory.
>
> Two update families apply. Standard installations require a server restart. Breeze will test one server first in each eligible group and stop on a failed health check.
>
> **Fix my fleet now**
> Opens the plans in Breeze. You choose which customers to authorize.

The button opens the authenticated incident. The technician expands the waiting customer, sees the actual packages, affected services, restart impact, exclusions, fallback and deadline, then confirms once with step-up authentication. Breeze schedules the approved steps under normal patch policy. A second customer already has a scheduled job. A third needs an owner to resolve an exception. A stop control and the reason for each decision stay visible. An operator can leave and return from another device.

If there is no verified fix, the button says **Review exposure**. If all eligible plans have already started, it says **Track response**. Acknowledging a warning never authorizes future work.

## Choose the least disruptive path per customer

| State | What the plan offers |
| --- | --- |
| Scheduled or verified | Show each state separately. Link to the existing job or the evidence of a verified fix. Monitor it, flag a missed window or failed restart and avoid duplicate work. |
| Ready for fast patching | Bring forward the next permitted rollout. Select the smallest sufficient set of trusted fixes, consolidate restarts, test on a canary and expand automatically under ordinary controls. |
| Approval or scheduling needed | Offer one scoped decision for the exact eligible plan. Show the earliest allowed start and any outstanding ring approval, maintenance or restart decision separately. |
| No safe fix yet | Offer read-only assessment, a vendor-supported mitigation for normal change review, or an assigned investigation with the next check time. Rebuild as soon as a verified fix arrives. |

An MSP overview is a view over independent customer plans. A device in a restricted site contributes neither details nor counts outside the viewer's scope. A site-limited responder can approve only an independently generated plan wholly within their authority. Honor existing enrollment and correlation settings. No new standing auto-approval follows from subscribing to alerts.

## Detect early and decide what warrants interruption

| Evidence | Proposed intake | Permitted use |
| --- | --- | --- |
| Microsoft [MSRC revisions](https://github.com/microsoft/MSRC-Microsoft-Security-Updates-API/blob/main/docs/swagger.yaml), vendor security notices and out-of-band releases | Check every 5 minutes where supported. Track each document's revision and content hash, including previously processed months. | Product scope, corrective packages, workarounds and explicit reports of active exploitation. |
| [CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog) and national CERT advisories such as [CERT-EU](https://cert.europa.eu/publications/security-advisories/2026-024) | Check for changes every 15 minutes. Keep unmatched entries. | Exploitation evidence or related-advisory context. Preserve which claim each source makes. |
| [NVD](https://nvd.nist.gov/developers/vulnerabilities) CVE revisions, CVSS and [FIRST EPSS](https://www.first.org/epss/faq) | Incremental modified-date sync plus daily reconciliation and daily EPSS enrichment. | Severity and estimated probability of exploitation in the next 30 days help rank work. Neither proves an attack. |
| Public researcher reports, vendor status posts, security news and community discussion | Curated, allowlisted sources with independent attribution. Collapse syndicated copies. | Create a watch item, refresh existing inventory and seek corroboration. Never authorize a change. |
| Customer telemetry | Event-driven, authenticated, organization-bound | Promote local incidents, prioritize exposure and check results. Never share customer evidence through a public feed. |

These are polling targets subject to source limits. Use conditional requests, bounded parsing, timeouts, jitter, backoff and overlap windows. Reconcile periodically even when upstream revision metadata appears unchanged. Store publication, retrieval and last successful sync separately. Alert on stale sources and parser drops. A failed or empty refresh cannot erase confirmed risk or imply a clean fleet. Block new plan approvals when required evidence expires.

1. **Watch.** Keep a stable source/advisory identifier even with no CVE, score, package or fixed build. Link aliases later. Store source URL, publisher, revision, timestamps, hash and individual claims. Treat all text as untrusted data. Fetch only configured feeds. Never follow embedded instructions or let text supply executable content, targets, package URLs or permissions.
2. **Prepare.** On a credible urgent advisory, vendor Critical rating, CVSS ≥9, known exploitation or local incident, match inventory immediately. Correlate related fixes by vendor guidance and common remediation path, retaining separate per-CVE applicability. A related High issue can belong in the same plan. Refresh on changed evidence, KEV addition, new package, reconnect, inventory change or reopening.
3. **Page.** Send an urgent alert when exploitation is confirmed and exposure is confirmed or plausible, a vendor calls for emergency remediation on matching systems, or a trusted local detection requires patch assessment. Unknown coverage gets an assessment request. High scores alone enter normal triage. No affected or unknown systems means no urgent mail.
4. **Prepare the fix.** Evaluate remediation under normal patch policy regardless of whether a CVE has scored yet. Corroboration can change urgency. Only verified package evidence can make a device actionable. Keep unrelated incidents separate, even when they share a vendor or release date.

The AI summarizes cited evidence, prioritizes approved options, explains tradeoffs, follows up on missing observations and proposes plan revisions. Deterministic services select and validate effects. A model outage leaves the structured summary, matching, notifications and approved recipes functional.

## Catch failures even on quiet news days

Reevaluate on patch scans, install results, reboot and heartbeat events, ring changes and approaching customer deadlines. Run a periodic backstop for missing events. Track each applicable fix per device and roll up distinct devices by customer. A server requiring two fixes counts once in the email and stays affected until both are verified. Show the last successful assessment alongside unknown coverage.

| Transition | Intervention |
| --- | --- |
| Next permitted window falls after the customer's remediation deadline | Show the gap and ask the patch owner to schedule an earlier permitted window. Avoid duplicating an existing rollout. |
| Update installed but a restart is overdue | Offer the permitted restart and verification step alone. Do not reinstall the package. |
| Update repeatedly fails, gets withdrawn or is superseded | Halt affected rollout steps. Show the error class or vendor revision and rebuild only the affected plans. |
| Previously protected device becomes exposed again | Reopen the finding with old and new evidence. Distinguish a genuine regression from stale inventory. |
| Unknown inventory exceeds the customer's freshness limit | Request a rescan, identify the coverage owner and keep these devices out of the verified total. |

Treat a newly missed deadline or failed protection on an actively exploited issue as an escalation of the same case. Group lower urgency changes in a digest. Repeated identical observations update timestamps without sending mail. Resolve after fresh verification, retain the history and report exceptions with a named owner. A reported active compromise can open a linked security incident for a human to assess.

## Plan construction and execution

Each revision freezes the organization, permitted sites, device identities, advisory evidence, recipe version, exact ordered operations per device, package source and immutable provider identifiers, prerequisites, restart rules, canary groups, concurrency and exposure budgets, deadlines, verification and recovery. Include a reason and next owner for every excluded target. The UI must account for all devices, even when the model sees only a sample.

- **Match with evidence.** Use a current feature/component inventory, OS edition, servicing branch, build and revision, framework version, installed fixes and offered package identities. Check vendor applicability and supersedence per component. Rank known internet exposure first. Unknown exposure is distinct from internal-only. Missing data, offline devices, conflicting sources and unproven package mappings stay out of execution. Refresh through existing read-only collection. Recheck accepted risks and exclusions against policy without silently clearing them.
- **Keep normal authority.** Preserve update rings, exclusions, maintenance suppression, restart rules and deferrals. Install and reboot are separate effects. The fast path can start immediately only when these rules permit. Report an intervening approval honestly. Never silently change standing policy.
- **Approve a plan once.** Bind an interactive assertion to user, organization, incident, revision digest, decision and single-use nonce. The proposed plan approval covers only reviewed supervised effects under normal permissions. It cannot satisfy a separate mandatory approver. New effects, changed packages or a material advisory correction invalidate outstanding approvals. Show a diff before reapproval. Recheck expiry, ownership and current access even after confirmation.
- **Start small, move fast.** Partition by customer, service dependency and update combination. Select an eligible representative per group. Respect minimum healthy capacity and never restart both sides of a redundant pair together. Singletons without a safe outage allowance require human scheduling. Proposed pilot defaults are one canary, two independent healthy observations over five minutes, then waves up to 10% rounded up, capped by policy and availability. At least one actual verified install is required per group. No skipped, failed, offline or unknown result counts toward that threshold.
- **Fence every effect.** Check live membership, permissions, policy, kill switches, approval expiry, recipe, patch identity, health, budget and stop generation before enqueue, command claim and actual start, including retries and restarts. Require an online, capable agent and just-in-time validation. Skip offline devices and reassess on reconnect. Serialize against scheduled work per device and deduplicate by operation identity. Reconcile uncertain results before any retry. Cancel any dependent reboot reservation when the plan stops or expires.
- **Verify independently.** Require per-update results, fresh installed-state evidence, a new boot observation where required, agent return and service/application checks against baseline. Missing offers and job success alone prove nothing. Preserve distinct states for mitigated, installed awaiting restart, verified, failed, unknown and excluded. A failed canary, time-out, missing telemetry or health regression halts expansion and pages the owner. Do not assume every patch can be uninstalled. Route to the documented recovery owner unless a tested reversal was expressly authorized.

Stopping a plan cancels unsent work for that customer. Show what is already in progress and continue verification. An unrelated ring job remains under its own controls. Closing requires a disposition, owner and follow-up deadline for unresolved exposure. Keep suspected compromise on a separate investigation track even after patch verification.

## One alert and a durable record

Group by incident and authorized recipient within one partner. Resolve active users, current permissions and site scope again at send and open. Render only visible counts. Deduplicate the initial notification by partner, recipient, incident and channel using a transactional outbox. A brief aggregation window must not delay an existing patch job. Update the incident in place. Escalate only material changes such as a newly available fix, failed health check or missed acknowledgement, in the same thread where possible. Show delivery failures in the console and use a configured backup channel.

The email contains no device names, secrets or bearer authority. Link scanners, previews and forwarded links can only navigate. Opening a link never changes state. Resolve the current plan after sign-in. A stale link shows the revision diff. Recheck scope, CSRF protection, fresh assurance and digest on POST. Keep separate decisions and outcomes for each customer. Never approve a mixed-tenant batch.

Record source transitions, matches and exclusions, plan revisions, approval or policy basis, stops, denials, overrides, attempts, command receipts and independent checks. Use an append-only event stream with an organization sequence, actor, time, reason, evidence references, operation ID and redacted before/after values. Commit authorization, event and outbox together before dispatch. If durable recording fails, suspend new mutations. Make stop available independently of the model and event delivery. Reconcile after worker failure. Provide live updates with a cursor for replay, a customer-scoped export and a final exception report. Show source lag, decision latency, time to first verified protection, affected denominator, remaining unknowns, failures, service regressions and stop propagation time.

## Acceptance replay · December 2026

[CERT-EU 2026-024](https://cert.europa.eu/publications/security-advisories/2026-024) grouped three issues and revised its notice on December 10. Replay the revisions in order and out of order. Preserve the incident ID.

| Component | Evidence to keep distinct | Expected plan behavior |
| --- | --- | --- |
| ASP.NET on .NET Framework · CVE-2026-142748 | Critical, active exploitation | Resolve the applicable December 8 .NET Framework update separately. |
| HTTP.sys · CVE-2026-145705 | High, CVSS 7.5 | Evaluate the individual Windows fix and documented supersedence. Include it even below the Critical cutoff. |
| IIS · CVE-2026-105519 | Critical, active exploitation | Re-evaluate the same month's release for the December 10 out-of-band cumulative Windows update. |

[Microsoft's update guidance](https://www.microsoft.com/en-us/msrc/blog/2026/12/customer-guidance-for-the-out-of-band-iis-security-update-cve-2026-105519) distinguishes the cumulative Windows update from the separate .NET update. Where both apply, plan both before one full restart when supported. Check Hotpatch release notes separately. Verify each issue independently. [Microsoft's investigation guidance](https://www.microsoft.com/en-us/security/blog/2026/12/11/critical-asp-net-iis-vulnerabilities-exploitation-mitigation-microsoft-defender-guidance/) warrants a separate compromise review for exposed systems. Never automatically rotate application keys as part of a patch plan.

## Delivery order and release tests

Paths below are relative to `apps/api/src` unless noted. Each increment is independently useful. None depends on emergency AI privileges.

1. **Revision-aware intake.** In `jobs/vulnerabilityJobs.ts`, `resolveMonthsToSync` currently skips months at or before a valid cursor. `services/msrcClient.ts` only produces records with a CVE and a type 2 remediation with a fixed build. Add immutable public advisory revisions alongside the CVE catalog. Advance per-document checkpoints only after durable ingestion. Preserve unmatched KEV entries from `services/exploitFeeds.ts`. Test same-month additions, corrections, withdrawal, no-CVE → CVE, no-fix → fixed, out-of-order retries and source outage. Keep the daily reconciliation in `jobs/scheduleRegistry.ts`.
2. **Fleet relevance and delivery.** Extend `services/vulnerabilityCorrelation.ts` with indexed candidate selection and component evidence. Recompute incrementally even for an existing finding. Track missing, superseded, failed, repeatedly deferred, awaiting restart, unverified and reopened patch states. Use the outbox pattern from `jobs/aiBudgetAlertDelivery.ts` and `services/emailLayout.ts` for a scoped digest with plain-text fallback. Start with read-only plans. Replay 10,000 devices, measure source lag separately and target p95 under five minutes from accepted revision to visible plan. Verify duplicate jobs, coalesced CVEs, revoked recipients, stale coverage and link scanners.
3. **Exact delivery before enabling the fix button.** Reuse `services/aiAgents/patchPlan.ts` membership checks. The cumulative fallback in `services/vulnerabilityRemediation.ts` lacks exact attribution. A job that names its patches already installs only those: `jobs/patchJobExecutor.ts` narrows to the IDs that `services/aiToolsFleet.ts` stored and skips the device when the list is malformed. What is missing is a per-device list. A job is patch IDs × device IDs, so a plan that pairs different fixes with different devices cannot be expressed. Introduce an explicit per-device exact-target job variant. Require equality between reviewed and dispatchable identities through the agent provider. Refuse malformed, empty, unavailable or substituted inputs. Test that a second eligible, unrelated package never reaches the wire. Preserve normal ring jobs.
4. **Supervised execution.** Build on [Operator P4-1 and P4-3](../../plans/ai-mcp/2026-09-07-ai-operator-completion.md) and [the patch agent](../ai-mcp/2026-09-13-ai-patch-agent-design.md). Existing `services/approvals/batchDecide.ts` supports up to 50 homogeneous supervised cards. A mixed-effect plan needs a distinct authorization contract. Until then show the actual decisions required. Test partial package success, empty canaries, concurrent scheduler, restart deferral, device move, stale evidence and post-restart health failure.
5. **Isolation throughout.** Keep public revision records free of tenant data and document system scope explicitly. Every tenant plan, target, event and delivery row uses direct org scope with forced RLS from its creating migration. Build the MSP projection from authorized org results, never a shared executable plan. Test same-partner cross-org writes as `breeze_app`, site filtering, 401/403, invalid inputs, stale revisions and duplicate submissions. Use `runAction` for web mutations and hash state for the selected customer.

## Review findings · 2026-12-14

Reviewed against main `9211196460`; every code reference above was checked there. Verdict: **revise before planning.** The intake and alert half is sound and can become waves. The execution half depends on parts that do not exist yet.

1. **Windows OS vulnerabilities are not matched today.** `correlateOsVulns` covers macOS only (#2291, open), and the agent collects no IIS role or .NET Framework release evidence. The acceptance replay above (IIS, HTTP.sys, ASP.NET) cannot pass until both exist. The advisories it replays are real and current.
2. **Canary, waves and health checks are unbuilt.** Operator P4-1 (#4173) is open. Patch jobs have no stagger (#14012) and no reboot ordering (#5235). Nothing in the patch path checks service health after an install.
3. **Every feed and the correlation pass run once a day.** MSRC, NVD, KEV with EPSS, and correlation are daily jobs in `jobs/scheduleRegistry.ts`. Vulnerability scanning is off unless a configuration policy enables it. A five-minute target needs event-driven correlation; a faster timer is not enough. A new KEV flag on an existing finding emits no event today.
4. **The exact-delivery claim was out of date** and is corrected in increment 3 above. A job that names its patches already installs only those.
5. **Settings have no home.** Recipients, urgency threshold, freshness limit, customer remediation deadline, backup channel and aggregation window are unplaced. Partner-wide first applies. State the home, level, resolver and before/after count for each (settings rule 9). The deadline may duplicate ring `deadlineDays`.

Also to settle in the revision:

- **Reuse what ships.** The patch agent already owns chase and retry, reboot planning, next-window projection and episode dedupe; extend it. Send through `notification_channels` and its routing, which are already org or partner. The outbox precedent is `connection_health_incidents` with its per-user digest ledger. The AI budget outbox is org-scoped and does not fit a partner alert.
- **Approval authority.** Rings and patch approvals sit on the partner axis. A site-limited or org-scoped responder cannot approve a plan that needs a ring approval. "Never approve a mixed-tenant batch" contradicts the shipped cross-org batch decide. See decision 4.
- **Holds.** A version hold from the patch-outcome work (in design) must block a fast plan and show as an exclusion with an owner.
- **Tables.** Public advisory revisions follow the `vulnerabilities` shape: forced RLS, no tenant policy, listed as exempt. Each per-org plan, target, event and delivery table needs cascade, merge and export registration, the device lists, and a retention class (#11586).
- **Names.** "Incident" collides with the `incidents` table and Security Response. Pick another noun for the alert case.
- **Paging rule.** "Plausible exposure", "credible urgent advisory" and "trusted local detection" need a deterministic predicate. See decision 6.
- **Polling.** Every self-hosted server would poll MSRC and NVD itself, and `NVD_API_KEY` is optional. See decision 1.
- **Platforms.** The design reads as Windows only. Say so, or scope macOS and Linux.
- **"Fix my fleet now".** The plan can still need per-customer authorization, ring approvals and a window. The label should promise no more than one click delivers.
- **Replay fixtures.** Record the advisory revisions in the repo so the test does not depend on live pages. CERT-EU 2026-024 v1.1 scores CVE-2026-105519 at CVSS 8.1; the table calls it Critical and should name the source of that rating.

## Open Decisions

Owner calls. Each carries a recommendation; none is settled.

1. **Where advisory intake runs.** (a) Each instance polls every source. (b) The hosted service mirrors the feeds and self-hosted instances pull from it. (c) Each instance polls, at conservative defaults. **Recommend (b):** one place to curate sources, and no fleet of servers polling MSRC and NVD.
2. **Execution scope for the first release.** (a) Alerts and read-only plans. (b) Also bring an existing ring job forward. (c) Canary and waves. **Recommend (a), then (b):** (c) needs #4173, #14012 and #5235.
3. **Windows OS matching (#2291).** (a) A prerequisite wave of this feature. (b) Fold it into vulnerability catalog coverage. (c) Its own feature. **Recommend (a):** nothing here works on Windows without it.
4. **Approval across customers.** (a) One ceremony per customer. (b) Reuse the shipped cross-org batch decide for non-critical tiers. **Recommend (b).**
5. **News and community sources.** (a) Leave them out. (b) Watch items only, curated on the hosted side. **Recommend (a) for the first release:** there is no owner and no list.
6. **What pages someone.** (a) A deterministic rule table: known exploitation or a vendor "exploitation detected" flag, plus at least one matched device. (b) AI-assessed urgency. **Recommend (a):** it can be tested and it survives a model outage.
