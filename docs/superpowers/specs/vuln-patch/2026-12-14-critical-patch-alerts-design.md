---
title: Critical patch alerts and fast fleet remediation
date: 2026-12-14
status: proposed
issue: 14109
review: 2026-12-14, revised after spec approval (decisions settled)
baseline_commit: acd3b77e15
scope: vulnerability management, AI patch agent, patching, notifications, agent, web
---

# Critical patch alerts and fast fleet remediation

**One timely MSP email, a prepared plan per customer, and the least disruptive effective fix.** This is an everyday vulnerability management feature. It works with [Outbreak Mode](../ai-mcp/2026-12-14-outbreak-mode-design.md) disabled. No advisory, score, recommendation, failed patch, email click or plan approval can activate emergency authority.

[Try the offline walkthrough](assets/2026-12-14-outbreak-mode.html) by opening the HTML file locally. It uses synthetic customers, times and outcomes. The walkthrough predates the settled decisions: its button reads "Fix my fleet now" and it shows a canary followed by staged servers, which is the deferred increment. Release 1 opens read-only plans from a **Review plans** button. This proposal changes no live permissions or schedules.

**Scope.** Release 1 is alerts and read-only plans. Release 2 adds bringing an existing ring job forward. Canary, waves and post-install health checks are deferred behind #4173, #14012 and #5235. Both releases cover Windows devices only, starting with Microsoft advisories for the OS, IIS and .NET Framework. Whether third-party Windows applications join release 1 is open question 3. macOS and Linux are out of scope (see Windows applicability).

**Name.** The object this feature creates is a **remediation case**: one per partner per advisory family. It is not an incident. Incidents belong to Security Response (`/incidents`) and the `incidents` table. A remediation case may link to a security incident; it never becomes one.

## What the technician sees

At 09:00 Breeze ingests a revised Microsoft advisory that marks an IIS flaw as exploited. A few minutes later an on-call technician gets this message. Times illustrate the intended experience.

> **IIS under active exploitation (Microsoft) · 18 affected servers across 3 customers**
>
> Six are already in a scheduled ring job. Ten have an approved fix but no job before the customer's deadline. Two need manual review. Four more servers have inventory older than the freshness limit.
>
> One cumulative Windows update and one .NET Framework update apply. Both require a restart.
>
> **Review plans**
> Opens the remediation case in Breeze.

The button opens the authenticated case. The technician expands a customer and sees the actual packages, affected services, restart impact, exclusions with owners, the customer's deadline and the earliest permitted window. In release 1 the plan is read-only: it links to the existing ring, job or approval that would deliver the fix. In release 2 the technician can bring the fix forward for that customer, under the approval rules below. An operator can leave and return from another device.

The button says **Review plans** when a verified fix exists, **Review exposure** when none does, and **Track progress** once every eligible plan has a job. Acknowledging a case never authorizes future work.

## Choose the least disruptive path per customer

| State | What the plan offers |
| --- | --- |
| Scheduled or verified | Show each state separately. Link to the existing job or the evidence of a verified fix. Flag a job that starts after the customer's deadline. |
| Fix approved, no timely job | Release 1: show the earliest permitted window and the gap to the deadline. Release 2: offer to bring the fix forward into an exact-target job. |
| Approval or scheduling needed | Show the outstanding ring approval, maintenance window or restart decision, and who can make it. |
| Held | A version hold or ring block rule covers the patch. Show it as an exclusion with the hold's owner. The case never clears a hold. |
| No safe fix yet | Offer read-only assessment, the vendor's documented mitigation for normal change review, or an assigned investigation with the next check time. Rebuild when a verified fix arrives. |

An MSP overview is a view over independent customer plans. A device in a restricted site contributes neither details nor counts outside the viewer's scope. Honor existing enrollment and correlation settings. Subscribing to alerts creates no standing auto-approval.

## Advisory intake

**Where it runs.** The hosted service mirrors the advisory feeds. Self-hosted instances pull from the mirror and no longer poll MSRC or NVD themselves. Sources are curated in one place, and only the mirror needs an `NVD_API_KEY`. The mirror location is configuration: `ADVISORY_MIRROR_URL`, with `https://advisories.example.com` as the placeholder in `.env.example`.

| Source | Mirror checks upstream | Permitted use |
| --- | --- | --- |
| Microsoft [MSRC revisions](https://github.com/microsoft/MSRC-Microsoft-Security-Updates-API/blob/main/docs/swagger.yaml), out-of-band releases | Every 5 minutes where the API allows. Every document's revision and content hash, including months already synced. | Product scope, corrective packages, fixed builds, workarounds, vendor severity and the "exploitation detected" flag. |
| [CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog) | Every 15 minutes. Keep entries with no catalog match. | Known exploitation. |
| National CERT advisories such as [CERT-EU](https://cert.europa.eu/publications/security-advisories/2026-024) | Every 15 minutes. | Related-advisory context. Each claim keeps its source. A CERT claim alone never pages. |
| [NVD](https://nvd.nist.gov/developers/vulnerabilities) CVE revisions, [FIRST EPSS](https://www.first.org/epss/faq) | Incremental modified-date sync, daily reconciliation, daily EPSS. | Severity and estimated exploitation probability rank work. Neither proves an attack. |

News, researcher posts and community discussion are not sources in either release.

**What a self-hosted instance pulls.** The mirror serves an ordered change stream: each entry is one immutable advisory revision or catalog delta with a sequence number. An instance asks for changes after its last committed sequence every 5 minutes, using a conditional request so a quiet interval costs one round trip. It ingests catalog deltas through the existing upserts in `jobs/vulnerabilityJobs.ts` (`syncMsrcMonth`, `syncNvd`) and `services/exploitFeeds.ts` (`enrichExploitSignals`), with the HTTP fetch replaced by the mirror read. It advances its cursor only after the batch commits. Mirror responses are signed; a batch that fails verification is refused and the source stays stale. The SOFA macOS sync is unchanged.

**When the mirror is unreachable.** The instance records the failure in `vulnerability_sources` under a `mirror` row and keeps the last successful time. Past the staleness bound, the Vulnerabilities page and every open case show "Advisory feed stale since <time>", and partner admins get one notification. A stale or empty feed never closes a case, clears a finding or implies a clean fleet. A plan whose required evidence has expired cannot be approved until the feed recovers.

**Revision awareness.** A revised or out-of-band advisory in a month already synced must be picked up. Today `resolveMonthsToSync` skips months at or before the MSRC cursor; #14110 fixes that for the direct sync and is a prerequisite. The mirror goes further: it stores each document revision with its hash in `advisory_revisions` and re-reads the current and previous month on every pass, so a same-month addition, correction, withdrawal, no-CVE → CVE or no-fix → fixed change produces a new revision.

**Handling text.** Keep a stable source and advisory identifier even with no CVE, score, package or fixed build, and link aliases later. Store source URL, publisher, revision, publication and retrieval times, hash and the individual claims. Treat all text as untrusted data. Fetch only configured feeds. Never follow embedded instructions or let advisory text supply executable content, targets, package URLs or permissions. Use bounded parsing, timeouts, jitter and backoff, and alert on parser drops.

## Windows applicability and component evidence

Windows OS vulnerabilities are not matched today: `correlateOsVulns` in `services/vulnerabilityCorrelation.ts` covers macOS only (#2291). Windows OS matching is the first prerequisite wave of this feature. Nothing here works on Windows without it.

- **OS matching (#2291).** Match MSRC product scope (edition, version, servicing branch) and fixed build against the agent's reported `CurrentBuildNumber.UBR`, which `agent/internal/collectors/hardware_windows.go` already collects. Record per-CVE applicability and supersedence from the MSRC revision.
- **Component evidence (agent).** The agent does not report the IIS role or the .NET Framework release today. Add both to Windows inventory: whether the Web Server (IIS) role is installed, and the .NET Framework 4.x release value. The acceptance replay needs both. A device whose agent cannot report them is **unknown** for those components, never clean.

**macOS and Linux.** Out of scope for both releases. macOS OS findings from the SOFA correlation and third-party software findings on macOS and Linux stay on their current path: the Vulnerabilities page and normal triage. They do not open a remediation case. Breeze matches no Linux OS vulnerabilities today. Extending cases to either platform is a separate spec.

## Event-driven correlation

Every feed and the correlation pass run once a day today (`jobs/scheduleRegistry.ts`: `vulnerability-msrc-sync`, `vulnerability-nvd-sync`, `vulnerability-kev-epss-sync`, `vulnerability-correlate`). A faster timer would not help: correlation must start from the change that matters.

**Triggers.** Each one enqueues a targeted correlation job for the CVEs it names, coalesced by CVE set:

1. A new or revised advisory revision commits and changes applicability, fixed build, severity or exploitation.
2. A CVE gains a KEV listing. `enrichExploitSignals` sets `knownExploited` today but emits nothing; it must report which CVEs flipped from false to true.
3. A Windows device in an open case reports a changed OS build or component evidence.

The targeted job selects candidate devices by product and build index, not by scanning every org. It covers only devices whose effective configuration policy enables vulnerability management (`resolveAllVulnerabilityEnabledDevices` in `services/featureConfigResolver.ts`). A case reports how many Windows devices it did not assess because the feature is off. The daily `vulnerability-correlate` pass stays as the backstop.

The latency target from upstream publication to a visible case is an open question for planning. This spec makes no five-minute promise.

## What pages someone

A fixed rule table decides. No model assesses urgency, so the rule is testable and works during a model outage. "Exploitation flag" means a CISA KEV listing or the newest Microsoft revision stating exploitation detected. "Matched" means the build or component is applicable, inventory is within the freshness limit, and no fix is verified on the device.

| Rule | Condition (all must hold) | Result |
| --- | --- | --- |
| P1 | Exploitation flag, and at least one matched device in the partner | Open the case if none is open. Send the urgent alert. |
| P2 | Exploitation flag, no matched device, at least one device unknown for the product (stale inventory or missing component evidence) | Open the case in assessment state. Request rescans. Digest only. Becomes P1 the moment a device matches. |
| D1 | No exploitation flag, vendor severity Critical or CVSS ≥ 9.0 from a named source, at least one matched device | Open the case. Digest only. |
| N | No matched and no unknown device | No case and no mail. The advisory stays in the catalog. |

On an open case, only these send another urgent message, in the same thread where the channel supports it: an exploitation flag arrives on a P2 or D1 case; a customer's remediation deadline passes with matched devices unverified; a brought-forward job fails on a matched device (release 2). Every other change updates the case and goes to the digest. Repeated identical observations update timestamps without sending mail.

The AI summarizes cited evidence and explains tradeoffs in the case. It does not decide the tier, the recipients or the plan contents.

## Keep the case current

Reevaluate on the triggers above and on patch scans, install results, reboot and heartbeat events, ring changes and approaching deadlines. Track each applicable fix per device and roll up distinct devices by customer. A server needing two fixes counts once and stays affected until both are verified. Live state comes from `device_vulnerabilities` and the patch tables; the case stores no second copy.

| Transition | Intervention |
| --- | --- |
| Next permitted window falls after the customer's deadline | Show the gap. Release 1 names the ring owner. Release 2 offers to bring the fix forward. |
| Update installed, restart overdue | Show the pending restart. Do not propose a reinstall. |
| Update repeatedly fails, is withdrawn or is superseded | Show the error class or vendor revision and rebuild the affected plans. |
| Protected device becomes exposed again | Reopen the device in the case with old and new evidence. Distinguish a regression from stale inventory. |
| Inventory exceeds the freshness limit | Request a rescan and keep the device out of the verified total. |

A case resolves after fresh verification on every matched device, or with a disposition, owner and follow-up date for what remains. History stays.

**Reuse the patch agent.** The patch agent already owns chase and retry (`services/aiAgents/patchPlan.ts`, `chaseIntentReason`), reboot planning (`rebootUnplannableReason` in `services/aiAgents/patchEvidence.ts`), next-window projection (`resolveNextMaintenanceWindows` in `services/maintenanceWindowProjection.ts`) and episode dedupe (`services/aiAgents/patchEpisode.ts`). Plans call these; this feature adds no second chaser, window projector or dedupe key.

## Plans

Each plan revision freezes the organization, permitted sites, device identities, advisory revisions, exact operations per device, package source and provider identifiers, prerequisites, restart rules, deadline and verification method. Every excluded device carries a reason and a next owner. The UI accounts for every device even when the AI sees only a sample.

- **Match with evidence.** Use OS edition, build and revision, component evidence, installed fixes and offered package identities. Check applicability and supersedence per component. Missing data, offline devices, conflicting sources and unproven package mappings stay out of any job.
- **Holds win.** A version hold from the third-party patch outcome work (in design) and a ring's block or pin rule (`patch_policies.app_rules`) exclude the pair from the plan, with the hold's owner shown. Removing a hold is done at its own home, never from the case.
- **Keep normal authority.** Preserve update rings, exclusions, maintenance suppression, restart rules and deferrals. Install and reboot are separate effects. Never change standing policy.

**Approval authority (release 2).** Rings (`patch_policies`) and patch approvals (`patch_approvals`) sit on the partner axis, and their routes require a partner session. So:

- A partner technician with patch execute permission can approve a plan, including one that also needs a ring approval.
- An org-scoped responder can approve a plan for their organization only when every patch in it already has a ring approval. They cannot create one.
- A site-limited responder can approve only a plan whose targets all sit in their allowed sites. Otherwise the plan names the approver it needs.

**Across customers.** Release 2 raises one supervised `manage_patches` install intent per organization through the patch agent (`launchPatchPlanRun` in `services/aiAgents/patchPlanLaunch.ts`), so each card is agent-originated. The plan revision digest is in the intent arguments, so the card's argument digest binds the decision to that revision. The shipped cross-org batch decide (`services/approvals/batchDecide.ts`) then applies unchanged:

- Install cards are risk tier high. A partner session may decide up to `APPROVAL_BATCH_MAX` (50) of them across its own customers with one ceremony.
- Cards at risk tier critical, such as a rollback, and every four-eyes card need one ceremony per customer. The batch decide refuses them.

Each row still runs the full per-card decide, so a lost race, expiry or lost access fails that customer alone. A new effect, changed package or material advisory correction creates a new revision and invalidates outstanding cards. Show the diff before reapproval.

## One alert and a durable record

**Recipients.** Email goes to partner users who hold patch view permission for at least one affected organization, re-resolved at send and at open. Each sees only the counts their scope allows. Channel delivery (Slack, Teams, webhook, SMS) resolves through `notification_channels` and the routing rules, using `resolveDelivery` (`services/delivery/resolveDelivery.ts`) for each affected organization. Routing rules gain a condition value for remediation cases, so an MSP can route them apart from device alerts. Messages go once per channel per case. A partner-owned channel gets partner counts; an organization-owned channel gets that organization's counts only.

**Outbox.** Follow the `connection_health_incidents` precedent (`jobs/connectionHealthReconcile.ts`, `jobs/connectionHealthDigest.ts`, `services/connectionHealth/digestStore.ts`): the case transition and its delivery rows commit in one transaction, and a sender claims rows. Deliveries deduplicate on case, recipient or channel, and step. A fixed aggregation window coalesces the matches from one trigger before the first send. It never delays an existing patch job. Show delivery failures in the case. When a send fails or the urgent message goes unacknowledged, use the escalation policy on the winning routing row.

**Links.** The email contains no device names, secrets or bearer authority. Link scanners, previews and forwarded links can only navigate. Opening a link never changes state. Resolve the current plan after sign-in; a stale link shows the revision diff. Recheck scope, CSRF protection, fresh assurance and digest on every POST.

**Record.** Record source transitions, matches and exclusions, plan revisions, approvals and their basis, stops, denials, attempts, command receipts and verification as an append-only event stream with an organization sequence, actor, time, reason, evidence references, operation ID and redacted before/after values. In release 2, commit authorization, event and outbox together before dispatch; if durable recording fails, suspend new mutations. Stop works without the model and without event delivery. Show source lag, time to first verified protection, the affected denominator, remaining unknowns and failures.

## Settings

One concept, one home (`docs/agents/settings.md`). No new settings page.

| Concept | Home | Level | Resolver | Places configured, before → after |
| --- | --- | --- | --- | --- |
| Recipients: people | Who holds patch view permission (Roles); per-user opt-out on the Profile page, as a new topic in `EMAIL_OPTOUT_TOPICS` | User | Permission check at send; `isOptedOut` (`services/emailOptouts.ts`) | 1 → 1 |
| Recipients: channels | Alerts → Delivery routing rules (`notification_routing_rules`) | Partner default row → org row | `resolveDelivery` | 1 → 1 |
| Urgency threshold | None. The paging rule table is code. | — | Rule table | 0 → 0 |
| Freshness limit | Configuration policy, Vulnerability feature (`vulnerabilityInlineSettingsSchema`) | Policy assignment: partner → org → site → group → device | `services/featureConfigResolver.ts`, beside `resolveVulnerabilityEnabledForDevice` | 0 → 1 |
| Customer remediation deadline | Same Vulnerability feature, days from the exploitation flag | Same | Same | 0 → 1 |
| Backup channel | Escalation policy on the routing row (`escalation_policies`) | Partner default row → org row | `resolveDelivery` (returns the escalation policy) | 1 → 1 |
| Aggregation window | None. A constant. | — | — | 0 → 0 |

The remediation deadline is a new setting, not ring `deadlineDays`. `deadlineDays` belongs to a partner ring, counts from patch approval and forces an install. The remediation deadline belongs to a customer, counts from the exploitation flag and only drives escalation and the plan's gap warning. Reusing `deadlineDays` would either force installs on a customer's timeline or lose the per-customer value. A plan shows the earliest deadline among its devices. The Vulnerability feature already holds the on/off switch for vulnerability management, so both new values sit with their domain.

## Data model

No new table is config, so Partner-Wide First does not apply. Settings live in the existing tables above.

| Table | Tenancy shape | RLS | Cascade, merge, export | Device lists | Retention |
| --- | --- | --- | --- | --- | --- |
| `advisory_revisions` | Public catalog, no tenant column. One immutable row per source document revision. | Forced, no tenant policy, listed in `INTENTIONAL_UNSCOPED` like `vulnerabilities` | None | None | Kept. Public and immutable. |
| `remediation_cases` | Partner axis (shape 3), `partner_id NOT NULL`. Advisory family, rule fired, state, times. No org data. | `breeze_has_partner_access`, `PARTNER_TENANT_TABLES` | FK to `partners` on delete cascade. No `org_id`, so no org lists. | None | Closed cases pruned with `pruneInCtidBatches` (`jobs/retentionBatch.ts`) per #11586 |
| `remediation_plans` | Direct `org_id NOT NULL` (shape 1): per-customer runtime data, not config. FK to the case. | Forced, in the creating migration | `CORE_ORG_CASCADE_DELETE_ORDER`; merge `repoint` (the digest includes the org, so open approvals go stale); frozen plan JSON `excludedOpen` | None | Follows its case |
| `remediation_plan_targets` | Direct `org_id NOT NULL`. One row per device × fix in a revision. Device kept as a snapshot `target_device_uuid`, after `fleet_remediation_run_targets`. | Forced | Cascade order; merge `repoint`; operations JSON `excludedOpen` | None by design: a frozen revision stays with its org; a device move or delete triggers a new revision | Follows its plan |
| `remediation_events` | Direct `org_id NOT NULL`, append-only with an org sequence; REVOKE DELETE and an immutability trigger | Forced | Cascade order and `AUDIT_ADMIN_REQUIRED_TABLES`; merge `leave-for-erasure`, as `audit_logs`; before/after JSON `excludedOpen` | None | The org's audit retention (`audit_retention_policies.retention_days`) |
| `remediation_case_deliveries` | Partner axis (shape 3). Outbox and ledger: case, user or channel, step, status, claim and send times. One alert goes to one partner, so it is not per org. | `PARTNER_TENANT_TABLES` | Cascades from the case and from the user | None | Pruned with its case |

Every composite FK that references an `org_id` is `DEFERRABLE INITIALLY IMMEDIATE`. Same-partner cross-org writes are tested as `breeze_app`. The MSP overview is built from org-scoped plan reads, never from a shared executable plan.

## Acceptance replay · December 2026

[CERT-EU 2026-024](https://cert.europa.eu/publications/security-advisories/2026-024) v1.0 (December 9) grouped two issues; v1.1 (December 10) added the IIS issue. Record the CERT-EU versions, the MSRC revisions and the KEV state for these CVEs as fixtures in the repo, so the test never depends on live pages. Replay them in order and out of order. One remediation case, one case ID.

| Component · CVE | Rating and its source | Exploitation evidence | Expected behavior |
| --- | --- | --- | --- |
| ASP.NET on .NET Framework · CVE-2026-142748 | Critical, CVSS 9.8 (CERT-EU 2026-024, citing MSRC) | Researcher proof of concept and in-the-wild reports cited by CERT-EU, after Microsoft's advisory | Stored as claims. Pages only once the fixtures show a KEV listing or an MSRC revision with exploitation detected. Resolve the December 8 .NET Framework update separately, using the .NET release evidence. |
| HTTP.sys · CVE-2026-145705 | High, CVSS 7.5 (CERT-EU 2026-024, citing MSRC) | None stated | Never pages on its own. Included in the same plan when the same Windows update fixes it. |
| IIS · CVE-2026-105519 | CVSS 8.1 (CERT-EU 2026-024 v1.1, citing MSRC). CERT-EU gives no severity label; Microsoft's own rating comes from the MSRC revision fixture. | Microsoft reports active exploitation | P1 on servers with the IIS role. Re-evaluates the same month's release for the December 10 out-of-band cumulative Windows update. |

[Microsoft's update guidance](https://www.microsoft.com/en-us/msrc/blog/2026/12/customer-guidance-for-the-out-of-band-iis-security-update-cve-2026-105519) distinguishes the cumulative Windows update from the separate .NET update. Where both apply, plan both before one restart. Verify each issue independently. [Microsoft's investigation guidance](https://www.microsoft.com/en-us/security/blog/2026/12/11/critical-asp-net-iis-vulnerabilities-exploitation-mitigation-microsoft-defender-guidance/) warrants a separate compromise review for exposed systems. Never rotate application keys as part of a patch plan.

## Delivery order and release tests

Paths are relative to `apps/api/src` unless noted. Each increment is independently useful. None depends on emergency AI privileges.

1. **Revision-aware intake (hosted mirror).** Prerequisite: #14110. Build the mirror, its signed change stream and `advisory_revisions`. Parse the MSRC exploitation flag and vendor severity, which `services/msrcClient.ts` does not record today. Keep KEV entries with no catalog match. Self-hosted instances read the mirror and show stale state. Test same-month additions, corrections, withdrawal, no-CVE → CVE, no-fix → fixed, out-of-order delivery, a refused signature and mirror outage.
2. **Windows OS applicability (#2291).** Match MSRC product scope and fixed build to Windows edition and `build.UBR`. Test supersedence and a device on an unknown build.
3. **Component evidence (agent).** Report the IIS role and the .NET Framework release. Test an agent too old to report them: unknown, never clean.
4. **Event-driven correlation.** The three triggers, targeted candidate selection, and KEV flips reported by `enrichExploitSignals`. Keep the daily pass in `jobs/scheduleRegistry.ts`. Replay 10,000 devices and measure source lag and correlation time separately.
5. **Remediation case, one MSP alert, read-only plan. [Release 1]** The rule table, the case and plan tables, the outbox and delivery, the two settings and the Vulnerability feature fields. Test every rule row, duplicate triggers, coalesced CVEs, revoked recipients, site-limited counts, stale coverage, link scanners and a model outage.
6. **Bring a ring job forward. [Release 2]** A job that names its patches already installs only those: `jobs/patchJobExecutor.ts` narrows to the IDs that `services/aiToolsFleet.ts` stored and skips the device when the list is malformed. What is missing is a per-device list. A job is patch IDs × device IDs, so a plan that pairs different fixes with different devices cannot be expressed. Introduce an explicit per-device exact-target job variant. Require equality between reviewed and dispatchable identities through the agent provider. Refuse malformed, empty, unavailable or substituted inputs. Test that a second eligible, unrelated package never reaches the wire. Preserve normal ring jobs. The cumulative selection in `services/vulnerabilityRemediation.ts` picks the newest cumulative per device; a plan needs per-CVE attribution instead. Check live membership, permissions, holds, approval expiry and the plan digest before enqueue and again before the command starts. Serialize against scheduled ring work per device. Test cross-org batch approval, a critical-tier card refused from a batch, a held patch, a device move, partial package success and restart deferral.
7. **Canary, waves and post-install verification. [Deferred]** Waits on Operator P4-1 fleet fan-out (#4173), patch job stagger (#14012) and reboot ordering (#5235). Build on [Operator P4-1 and P4-3](../../plans/ai-mcp/2026-09-07-ai-operator-completion.md) and [the patch agent](../ai-mcp/2026-09-13-ai-patch-agent-design.md). Service health checks after install are part of this increment.

Throughout: web mutations use `runAction`, the selected customer lives in hash state, and every org table is tested for same-partner cross-org writes, site filtering, 401/403, stale revisions and duplicate submissions.

The wave plan is [`2026-12-14-critical-patch-alerts.md`](../../plans/vuln-patch/2026-12-14-critical-patch-alerts.md). Planning found nine places where shipped code differs from the wording above, listed in the plan under "Spec deviations found while planning", and added a seventh, mirror-only table for the change stream (`advisory_stream_entries`). Where the two differ, the plan governs.

## Decisions · settled 2026-12-14

1. **Where advisory intake runs: the hosted service mirrors the feeds; self-hosted instances pull from it.** Intake is one curated mirror with a signed change stream, and self-hosted instances show a stale state when they cannot reach it.
2. **Execution scope: alerts and read-only plans first, then bringing an existing ring job forward.** Release 1 dispatches nothing; release 2 adds the exact-target job; canary and waves wait for #4173, #14012 and #5235.
3. **Windows OS matching (#2291) is a prerequisite wave of this feature.** Increments 2 and 3 precede any alert, and both releases are Windows only.
4. **Approval across customers reuses the shipped cross-org batch decide for non-critical tiers.** Install cards (risk tier high) batch across customers in one ceremony; critical-tier and four-eyes cards need one ceremony per customer.
5. **News and community sources are left out of the first release.** Intake is MSRC, KEV, national CERT advisories, NVD and EPSS only.
6. **What pages someone is a deterministic rule table.** Known exploitation (KEV or the vendor flag) plus at least one matched device pages; nothing model-assessed does.

## Review record

Reviewed 2026-12-14 against main. Verdict then: revise before planning. The intake and alert half was sound. The execution half leaned on parts that do not exist: Windows OS matching, component evidence, event-driven correlation, canary and waves. The review also found unplaced settings, a name collision with incidents, a vague paging rule, an outdated exact-delivery claim and an approval rule that contradicted the shipped cross-org batch decide. The owner settled six decisions. This revision resolves every finding in the body above.

## Open questions for planning

1. **Latency and staleness numbers.** The end-to-end target from upstream publication to a visible case, and the point at which the mirror counts as stale. (a) Fix both now. (b) Measure in the increment 4 replay and pin the results in the release test. **Recommend (b):** a number set before the replay would be a guess.
2. **Self-hosted instances that do not use the mirror.** (a) Keep today's daily direct sync as the fallback, with cases showing "revision-aware intake off". (b) Remove direct sync. **Recommend (a):** an instance that cannot reach the hosted service keeps its current catalog instead of losing it.
3. **Third-party application findings on Windows.** (a) Release 1 covers Microsoft advisories only. (b) Also page on KEV-listed third-party applications matched through the existing software correlation. **Recommend (a):** third-party plans need the patch outcome work and a different package path; add them in a follow-up.
