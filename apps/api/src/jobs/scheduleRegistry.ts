/**
 * Central slot registry for coarse (>= hourly) BullMQ repeatable schedules.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * BullMQ computes the next run of a `repeat: { every: N }` job as
 * `Math.floor(now / N) * N + N`. That is anchored to the Unix epoch, not to
 * process start, so every job registered with the same `every` value fires on
 * the same wall-clock boundary — forever. Because 86_400_000 ms divides the
 * epoch evenly, EVERY `every: 24h` job fires at exactly 00:00:00.000 UTC.
 *
 * On 2026-08-23 a read-only `ZRANGE` over the US production Redis showed 18 of
 * 97 repeat entries scheduled for the identical millisecond
 * (2026-08-24T00:00:00.000Z = 1787529600000). Eleven of them are batched
 * `DELETE ... LIMIT 10000` retention loops sharing the API's 30-connection
 * Postgres pool with live agent traffic. The nightly Sentry cluster
 * (CONNECTION_CLOSED / ECONNRESET around 00:01–00:02 UTC) is that pile-up
 * plus the 60-second tick jobs landing on an already-saturated pool.
 *
 * This module is the allocator: one entry per coarse repeatable schedule in
 * the API, including the ones whose defining file still spells the pattern
 * inline. `scheduleRegistry.contract.test.ts` proves, against real source and
 * a real cron parser, that no coarse `every:` survives, that every coarse
 * pattern is allocated here exactly once, and that no two coarse schedules
 * ever fire in the same minute.
 *
 * MINUTE LANES
 * ------------
 * Minutes are allocated in lanes mod 5, because the *uncontrolled* schedules —
 * the 43 sub-hourly `every:` ticks this registry deliberately does not manage
 * (5s/30s/60s/2m/5m/10m/15m/30m sweeps) plus the every-5-minute metric
 * rollup cron tick —
 * all land on minutes ≡ 0 (mod 5).
 *
 *   ≡ 3 (mod 5)  daily tier — the heavy batched-DELETE retention jobs
 *   ≡ 2 (mod 5)  sub-daily tier — cheap hourly / 6-hourly sweeps
 *   ≡ 0 (mod 5)  left to the unmanaged fine-grained ticks
 *
 * Three legacy sub-daily slots (:00, :15, :35) predate the lanes and are not
 * worth churning; they are collision-checked like everything else.
 *
 * HONEST SCOPE — what this does NOT fix
 * -------------------------------------
 * The 43 sub-hourly `every:` registrations are exempt by design: a 60-second
 * tick has to fire every 60 seconds, and re-anchoring it buys nothing. They
 * are still epoch-aligned, so the 5/10/15/30-minute jobs *do* all converge on
 * 00:00:00.000 alongside each other. The production ZRANGE that motivated this
 * work was taken mid-day and structurally could not show them. Midnight is
 * therefore quieter, not empty — what changed is that the heavy daily batch
 * deletes are no longer part of the convergence.
 *
 * ALLOCATING A NEW SLOT
 * ---------------------
 * Add a key below with a cron pattern, then use `jobSchedule('<key>')` in the
 * `repeat: { pattern }` of the registration. Pick a free minute in the lane for
 * your tier — the contract test tells you if you collided. Do NOT reach for
 * `every:` for anything an hour or coarser.
 *
 * All patterns are interpreted in the container's local timezone, which is UTC
 * on every Breeze deployment. (`repeat.tz` is not pinned; a self-hoster who
 * sets a non-UTC `TZ` shifts the whole grid coherently, so the collision
 * guarantees hold, but absolute times move.)
 */

import { CRON_FIELD_RANGES, CRON_MAX_LENGTH, isStructurallyValidCron, parseFiveFieldCron, readCronItem } from '@breeze/shared';
import { captureException } from '../services/sentry';

/** A repeatable interval at or above this is epoch-aligned enough to matter. */
export const COARSE_REPEAT_INTERVAL_MS = 60 * 60 * 1000;

/** Schedules with a minimum gap at or above this are the "daily tier". */
export const DAILY_REPEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * key -> cron pattern. Grouped by tier, ordered by fire time inside each tier
 * so an unused slot is easy to spot.
 */
export const JOB_SCHEDULES = {
  // Fine-grained billing outbox tick; intentionally outside the coarse collision grid.
  'billing-notice-dispatch': '* * * * *',
  'autopay-card-expiry-check': '28 6 * * *',
  // ---------------------------------------------------------------- daily tier
  // Minutes ≡ 3 (mod 5), one job per (hour, minute).
  'device-metrics-retention': '3 0 * * *',
  'process-sample-retention': '23 0 * * *',
  'service-process-check-retention': '43 0 * * *',
  // Disk space over time (#13090, spec 9, C4): nightly stored per-volume
  // forecasts, once the UTC day has turned. Scan, then one job per org.
  'volume-forecast': '33 0 * * *',
  'vulnerability-accept-expiry': '3 1 * * *',
  // Disk space over time (#13090): per-volume daily history past
  // DEVICE_VOLUME_USAGE_RETENTION_DAYS. Always enforces.
  'device-volume-usage-retention': '53 1 * * *',
  'reliability-scoring': '8 2 * * *',
  'backup-readiness-score': '18 2 * * *',
  'oauth-cleanup': '8 3 * * *',
  'metric-rollup-maintenance': '13 3 * * *',
  'audit-policy-collection': '18 3 * * *',
  'audit-retention': '28 3 * * *',
  // #13262: daily per-organization test restore pass (was weekly, one
  // platform-wide sample). Plans only; dispatches are spread over ~20h.
  'backup-test-restore-sampler': '38 3 * * *',
  'stripe-account-cache-refresh': '48 3 * * *',
  'enrollment-key-cleanup': '8 4 * * *',
  // Partner API ticket-write idempotency claims (design doc §4.4). Daily
  // tier, minute ≡ 3 (mod 5), ten minutes after the enrollment-key sweep.
  'partner-api-idempotency-retention': '18 4 * * *',
  'audit-chain-verify': '13 4 * * *',
  'pax8-sync': '28 4 * * *',
  // AI device file read policy W03 (#8855): nightly scrub of AI tool outputs
  // past each org's retention window. Daily tier, minute ≡ 3 (mod 5).
  'ai-tool-output-retention': '33 4 * * *',
  // #9050: per-process SDK transcript sweep, five minutes after the retention
  // scrub so it sees the cleared sdk_session_id pointers. Daily tier.
  'ai-transcript-sweeper': '38 4 * * *',
  'audit-chain-anchor': '48 4 * * *',
  'contract-billing-sweep': '8 5 * * *',
  // Service deliverables W02 (#5573 spec §5.1). Daily tier, minute ≡ 3 (mod 5).
  // Ten minutes after the billing sweep so the two never hold the pool together.
  'deliverable-sweep': '18 5 * * *',
  // AI chargeback W10 (#7608): daily close of the last UTC month (no-op once
  // closed). Daily tier, minute ≡ 3 (mod 5), twenty minutes after contract
  // billing so the two billing producers never hold the pool together.
  'ai-chargeback-sweep': '28 5 * * *',
  'tdsynnex-sftp-sync': '38 5 * * *',
  'auth-browser-transition-cleanup': '58 5 * * *',
  'invoice-overdue-sweep': '8 6 * * *',
  'invoice-reminder-sweep': '18 6 * * *',
  // AI model registry W01 (#7599): daily Anthropic model discovery for the platform key.
  'ai-model-discovery-sync': '38 6 * * *',
  // AI model registry W03 (#7601): daily fan-out of one discovery job per
  // BYOK/catalog connection, ten minutes after the platform sync.
  'ai-model-discovery-connections': '48 6 * * *',
  'event-log-retention': '3 7 * * *',
  'hardware-health-retention': '8 7 * * *',
  'time-sync-retention': '18 7 * * *',
  'agent-log-retention': '23 7 * * *',
  'change-log-retention': '43 7 * * *',
  // #4210 — outbox/incident retention family, same daily tier as the other
  // batched-DELETE retention jobs above.
  'ticket-outbox-retention': '13 7 * * *',
  'intent-outbox-retention': '33 7 * * *',
  'metric-anomaly-incident-retention': '53 7 * * *',
  'ip-history-retention': '3 8 * * *',
  'ml-output-retention': '23 8 * * *',
  'user-risk-retention': '43 8 * * *',
  'vulnerability-msrc-sync': '3 9 * * *',
  // PAM ownership epochs W5 (#8207): held-shell PAM evidence retention. Daily
  // tier, minute = 3 (mod 5); hour 9 held only :03 and the weekly :18.
  'pam-evidence-retention': '33 9 * * *',
  'abuse-signals-digest': '18 9 * * 1',
  'vulnerability-nvd-sync': '3 10 * * *',
  // Patch compliance report files past PATCH_REPORT_RETENTION_DAYS (default
  // 30) are removed and their rows marked expired, then orphaned report files
  // are swept. Daily against a 30-day window; hour 10 held only :03 in this
  // lane, so :33 keeps the daily = 3 (mod 5) lane.
  'patch-report-retention': '33 10 * * *',
  'vulnerability-kev-epss-sync': '3 11 * * *',
  'vulnerability-sofa-sync': '3 12 * * *',
  // Second contract billing run: contracts the 05:08 run held back because the
  // partner's billing day had not begun. After 12:00 UTC it has begun in every zone.
  'contract-billing-held-back': '13 12 * * *',
  // Portal registration W8 (#11385, plan D10) — daily Google Workspace
  // directory pass: fans out one google-org job per org with an active Google
  // connection and an enabled Google identity. Hour 12 held :03 and :08 in
  // this lane; :23 keeps the daily = 3 (mod 5) lane.
  'portal-directory-google': '23 12 * * *',
  'vulnerability-correlate': '3 13 * * *',
  'reliability-history-retention': '3 14 * * *',
  'playbook-execution-retention': '23 14 * * *',
  'cve-enrichment': '43 14 * * *',
  'receipt-retention': '3 15 * * *',
  // High-volume table retention W4 (#4342, #11591) — AI transcripts (stub
  // technician/client sessions past their windows, hard-delete stubs past the
  // org's audit window), report-only until AI_TRANSCRIPT_RETENTION_ENFORCE.
  // Daily tier lane (≡ 3 mod 5), slot pre-allocated by the retention plan.
  'ai-transcript-retention': '8 15 * * *',
  'winget-index-sync': '3 16 * * *',
  'sso-domain-recheck': '23 16 * * *',
  'exchange-rate-sync': '13 17 * * *',
  // Learned networks W01b (#12369): daily retention of unassigned networks and device rows. :33 was free in hour 17.
  'learned-network-retention': '33 17 * * *',
  'ai-unattended-exposure-retention': '8 18 * * *',
  'ai-invocation-retention': '13 18 * * *',
  // #4120: daily fold of expired llm_egress_events rows into daily rollups.
  // Hour 18 daily (≡3 mod 5) lane held 8/13/28/33/48; :38 was free.
  'llm-egress-retention': '38 18 * * *',
  // P2-5 (#4192, Task A2-3): daily graduation eligibility sweep. Runs after
  // the evidence-window's day has fully closed, same lane as its sibling
  // retention slot below (same queue/worker — Deviation #10).
  'ai-agent-graduation-evaluate': '28 18 * * *',
  // P2-6 (#4193): nightly value-accounting rollup. Daily lane; hour 18 held
  // only minute 8 before this. Runs well after the day it summarises closed.
  'ai-agent-impact-rollup': '33 18 * * *',
  'ai-agent-op-evidence-retention': '48 18 * * *',
  // #5306 — daily sweep of the MFA enrolment grace window: sends the "window
  // opened" notice and the T-3 reminder to role-forced users who have never
  // held a factor. Hour 19 was unused; minute 3 keeps the daily (mod 5) lane.
  'mfa-enrollment-notice-sweep': '3 19 * * *',
  // #2787 item 4 — daily purge of removed devices past their org's
  // device_lifecycle retention window. Hour 8 in the daily (≡3 mod 5) lane
  // held 3/23/43; :13 was free. NOT minute 17: that lane is ≡2 (mod 5) and
  // `audit-drift-evaluator` already fires hourly at :17.
  'removed-device-purge': '13 8 * * *',
  // Pre-assignment holding area — daily hard purge of parked devices that
  // expired more than 30 days ago (the general purge above skips orgs without
  // a lifecycle policy). Hour 9 in the daily (≡3 mod 5) lane: :23 was free.
  'parked-device-purge': '23 9 * * *',
  // #8318 wave D-2 — daily warning before a holding-area deploy key expires
  // (spec 2026-10-12 §10.5). A cheap indexed read of active keys; hour 9 in
  // the daily (≡3 mod 5) lane beside the parked purge: :43 was free.
  'deploy-key-expiry-warning': '43 9 * * *',
  // #5329 (M365 tenant sync, spec §3.7) — daily prune of stale M365 snapshot
  // rows (30 days past stale_since) and of Secure Score control_scores past
  // 90 days, both via partial indexes so the sweep never rescans pruned
  // history. Hour 19 was free in the daily tier; :03 keeps it in the
  // daily = 3 (mod 5) lane.
  'm365-sync-retention': '8 19 * * *',
  // #5290 (Monitoring & automation unification, W03) — daily prune of CLOSED
  // monitor_episodes rows past the 400-day retention window (open episodes are
  // never pruned). Hour 20 was entirely free; :03 keeps it in the
  // daily = 3 (mod 5) lane.
  'monitor-episode-retention': '3 20 * * *',
  // #8164 (EDR provider framework, W02) — daily prune of terminal
  // edr_detections rows (resolved/dismissed/false_positive/mitigated) past 180
  // days; open/in_progress/unknown are never pruned. Hour 20 held :03 and :27;
  // :08 keeps the daily = 3 (mod 5) lane.
  'edr-detection-retention': '8 20 * * *',
  // High-volume table retention W2 (#4342, #11589) — script executions,
  // report-only until SCRIPT_EXECUTION_RETENTION_ENFORCE=true. Daily tier lane
  // (≡ 3 mod 5), slot pre-allocated by the retention plan.
  'script-execution-retention': '8 12 * * *',
  // Partner sending domains W03 (spec §6.4). ONE daily job doing two things:
  // the hosted drift report (listDomains vs local rows + outbox) and, on a
  // `static` instance, the re-check that a domain the operator removed from
  // EMAIL_DOMAINS_STATIC_ALLOWED stops being used. A slot rather than
  // `repeat: { every: 24h }` — BullMQ anchors `every` to the epoch, so a 24 h
  // repeatable fires at exactly 00:00:00.000 UTC alongside every other one (see
  // this file's header). Hour 21 was entirely free; :03 keeps the daily = 3
  // (mod 5) lane.
  'sending-domains-daily': '3 21 * * *',
  // Wisp W05 (#9917) — closed-concern retention (90 d), subject_gone
  // reconciliation and concern_outcome memory retention (180 d). Hour 21 held
  // only `sending-domains-daily` at :03 (and `warranty-batch-sync` at :42);
  // :23 keeps the daily = 3 (mod 5) lane.
  'wisp-concern-retention': '23 21 * * *',
  // Wisp W06a (#9912) — 15-minute nudge digest + morning-brief sweep (w00 A28).
  // Sub-hourly, so outside the coarse collision grid; :13/:28/:43/:58 avoid
  // the unmanaged 0 (mod 5) ticks.
  'wisp-nudge-digest': '13,28,43,58 * * * *',
  // #11990: every 15 minutes, off the unmanaged 0 (mod 5) ticks. Returns at once
  // while its partner list is empty.
  'ai-action-review-shadow': '9,24,39,54 * * * *',
  // The two fleet-wide 10-minute telemetry scans. Sub-hourly, so outside the
  // coarse collision grid, but heavy enough to need their own minutes: on the
  // 0 (mod 5) boundary they started together with the metric rollups and every
  // `every:` tick, and the database saturated for 10-20 seconds each time.
  // Rollups run at 0 (mod 5) and take well under a minute; the anomaly scan
  // follows four minutes later, and the findings scan reads its rows two
  // minutes after that.
  'metric-anomaly-scan': '9-59/10 * * * *',
  'fleet-findings-scan': '1-59/10 * * * *',
  // Disk Cleanup v2 W03 (spec §5.2) — daily sweep of device_filesystem_cleanup_runs:
  // abandoned previews at 7 days, the pinned candidate blob at 90 days, and
  // file runs stuck in `running` at 24 hours. Hour 22 held only the sub-daily
  // `user-risk-scan` at :57; :03 keeps the daily = 3 (mod 5) lane.
  'filesystem-cleanup-run-retention': '3 22 * * *',
  // #8581 — daily prune of device_restore_point_attempts: terminal rows past
  // RESTORE_POINT_ATTEMPT_RETENTION_DAYS (default 90) and orphaned `requested`
  // rows past both that window and their command's deadline. Hour 22 held
  // :03 (above) and the sub-daily `user-risk-scan` at :57; :08 keeps the
  // daily = 3 (mod 5) lane.
  'restore-point-attempt-retention': '8 22 * * *',
  // Closed wake-attempt history expires daily; the outcome sweep uses a
  // sub-hourly repeat interval and does not need a registry slot.
  'wake-attempt-retention': '23 22 * * *',
  'helper-principal-token-retention': '28 22 * * *',
  // High-volume table retention W5 (#4342, #11592) — run and access history,
  // twelve targets in one worker, each report-only until its own
  // _RETENTION_ENFORCE=true. Daily tier lane (≡ 3 mod 5), slot pre-allocated
  // by the retention plan.
  'history-retention': '8 16 * * *',
  // #9128 — daily prune of terminal webhook_deliveries rows past
  // WEBHOOK_DELIVERY_RETENTION_DAYS (default 90). :13 keeps the daily = 3
  // (mod 5) lane in hour 22.
  'webhook-delivery-retention': '13 22 * * *',
  // #10020 — daily prune of dns_security_events + dns_event_aggregations past
  // each integration's retentionDays (default DNS_SECURITY_RETENTION_DAYS_DEFAULT,
  // 90). :18 keeps the daily = 3 (mod 5) lane in hour 22.
  'dns-security-retention': '18 22 * * *',
  // Tool catalog W04 (#5219, plan Task A8) — daily flow run body pruning
  // (trigger payload, inputs, step inputs/outputs) past FLOW_RUN_RETENTION_DAYS;
  // rows are never deleted. Hour 23 was free in the daily tier; :03 keeps the
  // daily = 3 (mod 5) lane.
  'flow-run-retention': '3 23 * * *',
  // #4342 W3 — daily closed-alert retention (alerts past ALERT_RETENTION_DAYS,
  // default 365, then orphaned correlation groups). Report-only until
  // ALERT_RETENTION_ENFORCE=true. Pre-allocated slot; :08 keeps the daily = 3
  // (mod 5) lane in hour 13.
  'alert-retention': '8 13 * * *',

  // ------------------------------------------------------------ sub-daily tier
  // Minutes ≡ 2 (mod 5), plus three legacy slots on :00 / :15 / :35. Minute 0
  // belongs to the hourly risk-score refresh alone — nothing daily may sit on
  // it, or the two co-fire once a day (that was the #3793 128-second pool hold).
  'vulnerability-risk-score-refresh': '0 * * * *',
  'security-posture-scan': '7 * * * *',
  // Runs 4 minutes after `security-posture-scan` (:07) so the hourly trust-page
  // refresh sees the posture evidence that scan just wrote.
  'trust-page-snapshot': '11 * * * *',
  // Share the :12 lane on alternate six-hour slots; no coarse collision.
  'script-verify-reconcile': '12 0,6,12,18 * * *',
  'snmp-retention': '12 1,7,13,19 * * *',
  'software-upload-session-cleanup': '15 * * * *',
  'audit-drift-evaluator': '17 * * * *',
  'abuse-signals-sweep': '22,37,52,7 * * * *',
  'partner-trust-promote': '*/15 * * * *',
  'accounting-mapping-sweep': '4,19,34,49 * * * *',
  'backup-expired-snapshot-cleanup': '27 2,8,14,20 * * *',
  'software-remediation-request-cleanup': '35 * * * *',
  'backup-recovery-token-expiry': '37 * * * *',
  'warranty-batch-sync': '42 3,9,15,21 * * *',
  'cis-scan-scheduler': '47 * * * *',
  'cis-score-aggregator': '52 * * * *',
  // W08 #3902 — hourly sweep of abandoned pending ticket-comment attachments.
  // :32 is one of the two remaining free minutes in the ≡2 (mod 5) lane.
  'ticket-attachment-pending-reaper': '32 * * * *',
  'user-risk-scan': '57 4,10,16,22 * * *',
  // Execution plane W01 (spec §6.1) — hourly expiry sweep of ai_run_artifacts,
  // blob then row. :2 is the last free minute in the ≡2 (mod 5) lane.
  'ai-artifact-expiry-sweeper': '2 * * * *',
  // Pre-assignment holding area — hourly expiry of devices parked past the
  // 14-day window. Every minute of the ≡2 (mod 5) lane is already taken in at
  // least one hour, so this takes :21, free in every hour and outside the
  // ≡0 (mod 5) minutes the fine-grained ticks land on.
  'parked-device-expiry': '21 * * * *',
  // Patch advisory feed (#14137, spec §10.3): hourly GET of a signed manifest, scheduled only
  // when a feed URL and key are configured. The ≡2 (mod 5) lane is full; :46 is free in every
  // hour and outside the ≡0 (mod 5) ticks.
  'patch-advisory-feed-sync': '46 * * * *',
  // Autopay collection: :26 is free in every hour; the mod-5 sub-daily lane is full.
  'autopay-collection-run': '26 * * * *',
  // Connection health W3 (#8847) — hourly daily-digest pass; each partner is due
  // while its local hour is 08–11. The spec asked for the ≡2 (mod 5) lane, which
  // is full; :09 is free in every hour and outside the ≡0 (mod 5) ticks.
  'connection-health-digest': '9 * * * *',
  // Helper screenshot cleanup — sweeps ai_screenshots rows (and their files)
  // past their 24h retention. 4x/day is plenty against a 24h TTL; minute 27
  // on hours 1,7,13,19 is unused by any existing hour/minute combination in
  // this lane.
  'helper-screenshot-retention': '27 1,7,13,19 * * *',
  // Endpoint messaging W02 (#8742) — body purge (90 d), past-expiry delivery
  // close-out and 13-month history delete. 4x/day keeps the expiry view within
  // ~6 h; minute 29 on hours 2,8,14,20 is unused in this lane.
  'endpoint-message-retention': '29 2,8,14,20 * * *',
  // Agreement auto-reminders (#9084) — hourly tick. The effective tick is hourly;
  // the per-request cadence (partner "remind every N days") is enforced in the
  // job's due-set SQL, so the tick only bounds how late a due reminder can go
  // out (<= 1 h). :44 is free in every hour and outside the ≡0 (mod 5) ticks.
  'agreement-request-auto-reminder': '44 * * * *',
  // #10521 W2b — 6-hourly safety sweep for partner-owned device groups (and
  // org groups keyed on software.*). A retry cadence, not a freshness SLA;
  // each enqueued group head adds up to 15 min of its own jitter. :24 on
  // hours 5,11,17,23 is unused in this lane and outside the ≡0 (mod 5) ticks.
  'partner-group-evaluation-sweep': '24 5,11,17,23 * * *',
  // Device groups absorb saved filters W1a (#13184 C5): queues an evaluation
  // of every dynamic group with a time-relative rule, four times an hour, so
  // those rules lag the clock by at most 15 minutes. Sub-hourly, so it is not
  // in the coarse collision check; the ≡ 2 (mod 5) lane minutes with the
  // fewest coarse neighbours.
  'device-group-time-relative-sweep': '12,27,42,57 * * * *',
  // Device groups absorb saved filters W2a (#13184 C7): hourly saved filter
  // conversion run (enforce by default; SAVED_FILTER_CONVERSION_MODE). :22 is
  // the free hourly minute in the ≡ 2 (mod 5) lane.
  'saved-filter-conversion': '22 * * * *',
  // Portal registration W5 (#11382) — hourly re-check of verified customer
  // domains; each row is only re-checked once ~23 h old, so the tick bounds how
  // late a daily re-check runs. :39 is free in every hour.
  'portal-domain-recheck': '39 * * * *',
  // #11737 — hourly observation retention (agent health + software inventory
  // observation history), report-only until each target's _RETENTION_ENFORCE.
  // Hourly because both tables take rows continuously (every heartbeat, every
  // 15-minute inventory); :41 is free in every hour and outside the ≡0 (mod 5)
  // ticks.
  'observation-retention': '41 * * * *',
  // Portal registration W8 (#11385, plan D10) — hourly recovery sweep of the
  // portal-directory-deprovision queue: re-enqueue stale `applying` runs, retry
  // session purges, prune old runs. :51 is free in every hour and outside the
  // ≡0 (mod 5) ticks.
  'portal-directory-recover': '51 * * * *',
  // Learned networks W01b (#12369): hourly last-seen refresh of shared learned-network rows from device
  // confirmations. :16 was free in every hour and is outside the ≡0 (mod 5) ticks.
  'learned-network-last-seen': '16 * * * *',
  // High-volume table retention W1 (#4342, #11588) — device telemetry tables,
  // report-only until each job's _RETENTION_ENFORCE=true. Daily tier lane
  // (≡ 3 mod 5), four slots in hour 11 pre-allocated by the retention plan.
  'device-command-retention': '8 11 * * *',
  'filesystem-snapshot-retention': '18 11 * * *',
  'network-monitor-result-retention': '33 11 * * *',
  'device-session-retention': '48 11 * * *',
  // #13018 W01b — network printer daily readings retention (800-day window),
  // report-only until PRINTER_READINGS_RETENTION_ENFORCE=true. Daily tier lane
  // (≡ 3 mod 5); :53 in hour 11 is free.
  'network-printer-readings-retention': '53 11 * * *',
} as const;

export type JobScheduleKey = keyof typeof JOB_SCHEDULES;

/**
 * Resolve an allocated slot. Prefer this over an inline pattern string so the
 * slot map stays the single place a schedule is chosen.
 */
export function jobSchedule(key: JobScheduleKey): string {
  return JOB_SCHEDULES[key];
}

/** When a once-a-day slot falls on the UTC day of `at`. */
export function dailySlotOn(key: JobScheduleKey, at: Date): Date {
  const [minute, hour] = jobSchedule(key).split(' ').map(Number);
  const slot = new Date(at);
  slot.setUTCHours(hour!, minute!, 0, 0);
  return slot;
}

// ---------------------------------------------------------------------------
// Operator overrides
// ---------------------------------------------------------------------------

/**
 * Structural validation of an operator-supplied cron pattern.
 *
 * Deliberately does NOT use `cron-parser` — that is a devDependency, and this
 * module is loaded by the production API. This checks field count and per-field
 * token/range validity, which is what catches the realistic operator mistake
 * (a two-field value such as star-slash-five, which looks fine and is not).
 * `scheduleRegistry.contract.test.ts`
 * cross-checks this function against the real parser over a corpus.
 *
 * Moved to `@breeze/shared` (P2-2 task 2) so the scheduled-sweeps schedule
 * validator (`validators/aiAgentSchedules.ts`) can reuse the same structural
 * rule instead of duplicating it — re-exported here (rather than left as an
 * import-only consumer) so every existing caller of this module keeps working
 * unchanged.
 */
export { isStructurallyValidCron };

/**
 * The same schedule with no value listed twice in a field. cron-parser 5 throws
 * on `0,7` (Sunday twice) or `0-30/10,30`; version 4 accepted them. A field
 * without a repeat stays as written.
 */
function withoutRepeatedCronValues(pattern: string): string {
  const fields = pattern.trim().split(/\s+/);
  return fields.map((field, index) => {
    if (!field.includes(',')) return field;
    // The optional leading seconds field reads like the minutes.
    const position = Math.max(index - (fields.length - 5), 0);
    const values: number[] = [];
    for (const listItem of field.split(',')) {
      const item = readCronItem(listItem, position);
      if (!item) return field;
      for (let value = item.from; value <= item.to; value += item.step) {
        // 7 and 0 are both Sunday.
        values.push(position === 4 ? value % 7 : value);
      }
    }
    const unique = [...new Set(values)].sort((a, b) => a - b);
    if (unique.length === values.length) return field;
    // A day of month that lists every day is no restriction, like `*`. A day of
    // the week that does so stays a list (0-6 never fills the range 0-7): with a
    // day of month set too, cron runs on a match of either field.
    const [min, max] = CRON_FIELD_RANGES[position]!;
    return unique.length === max - min + 1 ? '*' : unique.join(',');
  }).join(' ');
}

/** Days in each month, January first, with 29 for February. */
const LONGEST_MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * False for a date that no year has: 30 February, or the 31st of April and
 * June. cron-parser throws on these. With a day of the week set too, cron runs
 * on a match of either field, so the pattern does have runs.
 */
function namesPossibleDate(pattern: string): boolean {
  const fields = parseFiveFieldCron(pattern.trim().split(/\s+/).slice(-5).join(' '));
  if (!fields || fields.dowRestricted) return true;
  const longestMonth = Math.max(...[...fields.months].map((month) => LONGEST_MONTH_DAYS[month - 1]!));
  return Math.min(...fields.daysOfMonth) <= longestMonth;
}

/**
 * Read an operator cron override, falling back LOUDLY to the allocated slot.
 *
 * Why the fallback rather than a throw: BullMQ's `getNextMillis` parses
 * the pattern outside its try/catch, so an invalid pattern rejects
 * `queue.add`, which propagates to the initializer catch in `index.ts` — and
 * that pins `/ready` to not-ready for the process lifetime. A self-hoster
 * typo'ing a two-field `USER_RISK_SCAN_CRON` would boot an API that serves 503s to
 * every agent and browser. A stale cadence plus a loud error is strictly better
 * than a dead API.
 *
 * `legacyEnvName` names the pre-stagger `*_INTERVAL_MS` knob this replaced, so
 * a self-hoster still setting it is told it is now inert instead of silently
 * getting a different cadence.
 */
export function cronFromEnv(
  envName: string,
  key: JobScheduleKey,
  legacyEnvName?: string,
): string {
  const fallback = jobSchedule(key);

  if (legacyEnvName && process.env[legacyEnvName]) {
    console.warn(
      `[ScheduleRegistry] ${legacyEnvName} is no longer read and has no effect. `
      + `Repeatable job cadences are cron patterns now — set ${envName} instead `
      + `(current schedule: '${fallback}'). See UPGRADING.md.`,
    );
  }

  const override = process.env[envName];
  if (!override) return fallback;

  const problem = override.trim().length > CRON_MAX_LENGTH || !isStructurallyValidCron(override)
    ? `is not a valid cron pattern; falling back to '${fallback}'. A cron pattern has 5 fields `
      + `(minute hour day-of-month month day-of-week), e.g. '*/5 * * * *', and at most ${CRON_MAX_LENGTH} characters.`
    : !namesPossibleDate(override)
      ? `is a date that never exists; falling back to '${fallback}'.`
      : null;
  if (problem) {
    const error = new Error(`[ScheduleRegistry] ${envName}='${override}' ${problem}`);
    console.error(error.message);
    captureException(error);
    return fallback;
  }

  return withoutRepeatedCronValues(override);
}
