import { pgTable, uuid, varchar, text, integer, smallint, timestamp, boolean, jsonb, pgEnum, index, uniqueIndex, numeric, char, foreignKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { xid8 } from './columnTypes';
import { organizations, partners } from './orgs';
import { devices } from './devices';
import { users } from './users';
import { businessCalendarRevisions } from './businessCalendars';
import type { AiNotePurpose, DeviceLinkSource, RequesterVerification, TicketAuthorRole, TicketCommentChannel } from '@breeze/shared';

export const ticketStatusEnum = pgEnum('ticket_status', ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed']);
export const ticketPriorityEnum = pgEnum('ticket_priority', ['low', 'normal', 'high', 'urgent']);
export const ticketSourceEnum = pgEnum('ticket_source', ['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist']);
// Spec #5573 §4.8: planned work (service deliverables, project tasks) is typed, not tagged.
export const ticketWorkKindEnum = pgEnum('ticket_work_kind', ['support', 'deliverable', 'project_task']);
// #7900: fixed ITIL classification (what the ticket is ABOUT). A separate axis
// from work_kind (how the work is delivered/billed). Labels live in i18n only.
export const ticketTypeEnum = pgEnum('ticket_type', ['incident', 'service_request', 'problem', 'change']);
export const ticketCommentTypeEnum = pgEnum('ticket_comment_type', ['comment', 'internal', 'status_change', 'assignment', 'time_entry', 'system']);

export const portalBranding = pgTable('portal_branding', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id).unique(),
  logoUrl: text('logo_url'),
  faviconUrl: text('favicon_url'),
  primaryColor: varchar('primary_color', { length: 50 }),
  secondaryColor: varchar('secondary_color', { length: 50 }),
  accentColor: varchar('accent_color', { length: 50 }),
  // Curated chrome-accent preset key (packages/shared/src/types/
  // portalChromeAccent.ts). Null = default ('spruce'). Distinct from
  // accentColor above: that's a free-form legacy color, this is a validated
  // key the portal maps to pre-checked light/dark tokens.
  chromeAccent: varchar('chrome_accent', { length: 20 }),
  customDomain: varchar('custom_domain', { length: 255 }),
  domainVerified: boolean('domain_verified').notNull().default(false),
  welcomeMessage: text('welcome_message'),
  supportEmail: varchar('support_email', { length: 255 }),
  supportPhone: varchar('support_phone', { length: 50 }),
  footerText: text('footer_text'),
  customCss: text('custom_css'),
  enableTickets: boolean('enable_tickets').notNull().default(true),
  // Parked: the checkout/checkin API and admin toggle exist, but
  // the customer portal never received the Check out / Check in UI, so an org
  // with this on gets an "Equipment" page that duplicates Devices and can't
  // borrow anything. Off by default until the portal side ships.
  enableAssetCheckout: boolean('enable_asset_checkout').notNull().default(false),
  enableDevices: boolean('enable_devices').notNull().default(false),
  enableSelfService: boolean('enable_self_service').notNull().default(true),
  enablePasswordReset: boolean('enable_password_reset').notNull().default(true),
  // Portal visibility Wave 1 (#4562): per-org gates for the customer portal
  // left-nav sections. Fail-closed defaults — false for every existing org.
  enableDashboard: boolean('enable_dashboard').notNull().default(false),
  enableSecurity: boolean('enable_security').notNull().default(false),
  enableBackups: boolean('enable_backups').notNull().default(false),
  enableReports: boolean('enable_reports').notNull().default(false),
  enableSupportUsage: boolean('enable_support_usage').notNull().default(false),
  // Service deliverables W04 (spec §4.7, D10): the Service scorecard and the
  // org document library. Same fail-closed shape as the five flags above.
  enableService: boolean('enable_service').notNull().default(false),
  enableDocuments: boolean('enable_documents').notNull().default(false),
  // Portal Hardware Lifecycle (#5719): required alongside enableReports so an
  // MSP can turn on generic report self-service before exposing the
  // replacement plan, which names specific machines.
  enableLifecycle: boolean('enable_lifecycle').notNull().default(false),
  // Portal Advanced Visibility W01 (#7731): independent, fail-closed gate for
  // the read-only hardware health surface (component state, events, disks,
  // battery). Inside "Enable all" (low sensitivity).
  enableHardwareHealth: boolean('enable_hardware_health').notNull().default(false),
  // Portal Advanced Visibility W02 (#7732): independent, fail-closed gate for
  // the read-only hardware inventory surface (make, model, processor, memory,
  // network adapters, connection counts). Inside "Enable all" (low sensitivity).
  enableHardwareInventory: boolean('enable_hardware_inventory').notNull().default(false),
  // Portal Advanced Visibility W03 (#7733): read-only CPU, memory, disk and
  // network performance trends. Inside "Enable all" (low sensitivity).
  enablePerformanceMetrics: boolean('enable_performance_metrics').notNull().default(false),
  // W04 (#7734): independent read-only software inventory flag, inside Enable all.
  enableSoftwareInventory: boolean('enable_software_inventory').notNull().default(false),
  // Customer Portal Network Visibility (#5861): independent, fail-closed
  // visibility gate for the read-only networking surface.
  enableNetworkVisibility: boolean('enable_network_visibility').notNull().default(false),
  // Customer Portal Network Visibility (#5861 PR 3): independent, fail-closed
  // gate for asset-level alert/ticket enrichment. Distinct sensitivity tier
  // from asset inventory (enableNetworkVisibility above), so it is NOT part
  // of PORTAL_VISIBILITY_FLAG_KEYS / "Enable all".
  enableNetworkAlerts: boolean('enable_network_alerts').notNull().default(false),
  // Block hours W04 (#8179): independent, fail-closed gate for the read-only
  // "Support hours" card inside the Support usage section. A prepaid-hours
  // balance is a billing figure the MSP must choose to show, so — like
  // enableNetworkAlerts — it is NOT part of PORTAL_VISIBILITY_FLAG_KEYS /
  // "Enable all".
  enableHourBlock: boolean('enable_hour_block').notNull().default(false),
  // Portal Advanced Visibility W05 (#7735): read-only per-host patch status.
  // Sensitive (points at patch gaps): NOT in PORTAL_VISIBILITY_FLAG_KEYS or
  // "Enable all"; listed in PORTAL_SENSITIVE_FLAG_KEYS.
  enablePatchDetail: boolean('enable_patch_detail').notNull().default(false),
  // Portal Advanced Visibility W06 (#7736): read-only per-host CVE findings.
  // Sensitive (points at vulnerabilities): NOT in PORTAL_VISIBILITY_FLAG_KEYS or
  // "Enable all"; listed in PORTAL_SENSITIVE_FLAG_KEYS.
  enableVulnerabilityDetail: boolean('enable_vulnerability_detail').notNull().default(false),
  // Customer Portal Environment Visibility W1 (#8775): physical placement
  // (rack and room). Sensitive (reveals physical layout): NOT in
  // PORTAL_VISIBILITY_FLAG_KEYS or "Enable all"; listed in PORTAL_SENSITIVE_FLAG_KEYS.
  enablePhysicalPlacement: boolean('enable_physical_placement').notNull().default(false),
  // EDR provider framework W02 (#8166): strict fail-closed flag for the
  // vendor-neutral "Managed endpoint protection" leg of the security view.
  // Inside "Enable all" (not sensitive: no vendor/product names are exposed).
  enableEdrVisibility: boolean('enable_edr_visibility').notNull().default(false),
  // Trust Center W3d: permission flag (PORTAL_PERMISSION_FLAG_KEYS). Lets the
  // org's admin contacts edit part of the trust page draft from the portal.
  // Never in "Enable all"; publishing stays with the MSP.
  enableTrustPageEditing: boolean('enable_trust_page_editing').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});

/**
 * Portal account lifecycle (`portal_users.status`, SQL CHECK
 * `portal_users_status_chk`). Every writer of `status` / `browser_access` goes
 * through services/portalAccountState.ts. The column itself stays `varchar` so the
 * many fixture files that write plain strings keep compiling.
 */
export type PortalAccountStatus = 'invited' | 'active' | 'disabled';
/** Browser portal access (`portal_users.browser_access`, SQL CHECK `portal_users_browser_access_chk`). */
export type PortalBrowserAccess = 'granted' | 'none';
/** How an external identity was linked to its portal account (`portal_user_identities.linked_via`). */
export type PortalIdentityLinkedVia = 'jit' | 'invite' | 'self_link' | 'scim' | 'migrated' | 'msp';
export type PortalIdentityProvider = 'entra' | 'google';
// Portal registration W8 (#11385, plan D1/D2). SQL CHECKs in
// 2027-01-24-200000-portal-directory-deprovisioning.sql.
export type PortalIdentityBlocker = 'entra_directory' | 'google_directory' | 'scim' | 'msp';
export type PortalIdentityDisabledReason =
  | 'account_disabled' | 'absent' | 'suspended' | 'archived' | 'scim_deactivated' | 'msp';
export type PortalAccountDisabledBy = 'msp' | 'directory' | 'scim';

export const portalUsers = pgTable('portal_users', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  email: varchar('email', { length: 255 }).notNull(),
  name: varchar('name', { length: 255 }),
  passwordHash: text('password_hash'),
  // External identity lives only in portal_user_identities. The legacy
  // `entra_oid` / `entra_tenant_id` columns and their partial unique index were
  // dropped by portal registration W10 (2027-02-28-120000-portal-users-drop-
  // entra-columns.sql); __tests__/portalIdentityFacts.contract.test.ts keeps
  // them from coming back in raw SQL.
  authMethod: text('auth_method').notNull().default('password'), // 'password' | 'entra' | 'google' (SQL CHECK portal_users_auth_method_check); only 'password' is password-eligible
  // Durable generation snapshotted by portal and client-AI sessions. Redis
  // deletion is cleanup; live authorization compares this column instead.
  authEpoch: integer('auth_epoch').notNull().default(1),
  linkedUserId: uuid('linked_user_id').references(() => users.id),
  // A portal user is a LOGIN attached to a contact, not a second kind of
  // person (#3258). Nullable because the link is established after the fact by
  // three writers: the backfill in 2026-08-19-contacts.sql, the INVITE path
  // (`resolveInviteContact` in routes/orgPortalUsers.ts, which links an
  // existing contact or creates one and never overwrites a link already
  // there), and the same backfill again in
  // 2026-10-04-100000-ticket-requester-contact.sql for tickets.
  //
  // Inbound email does NOT write here any more (#3258 W03): it used to mint a
  // password-less row per unknown sender, and now resolves the sender onto
  // `contacts` instead — see inboundEmail/resolveOrg.resolveEmailRequester.
  // Rows can therefore still have a null link (Entra SSO provisioning and the
  // Outlook add-in's "create contact" both create logins without one).
  //
  // Declared as a plain nullable uuid on purpose: the real constraint is the
  // COMPOSITE same-org FK `portal_users_contact_org_fk` (contact_id, org_id)
  // -> contacts (id, org_id), DEFERRABLE INITIALLY IMMEDIATE with a column-list
  // `ON DELETE SET NULL (contact_id)` so deleting a contact unlinks the login
  // instead of failing on the NOT NULL org_id. A login and its contact
  // therefore CANNOT belong to different organizations — that is a database
  // guarantee now, not a convention every writer has to honour. It lives in
  // SQL only (2026-10-04-100002-portal-users-contact-composite-fk.sql), the
  // same convention as tickets.requesterContactId below and this table's
  // partial unique index on the Entra identity.
  contactId: uuid('contact_id'),
  receiveNotifications: boolean('receive_notifications').notNull().default(true),
  lastLoginAt: timestamp('last_login_at'),
  status: varchar('status', { length: 20 }).notNull().default('active'),
  // Browser portal access, separate from the account lifecycle (portal
  // registration W2, spec §5.1). A browser session requires
  // status='active' AND browser_access='granted'; an add-in (AI for Office)
  // session never grants it (spec §6 invariant 9).
  //
  // The DB has NO column default, and no Drizzle `.default` either, so every
  // insert must name it (tsc refuses one that does not). Production writers
  // pass it via services/portalAccountState.ts. The W2 BEFORE INSERT fill
  // trigger that served pre-W2 binaries was dropped by W10
  // (2027-02-28-120000-portal-users-drop-entra-columns.sql): an omitted value
  // is a NOT NULL error, never a default grant.
  browserAccess: text('browser_access').$type<PortalBrowserAccess>().notNull(),
  // Who disabled the account (portal registration W8, plan D2): set iff
  // status = 'disabled' (SQL CHECK portal_users_disabled_by_status_chk, plus
  // portal_users_disabled_by_chk for the values). Every status writer goes
  // through services/portalAccountState.ts, which keeps the two consistent.
  disabledBy: text('disabled_by').$type<PortalAccountDisabledBy>(),
  invitedBy: uuid('invited_by').references(() => users.id),
  invitedAt: timestamp('invited_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  orgIdIdx: index('portal_users_org_id_idx').on(table.orgId),
  // `portal_users_id_org_uq` UNIQUE (id, org_id) — the composite-FK target for
  // portal_user_identities — is SQL-only (2027-01-22-211700-portal-account-
  // foundations.sql), the same convention as `tickets_id_org_uq`.
}));

/**
 * External identities of a portal account (portal registration W2, spec
 * §5.2): the single source of truth for external identity from identities
 * release B on. Tenancy shape 1 (direct org_id, forced RLS).
 *
 * Release A (W2): backfilled from portal_users.entra_* and dual-written by the
 * AI for Office exchange. Release B (W3): every read of external identity
 * comes from this table (services/portalUserIdentities.ts). Release C (W10):
 * the legacy columns are gone (dropped one release after the last reader).
 *
 * The real tenancy constraint lives in SQL only — the composite FK
 * `portal_user_identities_user_org_fk` (portal_user_id, org_id) →
 * portal_users (id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
 * plus the provider / linked_via / issuer CHECKs (same convention as
 * `portal_users_contact_org_fk` above).
 */
export const portalUserIdentities = pgTable('portal_user_identities', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull(),
  portalUserId: uuid('portal_user_id').notNull(),
  provider: text('provider').$type<PortalIdentityProvider>().notNull(),
  // Entra: https://login.microsoftonline.com/{tid}/v2.0 ; Google: https://accounts.google.com
  issuer: text('issuer').notNull(),
  // Entra oid ; Google sub
  subject: text('subject').notNull(),
  entraTenantId: text('entra_tenant_id'),
  linkedVia: text('linked_via').$type<PortalIdentityLinkedVia>().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  // W8 (#11385, plan D1): disabled, never deleted, so (issuer, subject) stays
  // reserved. Disabled iff at least one blocker; each source adds its own and
  // only an MSP Restore clears them all. SQL CHECKs
  // portal_user_identities_{disabled,blockers,disabled_reason}_chk.
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  disabledReason: text('disabled_reason').$type<PortalIdentityDisabledReason>(),
  disabledBlockers: text('disabled_blockers').array().$type<PortalIdentityBlocker[]>().notNull().default(sql`'{}'::text[]`),
  // W8 directory observation (plan D5): the chain incarnation that last listed
  // this identity, and its absence counter (portal_user_identities_absent_runs_chk).
  directoryChain: text('directory_chain'),
  directorySeenAt: timestamp('directory_seen_at', { withTimezone: true }),
  directoryAbsentRuns: smallint('directory_absent_runs').notNull().default(0),
  directoryAbsentSince: timestamp('directory_absent_since', { withTimezone: true }),
  directoryLastRunId: uuid('directory_last_run_id'),
  directoryRearmSince: timestamp('directory_rearm_since', { withTimezone: true }),
  // W9 (#11386, plan D3, D5): SCIM state of an Entra identity. A SCIM User IS
  // this identity: its SCIM id is `id`, its externalId is `subject`. Non-null
  // scim_provisioned_at = SCIM-managed; scim_deleted_at = a SCIM DELETE was
  // received (404 until a new POST adopts it). Name parts kept as SCIM sent
  // them. SQL CHECK portal_user_identities_scim_chk; lookup index
  // portal_user_identities_scim_user_name_idx (deliberately non-unique).
  scimUserName: text('scim_user_name'),
  scimDisplayName: text('scim_display_name'),
  scimGivenName: text('scim_given_name'),
  scimFamilyName: text('scim_family_name'),
  scimProvisionedAt: timestamp('scim_provisioned_at', { withTimezone: true }),
  scimDeletedAt: timestamp('scim_deleted_at', { withTimezone: true }),
}, (table) => ({
  issuerSubjectUq: uniqueIndex('portal_user_identities_issuer_subject_uq').on(table.issuer, table.subject),
  userProviderUq: uniqueIndex('portal_user_identities_user_provider_uq').on(table.portalUserId, table.provider),
  orgIdx: index('portal_user_identities_org_id_idx').on(table.orgId),
  // Composite-FK target for portal_directory_actions (W8).
  idOrgUq: uniqueIndex('portal_user_identities_id_org_uq').on(table.id, table.orgId),
  scimUserNameIdx: index('portal_user_identities_scim_user_name_idx')
    .on(table.orgId, table.issuer, sql`lower(${table.scimUserName})`)
    .where(sql`${table.scimProvisionedAt} IS NOT NULL AND ${table.scimDeletedAt} IS NULL`),
}));

// P2-4 (#4191): tickets also gains a composite-FK target unique index,
// `tickets_id_org_uq` on (id, org_id) — a plain `CREATE UNIQUE INDEX` in
// 2026-09-25-ai-agents-ticket-triage.sql, not modeled here as a Drizzle
// table-option (same "SQL migration only" convention as this table's own
// categoryId/statusId FKs above — see their inline comments). It backs
// ticket_drafts.ticketId and action_intents.scopeTicketId's composite FKs
// (ticketDrafts.ts, actionIntents.ts).
export const tickets = pgTable('tickets', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  ticketNumber: varchar('ticket_number', { length: 50 }).notNull().unique(),
  submittedBy: uuid('submitted_by').references(() => portalUsers.id),
  // #3258 W03: the canonical PERSON on the ticket. `submitted_by` stays the
  // OPTIONAL portal LOGIN — an inbound email now creates a contact and no
  // portal_users row at all, so it is this column, not submitted_by, that
  // every person-backed ticket carries.
  //
  // Declared as a plain nullable uuid on purpose: the real constraint is the
  // COMPOSITE same-org FK `tickets_requester_contact_org_fk`
  // (requester_contact_id, org_id) -> contacts (id, org_id), DEFERRABLE
  // INITIALLY IMMEDIATE with a column-list `ON DELETE SET NULL
  // (requester_contact_id)` so deleting a contact never nulls the NOT NULL
  // org_id. That lives in SQL only (2026-10-04-100000-ticket-requester-contact.sql)
  // — same "SQL migration only" convention as this table's categoryId/statusId.
  requesterContactId: uuid('requester_contact_id'),
  submitterEmail: varchar('submitter_email', { length: 255 }),
  submitterName: varchar('submitter_name', { length: 255 }),
  subject: varchar('subject', { length: 255 }).notNull(),
  description: text('description'),
  category: varchar('category', { length: 100 }),
  status: ticketStatusEnum('status').notNull().default('new'),
  priority: ticketPriorityEnum('priority').notNull().default('normal'),
  assignedTo: uuid('assigned_to').references(() => users.id),
  deviceId: uuid('device_id').references(() => devices.id),
  tags: text('tags').array().default([]),
  customFields: jsonb('custom_fields'),
  externalTicketId: varchar('external_ticket_id', { length: 255 }),
  externalTicketUrl: text('external_ticket_url'),
  firstResponseAt: timestamp('first_response_at'),
  resolvedAt: timestamp('resolved_at'),
  closedAt: timestamp('closed_at'),
  partnerId: uuid('partner_id').references(() => partners.id),
  categoryId: uuid('category_id'), // FK created in SQL; no .references() here to avoid an import cycle with schema/tickets.ts. Composite (category_id, partner_id) -> ticket_categories also in SQL (2026-06-10-c) — same-partner categories enforced at the DB level.
  pendingReason: text('pending_reason'),
  dueDate: timestamp('due_date'),
  responseSlaMinutes: integer('response_sla_minutes'),
  resolutionSlaMinutes: integer('resolution_sla_minutes'),
  slaBreachedAt: timestamp('sla_breached_at'),
  slaBreachReason: text('sla_breach_reason'),
  slaPausedAt: timestamp('sla_paused_at'),
  slaPausedMinutes: integer('sla_paused_minutes').default(0),
  // #8973 W3 stored deadlines (2027-01-02-190100, backfilled by 190200).
  // Written only by services/ticketSlaDeadlines.ts at the write points in spec
  // §4.3; every SLA reader compares against these instead of re-deriving
  // created_at + target + paused. Business minutes equal sla_paused_minutes
  // until a calendar applies (W4). A NULL target leaves its due/warn NULL.
  slaPausedBusinessMinutes: integer('sla_paused_business_minutes').notNull().default(0),
  responseDueAt: timestamp('response_due_at'),
  resolutionDueAt: timestamp('resolution_due_at'),
  responseWarnAt: timestamp('response_warn_at'),
  resolutionWarnAt: timestamp('resolution_warn_at'),
  // #8973 W4 (2027-01-03-160100): the business-calendar revision the stored
  // deadlines are computed on, snapshotted at create (spec §4.3); NULL = 24×7.
  // FK tickets_sla_calendar_revision_id_fk ON DELETE SET NULL (declared below).
  slaCalendarRevisionId: uuid('sla_calendar_revision_id'),
  // #8883 W5 (2027-01-04-120100): the routing rule matched at create (spec
  // §5.4); NULL = none. FK tickets_routing_rule_id_fk → ticket_routing_rules
  // ON DELETE SET NULL lives in SQL only (importing ticketRoutingRules.ts here
  // would close a module-load import cycle; see that file).
  routingRuleId: uuid('routing_rule_id'),
  source: ticketSourceEnum('source').notNull().default('portal'),
  workKind: ticketWorkKindEnum('work_kind').notNull().default('support'),
  // #7900 (2026-12-26-170000): constant default, so existing rows read as
  // 'incident' without a backfill. Per-source defaults: services/ticketType.ts.
  ticketType: ticketTypeEnum('ticket_type').notNull().default('incident'),
  internalNumber: varchar('internal_number', { length: 20 }),
  emailMessageId: text('email_message_id'),
  emailThreadKey: text('email_thread_key'),
  closedBy: uuid('closed_by').references(() => users.id),
  resolutionNote: text('resolution_note'),
  // The note above may be shown to the requester in the customer portal
  // (2027-03-01-110000). No backfill: false on every ticket resolved before it.
  // Every writer of resolutionNote sets it in the same write: true only for a
  // non-empty note that was written for the requester (changeTicketStatus),
  // false for an import and a merge.
  resolutionNotePortalVisible: boolean('resolution_note_portal_visible').notNull().default(false),
  statusId: uuid('status_id'),  // FK + ON DELETE SET NULL added in SQL (ticketStatuses lives in ticketConfig.ts — avoid a circular import; same pattern as categoryId above)
  // Soft-delete (Phase 6). A non-null deletedAt hides the ticket from every
  // staff/portal list, stats count, and by-id mutation (getScopedTicketOr404),
  // but preserves the row for audit and admin restore. Mirrors ticket_comments'
  // deletedAt (defined below). Hard purge (if ever added) is a separate retention job.
  deletedAt: timestamp('deleted_at'),
  deletedBy: uuid('deleted_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  // P2-4 (#4191): per-field authorship map for AI-assisted edits — keys are
  // ticket column names (e.g. 'subject', 'category'), values are the
  // principal kind that last set that field. NOT NULL DEFAULT {} so every
  // pre-existing row backfills to "nobody has attributed this field yet"
  // rather than NULL. jsonb -> excludedOpen in the export policy regardless
  // of contents (CLAUDE.md: any json/jsonb/bytea column is excludedOpen).
  fieldProvenance: jsonb('field_provenance')
    .$type<Record<string, 'user' | 'ai_agent' | 'system' | 'service_principal'>>()
    .notNull()
    .default({}),
  // Partner API tickets feed change stamp (2026-12-13-120000): the xid8 of
  // the writing transaction, set by a BEFORE INSERT OR UPDATE trigger on
  // every write (app-supplied values are overwritten). Decimal string end to
  // end — see schema/columnTypes.ts. Existing rows keep '1', which sorts
  // before every real transaction id, so a first full sync covers them.
  partnerFeedXid: xid8('partner_feed_xid').notNull().default(sql`'1'::xid8`),
  // #4617 spec §4.2: per-ticket labour ceiling (a document value, no default).
  // CHECK tickets_budget_chk (SQL-only, 2026-12-20-200300): each > 0 when set,
  // budget_currency_code set iff budget_amount is, and ^[A-Z]{3}$.
  budgetMinutes: integer('budget_minutes'),
  budgetAmount: numeric('budget_amount', { precision: 12, scale: 2 }),
  budgetCurrencyCode: char('budget_currency_code', { length: 3 }),
  // Ticket migration windows (#8313, 2026-12-25-120000): the window that
  // imported this ticket, null for live tickets. An FK-less snapshot, so it
  // outlives window retention and never couples an org table to a partner
  // table. Partial index idx_tickets_migration_window (2026-12-25-120100) is
  // not modeled here, like the other partial indexes in this file.
  migrationWindowId: uuid('migration_window_id'),
  // #8972 ticket merge (2027-01-04-110000): a merged source stays as a
  // read-only tombstone pointing at its survivor, one hop (merge compresses
  // paths, so the target is never itself merged). Composite same-org FK
  // tickets_merged_into_org_fk below — DEFERRABLE INITIALLY IMMEDIATE in SQL
  // (both org movers defer it), ON DELETE NO ACTION (a survivor cannot be
  // hard-deleted alone). SQL-only CHECKs: tickets_merged_into_not_self_chk,
  // tickets_merged_pair_chk ((merged_into_ticket_id IS NULL) = (merged_at IS NULL)).
  mergedIntoTicketId: uuid('merged_into_ticket_id'),
  mergedAt: timestamp('merged_at'),
  // Null for a machine principal (AI on approval, Partner API); the audit row
  // carries the full actor identity.
  mergedByUserId: uuid('merged_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  // AI-run helpdesk loop W03 (W00 C5): how device_id was chosen and how the
  // requester was identified (2027-02-08-100300-ticket-link-provenance.sql).
  // SQL-only: tickets_device_link_source_chk, tickets_requester_verification_chk,
  // tickets_device_link_needs_device_chk, tickets_device_link_confirmed_at_chk,
  // and the BEFORE INSERT OR UPDATE trigger breeze_tickets_link_provenance,
  // which clears a confirmation and downgrades a trusted source when the
  // device changes without a restamp, refuses a verified requester value on
  // UPDATE, and demotes one when the requester person changes. Writers stamp
  // these through services/ticketLinkProvenance.ts; confirmations are written
  // only by services/ticketDeviceConfirm.ts.
  deviceLinkSource: text('device_link_source').$type<DeviceLinkSource>(),
  // FK tickets_device_link_confirmed_by_fk (ON DELETE SET NULL).
  deviceLinkConfirmedBy: uuid('device_link_confirmed_by').references(() => users.id, { onDelete: 'set null' }),
  deviceLinkConfirmedAt: timestamp('device_link_confirmed_at', { withTimezone: true }),
  requesterVerification: text('requester_verification').$type<RequesterVerification>(),
}, (table) => ({
  mergedIntoOrgFk: foreignKey({
    columns: [table.mergedIntoTicketId, table.orgId],
    foreignColumns: [table.id, table.orgId],
    name: 'tickets_merged_into_org_fk',
  }),
  mergedIntoIdx: index('tickets_merged_into_idx').on(table.mergedIntoTicketId).where(sql`merged_into_ticket_id IS NOT NULL`),
  // #8973 W3 SLA breach sweep (2027-01-02-190300, CONCURRENTLY). Predicates
  // must stay identical to the sweep in jobs/ticketSlaWorker.ts.
  slaResponseDueIdx: index('tickets_sla_response_due_idx').on(table.responseDueAt).where(sql`status IN ('new','open') AND work_kind = 'support' AND sla_paused_at IS NULL AND first_response_at IS NULL AND response_due_at IS NOT NULL`),
  slaResolutionDueIdx: index('tickets_sla_resolution_due_idx').on(table.resolutionDueAt).where(sql`status IN ('new','open') AND work_kind = 'support' AND sla_paused_at IS NULL AND resolved_at IS NULL AND resolution_due_at IS NOT NULL`),
  // Gate B12 heal pass (empty in steady state).
  // Rebuilt by 2027-01-03-160100 (W4): calendar tickets are owned by the
  // calendar-aware writers, never by the wall-clock heal.
  slaDeadlinesMissingIdx: index('tickets_sla_deadlines_missing_idx').on(table.createdAt).where(sql`sla_calendar_revision_id IS NULL AND ((response_sla_minutes IS NOT NULL AND response_due_at IS NULL) OR (resolution_sla_minutes IS NOT NULL AND resolution_due_at IS NULL) OR sla_paused_business_minutes < COALESCE(sla_paused_minutes, 0))`),
  // #8973 W4 (2027-01-03-160100, CONCURRENTLY): recompute, apply-revision,
  // delete-in-use and the FK's SET NULL find tickets by revision.
  slaCalendarRevisionIdx: index('tickets_sla_calendar_revision_idx').on(table.slaCalendarRevisionId).where(sql`sla_calendar_revision_id IS NOT NULL`),
  // #8883 W5 (2027-01-04-120100, CONCURRENTLY): the FK's SET NULL and the
  // per-rule reporting read find tickets by rule.
  routingRuleIdx: index('tickets_routing_rule_idx').on(table.routingRuleId).where(sql`routing_rule_id IS NOT NULL`),
  slaCalendarRevisionFk: foreignKey({
    name: 'tickets_sla_calendar_revision_id_fk',
    columns: [table.slaCalendarRevisionId],
    foreignColumns: [businessCalendarRevisions.id],
  }).onDelete('set null'),
}));

export const ticketComments = pgTable('ticket_comments', {
  id: uuid('id').primaryKey().defaultRandom(),
  ticketId: uuid('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  portalUserId: uuid('portal_user_id').references(() => portalUsers.id, { onDelete: 'set null' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  // The SQL migration enforces uniqueness per ticket for non-null reply nonces.
  clientNonce: uuid('client_nonce'),
  authorName: varchar('author_name', { length: 255 }),
  authorType: varchar('author_type', { length: 50 }),
  content: text('content').notNull(),
  isPublic: boolean('is_public').notNull().default(true),
  attachments: jsonb('attachments').default([]),
  commentType: ticketCommentTypeEnum('comment_type').notNull().default('comment'),
  oldValue: text('old_value'),
  newValue: text('new_value'),
  deletedAt: timestamp('deleted_at'),
  editedAt: timestamp('edited_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  // Wave 6 PR 3 (#3828) — origin-based loop guard for the ticket-shadow
  // helpdesk subscriber (design authority: never 'source'-string matching).
  //
  // Deliberate deviation from action_intents.origin_principal_kind's
  // fail-closed 'unknown' default: every ticket_comments row that predates
  // this column IS human/user-authored (no agent write path into this table
  // exists before this PR — Task 3's shadow gating denies manage_tickets
  // mutations for ticket runs, and the deferred autonomous-note lane is not
  // built), so DEFAULT 'user' is correct here. The admitted vocabulary itself
  // is shared with action_intents' CHECK, not private: 'ai_agent' (never bare
  // 'agent' — that literal means the opposite principal on action_intents),
  // plus 'system'/'unknown' for future fail-closed writers. The loop guard
  // (ticketHelpdeskSubscriber, Task 3) treats anything NOT 'user' as suspect
  // and skips admission, except a run-less 'system' note (#13952) — see the
  // migration header for the full rationale.
  originPrincipalKind: text('origin_principal_kind').notNull().default('user'),
  // The principal behind a machine-authored row when `origin_principal_kind`
  // alone cannot answer "did MY integration write this?": the partner
  // service principal id for 'service_principal' (Partner API tickets
  // surface, 2026-12-04-101100), the AGENT id for 'ai_agent' rows (same
  // convention as action_intents.origin_principal_id — the RUN is
  // `agent_run_id` below), null for humans and system notes. No FK: it
  // points at different tables by kind.
  originPrincipalId: uuid('origin_principal_id'),
  // Loop-guard link to the agent run that authored this comment. Written by
  // addAiTriageNote() (services/ticketService.ts, P2-4a #4300) — every
  // AI-agent `comment` tool call that carries an agentRunId inserts a row
  // here with a live value, so this is NOT a preemptive/unwritten column
  // (an earlier version of this comment said otherwise; corrected alongside
  // #4644, which found and backfilled the resulting stale-pointer rows).
  // Deliberately NOT `.references(() => aiAgentRuns.id, ...)` here: aiAgents.ts
  // already imports `tickets` from this file (for ai_agent_runs.ticket_id),
  // so a reverse import would be a circular module dependency. The actual FK
  // (ON DELETE SET NULL) is declared in the SQL migration only — same
  // established pattern as this table's own categoryId/statusId columns
  // above, for the identical reason.
  //
  // Carries a partial unique expression index,
  // `ticket_comments_one_ai_note_per_run_purpose_uq` ON ticket_comments
  // (agent_run_id, COALESCE(ai_note_purpose, 'triage')) WHERE agent_run_id IS
  // NOT NULL AND origin_principal_kind = 'ai_agent' — at most one AI-authored
  // comment per run PER PURPOSE (#4176 W04,
  // 2027-02-10-100410-ticket-comments-ai-note-purpose-uq.sql). It replaced
  // P2-4's one-note-per-run `ticket_comments_one_ai_note_per_run_uq`
  // (#4191). Not modeled in Drizzle for the same "partial index" reason as
  // ticketDrafts.ts's ticket_drafts_active_uq.
  agentRunId: uuid('agent_run_id'),
  // #4176 W04 (W00 C7): what an AI-origin note is for. NULL on legacy rows,
  // which the unique index above counts as 'triage'. CHECK
  // ticket_comments_ai_note_purpose_chk admits it only on ai_agent rows.
  // Written only by addAiTicketNote (services/ticketService.ts).
  aiNotePurpose: text('ai_note_purpose').$type<AiNotePurpose>(),
  // #4211 (W01): the agent run whose ticketProposal.summary a TECHNICIAN chose
  // to post under their own identity. Distinct from agentRunId above, which
  // means "an agent run wrote this row". A row with proposedByRunId set is
  // human-authored (origin_principal_kind='user', user_id=<tech>) and MUST NOT
  // trip the helpdesk loop guard — see the migration header. FK
  // (ON DELETE SET NULL) is SQL-only, same circular-import reason as agentRunId.
  //
  // #4211 review: also carries a partial unique index,
  // ticket_comments_one_proposal_note_per_run_uq ON ticket_comments
  // (proposed_by_run_id) WHERE proposed_by_run_id IS NOT NULL AND
  // origin_principal_kind = 'user' — at most one technician-posted proposal
  // note per run, same idempotency shape as agent_run_id's own
  // ticket_comments_one_ai_note_per_run_purpose_uq. Not modeled in Drizzle for the
  // same "partial index" reason as that index and ticketDrafts.ts's
  // ticket_drafts_active_uq.
  proposedByRunId: uuid('proposed_by_run_id'),
  // Ticket migration windows (#8313, 2026-12-25-120000), all null on live
  // comments. migrationWindowId marks an imported comment (FK-less, like
  // tickets.migration_window_id). originalAuthorEmail/originalAuthorKind
  // ('staff' | 'requester', CHECK ticket_comments_original_author_kind_chk)
  // are the display-only "originally by" of an imported comment: authorName
  // carries the original name and no user or contact is created.
  // importSourceId is the source's comment id, unique per principal through
  // the partial index ticket_comments_import_source_uq (2026-12-25-120100),
  // so a rerun skips what it already imported.
  migrationWindowId: uuid('migration_window_id'),
  originalAuthorEmail: varchar('original_author_email', { length: 320 }),
  originalAuthorKind: text('original_author_kind').$type<'staff' | 'requester'>(),
  importSourceId: varchar('import_source_id', { length: 255 }),
  // #8972 ticket merge (2027-01-04-110000): the ticket this comment was merged
  // from, set only when null so a comment merged twice keeps its earliest
  // origin. Plain FK, ON DELETE SET NULL.
  mergedFromTicketId: uuid('merged_from_ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
  // AI-run helpdesk loop W01 (#4176, 2027-02-05-100000): the AI draft this
  // comment was sent from. FK ticket_comments_source_draft_fk -> ticket_drafts
  // (ON DELETE SET NULL; added NOT VALID, validated by
  // 2027-02-05-100200-ticket-comments-source-draft-fk-validate.sql) and the partial unique index
  // ticket_comments_source_draft_uq (one comment per draft, built CONCURRENTLY
  // by 2027-02-05-100100-ticket-comments-source-draft-uq.sql) are SQL-only:
  // ticketDrafts.ts imports `tickets` from this file, the same circular-import
  // reason as agentRunId above.
  sourceDraftId: uuid('source_draft_id'),
  // AI-run helpdesk loop W06 (#4176, W00 C8, 2027-02-09-100600): the approved
  // `ticket_ai_reply` intent this AI reply consumed. Set only on an AI-origin
  // public row (CHECK ticket_comments_reply_intent_shape_chk), and required
  // there (ticket_comments_agent_public_needs_reply_intent_chk). A bare uuid
  // with NO foreign key: the intent stays with its org on a ticket move,
  // ticket merge or org merge while the comment follows its ticket, so every
  // FK action fails one lifecycle (SET NULL breaks the CHECK, RESTRICT blocks
  // erasure, CASCADE deletes a sent reply). The trigger
  // ticket_comments_ai_reply_guard checks the intent at INSERT and freezes
  // the row on UPDATE; same no-FK precedent as action_intents.tool_source_tool_id.
  // The partial unique index ticket_comments_reply_intent_uq (built
  // CONCURRENTLY by 2027-02-09-100610) is SQL-only, like the others above.
  replyIntentId: uuid('reply_intent_id'),
  // AI-run helpdesk loop W05 (#4176, W00 C5, 2027-02-11-100500): the contact
  // an emailed comment's authenticated (`verified`) sender matched at intake,
  // through a read-only match that never creates a contact. An identity
  // stamp, not a grant of trust (ticketWorkRequester.ts decides). FK
  // ticket_comments_sender_contact_id_fkey -> contacts (ON DELETE SET NULL;
  // added NOT VALID, validated by 2027-02-11-100520) and the partial index
  // ticket_comments_sender_contact_idx (2027-02-11-100510) are SQL-only,
  // like the columns above.
  senderContactId: uuid('sender_contact_id'),
  channel: varchar('channel', { length: 16 }).$type<TicketCommentChannel>(),
  authorRole: varchar('author_role', { length: 16 }).$type<TicketAuthorRole>(),
});

export const assetCheckouts = pgTable('asset_checkouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  checkedOutTo: uuid('checked_out_to').references(() => portalUsers.id),
  checkedOutToName: varchar('checked_out_to_name', { length: 255 }),
  checkedOutAt: timestamp('checked_out_at').defaultNow().notNull(),
  expectedReturnAt: timestamp('expected_return_at'),
  checkedInAt: timestamp('checked_in_at'),
  checkedInBy: uuid('checked_in_by').references(() => users.id),
  checkoutNotes: text('checkout_notes'),
  checkinNotes: text('checkin_notes'),
  condition: varchar('condition', { length: 100 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});
