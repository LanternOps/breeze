/**
 * Route-module MCP coverage (#6141, A-W06).
 * Tools indicate an existing surface, not parity for every endpoint in a module.
 * Gaps are frozen in __tests__/mcp-coverage.test.ts and may only shrink.
 * Keep entries explicit: new route files must make a deliberate coverage choice.
 */
export type McpCoverageEntry =
  | { tools: readonly string[] }
  | { exempt: McpExemptReason; note?: string }
  | { gap: string };

export type McpExemptReason =
  | 'agent_transport'
  | 'identity'
  | 'platform_admin'
  | 'inbound_integration'
  | 'portal'
  | 'addin_surface'
  | 'device_helper'
  | 'mcp_transport'
  | 'internal_plumbing'
  /**
   * A one-time, irreversible-by-default migration an operator runs by hand.
   * Deliberately NOT agent-reachable: the spec gives conversion no AI tool
   * (docs/superpowers/specs/monitoring/2026-09-19-alerting-consolidation-design.md
   * §AI / MCP tools lists no conversion row), the routes are MFA- and
   * governance-gated, and a preview must be read by a human before the
   * matching convert call is made.
   */
  | 'human_only_migration'
  /**
   * Topology recurring-monitoring ARMING (#5999, amendments M3-D2/D3/D12).
   * Arming a policy or a standing interface poll hands unattended, repeating
   * execution on customer machines to a stored frozen actor, so every write
   * here is an interactive user session with a satisfied second factor and a
   * fresh `topology_arm` step-up grant bound to the exact site/action/subject.
   * The operations spec forbids AI scheduling; an agent-reachable tool would
   * be exactly that. The read side (`topology/monitoringStatus.ts`) has a tool.
   */
  | 'human_only_arming'
  /**
   * Autopay payment policy administration. The autopay design's v1 non-goals
   * exclude AI/MCP write tools for money movement; optional read-only status
   * belongs on get_invoice, not this settings editor.
   * See docs/superpowers/specs/billing/2026-10-01-autopay-design.md §3.
   */
  | 'human_only_autopay'
  /**
   * MSP catalog provisioning of executable, Breeze-pinned packages that agents
   * run as SYSTEM/root (#6958 D2, the DNS filtering client built-ins). Every
   * write is an interactive partner-admin session with MFA, `devices.execute`
   * and partner-wide-manage (`canManagePartnerWidePolicies`); no AI surface by
   * design. Deploying a provisioned package goes through the ordinary software
   * deployment and policy surfaces.
   */
  | 'human_only_provisioning'
  /**
   * Fleet software deployments (#13183, `softwareDeploymentRequests.ts`): one
   * request installs a package on partner-wide device groups in every
   * organization of a partner at once. The spec keeps the AI tool on
   * per-organization device lists (`manage_software_deployments`); one call
   * reaching every organization's devices is a full-access partner user's
   * interactive decision, behind `devices.execute` and MFA.
   */
  | 'human_only_fleet_execution'
  /**
   * Partner-level administration of an EXTERNAL VENDOR CONSOLE connection and
   * the tenant bookkeeping it requires: storing/rotating the vendor login,
   * mapping a discovered vendor customer onto a Breeze organization, and
   * linking a vendor device row to a Breeze device. Deliberately not
   * agent-reachable — these writes decide which tenant a third party's data
   * lands under, and the credential routes are MFA- plus
   * partner-wide-manage-gated. The agent-facing READ surface for backup health
   * is `GET /backup/health` (#6008 W03), which carries its own tools.
   */
  | 'vendor_console_admin'
  /**
   * Caller verification (#6354) — the anti-vishing control itself. Starting,
   * attesting, cancelling or overriding a verification, binding a canonical
   * identity to a contact, and editing the policy floors are all decisions
   * about WHETHER A CALLER IS WHO THEY CLAIM TO BE. An agent-reachable tool
   * here would be the vishing vector the feature exists to close: a
   * prompt-injected or socially-engineered agent could attest a caller's
   * identity, bind an attacker's phone number as canonical, or lower the
   * policy floor, and every downstream control would then read as satisfied.
   * Every write on this router is `organizations:write` + `requireMfa()`
   * precisely so a HUMAN with a second factor is the only actor that can
   * decide one. The read side is deliberately excluded too: the verification
   * record carries challenge and destination provenance material that is
   * classified `excludedSensitive` in the tenant export policy.
   */
  | 'human_only_verification'
  /**
   * Evidence of a customer's agreement attached to an MSP-recorded ("accept on
   * behalf") quote acceptance (#6633) — a signed PDF, PO scan, or email export
   * a dispute reviewer relies on. Accepting on behalf is itself human-only (the
   * spec gives it no AI tool: it commits the customer to an invoice and
   * contracts), and an agent that could attach or replace the supporting file
   * could fabricate the proof behind a money-committing record. Download is
   * excluded with it: the file is internal, never shown to the customer, and
   * is read by a human reviewer from the quote page.
   */
  | 'human_only_legal_evidence'
  /**
   * Evidence that a replaced backup storage key no longer works
   * (backup/storageCredentials.ts): checking the old key against the storage
   * provider, and a user's confirmation that they disabled it. Each records
   * whether a key that devices may have received is still usable, which the
   * operator acts on and which is reported as closure evidence. Deliberately
   * not agent-reachable: an agent that could record a confirmation could mark
   * a still-working key as disabled. The routes are MFA- and governance-gated.
   */
  | 'human_only_revocation_evidence'
  /**
   * Rolling back an agent to a prior release. A standing spec exclusion
   * (docs/superpowers/specs/ai-mcp/2026-09-23-ai-full-control-design.md,
   * W05 gap triage): reverting fleet software is an operator decision, not
   * one an AI should be able to trigger.
   */
  | 'human_only_agent_rollback'
  /** Operator recovery of privileged-access verification requires a human reason
   * and independent agent evidence; an AI must not restore its own elevation availability. */
  | 'human_only_pam_reconciliation'
  /**
   * Bulk compliance export of the PAM elevation ledger (#4910) to a SIEM or
   * an auditor: up to a year per request, `audit:export` + `requireMfa()`,
   * and every page is itself audited. The agent-facing read of elevation
   * history is `get_elevation_history` (pam.ts). A bulk export tool would let
   * one prompt-injected call carry the whole privileged-access record out.
   */
  | 'human_only_audit_export'
  /**
   * A bulk-destructive action (bulk delete/cancel/issue/void/permanent-delete)
   * whose single-item equivalent already has an AI tool. Kept human-only
   * because a bad bulk call is much harder to unwind than a bad single call,
   * and every affected module already has a scoped, reversible path for the
   * AI to use instead (W05 gap triage).
   */
  | 'human_only_bulk_destructive'
  /**
   * The human decision gate of the approvals system itself (passkey
   * assertion-challenge, approve/deny/report-suspicious). An AI that could
   * decide an approval — including one gating its own actions — defeats the
   * four-eyes control the approval exists to provide (W05 gap triage).
   */
  | 'human_only_approval'
  /**
   * AI self-governance surface: BYO LLM provider keys, the unattended
   * script-lane grant/reset, the partner-wide ceiling on that lane, and BYO
   * MCP tool sources with per-tool tier/enable. The AI must never be able to
   * widen its own authority, so none of this is agent-reachable, including
   * read-only views of the current policy/tool-source state (W05 gap triage).
   */
  | 'human_only_ai_governance'
  /**
   * Rewrites which tenant owns data: cross-tenant device move, org archive,
   * org merge. These are tenant-restructure decisions with lock/rewrite
   * machinery behind them, kept human-only pending product confirmation
   * (W05 gap triage).
   */
  | 'human_only_tenant_restructure'
  /**
   * "Force reboot now" (#8729): an immediate reboot that closes running apps
   * and discards unsaved work on the device. Interactive user session only,
   * MFA plus a single-use `device_force_reboot` step-up bound to the device,
   * and a typed-hostname confirmation in the console. An agent-reachable tool
   * would bypass exactly the human step this action exists to require;
   * plain reboot stays reachable through the existing device-command tools.
   */
  | 'human_only_force_reboot'
  /**
   * "Run vendor updates" (#11065): runs the device maker's update tool, which can
   * flash a BIOS or firmware and restart the machine. Interactive user session,
   * devices:execute and MFA, with the reboot choice made by a person. v1 adds no
   * AI tool by design (spec, Decision 9); an agent-reachable path would remove the
   * human from a firmware flash.
   */
  | 'human_only_oem_updates'
  /**
   * Broken installs (#14129): apps a winget update left missing on a device.
   * Repair reinstalls the version the device had and Re-check asks the agent
   * to look again; both are MFA-gated and audited, in an interactive session
   * with a person choosing the device. The spec (§12) puts no AI in this path:
   * broken installs reach the AI later only as read evidence of the patch
   * agent (services/aiAgents/patchEvidence.ts), never as a repair tool.
   */
  | 'human_only_package_repair'
  /**
   * Holding or releasing a third-party package version for a whole partner
   * (#14129 W3a, #14133). A hold gates every install path for every org under
   * the partner, and a release lifts it. The spec keeps AI out of the
   * detection, hold and advisory path (spec §12, "No AI"): interactive session,
   * devices:execute, MFA and partner-wide access only. The held state reaches a
   * human through the patch and device views.
   */
  | 'human_only_patch_holds'
  /**
   * The chat / script-builder session transport itself (sessions, messages,
   * interrupt, approve-plan). This is the plumbing the AI features run over,
   * not a tool surface an AI agent calls (W05 gap triage).
   */
  | 'ai_transport'
  /**
   * The mobile app's aggregate API, analogous to `addin_surface`. Its actions
   * duplicate `manage_alerts` and existing device tools (W05 gap triage).
   */
  | 'mobile_surface'
  /**
   * Machine-to-machine Partner API for external service principals (#3243).
   * Duplicates in-product reads that already have AI tools, and its
   * provisioning writes are service-principal-only by design (W05 gap
   * triage).
   */
  | 'partner_api_surface'
  /**
   * A browser file-transfer flow: CSV import preview/commit, or chunked
   * binary upload. The AI-reachable equivalent is a per-row write (a
   * custom-field set, a catalog version from a URL), not the file transfer
   * itself (W05 gap triage).
   */
  | 'ui_file_transfer'
  /**
   * The partner's own relationship with Breeze: a trust review request, the
   * Breeze billing portal, or a support forward. Not tenant data the AI
   * manages on the partner's behalf (W05 gap triage).
   */
  | 'breeze_account'
  /**
   * Material that establishes or extends TRUST in the tenant and is finished
   * by a human out-of-band: BMR tokens/signing keys/boot media, backup
   * encryption keys, DNS/domain-ownership verification at the registrar, and
   * plugin installs (code entering the tenant). An agent that could mint,
   * rotate, verify or install these could widen what the tenant trusts, and a
   * bad call (orphaned snapshots, hijacked sending domain, hostile plugin) is
   * hard to unwind.
   */
  | 'human_only_trust_material'
  /**
   * Operator control of an already-sent endpoint message (#8742): retracting a
   * card from user desktops and re-sending a stored one. Retract is the
   * operator's safety stop and resend re-publishes content a human already
   * reviewed, to devices the operator picks, behind `endpoint_messages:send`
   * + MFA. The AI tool (`send_endpoint_message`) authors NEW approval-gated
   * sends and reads history only; it never withdraws or replays a message.
   */
  | 'human_only_message_control'
  /**
   * A route module of a multi-wave feature whose AI tool is a LATER wave of
   * the same tracked feature. Not a design exemption and not a gap: the note
   * must name the wave sub-issue that ships the tool (mcp-coverage.test.ts
   * enforces an issue reference), and the entry flips to `tools` when that
   * wave lands. First use: tickets/links.ts (#8592 W02 routes), flipped to
   * manage_tickets list_links/link_ticket/unlink_ticket by W04 (#8596).
   */
  | 'tool_in_later_wave'
  /**
   * A staff-facing rendering of data the AI already reaches through the
   * per-domain read tools: the "Customer view" preview of what the portal
   * shows (#9350). It aggregates every portal read model into one payload for a
   * human to look at; an AI tool would only re-emit that data in bulk, past the
   * tool-output limits, without adding a capability. Decided in #11129.
   */
  | 'staff_ui_render'
  /**
   * A technician reading the assistant conversation an end user had on their
   * own computer, behind a Breeze Assist request (#13240 W07, #13247). The text
   * is the person's own and the assistant's answers to them; each read is
   * audited against the technician who opened it. An AI tool would carry
   * end-user-written text into another model's context in bulk and make the
   * audited, per-ticket human read an unattended one.
   */
  | 'human_only_personal_conversation';

export const MCP_COVERAGE: Readonly<Record<string, McpCoverageEntry>> = {
  'accessReviews.ts': { tools: ['manage_access_reviews'] }, // W11 (#6781): list/get/create/decide items; completing a review (revokes members) stays human-only
  'accounting/connectionSetupRoutes.ts': { exempt: 'vendor_console_admin', note: 'Xero organisation picker, cancel, and settings-option pickers -- post-consent steps of the interactive OAuth connect flow for the partner\'s accounting connection (Xero W02); no agent-driven equivalent.' },
  // W14 PR B (#6784): status, owed operations, customers, mappings, income accounts, remote candidates, link / unlink /
  // sync a linked mapping, push / push-bulk. Connect, callback, disconnect, settings (+ refresh), customer import,
  // reconcile and create_new mappings stay in the web app (W14 plan + PR B quorum).
  'accounting/index.ts': { tools: ['manage_accounting_sync'] },
  'actionIntents.ts': { exempt: 'identity' }, // reveal-secret + GET /:id/status are human-session-only UI; the MCP surface is get_action_status/cancel_action
  'admin/abuse.ts': { exempt: 'platform_admin' },
  'admin/aiBilling.ts': { exempt: 'platform_admin' },
  'admin/aiModels.ts': { exempt: 'platform_admin' },
  'admin/aiKillState.ts': { exempt: 'platform_admin' },
  'admin/aiPromptVariants.ts': { exempt: 'platform_admin' },
  'admin/aiToolUsage.ts': { exempt: 'platform_admin' },
  'admin/autopayRollout.ts': { exempt: 'platform_admin' },
  'admin/deprecations.ts': { exempt: 'platform_admin' },
  'admin/desktopFinalization.ts': { exempt: 'platform_admin' },
  'admin/entitlements.ts': { exempt: 'platform_admin' },
  'admin/partners.ts': { exempt: 'platform_admin' },
  // #14135: platform review of instance patch advisories (activate / withdraw with MFA); a human
  // platform decision by design, no tenant or agent equivalent.
  'admin/patchAdvisories.ts': { exempt: 'platform_admin' },
  'admin/previewFeatures.ts': { exempt: 'platform_admin' },
  'admin/exchangeRates.ts': { exempt: 'platform_admin' },
  'admin/llmProviderCatalog.ts': { exempt: 'platform_admin' },
  'admin/monitorConversion.ts': { exempt: 'platform_admin' },
  'admin/sendingDomains.ts': { exempt: 'platform_admin' },
  'admin/systemConnectionHealth.ts': { exempt: 'platform_admin' },
  'admin/systemConnections.ts': { exempt: 'platform_admin' },
  'admin/systemHealth.ts': { exempt: 'platform_admin' },
  'admin/tenantErasure.ts': { exempt: 'platform_admin' },
  'admin/tenantExport.ts': { exempt: 'platform_admin' },
  'admin/trust.ts': { exempt: 'platform_admin' },
  'admin/trustAct.ts': { exempt: 'platform_admin' },
  'admin/trustFraudFlags.ts': { exempt: 'platform_admin' },
  'admin/wisp.ts': { exempt: 'platform_admin' },
  'agentRollback.ts': { exempt: 'human_only_agent_rollback', note: 'Spec standing exclusion (docs/superpowers/specs/ai-mcp/2026-09-23-ai-full-control-design.md).' },
  'agentVersions.ts': { tools: ['query_agent_versions', 'trigger_agent_upgrade'] },
  'agentWs.ts': { exempt: 'agent_transport', note: 'Agent WebSocket command and telemetry transport.' },
  'agents/bootPerformance.ts': { exempt: 'agent_transport' },
  'agents/changes.ts': { exempt: 'agent_transport' },
  'agents/commands.ts': { exempt: 'agent_transport' },
  'agents/oemUpdates.ts': { exempt: 'agent_transport' },
  'agents/connections.ts': { exempt: 'agent_transport' },
  'agents/download.ts': { exempt: 'agent_transport' },
  'agents/elevationRequests.ts': { exempt: 'agent_transport' },
  'agents/enrollment.ts': { exempt: 'agent_transport' },
  'agents/eventlogs.ts': { exempt: 'agent_transport' },
  'agents/hardwareHealth.ts': { exempt: 'agent_transport' },
  'agents/timeStatus.ts': { exempt: 'agent_transport' },
  'agents/wakeStatus.ts': { exempt: 'agent_transport' },
  'agents/heartbeat.ts': { exempt: 'agent_transport' },
  'agents/inventory.ts': { exempt: 'agent_transport' },
  'agents/logs.ts': { exempt: 'agent_transport' },
  'agents/messageEvents.ts': { exempt: 'agent_transport' },
  'agents/mtls.ts': { exempt: 'agent_transport' },
  'agents/pamObservations.ts': { exempt: 'agent_transport' },
  'agents/pamReconciliation.ts': { exempt: 'agent_transport' },
  'agents/pamElevationUnable.ts': { exempt: 'agent_transport' },
  'agents/elevationWithdraw.ts': { exempt: 'agent_transport' },
  'agents/patches.ts': { exempt: 'agent_transport' },
  'agents/peripherals.ts': { exempt: 'agent_transport' },
  'agents/processSample.ts': { exempt: 'agent_transport' },
  'agents/promptIdentityLogo.ts': { exempt: 'agent_transport' },
  'agents/rebind.ts': { exempt: 'agent_transport' },
  'agents/recoveryKeys.ts': { exempt: 'agent_transport' },
  'agents/reliability.ts': { exempt: 'agent_transport' },
  'agents/security.ts': { exempt: 'agent_transport' },
  'agents/yaraRuleSets.ts': { exempt: 'agent_transport' },
  'agents/sessions.ts': { exempt: 'agent_transport' },
  'agents/state.ts': { exempt: 'agent_transport' },
  'agents/storageSessions.ts': { exempt: 'agent_transport' },
  'agents/token.ts': { exempt: 'agent_transport' },
  'agents/assistCredentials.ts': { exempt: 'agent_transport' },
  'agents/topologyAdjacency.ts': { exempt: 'agent_transport' },
  'agents/unifiTelemetry.ts': { exempt: 'agent_transport' },
  'agents/uninstallIntent.ts': { exempt: 'agent_transport' },
  'agents/attestation.ts': { exempt: 'agent_transport' },
  'agents/wingetBootstrap.ts': { exempt: 'agent_transport' },
  'agents/workloads.ts': { exempt: 'agent_transport' },
  // #9075 W2b: the client's unauthenticated signing link (token-bearer, like quotesPublic.ts).
  'agreementsPublic.ts': { exempt: 'portal' },
  'ai.ts': { exempt: 'ai_transport', note: 'Chat session transport (sessions, messages, interrupt, approve-plan); usage/budget/admin sub-routes are AI governance.' },
  'ai/dataPolicy.ts': { exempt: 'human_only_ai_governance', note: 'Org override of the AI data policy (device file read level, tool-output retention) -- the AI must not loosen the limits on what it may read or how long its outputs persist.' },
  'ai/scriptPolicy.ts': { exempt: 'human_only_ai_governance', note: 'Unattended script-lane grant plus lane reset (approvals:decide + step-up) -- the AI must not widen its own authority.' },
  'ai/scriptProposals.ts': { tools: ['propose_script', 'get_script_proposal'] },
  'aiActionRequests.ts': { exempt: 'human_only_ai_governance', note: 'AI risk dashboard, Approvals and Denials tabs: the action requests of agents, flows and MCP clients that the caller may already see on the Approvals page -- a person reviewing what the AI asked for, like the ai.ts admin sub-routes; not an agent workflow.' },
  'aiAttach.ts': { exempt: 'ai_transport', note: 'Chat session transport (#9427): a read-only SSE attach to the caller\'s own running chat turn; a browser surface, not an agent action.' },
  'aiAgentSchedules.ts': { tools: ['list_ai_agent_schedules', 'manage_ai_agent_schedules'] }, // W10 (#6780) read; W16 PR B (#6786): create, update, four-eyes delete. Left human (Decision 3): arming act mode (actMode: true) stays on the AI Agents page
  'aiAgentWispTrust.ts': { exempt: 'human_only_ai_governance', note: 'Wisp trust report, canary report (#12956 W03b: the numbers that decide whether Wisp keeps acting unattended) and suspension acknowledgement (#12956 W02): a person reads Wisp\'s record and, on a fresh step-up proof, acknowledges the failures that suspend an operation -- the AI must never judge its own canary or clear its own suspension.' },
  'aiAgents.ts': { tools: ['list_ai_agents', 'list_ai_agent_runs', 'get_ai_agent_run', 'manage_ai_agents'] },
  'aiArtifacts.ts': { tools: ['read_artifact'] },
  'aiModels/assignments.ts': { exempt: 'human_only_ai_governance', note: 'Per-feature model defaults and permitted sets -- the AI must not choose its own model policy.' },
  'aiModels/choices.ts': { exempt: 'ai_transport', note: 'Chat-composer and agent-policy model pickers (W05): a UI read of the caller\'s own permitted offerings; agents choose a model through policy, not this list.' },
  'aiModels/connections.ts': { exempt: 'human_only_ai_governance', note: 'BYO model connections and keys -- a credential, and the AI must not manage its own model provider.' },
  'aiModels/index.ts': { exempt: 'human_only_ai_governance', note: 'Partner AI model registry snapshot -- what models and keys the AI may use; the AI must not manage its own model provider.' },
  'aiModels/offerings.ts': { exempt: 'human_only_ai_governance', note: 'Enabling, pricing and gating AI models -- the AI must not widen its own model access or spend.' },
  'aiModels/orgAssignments.ts': { exempt: 'human_only_ai_governance', note: 'Org narrowing of AI model defaults -- the AI must not choose its own model policy.' },
  'aiModels/residency.ts':{ exempt: 'human_only_ai_governance', note: 'Data-residency requirement for AI calls -- a compliance control the AI must not change.' },
  'aiModels/shared.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'aiModels/usage.ts': { exempt: 'human_only_ai_governance', note: 'AI spend and refusal reporting by model / feature / tech -- admin showback, not an agent workflow.' },
  'aiOperatorTasks.ts': { tools: ['list_operator_tasks', 'get_operator_task', 'create_operator_task'] }, // W10 (#6780) reads; W16 PR A (#6786): create_operator_task for service_recovery only. Left human (Decision 4): the identity_offboarding / identity_onboarding admissions, the task drafts, the workflow Library read and the account-reservation release
  'aiToolDiscovery.ts': { exempt: 'human_only_ai_governance', note: 'AI risk dashboard Tool discovery report (#12421 W04): how the AI finds and calls its own tools, with users\' search queries -- admin review of the AI\'s own behaviour, like the ai.ts admin sub-routes; not an agent workflow.' },
  'alertTemplates/correlations.ts': { tools: ['get_alert_correlations'] }, // W07 (#6777): links (list) and analyze; the legacy /groups twin is superseded by alerts/correlations.ts groups
  'alertTemplates/rules.ts': { tools: ['manage_alert_rules'] },
  'alertTemplates/templates.ts': { tools: ['manage_alert_rules'] },
  'alerts/alerts.ts': { tools: ['manage_alerts'] },
  'alerts/lifecycleDefaults.ts': { exempt: 'tool_in_later_wave', note: 'Alert lifecycle defaults (partner default / org override, #10765 W02). No MCP tool is scheduled in #10765 yet (same shape as connectionHealthSettings.ts); whether the AI may read or set them is an open decision on the W02 PR.' },
  'alerts/alertExternalTickets.ts': { tools: ['manage_alerts'] },
  'alerts/alertPsaTicket.ts': { exempt: 'vendor_console_admin', note: 'Manual alert -> PSA ticket admission (#10499 W2-C); a human decision to raise a ticket in the external PSA, like psaAlertTicketing.ts.' },
  'alerts/channels.ts': { tools: ['manage_notification_channels'] },
  'alerts/correlations.ts': { tools: ['get_alert_correlations', 'manage_alert_correlations'] }, // W07 (#6777)
  'alerts/delivery.ts': { tools: ['manage_delivery'] },
  'alerts/deliveryRails.ts': { tools: ['manage_delivery'] },
  'alerts/policies.ts': { tools: ['manage_delivery'] },
  'alerts/routing.ts': { tools: ['manage_delivery'] },
  'alerts/rules.ts': { tools: ['manage_alert_rules'] },
  'analytics.ts': { tools: ['query_analytics', 'get_executive_summary'] },
  'analyticsStorageRunway.ts': { tools: ['query_analytics'] }, // disk space over time W06 (#13096): the disk capacity answer
  'apiKeys.ts': { exempt: 'identity' },
  'apiProcessDrain.ts': { exempt: 'internal_plumbing', note: 'Deploy tooling drains one API process on loopback inside its container (#14262); no user or tenant credential is accepted, so no tool.' },
  'approvals.ts': { exempt: 'human_only_approval', note: 'The human decision gate itself (passkey assertion-challenge, approve/deny/report-suspicious). An AI that could decide approvals defeats four-eyes.' },
  'auditBaselines.ts': { tools: ['manage_audit_baselines'] }, // W11 (#6781): list/create/compliance/device results/apply request; the request decision and /apply stay human-only
  'auditLogs.ts': { tools: ['query_audit_log'] },
  'auth/accountDeletion.ts': { exempt: 'identity' },
  'auth/authTransitionTestControl.ts': { exempt: 'identity' },
  'auth/binding.ts': { exempt: 'identity' },
  'auth/cfAccessRedirectLogin.ts': { exempt: 'identity' },
  'auth/helpers.ts': { exempt: 'identity' },
  'auth/invite.ts': { exempt: 'identity' },
  'auth/login.ts': { exempt: 'identity' },
  'auth/nativeLogout.ts': { exempt: 'identity' },
  'auth/loginContext.ts': { exempt: 'identity' },
  'auth/mfa.ts': { exempt: 'identity' },
  'auth/passkeys.ts': { exempt: 'identity' },
  'auth/password.ts': { exempt: 'identity' },
  'auth/phone.ts': { exempt: 'identity' },
  'auth/register.ts': { exempt: 'identity' },
  'auth/signOut.ts': { exempt: 'identity' },
  'auth/ssoDiscovery.ts': { exempt: 'identity' },
  'auth/testApproval.ts': { exempt: 'identity' },
  'auth/totpFactor.ts': { exempt: 'identity' },
  'auth/verifyEmail.ts': { exempt: 'identity' },
  'authenticator.ts': { exempt: 'identity' },
  'automations.ts': { tools: ['manage_automations'] },
  'backup/bmr.ts': { exempt: 'human_only_trust_material', note: "BMR tokens, signing keys and boot media are finished by a human at the physical machine; recover/* is recovery-environment transport. From #6792." },
  // W17 (#6788): reads only. Create, cancel and reissue stay human: the one-time code goes to a person at the machine.
  'backup/bmrRecoveries.ts': { tools: ['list_bmr_recoveries'] },
  'backup/configs.ts': { tools: ['manage_backup_configs'] },
  'backup/dashboard.ts': { tools: ['query_backups', 'get_backup_status'] },
  'backup/encryption.ts': { exempt: 'human_only_trust_material', note: "Key rotate/delete can orphan every snapshot; key metadata alone is low AI value. From #6793." },
  // #6008 W03 unified breeze+provider backup-health read model (GET /backup/health/devices). W17 (#6788).
  // `get_backup_status` (backup/dashboard.ts) reads Breeze-native backup_jobs and does not cover provider-sourced rows.
  'backup/health.ts': { tools: ['get_backup_health'] },
  'backup/hyperv.ts': { tools: ['query_hyperv_vms', 'get_hyperv_vm_details', 'manage_hyperv_vm', 'trigger_hyperv_backup', 'restore_hyperv_vm', 'manage_hyperv_checkpoints'] },
  'backup/jobs.ts': { tools: ['query_backups', 'trigger_backup'] },
  'backup/jobsBulk.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk cancel of queued and running backup jobs (#7947 W8a); the single-job cancel (backup/jobs.ts) has no tool either.' },
  'backup/mssql.ts': { tools: ['query_mssql_instances', 'get_mssql_backup_status', 'trigger_mssql_backup', 'restore_mssql_database', 'verify_mssql_backup'] },
  'backup/profiles.ts': { tools: ['manage_backup_profiles'] },
  // #6008 W01 — the external backup-provider (Cove) admin surface; see
  // `vendor_console_admin` above for why none of it is agent-reachable.
  'backup/providerCustomers.ts': { exempt: 'vendor_console_admin', note: 'maps a discovered Cove customer onto a Breeze org' },
  'backup/providerDevices.ts': { exempt: 'vendor_console_admin', note: 'lists provider device rows and links one to a Breeze device' },
  'backup/providers.ts': { exempt: 'vendor_console_admin', note: 'stores and rotates the Cove console credential' },
  // #8164 W01b — the EDR provider (GravityZone) admin surface; same reasoning as
  // the backup-provider block above. No entry for edr/index.ts: it only calls .route().
  // #8167 W03 — response actions. edr_detection_action is not registered yet:
  // no adapter implements a detection action (GravityZone quarantine
  // restore/delete waits on the lab gate), so only the endpoint tool covers it.
  'edr/actions.ts': { tools: ['edr_endpoint_action'] },
  'edr/connectionPush.ts': { exempt: 'vendor_console_admin', note: 'registers the vendor push webhook and its shared secret' },
  'edr/connections.ts': { exempt: 'vendor_console_admin', note: 'stores and rotates the EDR console API key; its /sync route is also reachable as sync_edr_data' },
  'edr/detections.ts': { tools: ['get_edr_status', 'list_edr_detections'] },
  'edr/endpoints.ts': { exempt: 'vendor_console_admin', note: 'lists EDR endpoint rows and links one to a Breeze device' },
  'edr/providers.ts': { exempt: 'vendor_console_admin', note: 'static adapter catalog for the connect-a-provider form' },
  'edr/tenants.ts': { exempt: 'vendor_console_admin', note: 'maps a discovered EDR tenant onto a Breeze org' },
  'backup/storageCredentials.ts': { exempt: 'human_only_revocation_evidence', note: 'lists storage keys used before brokered backup writes, checks a replaced key, records a user confirmation' },
  'backup/reconcile.ts': { exempt: 'human_only_migration', note: "Adopting orphaned S3 snapshots is a rare operator recovery action with a self-managed DB context. From #6794." },
  'backup/resilienceAuthorization.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'backup/ownOrgRead.ts': { exempt: 'internal_plumbing', note: 'Options for the backup reads\' own-organization read gate (#13578); no endpoint of its own.' },
  'backup/restoreIntegrityGate.ts': { exempt: 'internal_plumbing', note: 'Restore integrity check shared by the restore routes; no endpoint of its own.' },
  'backup/restore.ts': { tools: ['restore_snapshot'] },
  'backup/seedSeries.ts': { tools: ['query_backups'] }, // Pause and resume stay human-only (DEVICES_EXECUTE plus MFA).
  'backup/sla.ts': { tools: ['query_backup_sla', 'get_sla_breaches', 'get_sla_compliance_report', 'configure_backup_sla'] },
  'backup/snapshots.ts': { tools: ['browse_snapshots', 'query_backups'] },
  'backup/vault.ts': { tools: ['query_vaults', 'get_vault_status', 'configure_vault', 'trigger_vault_sync'] },
  'backup/verification.ts': { tools: ['manage_backup_verification'] }, // W17 (#6788)
  'backup/vmrestore.ts': { tools: ['get_vm_restore_estimate', 'restore_as_vm', 'instant_boot_vm'] },
  'backup/vss.ts': { tools: ['get_vss_status'] }, // W17 (#6788)
  'autopay/index.ts': { exempt: 'human_only_autopay', note: 'MSP enrollment administration; AI/MCP money-movement writes are excluded by the autopay v1 design (§3).' },
  'autopay/public.ts': { exempt: 'portal', note: 'Customer token-authorized enrollment and stop flow; not an MCP surface.' },
  'portal/paymentMethods.ts': { exempt: 'portal', note: 'Customer portal payment-method and autopay controls; not an MCP surface.' },
  'billingPaymentSettings.ts': { exempt: 'human_only_autopay', note: 'Partner/org autopay policy settings; AI/MCP writes are excluded by the autopay v1 design (§3).' },
  'billingProfiles.ts': { tools: ['manage_billing_profiles'] }, // W14 (#6784): rate cards + work types; work-type archive web-app only (W14-D4)
  'billingStepUp.ts': { exempt: 'internal_plumbing', note: 'Second-factor confirmation shared by the charge-now, partner and organization payment-settings and autopay request routes; no endpoint of its own.' },
  // #8973 W4 business-hours calendars: read-only list_business_calendars; writes are human-only in v1 (spec §5.7).
  'businessCalendars.ts': { tools: ['list_business_calendars'] },
  'c2c/configs.ts': { tools: ['manage_c2c_configs'] }, // W17 (#6788): human-only, agents never reach it
  'c2c/connections.ts': { tools: ['query_c2c_connections'] },
  'c2c/items.ts': { tools: ['search_c2c_items', 'restore_c2c_items'] },
  'c2c/jobs.ts': { tools: ['query_c2c_jobs', 'trigger_c2c_sync'] },
  'c2c/m365Auth.ts': { exempt: 'vendor_console_admin' },
  'callerVerification.ts': { exempt: 'human_only_verification' },
  'callerVerificationWorkstation.ts': { exempt: 'human_only_verification', note: 'Device suggestions for a technician choosing where to send a caller-verification card; registered on callerVerification.ts.' },
  'callerVerifyPublic.ts': { exempt: 'human_only_verification', note: 'Anonymous caller-verification card; the caller themself answers, never an agent.' },
  'catalog/bundles.ts': { tools: ['manage_billing_catalog'] },
  'catalog/catalog.ts': { tools: ['search_catalog', 'get_catalog_item', 'manage_billing_catalog'] },
  'catalog/distributors.ts': { tools: ['lookup_distributor_product'] },
  'catalog/enrich.ts': { exempt: 'internal_plumbing', note: "AI copy-polish endpoint backing the catalog UI; the AI can draft copy and call manage_billing_catalog directly. From #6795." },
  'catalog/pricing.ts': { tools: ['manage_billing_catalog'] },
  'changes.ts': { tools: ['query_change_log'] },
  'assetCircuitsResponse.ts': { exempt: 'internal_plumbing', note: 'Shared response builder for the read-only asset circuits routes (W1-D2, #8134); not a route.' },
  'sitePermissionScope.ts': { exempt: 'internal_plumbing', note: 'Shared caller permission / site-scope helper for circuit and topology routes (W1-D2, #8134); not a route.' },
  'circuits.ts': { exempt: 'internal_plumbing', note: 'Circuits CRUD, termination and served sites (W1-B, #8134): the spec defines no AI/MCP tool for circuits or the WAN role; not an AI surface in this wave.' },
  'cisHardening.ts': { tools: ['get_cis_compliance', 'get_cis_device_report', 'apply_cis_remediation'] },
  'clientAi/admin.ts': { exempt: 'addin_surface' },
  'clientAi/adminAddins.ts': { exempt: 'addin_surface' },
  'clientAi/adminOrgs.ts': { exempt: 'addin_surface' },
  'clientAi/adminSessions.ts': { exempt: 'addin_surface' },
  'clientAi/adminTemplates.ts': { exempt: 'addin_surface' },
  'clientAi/adminUsage.ts': { exempt: 'addin_surface' },
  'clientAi/auth.ts': { exempt: 'addin_surface' },
  'clientAi/sessions.ts': { exempt: 'addin_surface' },
  'clientAi/templates.ts': { exempt: 'addin_surface' },
  'config.ts': { exempt: 'internal_plumbing' },
  'configurationPolicies/assignments.ts': { tools: ['apply_configuration_policy', 'remove_configuration_policy_assignment'] },
  'configurationPolicies/assignmentsApply.ts': { tools: ['apply_configuration_policy', 'remove_configuration_policy_assignment'] },
  'configurationPolicies/crud.ts': { tools: ['manage_configuration_policy', 'list_configuration_policies', 'get_configuration_policy'] },
  'configurationPolicies/featureLinks.ts': { tools: ['manage_policy_feature_link', 'manage_service_monitors'] },
  'configurationPolicies/patchJobs.ts': { tools: ['manage_patches'] },
  'configurationPolicies/automationRuns.ts': { exempt: 'tool_in_later_wave', note: 'Run history of a policy\'s automations and of one automation item (#13827, feature #13824 A1a), the feed of the policy page\'s run history (A1b); an AI read is not part of feature #13824.' },
  'configurationPolicies/precedence.ts': { exempt: 'tool_in_later_wave', note: "outranked counts per feature for the policy page (#12472); an AI read follows the spec's AI follow-up, tracked on feature #12462" },
  'configurationPolicies/reach.ts': { exempt: 'tool_in_later_wave', note: "reach counts for the policy page and list (#12465); an AI read follows the spec's AI follow-up, tracked on feature #12462" },
  'configurationPolicies/resolution.ts': { tools: ['get_effective_configuration', 'preview_configuration_change', 'configuration_policy_compliance'] },
  'configurationPolicies/wakeStatus.ts': { exempt: 'tool_in_later_wave', note: 'Wake-on-LAN status panel feed and the audited "allow wake again" reset (#10838 W02); no MCP tool planned until the feature activates in W06.' },
  'connectedApps.ts': { exempt: 'identity' },
  'connectionHealth.ts': { exempt: 'tool_in_later_wave', note: 'Connection health incidents: read-only panel feed (W2 UI); no MCP tool planned yet (#8844).' },
  'connectionHealthSettings.ts': { exempt: 'tool_in_later_wave', note: 'Customer-notice setting (partner default / org override, W5); no MCP tool planned yet (#8844).' },
  'contracts/adopt.ts': { exempt: 'human_only_bulk_destructive', note: 'Adopt draft (#9346): moves every deliverable off a draft contract, re-links its documents, then deletes the draft. The single-item path (manage_deliverables update contractId) already has a tool.' },
  'contracts/agreementRequests.ts': { exempt: 'human_only_legal_evidence', note: 'Record signed agreement (#8865 W1c): a named MSP user files a client\'s signature obtained elsewhere, with its evidence reference and optional signed copy. Like quote accept-on-behalf it has no AI tool by design -- an agent could fabricate a signed legal record. The #9075 W2a request lifecycle in the same file (draft create/edit/delete, preview, send for signature, copy the signing link, void) is the same legal signature flow: sending a document for a client\'s signature or dispensing its bearer link is not delegated to an agent.' },
  'contracts/bulk.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk delete/cancel; the single-item equivalents already have tools.' },
  'contracts/contracts.ts': { tools: ['list_contracts', 'get_contract', 'manage_contracts'] },
  'contracts/deliverables.ts': { tools: ['list_deliverables'] },
  'contracts/documents.ts': { tools: ['manage_contract_documents'] }, // W14 (#6784): list + link; PDF download not built
  'contracts/generate.ts': { tools: ['manage_contracts'] }, // W14 PR B (#6784): preview_invoice + four-eyes generate_invoice
  'contracts/hourPeriods.ts': { tools: ['get_contract'] },
  'contracts/lifecycle.ts': { tools: ['manage_contracts'] },
  'contracts/lines.ts': { tools: ['manage_contracts'] },
  'contracts/periods.ts': { tools: ['get_contract'] }, // W14 (#6784): get_contract periodId
  'contracts/reports.ts': { tools: ['list_contracts'] }, // W14 (#6784): list_contracts view currency_mismatches
  'contracts/templates.ts': { tools: ['manage_contract_templates'] }, // W14 (#6784): PDF upload / file download not built
  'customFieldImport.ts': { exempt: 'ui_file_transfer', note: 'CSV import preview/commit -- a browser file flow.' },
  'customFields.ts': { tools: ['query_custom_fields', 'manage_custom_fields'] }, // W12 (#6782): definition writes (#6141 gap)
  'deliverableTemplates.ts': { tools: ['list_deliverable_templates'] },
  'deployments.ts': { tools: ['manage_deployments'] },
  'desktopWs.ts': { exempt: 'internal_plumbing', note: 'WebSocket/HTTP transport for event, remote-session or tunnel traffic.' },
  'devPush.ts': { exempt: 'internal_plumbing' },
  'devices/pamReconciliation.ts': { exempt: 'human_only_pam_reconciliation', note: 'Privileged-access recovery is a human operator decision requiring PAM approval, device execution permission, MFA policy and an audited reason. No AI reset tool: restoring elevation availability must not be initiated by an autonomous agent.' },
  'devices/actuateElevation.ts': { exempt: 'internal_plumbing', note: "PAM actuator is disabled by default in every env; request_elevation already covers the product path. From #6796." },
  // #9234: the device-page button for the watchdog restart the AI tool already queues.
  'devices/agentRecovery.ts': { tools: ['trigger_agent_restart'] },
  'devices/aiOrigin.ts': { tools: ['get_device_ai_activity'] }, // W10 (#6780): ai-activity count and ai-origin summary
  'devices/assistStart.ts': { exempt: 'human_only_personal_conversation', note: 'GET /devices/:id/assist-recipients and POST /devices/:id/assist-requests (#13964): a technician starts a Breeze Assist conversation with a person on a device. Both routes require a human session (an AI agent, flow or API key gets 403) and the POST requires MFA; there is no tool surface.' },
  'devices/alerts.ts': { tools: ['manage_alerts'] },
  'devices/anomalies.ts': { tools: ['manage_device_anomalies'] }, // W07 (#6777): per-row anomalies; anomaly EPISODES (list/get/action) are not exposed yet
  'devices/billing.ts': { tools: ['get_device_billing'] }, // W14 (#6784)
  'devices/bootMetrics.ts': { tools: ['analyze_boot_performance', 'manage_startup_items'] },
  'devices/bulkLifecycle.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk restore / permanent-delete; the single-item equivalents already have tools.' },
  'devices/bulkSite.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk site move (#9796); the single-device move (PATCH /devices/:id) is covered by core.ts tools.' },
  'devices/commands.ts': { tools: ['registry_operations', 'execute_command', 'trigger_agent_restart', 'trigger_agent_upgrade'] },
  'devices/core.ts': { tools: ['query_devices', 'get_device_details', 'get_device_context', 'set_device_context', 'resolve_device_context', 'manage_tags'] },
  'devices/customFieldImport.ts': { exempt: 'ui_file_transfer', note: 'CSV import preview/commit -- a browser file flow.' },
  'devices/customFieldValues.ts': { tools: ['query_custom_fields', 'manage_custom_fields'] }, // W12 (#6782): set_values
  'devices/diagnose.ts': { tools: ['take_screenshot', 'get_device_context'] },
  'devices/diagnosticLogs.ts': { tools: ['search_agent_logs'] },
  'devices/eventlogs.ts': { tools: ['search_logs', 'get_log_trends', 'detect_log_correlations'] },
  'devices/events.ts': { tools: ['get_device_events'] }, // W13 (#6783)
  'devices/filesystem.ts': { tools: ['analyze_disk_usage', 'disk_cleanup'] },
  // list/run/status/cancel are the same OS-native cleanup workflow as the
  // `system_cleanup` AI tool (W05 gap triage; cancel = #6485 F-5 route, AI action #10161).
  'devices/filesystemSystemCleanup.ts': { tools: ['system_cleanup'] },
  'devices/function.ts': { tools: ['manage_device_function'] }, // W13 (#6783)
  'devices/groups.ts': { tools: ['manage_groups'] },
  'devices/hardware.ts': { tools: ['get_ip_history', 'get_device_details'] },
  'devices/hardwareHealth.ts': { tools: ['get_device_hardware_health'] },
  'devices/timeStatus.ts': { tools: ['get_device_time_status'] },
  'devices/health.ts': { tools: ['get_device_health'] }, // W13 (#6783)
  'devices/helpers.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'devices/homebrewBootstrap.ts': { tools: ['bootstrap_homebrew'] }, // W12 (#6782)
  'devices/links.ts': { tools: ['manage_device_links'] }, // W13 (#6783)
  'devices/manual.ts': { tools: ['manage_manual_assets'] }, // W13 (#6783)
  'devices/metrics.ts': { tools: ['analyze_metrics', 'analyze_fleet_metrics'] },
  // GET /devices/:id/monitors (#6371 W05c2): the same per-device monitor state
  // is agent-reachable per monitor via get_monitor_activity's deviceId filter.
  'devices/monitors.ts': { tools: ['list_monitors', 'get_monitor_activity', 'reset_monitor_escalation'] },
  // W13 (#10101): start is execute_containment with actionType network_isolation, and release
  // is the four-eyes release_containment, both through the isolation service. Extend, acknowledge
  // and the break-glass code stay human-only. The external MCP refuses release_containment by
  // name and execute_containment when actionType is network_isolation.
  'devices/networkIsolation.ts': { tools: ['execute_containment', 'release_containment'] },
  'agents/isolationVerify.ts': { exempt: 'agent_transport' },
  'devices/forceReboot.ts': { exempt: 'human_only_force_reboot', note: 'Force reboot now: closes running apps; step-up bound to one device.' },
  'devices/cancelRestart.ts': { exempt: 'internal_plumbing', note: 'Cancel restart beside the restart badge of the device page (#12848); no AI tool in this change.' },
  'devices/brokenInstalls.ts': { exempt: 'human_only_package_repair', note: 'Broken installs list, Repair, Re-check and Dismiss (#14131); Repair and Re-check require MFA. No AI tool by design (#14129 spec §12); broken installs reach the AI later only as patch-agent read evidence.' },
  'devices/oemUpdates.ts': { exempt: 'human_only_oem_updates', note: 'Run vendor updates (BIOS, firmware, drivers through the maker\'s tool) plus its status and history reads; no AI tool in v1 (#11065 Decision 9).' },
  'oemUpdates/fleet.ts': { exempt: 'human_only_oem_updates', note: 'Vendor updates fleet read: counts and the device list behind the Patches tab. Read-only; no AI tool in v1 (#11065 Decision 9).' },
  'devices/moveOrg.ts': { exempt: 'human_only_tenant_restructure', note: 'Cross-tenant device move -- rewrites which tenant owns the device.' },
  'devices/network.ts': { tools: ['list_network_assets'] },
  'devices/query.ts': { tools: ['query_devices'] }, // #13852 W1a: POST /devices/query is the list UI's paged read; filtered device listing is query_devices
  'devices/queryTargets.ts': { exempt: 'internal_plumbing', note: "#13852 W3a1: resolves the list UI's 'select all matching' to bulk-action ids; the bulk actions themselves are the tool surface." },
  'devices/queryExport.ts': { tools: ['query_devices'] }, // #13852 W3a1: the device list as a CSV download; the same filtered listing is query_devices
  'devices/queryCounts.ts': { tools: ['query_devices'] }, // #13852: counts over the device list's matching set for a page's tiles; the same filtered listing and its total is query_devices
  'devices/queryFields.ts': { exempt: 'internal_plumbing', note: '#15690: which device facts and limits the list UI may use on this server; the filtered listing itself is query_devices.' },
  'devices/options.ts': { exempt: 'internal_plumbing' },
  'devices/circuits.ts': { exempt: 'internal_plumbing', note: 'Read-only WAN circuits/interfaces of a device for the placement card (W1-D2, #8134): the spec defines no AI/MCP tool for circuits.' },
  'devices/deviceGroupStanding.ts': { exempt: 'internal_plumbing', note: 'Read-only list behind the device record\'s Device groups card (#14588); no AI tool in this change. Groups and their review lists reach the model through manage_groups.' },
  'devices/placement.ts': { tools: ['get_device_details'] },
  'devices/patches.ts': { tools: ['manage_patches'] },
  'devices/posture.ts': { tools: ['get_management_posture'] }, // W13 (#6783)
  'devices/processSamples.ts': { tools: ['get_process_samples'] }, // W13 (#6783): the at-or-before sample; range markers are chart data
  'devices/provision.ts': { exempt: 'identity' },
  'devices/reattach.ts': { exempt: 'human_only_tenant_restructure', note: 'Reinstall reattach (#8318 §8): retires one device record and hands another\'s identity to a new install, across orgs of a partner; interactive session, MFA and a device_reattach step-up. The candidates read serves only the reattach dialog.' },
  'devices/tpmBaseline.ts': { exempt: 'human_only_tenant_restructure', note: 'TPM key baseline review (#8318 wave T2): accepting a held key change moves the anchor every later reattach compares against; interactive session, MFA, the reattach access rule and a device_tpm_baseline_accept step-up. The GET serves the device detail panel.' },
  'devices/removalConfig.ts': { exempt: 'internal_plumbing' },
  'devices/restorePoints.ts': { tools: ['list_device_restore_point_attempts'] },
  'devices/siteAssignmentConfirmation.ts': { exempt: 'internal_plumbing', note: 'Wrong-site suggestion dismissal ("Keep at <site>", site location W3, #7887). Deliberately not an AI/MCP surface: spec S§14 keeps AI/MCP out of presence, and a suggestion is accepted or dismissed only by a technician in the topology UI.' },
  'devices/scripts.ts': { tools: ['run_script', 'get_script_execution_history'] },
  'devices/sessions.ts': { tools: ['get_active_users', 'get_user_experience_metrics'] },
  'devices/software.ts': { tools: ['get_device_software'] }, // W12 (#6782)
  'devices/softwareActions.ts': { tools: ['manage_device_software'] }, // W12 (#6782): update / uninstall
  'devices/stats.ts': { tools: ['get_fleet_device_stats'] },
  'devices/tpmCoverage.ts': { exempt: 'internal_plumbing', note: 'Fleet share with a recorded TPM EK baseline (#8318 T1), a number for the reattach readiness UI; no device data the model needs.' },
  'devices/attentionCounts.ts': { exempt: 'internal_plumbing', note: 'Per-page alert/ticket count batch for the devices list UI (#9038); the same counts reach the model through manage_alerts and the ticket tools.' },
  'devices/tabCounts.ts': { exempt: 'internal_plumbing' },
  'devices/warranty.ts': { tools: ['manage_device_warranty'] }, // W13 (#6783)
  'devices/watchdogLogs.ts': { tools: ['search_agent_logs'] }, // W13 (#6783): source 'watchdog'
  // #3834 W01: the host axis (hostsWorkloads/workloadRuntimes) is part of the
  // device projection that get_device_details returns; query_device_workloads
  // (W04) serves the per-workload list.
  'devices/workloads.ts': { tools: ['query_device_workloads'] },
  'discovery.ts': { tools: ['list_network_assets', 'get_network_asset', 'network_discovery', 'get_network_asset_reachability'] },
  'discoveryAssetCircuits.ts': { exempt: 'internal_plumbing', note: 'Read-only WAN circuits/interfaces of a discovered asset for the placement card (W1-D2, #8134): the spec defines no AI/MCP tool for circuits.' },
  'discoveryAssetPlacement.ts': { tools: ['get_network_asset'] },
  'discoveryAssetProbe.ts': { tools: ['probe_network_asset'] }, // W09 (#6779): "Check now", tier 2, site-strict executor
  'dnsSecurity.ts': { tools: ['get_dns_security', 'manage_dns_policy'] },
  'docs.ts': { tools: ['search_documentation'] },
  'dr.ts': { tools: ['query_dr_plans', 'get_dr_plan_details', 'get_dr_execution_status', 'execute_dr_plan', 'manage_dr_plan'] },
  'emailUnsubscribe.ts': { exempt: 'internal_plumbing', note: 'Public unauthenticated one-click email unsubscribe (RFC 8058); the signed token is the only credential and can only opt its own user out. Not an agent tool surface.' },
  'endpointMessages/conversations.ts': { exempt: 'human_only_message_control', note: 'Technician live chat with the device user (#8743); a person typing in an interactive session, never an AI surface (plan: no AI chat in W3).' },
  'endpointMessages/list.ts': { tools: ['send_endpoint_message'] },
  'endpointMessages/resend.ts': { exempt: 'human_only_message_control', note: 'Operator re-send of a stored message (#8742); the AI tool authors new approval-gated sends only.' },
  'endpointMessages/retract.ts': { exempt: 'human_only_message_control', note: 'Operator safety stop that withdraws a message from user desktops (#8742); not an AI action.' },
  'endpointMessages/send.ts': { tools: ['send_endpoint_message'] },
  'enrollmentKeys.ts': { exempt: 'identity' },
  'eventWs.ts': { exempt: 'internal_plumbing', note: 'WebSocket/HTTP transport for event, remote-session or tunnel traffic.' },
  'extensionsAdmin.ts': { exempt: 'platform_admin', note: 'Extension runtime administration is platform-admin gated.' },
  'extensionsWeb.ts': { exempt: 'internal_plumbing', note: 'Extension frontend registry and signed static asset delivery.' },
  'externalServices.ts': { exempt: 'breeze_account', note: 'The partner\'s Breeze billing portal and support forward.' },
  'filters.ts': { tools: ['manage_groups'], note: 'saved filters are device groups (#13117); the CRUD shim retires in W6b' },
  'fixMemory.ts': { tools: ['find_proven_fixes'] },
  'fleetDesign.ts': { tools: ['list_fleet_designs', 'get_fleet_design', 'manage_fleet_designs'] }, // W10 (#6780) reads; W16 PR B (#6786): run, preview, applied, four-eyes apply and rollback, document. Left human: POST /designer/enable creates or enables an autonomous agent (manage_ai_agents territory), and GET /designer is its setup probe
  'fleetFindings.ts': { tools: ['get_fleet_findings', 'manage_fleet_findings'] }, // W12 (#6782): acknowledge / dismiss / reopen; remediate stays UI-only
  'google.ts': { exempt: 'vendor_console_admin' },
  'groups.ts': { tools: ['manage_groups'] },
  // GET /groups/:id/admissions is manage_groups review_state (#13824 A5). POST
  // (admit, dismiss, remove, undismiss, keep) is a signed-in person's: no tool
  // reaches it (aiToolsAdmissionWrite.contract.test.ts).
  'groupsAdmissions.ts': { tools: ['manage_groups'] },
  'groupsExecution.ts': { exempt: 'internal_plumbing', note: 'POST /groups/execution-verdicts, mounted by groups.ts: what an execution feature does with a group, for the web target pickers before a save (#13824 A0a). The assistant reads a group\'s execution summary through manage_groups get and its review list through review_state.' },
  'groupsUnconverted.ts': { exempt: 'internal_plumbing', note: 'Handler of GET /groups/unconverted-saved-filters, mounted by groups.ts: a list of saved filters the conversion leaves unconverted, for the web during the saved filter migration (#13184 C10); removed with saved_filters (W6b). Not a router.' },
  'helper/index.ts': { exempt: 'device_helper' },
  'helper/requests.ts': { exempt: 'device_helper', note: 'Requests belong to the authenticated account on this install.' },
  'huntress.ts': { tools: ['get_huntress_status', 'get_huntress_incidents', 'get_huntress_agents', 'sync_huntress_data'] },
  'incidentActions.ts': { tools: ['execute_containment'] },
  'incidentWorkflow.ts': { exempt: 'tool_in_later_wave', note: 'POST /incidents/:id/status and /:id/notes, mounted by incidents.ts: a person moves the incident along and writes notes; the MCP tool is tracked on #14905.' },
  'incidents.ts': { tools: ['list_incidents', 'create_incident', 'execute_containment', 'collect_evidence', 'get_incident_timeline', 'generate_incident_report'] },
  'installer.ts': { exempt: 'internal_plumbing' },
  'integrations.ts': { exempt: 'vendor_console_admin' },
  'internal/patchAdvisoryExport.ts': { exempt: 'internal_plumbing', note: 'Token-gated export read only by the patch advisory feed publisher workflow (#14138); no user, no tenant.' },
  'internal/synthetic.ts': { exempt: 'internal_plumbing', note: 'Internal synthetic monitoring and canary cleanup endpoints.' },
  'invoices/assembly.ts': { tools: ['manage_invoices'] },
  'invoices/autopay.ts': { exempt: 'human_only_autopay', note: 'Invoice collection controls are human-only under autopay v1 (§3).' },
  'invoices/bulk.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk delete/issue/void; the single-item equivalents already have tools.' },
  'invoices/evidence.ts': { tools: ['get_invoice'] }, // W14 (#6784): get_invoice lineId
  'invoices/invoices.ts': { tools: ['list_invoices', 'get_invoice', 'manage_invoices'] },
  'invoices/lifecycle.ts': { tools: ['manage_invoices'] },
  'invoices/payments.ts': { tools: ['manage_invoices'] },
  'invoices/pdf.ts': { exempt: 'ui_file_transfer', note: "Binary PDF download; revisit if a tool can return a binary artifact. From #6798." },
  'invoices/settings.ts': { tools: ['manage_billing_settings'] }, // W14 (#6784)
  'invoices/stripe.ts': { tools: ['manage_invoices'] },
  'invoicesPublic.ts': { exempt: 'portal' },
  'lifecycle.ts': { exempt: 'identity' },
  'logs.ts': { tools: ['search_logs', 'get_log_trends', 'detect_log_correlations'] },
  'm365.ts': { exempt: 'vendor_console_admin' },
  'm365ConsentCallback.ts': { exempt: 'identity', note: 'Browser OAuth consent callback from Microsoft; not a tool surface.' },
  'm365CustomerGraphActions.ts': { exempt: 'vendor_console_admin' },
  'm365CustomerGraphRead.ts': { tools: ['m365_query_users', 'm365_query_signins', 'm365_query_intune_devices', 'm365_query_groups', 'm365_query_org', 'm365_query_sites'] },
  'maintenance.ts': { tools: ['manage_maintenance_windows'] },
  'mcpServer.ts': { exempt: 'mcp_transport' },
  'metrics.ts': { exempt: 'internal_plumbing' },
  'mobile.ts': { exempt: 'mobile_surface', note: 'The mobile app\'s aggregate API, analogous to addin_surface. Its actions duplicate manage_alerts and device tools.' },
  'monitorDefinitions.conversion.ts': { exempt: 'human_only_migration', note: 'Legacy-to-monitor conversion (#6370): preview/convert/revert/retire are MFA- and governance-gated one-time migration actions a technician runs from the UI; the spec assigns them no AI tool.' },
  'monitorDefinitions.ts': { tools: ['list_monitors', 'get_monitor', 'get_monitor_activity', 'reset_monitor_escalation', 'manage_monitor_definitions'] },
  // #7947: POST /bulk is many monitors of the same enable/disable/delete the tool does per monitor.
  'monitorDefinitionsBulk.ts': { tools: ['manage_monitor_definitions'] },
  'monitoring.ts': { tools: ['query_monitors', 'get_service_monitoring_status'] },
  'monitoringAssetMetrics.ts': { tools: ['get_snmp_metrics'] }, // W09 (#6779): bucketed history (action history)
  'monitoringPrinters.ts': { exempt: 'tool_in_later_wave', note: 'Printer supplies fleet and usage reads (#13018); no AI tool in this step (spec §3).' },
  'monitors.ts': { tools: ['query_monitors', 'manage_monitors'] },
  'navCounts.ts': { exempt: 'internal_plumbing', note: 'The two capped numbers in the web menu; manage_alerts and manage_tickets read the same records in full.' },
  'networkAssets.ts': { exempt: 'tool_in_later_wave', note: 'The network asset list of the web pages (#15691); no AI tool in this step.' },
  'networkBaselines.ts': { tools: ['configure_network_baseline'] },
  'networkChanges.ts': { tools: ['get_network_changes', 'acknowledge_network_device'] },
  'networkKnownGuests.ts': { tools: ['manage_known_guests'] }, // W09 (#6779): partner-wide list / add / delete; agent-human-only
  'notifications.ts': { exempt: 'internal_plumbing', note: "The caller's own in-app bell; marginal value for an AI agent. From #6799." },
  'oauth.ts': { exempt: 'identity' },
  'oauthInteraction.ts': { exempt: 'identity' },
  'oauthWellKnown.ts': { exempt: 'identity' },
  'officeAddin/auth.ts': { exempt: 'addin_surface' },
  'officeAddin/bindingsAdmin.ts': { exempt: 'addin_surface' },
  'officeAddin/emailContext.ts': { exempt: 'addin_surface' },
  'officeAddin/tickets.ts': { exempt: 'addin_surface' },
  'officeAddin/time.ts': { exempt: 'addin_surface' },
  'onedrive.ts': { exempt: 'ui_file_transfer', note: "OneDrive helper library picker; niche browser file-selection surface. From #6800." },
  'orgAccountReadiness.ts': { tools: ['get_account_readiness'] }, // W18 (#6789)
  'orgArchive.ts': { exempt: 'human_only_tenant_restructure', note: 'Archive/restore an organization -- tenant-restructure decision.' },
  'orgAuditRetentionSettings.ts': { tools: ['get_audit_retention'] }, // W18 (#6789): PUT stays human (retention is evidence)
  // Per-org billing profile read/write/delete; no AI tool surfaces it yet.
  'orgBillingProfile.ts': { tools: ['manage_billing_profiles'] }, // W14 (#6784): get / set / clear_org_profile
  'orgContacts.ts': { tools: ['list_org_contacts', 'manage_organizations'] },
  'orgContactResponsibilities.ts': { exempt: 'tool_in_later_wave', note: 'Read-only resolved responsibilities for a Site/Device (UI view, spec #8087). No AI tool yet.' },
  'orgDocuments.ts': { tools: ['list_org_documents', 'manage_org_documents'] },
  'orgKeyDates.ts': { tools: ['manage_key_dates'] },
  'userMoveToOrg.ts': { exempt: 'identity', note: 'Moving a partner team member into one of the partner\'s orgs (#12683 D6): ends a partner identity, signs the person out and revokes their API keys, behind an interactive session, the full-partner gate and a user_move_org step-up grant. Spec D1/D2 give it no AI tool.' },
  'orgUsers.ts': { exempt: 'identity', note: 'Partner-side member management of one org (#12683): invite, role change, removal, MFA reset and resend stay human, as on users.ts (W18-1). Spec D1 adds no tool; a later org option on list_users must go through the same full-partner gate.' },
  'orgMerge.ts': { exempt: 'human_only_tenant_restructure', note: 'Org merge preview/merge/run status -- rewrites which tenant owns the data.' },
  'orgPortalAccessPolicy.ts': { exempt: 'identity', note: 'Portal sign-in policy, partner default and org override (#11380 W3): which sign-in methods an org\'s portal accepts is authentication configuration and stays human. The W3 plan gives it no AI tool, and manage_org_portal_settings does not gain it.' },
  'orgCustomerDomains.ts': { exempt: 'identity', note: 'Customer domain verification (#11382 W5): proving a customer owns an email domain feeds portal self-registration and Google sign-in trust, so it stays a human decision; the W5 plan gives it no AI tool. Domain CRUD stays reachable through manage_ticket_config.' },
  'orgPortalScim.ts': { exempt: 'identity', note: 'Portal Entra SCIM provisioning (#11386 W9): minting or revoking an org\'s SCIM bearer credential is an identity decision that stays human (MFA; the secret is shown once). The portal-users list (list_portal_users) shows what SCIM provisioned.' },
  'portalScim.ts': { exempt: 'inbound_integration', note: 'Public SCIM 2.0 Users endpoint (#11386 W9) called by the customer\'s Microsoft Entra provisioning service with an org SCIM token; not an operator surface.' },
  'orgPortalDirectory.ts': { exempt: 'identity', note: 'Portal directory deprovisioning (#11385 W8): applying or dismissing a held batch of customer sign-in disables, and restoring or removing a disabled sign-in method, are identity decisions that stay human; the W8 plan gives them no AI tool. The portal-users list (list_portal_users) shows each sign-in method\'s disabled state.' },
  'orgPortalEntraTenant.ts': { exempt: 'identity', note: 'Portal Microsoft tenant proof (#11381 W4): proving, linking or removing the Entra tenant that Microsoft sign-in trusts is an identity decision that stays human; the W4 plan gives it no AI tool.' },
  'orgPortalAccessRequests.ts': { exempt: 'identity', note: 'Portal access-request queue (#11380 W3): approve/deny creates portal accounts or grants browser access, an identity decision that stays human like portal-user invites (orgPortalUsers.ts).' },
  'orgPortalPreview.ts': { exempt: 'staff_ui_render', note: 'Staff read-only Customer view of the portal read models (#9350). Permanently no AI action (#11129): it is a human-facing render that adds no capability over the per-domain read tools (it shows the customer-flag-filtered view of the same data); manage_org_portal_settings stays get/update/set_sensitive_access. Revisit if an agent workflow needs the customer-as-seen view.' },
  'orgPortalSettings.ts': { tools: ['manage_org_portal_settings'] }, // W18 PR B (#6789): get, update, four-eyes set_sensitive_access; customCss stays human
  'orgPortalUsers.ts': { tools: ['list_portal_users'] }, // W18 (#6789): invite / disable / delete stay identity, no tool action (W18-1)
  'orgSettingsSections.ts': { tools: ['manage_organizations'] }, // one card of the organization PATCH in orgs.ts; no tool writes a settings section
  'orgSummary.ts': { tools: ['get_org_summary'] }, // W18 (#6789)
  'orgTicketSettings.ts': { tools: ['manage_ticket_config'] }, // W06 (#6776): get_org_settings / update_org_settings
  'orgs.ts': { tools: ['list_sites', 'get_site', 'list_organizations', 'manage_organizations'] },
  'siteSummary.ts': { exempt: 'staff_ui_render', note: 'Site record Overview counts (#14514 W08): one count per list the Overview links to (devices, open alerts, discovered assets, policies assigned at the site), each equal to that list\'s row total. The AI reaches every one of those lists through its per-domain read tools; a tool here would add no capability. Revisit if an agent workflow wants a get_site_summary like get_org_summary.' },
  'siteAppliedPolicies.ts': { exempt: 'staff_ui_render', note: 'Site record Policies tab (#14513): the policies that reach one site from above, with device counts for its second list. The AI reads the policies, their assignments and a device\'s effective configuration through the configuration policy tools. Revisit if an agent workflow needs the per-site view.' },
  'siteLocation.ts': { exempt: 'mobile_surface', note: 'Technician pin of a site coordinate from the phone\'s current fix (#4186), deliberately without MFA step-up. An agent has no position to pin; the same fields are editable through PATCH /orgs/sites/:id.' },
  'packageSearch.ts': { tools: ['search_packages'] }, // W12 (#6782)
  'pam.ts': { tools: ['request_elevation', 'revoke_elevation', 'get_elevation_history', 'manage_pam_rules'] }, // W11 (#6781): rules, org config, signer groups (#6141 gap)
  'pamAuditExport.ts': { exempt: 'human_only_audit_export' },
  'partner.ts': { exempt: 'internal_plumbing', note: "/me + dashboard reads; get_executive_summary already overlaps most of the value. From #6801." },
  'partnerAiDataPolicy.ts': { exempt: 'human_only_ai_governance', note: 'Partner default/ceiling of the AI data policy (device file read level, tool-output retention) -- the AI must not set its own data-handling policy.' },
  'partnerAiScriptPolicy.ts': { exempt: 'human_only_ai_governance', note: 'Partner-wide ceiling on the unattended AI lane -- the AI must not widen its own authority.' },
  'partnerDeviceCapacity.ts': { exempt: 'breeze_account', note: 'Read-only device admission status (limit, active count, enrollment paused) for Settings > Plan -- the partner\'s plan with Breeze; plan changes happen in the billing app.' },
  'partnerSettingsInheritance.ts': { tools: ['get_partner_settings_inheritance'] }, // #9763: tab counts + org drill-down, same full-partner gate
  'partnerApi/alerts.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerApi/tickets.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API tickets feed for service principals; in-product ticket reads already have tools (manage_tickets).' },
  'partnerApi/alertWrites.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API alert acknowledge and resolve for service principals; in-product alert writes already have tools (manage_alerts).' },
  'partnerApi/ticketWrites.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API ticket writes for service principals; in-product ticket writes already have tools (manage_tickets).' },
  'partnerApi/audit.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'partnerApi/configuration.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerApi/configurationFlows.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API flows export for service principals (#12444), read-only; in-product flow reads already have tools.' },
  'partnerApi/contracts.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerApi/deviceStatus.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerApi/devices.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerApi/emailReview.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API email review queue for service principals (#15065); the in-product queue already has a tool (manage_ticket_inbox).' },
  'partnerApi/inventory.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'migrationWindows.ts': { exempt: 'human_only_tenant_restructure', note: 'Ticket migration windows (#8313): opening one widens a keyless partner service principal into import mode and needs the owner, an interactive session and a step-up grant; closing is a full-partner-admin action. No AI tool.' },
  'ticketImports/createdContacts.ts': { exempt: 'human_only_migration', note: 'Contacts a ticket import created (#8313 W4b): listed from their links and removed as a set by a partner-wide admin from the import wizard, MFA-gated. Spec 2026-10-19 §5.13 gives them no AI tool.' },
  'ticketImports/sourceUsers.ts': { exempt: 'human_only_migration', note: 'Names for the source people a ticket import report lists by key (#8313 W6), read live from the source for the import wizard; nothing stored. Spec 2026-10-19 §5.10 gives the import no AI tool.' },
  'ticketImports/runs.ts': { exempt: 'human_only_migration', note: 'Ticket import runs (#8313 W4): a dry run or an import into a migration window that only the principal owner can open, started and read by a partner-wide admin from the import wizard. Spec 2026-10-19 §5.7 gives the import no AI tool.' },
  'ticketImports/sources.ts': { exempt: 'human_only_migration', note: 'Ticket import sources (#8313 W4): connecting a foreign helpdesk with a stored credential, mapping its orgs and groups, and the preflight. Owner-only and MFA-gated partner-admin actions with no AI tool (spec 2026-10-19 §5.7).' },
  'partnerApi/organizations.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerApi/provisioning.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerApi/relationships.ts': { exempt: 'partner_api_surface', note: 'Machine-to-machine Partner API for service principals (#3243); duplicates in-product reads that already have tools.' },
  'partnerLoginBranding.ts': { exempt: 'internal_plumbing', note: "Cosmetic, one-time partner login branding setup. From #6802." },
  'preAssignment.ts': { exempt: 'human_only_tenant_restructure', note: 'Parked-device assignment and holding-area incident actions (enrollment switch, expire by deploy key) -- full-partner-admin surface, and with the partner technician-triage switch on (#8318 wave H) also technicians limited to selected orgs for listing and assigning into their orgs; it decides which customer org a pre-assignment device joins; no AI tool in v1.' },
  'preAssignmentDeployKeys.ts': { exempt: 'human_only_tenant_restructure', note: 'Holding-area deploy keys (#8318 wave D-1): minting, rotating and revoking the image credential that parks devices in the partner holding area -- full-partner-admin surface, MFA and step-up gated, plaintext shown once; no AI tool.' },
  'partnerSendingDomains.ts': { exempt: 'human_only_trust_material', note: "DNS verification is completed by a human at the registrar; test-send leaves the tenant. From #6803." },
  'partnerServicePrincipals.ts': { exempt: 'identity' },
  'partnerTrust.ts': { exempt: 'breeze_account', note: 'Trust review request to Breeze -- the partner-Breeze relationship itself.' },
  'patchPlan.ts': { tools: ['run_patch_plan'] }, // W16 PR A (#6786): "Run now" for the org's patch agent
  'patchPolicies.ts': { exempt: 'internal_plumbing', note: "Read-only kind='legacy' surface superseded by config-policy patch features; retire rather than build a tool. From #6804." },
  'patches/appOptions.ts': { exempt: 'internal_plumbing' },
  'patches/approvals.ts': { tools: ['manage_patches'] },
  'patches/holds.ts': { exempt: 'human_only_patch_holds', note: 'GET/POST /patches/held-versions (#14133); spec §12 keeps AI out of the hold path.' },
  'patches/compliance.ts': { tools: ['manage_patches'] },
  // Bulk install from the device list; the assistant installs through manage_patches action install.
  'patches/install.ts': { tools: ['manage_patches'] },
  'patches/list.ts': { tools: ['manage_patches'] },
  'patches/operations.ts': { tools: ['manage_patches'] },
  // Credential save/test and company mapping remain human-only: no AI action is registered.
  'pax8.ts': { tools: ['get_pax8_status', 'manage_pax8_subscriptions'] },
  'pax8Orders.ts': { tools: ['manage_pax8_orders', 'search_pax8_products', 'manage_pax8_subscriptions'] },
  'peripheralControl.ts': { tools: ['manage_peripheral_policies', 'get_peripheral_activity', 'manage_peripheral_policy'] },
  'permissionsCatalog.ts': { exempt: 'identity' },
  'playbooks.ts': { tools: ['list_playbooks', 'execute_playbook', 'get_playbook_history'] },
  'plugins.ts': { exempt: 'human_only_trust_material', note: "Installing a plugin puts code into the tenant: supply-chain class risk, low demand. From #6805." },
  'policyManagement/actions.ts': { tools: ['manage_compliance_policies'] }, // W11 (#6781): deactivate (permanent)
  'policyManagement/compliance.ts': { tools: ['get_compliance_status'] },
  'policyManagement/crud.ts': { tools: ['query_compliance_policies'] },
  'portal/assets.ts': { exempt: 'portal' },
  'portal/auth.ts': { exempt: 'portal' },
  'portal/backups.ts': { exempt: 'portal' },
  'portal/branding.ts': { exempt: 'portal' },
  'portal/oidc.ts': { exempt: 'portal' },
  'portal/oidcGoogle.ts': { exempt: 'portal' },
  'portal/oidcShared.ts': { exempt: 'portal' },
  'portal/selfRegistration.ts': { exempt: 'portal' },
  'portal/dashboard.ts': { exempt: 'portal' },
  'portal/devices.ts': { exempt: 'portal' },
  'portal/documents.ts': { exempt: 'portal' },
  'portal/featureFlags.ts': { exempt: 'portal' },
  'portal/hardwareHealth.ts': { exempt: 'portal' },
  'portal/hardwareInventory.ts': { exempt: 'portal' },
  'portal/hourBlock.ts': { exempt: 'portal' },
  'portal/performance.ts': { exempt: 'portal' },
  'portal/software.ts': { exempt: 'portal' },
  'portal/patches.ts': { exempt: 'portal' },
  'portal/vulnerabilities.ts': { exempt: 'portal' },
  'portal/helpers.ts': { exempt: 'portal' },
  'portal/invoices.ts': { exempt: 'portal' },
  'portal/network.ts': { exempt: 'portal' },
  'portal/profile.ts': { exempt: 'portal' },
  'portal/quotes.ts': { exempt: 'portal' },
  'portal/agreements.ts': { exempt: 'portal', note: 'Customer signs or declines an agreement sent for signature (#9075 W3a). Human-only by design: a client\'s legal assent is never delegated to an agent.' },
  'portal/signedAgreements.ts': { exempt: 'portal', note: 'Customer download of their own signed agreements (#9075 W3a).' },
  'portal/approvals.ts': { exempt: 'portal', note: 'Customer work approval (#4617 spec §6.2): the customer\'s own approve/deny in the portal session. Human-only by design (spec §6.5): no AI tool may decide a request.' },
  'portal/reports.ts': { exempt: 'portal' },
  'portal/security.ts': { exempt: 'portal' },
  'portal/trustPageLink.ts': { exempt: 'portal', note: 'Customer dashboard link to the org\'s public trust page; read-only, no MCP surface.' },
  'portal/service.ts': { exempt: 'portal' },
  'portal/tickets.ts': { exempt: 'portal' },
  'portal/trustPage.ts': { exempt: 'portal', note: 'Customer org-admin edits of their own trust page draft (Trust Center W3d); human-only, publishing stays with the MSP.' },
  'psa.ts': { tools: ['query_psa_status'] },
  'psaAlertTicketing.ts': { exempt: 'vendor_console_admin', note: 'Per-PSA-connection alert→ticket configuration (#10499 W2-A); integration setup stays human-only, like integrations.ts.' },
  'quotes/acceptanceEvidence.ts': { exempt: 'human_only_legal_evidence', note: 'Upload/download of the evidence file behind an on-behalf quote acceptance (#6633); the acceptance itself has no AI tool by design.' },
  'quotes/bulk.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk delete/send; the single-item equivalents already have tools.' },
  'quotes/lifecycle.ts': { tools: ['manage_quotes'] },
  'quotes/quotes.ts': { tools: ['list_quotes', 'get_quote', 'manage_quotes'] },
  'quotesPublic.ts': { exempt: 'portal' },
  'reliability.ts': { tools: ['get_fleet_health', 'reliability_feedback'] }, // W07 (#6777): list, history, offenders, evaluation, org summary, feedback; baseline create/clear stays human
  'remediationSuggestions.ts': { tools: ['list_remediation_suggestions', 'find_proven_fixes'] },
  'remote/deviceActiveSessions.ts': { tools: ['list_remote_sessions'] },
  'remote/index.ts': { exempt: 'internal_plumbing' },
  'remote/sessions.ts': { tools: ['create_remote_session', 'list_remote_sessions'] },
  'remote/supportSessions.ts': { tools: ['manage_support_sessions'] }, // W13 (#6783): list / get / end; create not built (W13-D14)
  'reports/core.ts': { tools: ['generate_report'] },
  'reports/data.ts': { tools: ['generate_report'] },
  'reports/generate.ts': { tools: ['generate_report'] },
  'reports/recipients.ts': { tools: ['manage_report_recipients'] }, // W18 PR B (#6789): list, add, remove, convert
  'reports/runs.ts': { tools: ['generate_report'] },
  // Multi-org report series (W02): generate_report lists and runs series
  // children like any org report; a series-management tool is a follow-up.
  'reports/series.ts': { tools: ['generate_report'] },
  'reports/seriesCombine.ts': { exempt: 'human_only_migration', note: 'Multi-org report series W04 Combine: an opt-in, one-shot consolidation of existing per-org reports that a human reviews in a dialog (candidate groups, CC resolution) before confirming; spec §3.8 gives it no AI tool and D4 forbids automatic consolidation.' },
  'roles.ts': { tools: ['list_roles'] }, // W18 (#6789): every role write stays identity, no tool action (W18-1)
  'scriptAi.ts': { exempt: 'ai_transport' },
  'scriptBundle.ts': { exempt: 'ui_file_transfer', note: "Bundle export/import; import is bulk content ingestion, low frequency. From #6806." },
  'scriptLibrary.ts': { tools: ['search_script_library'] },
  'scripts.ts': { tools: ['list_scripts', 'get_script_details', 'run_script', 'cancel_script_execution', 'get_script_execution_history', 'get_script_execution', 'list_script_templates'] },
  // #7947: POST /bulk deletes or re-categorizes many scripts at once from the list's multi-select bar.
  'scriptsBulk.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk delete / change category of scripts (#7947), the list multi-select bar. Script edits and deletes stay human one at a time too: no AI tool writes them (propose_script only drafts a new script for review).' },
  'scriptsGroupTarget.ts': { tools: ['run_script'] },
  'search.ts': { exempt: 'internal_plumbing' },
  'security/compliance.ts': { tools: ['get_security_compliance'] }, // W11 (#6781): trends, firewall, encryption, password policy, admin audit
  'security/dashboard.ts': { tools: ['get_security_compliance'] }, // W11 (#6781): dashboard and score breakdown
  'security/fleetScans.ts': { exempt: 'tool_in_later_wave', note: 'The scans of all devices for the IOC Scans page; security_scan answers for one device, and no tool lists them for all yet (#14905).' },
  'security/helpers.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'security/policies.ts': { tools: ['manage_security_policies'] }, // W11 (#6781)
  'security/posture.ts': { tools: ['get_security_posture'] },
  'security/readAuthorization.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'security/recommendations.ts': { tools: ['manage_security_recommendations'] }, // W11 (#6781): list/complete/dismiss
  'security/recoveryKeys.ts': { tools: ['manage_recovery_keys'] }, // W11 (#6781): list/rotate/collect; reveal (plaintext key) stays human-only
  'security/scans.ts': { tools: ['security_scan'] },
  'security/status.ts': { tools: ['get_security_compliance'] }, // W11 (#6781): fleet and device status
  'security/sweeps.ts': { tools: ['ioc_hunt'] },
  'security/threats.ts': { tools: ['security_scan'] },
  // Reads covered by ioc_hunt list_rule_sets; rule-set and rule CRUD stay UI-only (#6268 Gate B 7).
  'security/yara.ts': { tools: ['ioc_hunt'] },
  'security/yaraIocImport.ts': { tools: ['ioc_hunt'] },
  'security/yaraTest.ts': { exempt: 'tool_in_later_wave', note: 'YARA sample test needs a file upload; no AI tool in W05 (#6268 Gate B 7).' },
  'sensitiveData.ts': { tools: ['get_sensitive_data_overview', 'remediate_sensitive_data'] },
  'sentinelOne.ts': { tools: ['get_s1_status', 'get_s1_threats', 's1_isolate_device', 's1_threat_action'] },
  'serviceDeliverables.ts': { tools: ['list_deliverables', 'manage_deliverables'] },
  'servicePrincipals.ts': { exempt: 'identity' },
  // W09 (#6779): templates CRUD, OID browse / validate and the dashboard. The device, per-device metric and threshold routes are
  // 410 deprecation stubs (no tool mirrors a closed door); on-demand poll / test do not exist in the API.
  'snmp.ts': { tools: ['manage_snmp_templates', 'get_snmp_metrics'] },
  // W12 (#6782): catalog, versions, deployments. Not mirrored: version upload (browser file transfer), the download-url
  // read (a presigned bearer URL), the deprecated POST /deploy, and the download-policy egress allowlist (human-only).
  'software.ts': { tools: ['manage_software_catalog', 'manage_software_deployments', 'get_device_software'] },
  'softwareBuiltinPackages.ts': { exempt: 'human_only_provisioning', note: 'Provisions Breeze-pinned DNS client packages (scripts run as SYSTEM/root); MFA + devices.execute + partner-wide-manage (#6958 D2).' },
  'softwareDeploymentRequests.ts': { exempt: 'human_only_fleet_execution', note: 'Fleet deployment to partner-wide groups across every organization (#13183); per-organization deployments stay on manage_software_deployments.' },
  'softwareInstallMethods.ts': { tools: ['manage_software_catalog'] }, // W12 (#6782): install methods + import-package
  'softwareInventory.ts': { tools: ['manage_software_inventory'] }, // W12 (#6782)
  // #7947: POST /bulk is many titles of the same approve/deny/clear the tool mirrors per title; /query/targets resolves a
  // browser "select all N matching" selection.
  'softwareInventoryBulk.ts': { tools: ['manage_software_inventory'] },
  'softwareInventoryRemoval.ts': { tools: ['manage_software_inventory'] }, // #8959 W7: remove_preview, remove, stop_removal; #14640: keep_removing_off
  'softwarePolicies.ts': { tools: ['get_software_compliance', 'manage_software_policy', 'manage_software_policies', 'remediate_software_violation'] },
  'softwareUploads.ts': { exempt: 'ui_file_transfer', note: 'Chunked binary upload -- a browser file flow.' },
  'sso.ts': { exempt: 'identity' },
  'ssoDeviceMoveStepUp.ts': { exempt: 'identity', note: 'Interactive, browser-bound IdP MFA ceremony for the caller; not an AI tool or a device-move endpoint (#11880).' },
  'stripeConnect/index.ts': { exempt: 'vendor_console_admin' },
  'supportPublic.ts': { exempt: 'portal' },
  'system.ts': { exempt: 'internal_plumbing', note: "Version/config-status reads are low AI value; setup-complete is onboarding UI. From #6807." },
  'systemTools/eventLogs.ts': { tools: ['browse_device_event_log'] }, // W13 (#6783)
  'systemTools/fileBrowser.ts': { tools: ['file_operations'] },
  'systemTools/helpers.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'systemTools/index.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'systemTools/processes.ts': { tools: ['manage_processes'] },
  'systemTools/registry.ts': { tools: ['registry_operations'] },
  'systemTools/scheduledTasks.ts': { tools: ['manage_scheduled_tasks'] },
  'systemTools/services.ts': { tools: ['manage_services'] },
  'tags.ts': { tools: ['manage_tags'] },
  'tenantVariables.ts': { tools: ['manage_tenant_variables'] }, // W13 (#6783): never secret values
  'terminalWs.ts': { exempt: 'internal_plumbing', note: 'WebSocket/HTTP transport for event, remote-session or tunnel traffic.' },
  'thirdPartyCatalog/list.ts': { exempt: 'platform_admin', note: 'Behind platformAdminMiddleware (mis-registered as a gap).' },
  'thirdPartyCatalog/operations.ts': { exempt: 'platform_admin', note: 'Behind platformAdminMiddleware (mis-registered as a gap).' },
  'ticketCategories.ts': { tools: ['manage_ticket_config'] }, // W06 (#6776): list/create/update/delete/reorder_categories
  // Reads, apply, save-as and duplicate are on manage_ticket_checklist (#6930); template and item authoring is manage_ticket_checklist_templates (W06, #6776).
  'ticketChecklistTemplates.ts': { tools: ['manage_ticket_checklist', 'manage_ticket_checklist_templates'] },
  'ticketConfig.ts': { tools: ['manage_ticket_config', 'manage_ticket_inbox'] }, // W06 (#6776): statuses, priorities, sender domains; email-inbound queue
  'tickets/aiDrafts.ts': { tools: ['manage_tickets'] },
  'tickets/approvals.ts': { exempt: 'human_only_approval', note: 'Customer work approval staff actions (#4617 spec §6.5): recording a customer decision on their behalf, writing off held time, and raising/cancelling/re-asking a request commit or withhold the customer\'s money and are human-only. The one read, GET /tickets/:id/approval-summary, is exposed read-only as get_ticket_approval_status; nothing else here is reachable by an AI tool.' },
  'tickets/approvalSettings.ts': { exempt: 'human_only_approval', note: 'Customer work approval POLICY (partner default + org override, #4617 spec §6.5): AI may read request status, but may not set the policy that decides when a customer must consent to billable work.' },
  'tickets/assistConversation.ts': { exempt: 'human_only_personal_conversation', note: 'GET /tickets/:id/assist-conversation (#13247): the read-only, audited technician view of the assistant conversation behind an Assist request. The request itself (source, requester line, flags) is readable through manage_tickets get.' },
  'tickets/replyNotifications.ts': { exempt: 'human_only_personal_conversation', note: 'A technician marks their own ticket reply notifications read.' },
  'tickets/assistPresence.ts': { exempt: 'human_only_personal_conversation', note: 'A technician joins and leaves a personal Assist conversation from their ticket view.' },
  'tickets/attachments.ts': { tools: ['manage_ticket_attachments'] }, // W06 (#6776): list, read_content (text only), attach_from_artifact, delete; multipart upload stays human
  'tickets/bulk.ts': { tools: ['manage_tickets'] }, // W06 (#6776): bulk_update (assign/status/priority); bulk delete deliberately not exposed
  'tickets/checklist.ts': { tools: ['manage_ticket_checklist', 'manage_tickets'] },
  'tickets/links.ts': { tools: ['manage_tickets'] },
  'tickets/aiWork.ts': { exempt: 'human_only_verification', note: 'The Diagnose button (#4176 W04): an interactive session only, because a press is a technician\'s attestation of the linked device (it confirms the device, then starts a ticket_work run). No AI tool may start one; the run and its notes are readable through get_ai_agent_run and manage_tickets get. Its two reads (#4176 W05: the ticket\'s runs, one run in the run card\'s shape) serve the ticket page and return the same data get_ai_agent_run and list_ai_agent_runs do.' },
  'tickets/deviceLink.ts': { exempt: 'human_only_verification', note: 'A technician vouching for the device linked to a ticket (#4176 W03, W00 C5): an interactive session only; the confirmation is what lets an AI work run reach that device, so no AI tool may write it. The provenance itself is readable through manage_tickets get.' },
  'tickets/merge.ts': { tools: ['manage_tickets'] },
  'tickets/emailWebhook.ts': { exempt: 'inbound_integration', note: 'Inbound ticket email delivery callback.' },
  'tickets/export.ts': { gap: '#6808' },
  'tickets/forms.ts': { tools: ['manage_ticket_forms'] }, // W06 (#6776)
  'tickets/index.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'tickets/mailboxConnect.ts': { exempt: 'vendor_console_admin' },
  'tickets/moveOrg.ts': { tools: ['manage_tickets'] },
  'tickets/parts.ts': { tools: ['list_time_entries'] },
  // #8883 W5 (spec §5.7): reads and the dry run are tier 1; create/update/
  // reorder/delete are the tier-3 manage tool, partner-wide gate in the service.
  'tickets/routingRules.ts': { tools: ['list_ticket_routing_rules', 'test_ticket_routing_rule', 'manage_ticket_routing_rules'] },
  'tickets/serviceCatalog.ts': { exempt: 'tool_in_later_wave', note: 'Service catalog management routes (#8325 wave A1); no MCP tool planned yet (#8325).' },
  'tickets/ticketResponseTemplates.ts': { tools: ['manage_ticket_response_templates'] }, // W06 (#6776)
  'tickets/tickets.ts': { tools: ['manage_tickets'] },
  'timeEntries/index.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'timeEntries/locationSites.ts': { exempt: 'mobile_surface', note: 'Feed for the mobile arrival prompt (#4186): the partner flag plus candidate sites the phone matches its own position against. An agent has no position to match; site reads are covered by list_sites/get_site.' },
  'timeEntries/suggestions.ts': { tools: ['manage_time_suggestions'] }, // W06 (#6776)
  'timeEntries/timeEntries.ts': { tools: ['list_time_entries', 'get_running_timer', 'get_timesheet', 'manage_tickets'] },
  'timeStatus.ts': { tools: ['list_time_sync_issues'] },
  'toolSources.ts': { exempt: 'human_only_ai_governance', note: 'BYO MCP tool sources and per-tool tier/enable -- the AI must not widen its own tool authority.' },
  // M4-D5 (#6000): run reads and the ONE approval-gated start are the M4 tools.
  // NOT covered, deliberately (no implicit parity): collector selection and
  // cancel have no tool, and the tool path is not the public POST — it starts
  // only an approved, digest-pinned proposal from a site-pinned session.
  'topology/diagnostics.ts': { tools: ['get_diagnostic_run', 'diagnose_connectivity', 'run_topology_diagnostic'] }, // W08 (#6778): collectors, start, get, cancel
  'topology/exclusions.ts': { exempt: 'internal_plumbing', note: 'Per-view presentation state (hide/restore one connection in one topology view), the same class as topology/layouts.ts; no canonical graph, evidence, alert or monitor effect. Topology tool surface is tracked in #6778.' },
  // M4-D5 (#6000): the graph/evidence/link-health reads are the M4 tools; layout,
  // exclusion and manual writes live in their own route modules.
  'topology/graphs.ts': { tools: ['get_topology', 'get_link_evidence', 'get_link_health', 'get_topology_graph'] }, // W08 (#6778): graph, nodes, node, relationship, evidence, group members, expansion, health
  'topology/history.ts': { tools: ['get_interface_history', 'get_link_health'] },
  'topology/investigation.ts': { tools: ['get_topology_impact', 'get_recent_network_changes'] },
  'topology/layouts.ts': { exempt: 'internal_plumbing' },
  'topology/manual.ts': { tools: ['manage_topology_manual'] }, // W08 (#6778)
  'topology/monitoringArms.ts': { exempt: 'human_only_arming' },
  'topology/monitoringStatus.ts': { tools: ['get_topology_monitoring_status'] },
  'topology/middleware.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  'topology/mutations.ts': { exempt: 'internal_plumbing', note: 'Authorization/helper or router composition module; the textual scanner matches context access, not a standalone endpoint.' },
  // Shared permission middleware and response/error wrappers register no endpoints.
  'topology/operations.ts': { exempt: 'internal_plumbing' },
  'topology/interfaceRole.ts': { exempt: 'internal_plumbing', note: 'WAN role mutation on a topology interface (W1-B, #8134): the spec defines no AI/MCP tool for circuits or the WAN role; not an AI surface in this wave.' },
  // Topology monitoring policy CRUD has no registered AI tool.
  'topology/policies.ts': { tools: ['manage_topology_monitoring'] }, // W08 (#6778): policy list / upsert / delete; arming stays human-only
  'topology/presence.ts': { exempt: 'internal_plumbing', note: 'Site-gated presentation read of observed device location (site location W2, #7886). Deliberately not an AI/MCP surface: spec S§14 keeps AI/MCP topology evidence unchanged, and aiPresenceIsolation.test.ts pins that no AI module reads presence.' },
  'topology/settings.ts': { tools: ['manage_topology_monitoring'] }, // W08 (#6778): settings get / patch
  // Topology probe target CRUD has no registered AI tool.
  'topology/targets.ts': { tools: ['manage_topology_monitoring'] }, // W08 (#6778): probe target list / upsert / delete
  // Template application preview, execution and status have no registered AI tool.
  'topology/templateApplications.ts': { tools: ['apply_topology_template'] }, // W08 (#6778): preview, apply (supervised), status
  // The topology template library and version publishing have no registered AI tool.
  'topology/templates.ts': { tools: ['manage_topology_templates'] }, // W08 (#6778): templates, versions, publish (supervised), site options
  'flows.ts': { tools: ['list_flows', 'get_flow', 'draft_flow', 'validate_flow', 'run_flow', 'list_flow_runs', 'get_flow_run', 'cancel_flow_run'] }, // Tool Catalog W03/W04 (#5218/#5219) + Flows completion W01b (#12435): list/detail, draft create/update (draft_flow), validate (validate_flow), run/runs/cancel. Draft delete, enable and disable are UI-only.
  'flowsBulk.ts': { exempt: 'human_only_bulk_destructive', note: 'Bulk enable / disable / delete draft (#7947 W6a). An MFA-gated bulk write kept off the AI surface: the single-flow enable, disable and draft delete are UI-only too (flows.ts), and enable needs an interactive session.' },
  'flowLimits.ts': { exempt: 'tool_in_later_wave', note: 'Flow limits settings (partner default / org lower-only override, Tool Catalog W05 #5220); no MCP tool planned yet — caps are read through get_flow usage.' },
  'flowConversions.ts': { exempt: 'tool_in_later_wave', note: 'Legacy Job → flow conversions (preview, create, bulk, list/get; Tool Catalog W06 #5221). Converting is an interactive-session action; manage_automations list/get/history report each Job\'s conversion.' },
  'flowWebhooks.ts': { exempt: 'inbound_integration', note: 'Public flow webhook ingress (Tool Catalog W05); HMAC/token authenticated, not an operator surface.' },
  'trustPage.ts': { tools: ['get_trust_page_status'] }, // Read-only status; publish/edit stay human-attested (customer authorization + MFA).
  'trustPagePublic.ts': { exempt: 'portal', note: 'Unauthenticated public trust page (card, payload, badge, documents, preview) read by end customers; not a tool surface.' },
  'trustPageAttestation.ts': { exempt: 'portal', note: 'Unauthenticated signed copy of the public trust payload plus its JWKS; read by insurer/auditor tooling, not a tool surface.' },
  // ---- Trust Center W2 (#8770) route modules. W02a created the stub routers (routes/trustPage{Declarations,
  // Access,Content,Template}.ts, routes/trustAccessPublic.ts) but cannot register them here: mcp-coverage.test.ts
  // rejects an entry for a module that registers no route. Each owner inserts its entry on the line directly
  // BELOW its own anchor, in the same commit that adds the module's first route (anchor inserts merge cleanly).
  // W02b anchor: 'trustPageDeclarations.ts': { exempt: 'human_only_trust_material', note: 'Declared controls are attestations made by a named MSP user; human-only.' },
  'trustPageDeclarations.ts': { exempt: 'human_only_trust_material', note: 'Declared controls are attestations made by a named MSP user (MFA, audited); human-only.' },
  //
  // W02d anchor: 'trustPageAccess.ts': { exempt: 'human_only_approval', note: 'Approving release of gated documents to an outside party; human-only, MFA.' }, 'trustAccessPublic.ts': { exempt: 'portal', note: 'Anonymous gated-document request/verify/download for end customers.' },
  'trustPageAccess.ts': { exempt: 'human_only_approval', note: 'Approving release of gated documents to an outside party; human-only, MFA.' },
  'trustAccessPublic.ts': { exempt: 'portal', note: 'Anonymous gated-document request/verify/download for end customers.' },
  //
  // W02f anchor: 'trustPageContent.ts': { exempt: 'tool_in_later_wave', note: 'Trust page FAQ/subprocessor editing; read access arrives via get_trust_page_status (#8770 W02i).' },
  'trustPageContent.ts': { exempt: 'tool_in_later_wave', note: 'Trust page FAQ/subprocessor editing; read access arrives via get_trust_page_status (#8770 W02i).' },
  //
  // W02g anchor: 'trustPageTemplate.ts': { exempt: 'tool_in_later_wave', note: 'Partner Trust Center template; partner-wide admin + MFA (#8770 W02g).' },
  'trustPageTemplate.ts': { exempt: 'tool_in_later_wave', note: 'Partner Trust Center template; partner-wide admin + MFA (#8770 W02g).' },
  //
  'tunnelHost.ts': { exempt: 'internal_plumbing', note: 'Network Proxy host-mode transport: serves device web UIs on tunnel hosts, never app routes.' },
  'tunnelHttp.ts': { exempt: 'internal_plumbing', note: 'WebSocket/HTTP transport for event, remote-session or tunnel traffic.' },
  'tunnelWs.ts': { exempt: 'internal_plumbing', note: 'WebSocket/HTTP transport for event, remote-session or tunnel traffic.' },
  'tunnels.ts': { exempt: 'internal_plumbing' },
  // PARTIAL (W09, #6779): the reads and the manual sync are tools (get_unifi_status, trigger_unifi_sync). connect / connect-self-hosted /
  // test / disconnect / mappings / collectors / controllers writes stay unbuilt (vendor_console_admin: they take or replace a vendor API key),
  // so the module stays a frozen gap; the entry cannot carry both a tool list and a remainder.
  'unifi/index.ts': { gap: '#6779' },
  'unifi/keys.ts': { exempt: 'vendor_console_admin', note: 'adds, replaces, renames and removes the UniFi Site Manager API keys (#12278); stores and rotates vendor API keys, like edr/connections.ts' },
  'updateRings.ts': { tools: ['manage_update_rings'] },
  'userDashboardGroups.ts': { exempt: 'identity', note: "The device groups the signed-in user shows on their own dashboard." },
  'userListPreferences.ts': { exempt: 'identity', note: "The signed-in user's own list column, page-size and sort preferences." },
  'userRisk.ts': { tools: ['get_fleet_health', 'get_user_risk_scores', 'get_user_risk_detail', 'assign_security_training'] },
  'users.ts': { tools: ['list_users', 'get_user'] }, // W18 (#6789): every user write stays identity (W18-1); /me/* self-service has no tool
  'viewers/download.ts': { exempt: 'internal_plumbing' },
  'vulnerabilities.ts': { tools: ['get_vulnerability_report', 'get_device_vulnerabilities', 'remediate_vulnerability'] },
  'webhooks.ts': { tools: ['query_webhooks', 'test_webhook'] },
  'webhooks/edr.ts': { exempt: 'inbound_integration' },
  'webhooks/emailProvider.ts': { exempt: 'inbound_integration' },
  'webhooks/quickbooks.ts': { exempt: 'inbound_integration' },
  'webhooks/stripe.ts': { exempt: 'inbound_integration' },
  'webhooks/xero.ts': { exempt: 'inbound_integration' },
  'wisp.ts': { exempt: 'human_only_ai_governance', note: 'Wisp delegation grants (Wisp design §4.2): a human lends their own authority on a fresh step-up proof -- the AI must never mint, widen, resume or reconfigure its own grant.' },
  'wisp/memory.ts': { tools: ['recall', 'remember'] },
  'wispConcerns.ts': { tools: ['list_concerns', 'raise_concern', 'snooze_concern', 'resolve_concern'] },
  'wispWatches.ts': { tools: ['create_watch'] },
  'wispNudgePreferences.ts': { exempt: 'human_only_ai_governance', note: 'Wisp nudge preferences (W06): how and when Wisp may reach the person (channels, quiet-hour override, brief time, proactivity) and the partner urgent-capable severities that break quiet hours; the AI must never set its own reach.' },
  'wispHome.ts': { exempt: 'human_only_ai_governance', note: 'Wisp home (W08): the human\'s first-paint aggregate of their own grant (brief, concerns, activity, links); the model already reads each part through list_concerns, list_links and its session seed.' },
  'wispCheckIns.ts': { tools: ['list_check_ins', 'cancel_check_in'] },
  'wispThreadLinks.ts': { tools: ['link_entity', 'list_links'] },
  'wispPartnerSettings.ts': { exempt: 'human_only_ai_governance', note: 'Wisp partner enable switch (W08, w00 A35): a partner administrator turns Wisp on or off for the whole partner (governance, spec §17.2); the AI must never switch itself on.' },
  'wispThreads.ts': { exempt: 'human_only_ai_governance', note: 'Wisp thread surface (W04): the human reads their grant\'s thread, picks its customer focus and attaches context; focus and attachments decide what Wisp sees, so the AI never sets them. The model reads attachments through read_artifact.' },
};
