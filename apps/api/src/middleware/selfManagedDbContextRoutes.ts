import { isUploadDirShared } from '../config/sharedStorage';

// #1448 — routes that opt OUT of the auto request-transaction.
//
// The auth middlewares (auth.ts, portal/auth.ts) normally wrap the entire
// route handler in `withDbAccessContext` → `baseDb.transaction`, pinning one
// pooled PG connection idle-in-transaction for the whole handler. That is fine
// for handlers that only do DB work, but a handler that makes a slow outbound
// HTTP call (e.g. Stripe Checkout `sessions.create`, a hundreds-of-ms round
// trip) inside that held transaction holds the connection idle across the
// network call — the #1105 pool-poison class.
//
// `runOutsideDbContext` alone does NOT help: it only swaps the AsyncLocalStorage
// `db` proxy reference (pool vs tx); the OUTER `baseDb.transaction` opened by the
// middleware is still held for the whole handler regardless. The only way to not
// hold the connection across the HTTP call is to never open the wrapping
// transaction for these routes — so the middleware consults this predicate and,
// when it matches, runs the handler with NO ambient context. Those handlers then
// manage their own short DB access contexts (read in a `withSystemDbAccessContext`,
// run the HTTP call truly outside any tx, write the result in a fresh short
// `withSystemDbAccessContext`), keeping the contextless-write guard (#1375) happy
// while never pinning a connection across the network call.
//
// Match against the full request path the middleware sees (`c.req.path`, which
// includes the `/api/v1` mount prefix and the substituted `:id`), so each entry
// is a regex over the concrete path, not a literal route pattern.
interface SelfManagedRoute {
  method: string;
  pattern: RegExp;
  /** Applies only while this is true; otherwise the route keeps the request transaction. */
  when?: () => boolean;
}

const UPLOAD_SESSION = String.raw`^\/api\/v1\/software\/catalog\/[^/]+\/versions\/uploads\/[^/]+`;

const SYSTEM_TOOLS_DEVICE_READS =
  /^\/api\/v1\/system-tools\/devices\/[^/]+\/(?:processes(?:\/[^/]+)?|files(?:\/(?:drives|download|trash))?)\/?$/;

const SELF_MANAGED_DB_CONTEXT_ROUTES: readonly SelfManagedRoute[] = [
  // Monitor test (#13656 W2b): the probe command goes through agent routing,
  // which relays to the API process holding the agent's socket and waits up
  // to its transport deadline for the answer. The relay refuses inside a held
  // DB context (#1105), so the handler reads in short caller-scoped contexts
  // and sends outside them.
  { method: 'POST', pattern: /^\/api\/v1\/monitors\/[0-9a-f-]{36}\/test\/?$/i },
  // Asset "Check now" (#14322): the pending stamp must COMMIT before the wait of
  // up to 8 s, or the agent's result, written by another transaction, finds no
  // row to answer. The handler stamps in a short caller-scoped context.
  { method: 'POST', pattern: /^\/api\/v1\/discovery\/assets\/[0-9a-f-]{36}\/probe\/?$/i },
  // #14253 — with a shared upload directory these take a Redis lock BEFORE any
  // transaction opens and release it only AFTER the write has committed, so a
  // second process never reads a stale bytesReceived (routes/softwareUploads.ts).
  { method: 'PUT', pattern: new RegExp(`${UPLOAD_SESSION}\\/chunks\\/?$`), when: isUploadDirShared },
  { method: 'POST', pattern: new RegExp(`${UPLOAD_SESSION}\\/complete\\/?$`), when: isUploadDirShared },
  { method: 'DELETE', pattern: new RegExp(`${UPLOAD_SESSION}\\/?$`), when: isUploadDirShared },
  // Human override of a failed script review (#10954). The proposal claim, the
  // audit row and the execution rows must all COMMIT before any command is sent
  // (#7103: an agent can otherwise answer a row the result path cannot see).
  { method: 'POST', pattern: /^\/api\/v1\/ai\/script-proposals\/[0-9a-f-]{36}\/override-run\/?$/i },
  // YARA rule test upload (#6263 W04-2): the sandboxed `breeze-yarac match`
  // child runs up to 30 s; inside the request transaction it would pin a
  // pooled connection idle-in-transaction (#1105). The handler reads the set
  // in a short caller-scoped context and audits afterwards.
  { method: 'POST', pattern: /^\/api\/v1\/security\/yara\/rule-sets\/[0-9a-f-]{36}\/test\/?$/i },
  // IOC sweep create and cancel (#6263 W05-6): the per-user create limiter
  // is a Redis round-trip that must precede any DB context (#1105); the
  // service then takes its own caller-scoped transaction (per-org advisory
  // locks, FOR UPDATE on the sweep) and audits + enqueues the pump only
  // after it commits. Preview and the reads keep the request's context.
  { method: 'POST', pattern: /^\/api\/v1\/security\/sweeps\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/security\/sweeps\/[0-9a-f-]{36}\/cancel\/?$/i },
  { method: 'POST', pattern: /^\/api\/v1\/security\/sweeps\/groups\/[0-9a-f-]{36}\/cancel\/?$/i },
  // Scan now and the scan cancel (#10057 gap 2): the Scan now row must COMMIT
  // before its claim job is enqueued (a job that ran first would not see it),
  // so the service owns its caller-scoped transaction; the cancel does the
  // same so its CAS and the command-cancel propagation are one short unit.
  { method: 'POST', pattern: /^\/api\/v1\/security\/scan\/[0-9a-f-]{36}\/?$/i },
  // Run vendor updates (#11065 W04): the dispatch seam commits the run on its own
  // connection and only then pushes it to the socket. Under a request transaction
  // the handler would hold one pooled connection while waiting for a second
  // (#1105). The handler reads the device in a short caller-scoped context.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[0-9a-f-]{36}\/oem-updates\/run\/?$/i },
  { method: 'POST', pattern: /^\/api\/v1\/security\/scans\/[0-9a-f-]{36}\/cancel\/?$/i },
  // Connection tests and probes against a provider or a caller-supplied URL:
  // the handler reads in a short caller-scoped context and makes the outbound
  // call with no transaction held, so waiting on the other host holds no
  // pooled database connection.
  { method: 'POST', pattern: /^\/api\/v1\/google\/connection\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/unifi\/(?:connect|test)\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/unifi\/hosts\/?$/ },
  // UniFi key add and replace validate the key against UniFi first; the key
  // test reads with it (#11808 W3). Rename, enable and delete need no call
  // but share the PATCH path, so they open their own short context too.
  { method: 'POST', pattern: /^\/api\/v1\/unifi\/keys\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/unifi\/keys\/[0-9a-f-]{36}\/?$/i },
  { method: 'POST', pattern: /^\/api\/v1\/unifi\/keys\/[0-9a-f-]{36}\/test\/?$/i },
  { method: 'POST', pattern: /^\/api\/v1\/pax8\/integration\/test\/?$/ },
  // Saving the connection commits before it queues the first sync: the worker
  // takes a connection it does not see as active for a disconnected one.
  { method: 'POST', pattern: /^\/api\/v1\/pax8\/integration\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/integrations\/monitoring\/test\/?$/ },
  // Catalog image import downloads a caller-supplied URL between a short
  // ownership read and a short image write.
  { method: 'POST', pattern: /^\/api\/v1\/catalog\/[0-9a-f-]{36}\/image\/from-url\/?$/i },
  // Quote image upload or copy-from-URL: same shape (short read, download with
  // nothing held, short write).
  { method: 'POST', pattern: /^\/api\/v1\/quotes\/[0-9a-f-]{36}\/images\/?$/i },
  // Quick Support end waits on the agent relay twice (the self-destruct
  // command, then the socket close). The handler reads the session in a short
  // caller-scoped context; endSupportSession opens its own short contexts.
  { method: 'POST', pattern: /^\/api\/v1\/remote\/support-sessions\/[0-9a-f-]{36}\/end\/?$/i },
  // Customer domain ownership check: a DNS (or HTTPS) lookup of the domain
  // between short reads; the verification service owns its own contexts.
  { method: 'POST', pattern: /^\/api\/v1\/orgs\/organizations\/[^/]+\/customer-domains\/[^/]+\/verification\/check\/?$/ },
  // Trust Center publish and unpublish (#9087, spec trust-center §7 "live when
  // the toast says so"): the publish must COMMIT before the serving set is
  // reconciled against the DB, and the response waits for that reconcile.
  // Under the request transaction the reconcile would read the pre-publish
  // rows. The handler runs its DB work in one caller-scoped context, then
  // reconciles with no context held.
  { method: 'POST', pattern: /^\/api\/v1\/orgs\/[^/]+\/trust-page\/publish\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/orgs\/[^/]+\/trust-page\/unpublish\/?$/ },
  // Billing portal session and support message: forwarded to the billing
  // service. The support handler reads the sender in a short caller-scoped
  // context; the portal handler does no DB work of its own.
  { method: 'POST', pattern: /^\/api\/v1\/billing\/portal\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/support\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/invoices\/[^/]+\/autopay\/charge-now\/?$/ },
  // Bill a contract now: with automatic issue the invoice is also mailed before
  // the answer. The handler authorizes in a short caller-scoped context, bills in
  // its own transaction and mails with none open.
  { method: 'POST', pattern: /^\/api\/v1\/contracts\/[^/]+\/generate\/?$/ },
  // Autopay routes own short authorized contexts; no outer request transaction.
  { method: 'GET', pattern: /^\/api\/v1\/billing\/autopay\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/orgs\/[^/]+\/autopay\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/portal\/payment-methods\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/billing\/autopay\/requests\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/orgs\/[^/]+\/autopay\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/portal\/payment-methods\/setup-session\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/portal\/payment-methods\/setup-return\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/portal\/autopay\/stop\/?$/ },
  // Disk Cleanup v2 W04 (spec §13 #5). `startSystemCleanupRun` claims the run
  // in a SHORT COMMITTED transaction, dispatches the command outside any
  // transaction, and finalises in a second one. Under the auth middleware's
  // ambient request transaction none of that works: the `running` row a
  // concurrent request just wrote is invisible (so the single-run-per-device
  // check passes twice), a crash after the agent began deleting rolls the
  // claim away, and the websocket push happens before the commit — the agent
  // can answer a run row that does not exist yet.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[^/]+\/filesystem\/system-cleanup\/run\/?$/ },
  // Same reasoning, smaller blast radius: the list route queues a command
  // (and therefore pushes over the socket) and writes only an audit, which
  // manages its own context.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[^/]+\/filesystem\/system-cleanup\/list\/?$/ },
  // OIDC device-move step-up owns short authorization reads around Redis work.
  { method: 'GET', pattern: /^\/api\/v1\/sso\/step-up\/device-move\/options\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/sso\/step-up\/device-move\/start\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/sso\/step-up\/device-move\/result\/[a-f0-9]{64}\/?$/ },
  // Commit source changes and record the audit before enqueueing discovery.
  { method: 'POST', pattern: /^\/api\/v1\/tool-sources\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/tool-sources\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/tool-sources\/[^/]+\/discover\/?$/ },
  // Monitor conversion (W05c1): every entry point runs its own serializable /
  // repeatable-read transaction through inCallerTransaction, which opens a
  // second pooled connection. With the request's ambient transaction still
  // held that deadlocks the pool at concurrency >= pool size, so these routes
  // own their context and write their audit after the conversion commits.
  // Platform-admin hosted conversion sweep (#6371): previewPartnerConversion /
  // convertPartnerLegacy open their own serializable transaction through
  // inCallerTransaction, which takes a second pooled connection. runOutsideDbContext
  // only silences the held-context tripwire — it does NOT release the request's
  // connection — so without this the admin sweep reproduces the #1105 / #2417
  // double-hold that D30 closed for the tenant-facing routes.
  { method: 'POST', pattern: /^\/api\/v1\/admin\/monitor-conversion\/partners\/[^/]+\/(preview|convert)\/?$/ },
  // Tenant export: takes tens of seconds for a large org. Every read already runs
  // in its own system context, so the request's transaction only pinned a second
  // connection, idle, for the whole build.
  { method: 'GET', pattern: /^\/api\/v1\/admin\/tenant-export\/[^/]+\/?$/ },

  // Only the entry points that open their OWN isolated transaction. /ledger and
  // /pending are ordinary reads and must keep the request's context.
  { method: 'GET', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/network-checks\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/network-checks\/convert\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/policies\/[^/]+\/preview\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/partner\/preview\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/partner\/convert-all\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/policies\/[^/]+\/convert\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/retire\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/monitor-definitions\/conversion\/[^/]+\/revert\/?$/ },
  // Per-rule "Convert to monitor" (#5289): convertRuleToMonitor runs the same
  // template-group preview + convert, each in its own serializable
  // inCallerTransaction. Under the ambient request transaction every call was
  // refused by assertIsolationNotNested (a 500); its pre-reads take their own
  // short caller-scoped context instead (ruleConversionService.ts).
  { method: 'POST', pattern: /^\/api\/v1\/monitor-definitions\/convert-from-rule\/[^/]+\/?$/ },
  // Partner-initiated "Send payment link" — createInvoicePayLink.
  { method: 'POST', pattern: /^\/api\/v1\/invoices\/[^/]+\/pay-link\/?$/ },
  // Public bearer-link payment delegates to the same short-transaction producer.
  { method: 'POST', pattern: /^\/api\/v1\/invoices\/public\/[^/]+\/pay\/?$/ },
  // Customer-portal "Pay invoice online".
  { method: 'POST', pattern: /^\/api\/v1\/portal\/invoices\/[^/]+\/pay\/?$/ },
  // Customer-portal logout. The handler's only database work is the durable
  // signed-out record, which must commit in its own system transaction before
  // the response; under the portal request transaction that write would take a
  // second pooled connection while the first sat idle (the #6671 double-hold).
  { method: 'POST', pattern: /^\/api\/v1\/portal\/auth\/logout\/?$/ },
  // Customer-portal "Pay quote" — createQuotePayLink → createInvoicePayLink →
  // checkout.sessions.create. Same shape as the invoice pay route; it was missed
  // when the route shipped, so the portal request tx was pinned across Stripe
  // (#3777 review F2).
  { method: 'POST', pattern: /^\/api\/v1\/portal\/quotes\/[^/]+\/pay\/?$/ },
  // Customer-portal verify-on-return (#7065) — settleCheckoutSession retrieves
  // the Checkout session from Stripe and then records the capture in its own
  // transaction. Under the portal request transaction the handler escaped to a
  // SECOND pooled connection for that (the #6671 double-hold) while the first
  // sat idle-in-transaction across the Stripe round-trip.
  { method: 'POST', pattern: /^\/api\/v1\/portal\/invoices\/[^/]+\/settle\/?$/ },
  // Invoice-page exit from an off-session 3DS autopay payment (portal + public
  // link): releaseInvoiceConfirmation cancels the PaymentIntent in Stripe and
  // asserts no DB context is held across that call.
  { method: 'POST', pattern: /^\/api\/v1\/portal\/invoices\/[^/]+\/autopay-confirmation\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/invoices\/public\/[^/]+\/autopay-confirmation\/?$/ },
  // #9585: customer-portal invoice detail and PDF. Branding, online-payment
  // availability, the autopay offers and an on-demand render's partner row are
  // partner-axis reads, each in a system context of its own; under the portal
  // request transaction each took a SECOND pooled connection while the first sat
  // idle (the #9446/#9454 lock-queue stall). The handlers open their own org
  // transactions with the middleware's exact scope (portalOrgDbAccessContext) and
  // run the system reads with none open. HEAD runs the GET handler (Hono), so it
  // must opt out with it.
  { method: 'GET', pattern: /^\/api\/v1\/portal\/invoices\/[^/]+\/?$/ },
  { method: 'HEAD', pattern: /^\/api\/v1\/portal\/invoices\/[^/]+\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/portal\/invoices\/[^/]+\/pdf\/?$/ },
  { method: 'HEAD', pattern: /^\/api\/v1\/portal\/invoices\/[^/]+\/pdf\/?$/ },
  // #6175 Network Visibility overview. Portal auth has already resolved the
  // owning partner, so the handler opens one org-scoped context with
  // currentPartnerId populated for SELECT-only partner-wide network_monitors
  // access. No outer portal request transaction is held.
  { method: 'GET', pattern: /^\/api\/v1\/portal\/network\/overview\/?$/ },
  // #5861 PR 2: the per-asset list opens the same org-scoped context as the
  // overview, so it must opt out of the portal request transaction too.
  { method: 'GET', pattern: /^\/api\/v1\/portal\/network\/assets\/?$/ },
  // CPEV-W2: the site filter options and the per-site health summary open the
  // same org-scoped context (with currentPartnerId) as the overview, so they
  // opt out too; otherwise the portal auth context (currentPartnerId null)
  // wins and the handler's own context never takes effect.
  { method: 'GET', pattern: /^\/api\/v1\/portal\/network\/sites\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/portal\/network\/sites\/health\/?$/ },
  // #8973 W4 Gate B1: portal ticket create. portalTicketsEnabledMiddleware
  // opens one org-scoped context with currentPartnerId (the validated owning
  // partner) BEFORE its enable_tickets read, so createTicket's business-calendar
  // resolver can read a partner-wide default through the SELECT-only branch.
  // Every other portal ticket route keeps the generic request transaction.
  { method: 'POST', pattern: /^\/api\/v1\/portal\/tickets\/?$/ },
  // #8973 W4 D12 apply-revision: walks open tickets in 500-row chunks, each
  // in its own short caller-scoped transaction (FOR UPDATE SKIP LOCKED), so
  // no request transaction holds every touched ticket's row lock to the end.
  { method: 'POST', pattern: /^\/api\/v1\/business-calendars\/[0-9a-f-]{36}\/apply-revision\/?$/i },
  // Stripe key verification — savePartnerStripeKey calls accounts.retrieve.
  { method: 'POST', pattern: /^\/api\/v1\/partner\/stripe-connect\/key\/?$/ },
  // Stripe cache lazy refresh — getPartnerStripeAccountSnapshot may call accounts.retrieve.
  { method: 'GET', pattern: /^\/api\/v1\/partner\/stripe-connect\/?$/ },
  // Stripe cache forced refresh — refreshPartnerStripeAccount calls accounts.retrieve.
  { method: 'POST', pattern: /^\/api\/v1\/partner\/stripe-connect\/refresh\/?$/ },
  // QuickBooks customer import — both routes page the QBO query API (a
  // multi-second, up-to-1000-per-page outbound call) inside the handler; the
  // import service manages its own short withSystemDbAccessContext blocks
  // around each DB op, so we must NOT pin a request transaction across the call.
  { method: 'GET', pattern: /^\/api\/v1\/accounting\/[^/]+\/customers\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/accounting\/[^/]+\/customers\/import\/?$/ },
  // Task 5 (2026-08-29-quickbooks-customer-item-mapping) — entity-mapping
  // reconciliation and sync routes. GET .../mappings and GET
  // .../income-accounts call the QBO list APIs inside the handler
  // (listMappingProposals / listRemoteIncomeAccountsForPartner); PUT
  // .../mappings calls the same provider list to verify a `confirmed`
  // decision before writing (saveMappingDecision); POST .../mappings/sync
  // calls provider.upsertCustomer/upsertItem (syncMappedEntity).
  //
  // Each of those services takes a `runInDbContext` runner from the route
  // (`(fn) => withAuthDbAccessContext(auth, fn)`) and RE-ENTERS it per DB
  // phase, asserting at entry that no context is already open
  // (services/accounting/dbContextGuard.ts). Registering the route here is
  // what makes that assertion satisfiable: the auth middleware would
  // otherwise open one request transaction for the whole handler, which
  // `runOutsideDbContext` cannot close — it only re-routes the ALS lookup.
  // An earlier revision of this comment claimed these services already kept
  // short contexts; they did not, and the routes wrapped the whole call in a
  // single `withAuthDbAccessContext`.
  { method: 'GET', pattern: /^\/api\/v1\/accounting\/[^/]+\/mappings\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/accounting\/[^/]+\/income-accounts\/?$/ },
  { method: 'PUT', pattern: /^\/api\/v1\/accounting\/[^/]+\/mappings\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/accounting\/[^/]+\/mappings\/sync\/?$/ },
  // Phase C Task 2 (2026-09-01-quickbooks-phase-c-invoice-push) — on-demand
  // realm settings refresh. refreshRealmSettings (accountingConnectionService.ts)
  // calls provider.fetchRealmSettings, a real outbound QuickBooks HTTP call, and
  // manages its own short DB access contexts around it — the same treatment as
  // the mapping routes above.
  { method: 'POST', pattern: /^\/api\/v1\/accounting\/[^/]+\/settings\/refresh\/?$/ },
  // Xero W02 — the organisation picker (GET .../tenants lists this sign-in's
  // links at Xero identity; POST .../tenants/select claims one, captures its
  // settings and releases the rest), cancel (best-effort cleanup of this
  // sign-in's links), and the settings pickers (live Accounting API reads) all
  // call the provider; disconnect makes a best-effort DELETE /connections/{id}
  // before deleting the row. Each takes a runInDbContext runner (same treatment
  // as the mapping routes above). routes/accounting/connectionSetupRoutes.ts.
  { method: 'GET', pattern: /^\/api\/v1\/accounting\/[^/]+\/tenants\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/accounting\/[^/]+\/tenants\/select\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/accounting\/[^/]+\/tenants\/cancel\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/accounting\/[^/]+\/settings\/options\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/accounting\/[^/]+\/disconnect\/?$/ },
  // Phase C Task 5 (2026-09-01-quickbooks-phase-c-invoice-push) — manual
  // invoice push and remote-candidate search. `pushInvoiceToAccounting`
  // (accountingInvoicePush.ts) and `resolveConnectionAndToken` +
  // `listRemoteCustomers`/`listRemoteItems` (accountingMappingService.ts) both
  // make a real outbound QuickBooks HTTP call, and both take the route's
  // `runInDbContext` runner (see the mapping-routes comment above). For the
  // push coordinator the split is not just about the connection hold: its
  // Phase 2 sync-state writes (the mapping row's error marker / remote ref)
  // must COMMIT independently, or they roll back with the caller when the
  // push then throws — and the retry double-books the invoice in QuickBooks.
  // `push-bulk` is NOT registered here: it only enqueues to Redis
  // (`enqueueAccountingInvoicePush`) and never calls QuickBooks itself, so it
  // keeps the normal ambient request transaction.
  { method: 'POST', pattern: /^\/api\/v1\/accounting\/[^/]+\/invoices\/[^/]+\/push\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/accounting\/[^/]+\/remote-candidates\/?$/ },
  // #2190 — the three distributor catalog import routes run a best-effort AI
  // enrichment (enrichDistributorListing, up to a 12s outbound Anthropic call)
  // before persisting. The import services manage their own short
  // withDbAccessContext blocks around each DB op (the request-scoped context
  // built by the route from `auth`), so the enrichment call runs with NO
  // ambient transaction held across it.
  { method: 'POST', pattern: /^\/api\/v1\/catalog\/distributors\/td-synnex\/import\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/catalog\/distributors\/td-synnex-ec\/import\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/catalog\/distributors\/pax8\/import\/?$/ },
  // The TD SYNNEX SFTP "test connection" route opens a real SSH/SFTP socket to
  // the distributor (DNS resolve + handshake + auth + directory list, up to a
  // 30s readyTimeout). testSftpConnection wraps each DB op in its own short
  // withDbAccessContext, so the socket is never held across an open transaction.
  { method: 'POST', pattern: /^\/api\/v1\/catalog\/distributors\/td-synnex-sftp\/test\/?$/ },
  // #2787 bulk restore — the one route here that opts out for CONNECTION-HOLD
  // reasons without making an outbound HTTP call. `runBulkIsolated` opens one
  // short RLS transaction per device (up to 500), and the ambient request
  // transaction the auth middleware would otherwise open cannot be closed by
  // `runOutsideDbContext` — it only re-routes the ALS lookup. Left in place it
  // pins one pooled connection, plus every devices/device_commands row lock the
  // loop takes, until the last item finishes (#1105), and a Postgres-level
  // error late in the batch silently rolls back every "succeeded" item before
  // it. `bulk/permanent-delete` is deliberately ABSENT: it only validates and
  // enqueues, so it keeps the ambient transaction (same call as
  // `quotes/bulk-send`).
  { method: 'POST', pattern: /^\/api\/v1\/devices\/bulk\/restore\/?$/ },
  // Wake prepares each attempt + relay command in runBulkIsolated, then sends
  // after that device commits (#7103/#7109). An ambient batch transaction
  // would hide the rows from a fast relay result. Non-wake commands retain
  // one explicit withAuthDbAccessContext around the whole branch.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/bulk\/commands\/?$/ },
  // Same reasoning for a single wake. The other command types run in one
  // explicit withAuthDbAccessContext, as they did under the request transaction.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[^/]+\/commands\/?$/ },
  // Auto-update persists in a short caller-scoped context and awaits the
  // deferred delivery after commit, like the manual command route.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[^/]+\/auto-update\/?$/ },
  // #9796 bulk site move — same connection-hold reason as bulk restore. `runBulkIsolated` moves
  // each device (row lock + guarded UPDATE + denormalized rewrite) in its own short RLS
  // transaction, up to BULK_SITE_MOVE_CAP. Under the ambient request transaction every row lock
  // would be held until the last device finished, and a Postgres error late in the batch would
  // roll back every move already reported `moved`. The handler's whole-batch pre-read opens its
  // own caller-scoped context too.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/bulk\/site\/?$/ },
  // #12444 bulk flow conversion — same connection-hold reason. createConversionsForOwner lists the
  // owner's Jobs, then converts each (up to BULK_CONVERSION_LIMIT), every step in its own short
  // caller-scoped transaction.
  { method: 'POST', pattern: /^\/api\/v1\/flows\/conversions\/bulk\/?$/ },
  // Parked-device assignment. Each assignment runs in its own short system
  // transaction (one per device for a bulk batch of up to 50), and the list
  // opens its own system read. Under the ambient request transaction every one
  // of those would take a SECOND pooled connection while the request's sat
  // idle-in-transaction (#1105). The handlers hold no context of their own;
  // the service and the audit writer open and close theirs.
  // The caller's standing (#8318 §9): one system read of the partner's
  // technician-triage switch, for the nav.
  { method: 'GET', pattern: /^\/api\/v1\/pre-assignment\/access\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/pre-assignment\/devices\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/devices\/[^/]+\/assign\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/devices\/assign-bulk\/?$/ },
  // Incident actions: the switch write and the per-device expiry
  // transactions each open their own system context.
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/switch\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/technician-access\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/deploy-keys\/[^/]+\/expire-devices\/?$/ },
  // Deploy keys (#8318 wave D-1). Mint and rotate create the holding org in
  // its own system context and then run one system transaction (holding-area
  // lock, step-up consumption); revoke commits the revocation and then runs
  // the per-device expiry transactions; the list is a partner-scoped system
  // read. Under the ambient request transaction each would pin a second
  // pooled connection while the request's sat idle (#1105).
  { method: 'GET', pattern: /^\/api\/v1\/pre-assignment\/deploy-keys\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/deploy-keys\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/deploy-keys\/[^/]+\/rotate\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/pre-assignment\/deploy-keys\/[^/]+\/revoke\/?$/ },
  // Reinstall reattach (#8318 wave 2-2). The request reads Redis (target
  // liveness) before any lock, then runs one system transaction that holds the
  // holding-area lock and both device rows while it consumes the step-up grant
  // (Redis GETDEL); the candidates read is a partner-wide system read. Under
  // the ambient request transaction each would pin a second pooled connection
  // while the request's sat idle (#1105).
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[^/]+\/reattach\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/devices\/[^/]+\/reinstall-candidates\/?$/ },
  // #8318 wave T2: accepting or dismissing a held TPM key change runs one
  // system transaction that holds the device row while it consumes the
  // step-up grant (Redis GETDEL), as the reattach request does.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[^/]+\/tpm-baseline\/mismatch\/?$/ },
  // PR3 (SSO/OIDC) — the three provider routes that run OIDC discovery
  // (`discoverOIDCConfig` → `safeFetch`, up to OIDC_FETCH_DEADLINE_MS = 30s
  // against a TENANT-CONTROLLED issuer host). Held inside the request
  // transaction, a tenant admin pointing `issuer` at a blackholed host pins a
  // pooled connection idle-in-transaction for up to 30s per call, on unrate-limited
  // routes, against a 25-connection prod pool — tenant-triggerable pool
  // starvation for every tenant (#1105 class). The handlers wrap each DB op in
  // its own short `withDbAccessContext(dbAccessContextFromAuth(auth), …)` block
  // (see `withAuthDbAccessContext` in middleware/auth.ts) and run discovery between
  // them, holding no connection across the network call.
  { method: 'POST', pattern: /^\/api\/v1\/sso\/providers\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/sso\/providers\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/sso\/providers\/[^/]+\/test\/?$/ },
  // Pax8 order line authoring may fetch product commitment dependencies. The
  // service re-enters short partner-scoped DB contexts around each DB phase,
  // with the Pax8 HTTP request running after those contexts close.
  { method: 'POST', pattern: /^\/api\/v1\/pax8\/orders\/[^/]+\/lines\/?$/ },
  // Pax8 preflight, submit, and human reconciliation likewise split DB claims
  // and result persistence around Pax8 HTTP. Pax8 writes are never retried.
  { method: 'POST', pattern: /^\/api\/v1\/pax8\/orders\/[^/]+\/(?:preflight|submit|reconcile)\/?$/ },
  // Dynamic Pax8 order forms proxy product metadata. The route reads and
  // decrypts the active integration in one short partner context, then closes
  // it before making the outbound request.
  { method: 'GET', pattern: /^\/api\/v1\/pax8\/products\/[^/]+\/(?:provision-details|dependencies)\/?$/ },
  // M365 consent callback and retest own short DB contexts around outbound
  // Microsoft/executor HTTP and must never inherit an ambient request tx.
  { method: 'GET', pattern: /^\/api\/v1\/m365\/consent\/callback\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/m365\/connections\/[^/]+\/retest\/?$/ },
  // Notification channel "Send test" fires a REAL synchronous outbound send
  // (email/webhook/Slack/Teams/PagerDuty/Pushover/SMS), observed holding the
  // connection ~10s (Sentry #1105 / BREEZE-A). The handler wraps the channel
  // read and the test-result write in their own short withDbAccessContext
  // blocks (see withAuthDbAccessContext in middleware/auth.ts) and runs
  // the send between them, holding no connection across the network call.
  { method: 'POST', pattern: /^\/api\/v1\/alerts\/channels\/[^/]+\/test\/?$/ },
  // #3006 orphaned-snapshot reconcile. The handler pages an ENTIRE S3 bucket
  // listing and then fetches multi-MB snapshot manifests, all against a
  // customer-supplied (therefore tenant-controlled) endpoint host — a
  // blackholed or merely slow destination would otherwise pin a pooled
  // connection idle-in-transaction for the whole call. The service takes a
  // `runInDbContext` runner and wraps each DB phase (config lookup, job
  // lookup, each adoption write) in its own short withDbAccessContext, with
  // the listing and manifest fetches between them.
  //
  // Known exception: applyBackupCommandResultToJob applies provider-enforced
  // object lock (checkBackupProviderCapabilities + applyBackupSnapshotImmutability)
  // INSIDE the adoption write context, so an org using WORM still holds a
  // connection across that S3 call. Pre-existing behaviour shared with the
  // agent result path and routes/backup/{hyperv,mssql}.ts — bounded here by
  // RECONCILE_MAX_LIMIT, and still far better than the whole-handler
  // transaction this registration replaces. Hoisting it out is a follow-up.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/reconcile\/?$/ },
  // #7103 — manual Run Script (up to 500 devices). Under the ambient request
  // transaction each device's command went out over the agent WebSocket while
  // its rows (and every later device's) were still uncommitted, so a fast
  // agent's result found no device_commands row and was dropped as an orphan.
  // The handler now creates every row in a short withAuthDbAccessContext block
  // and sends only after it commits (executeScriptOnDevices' runInDbContext).
  { method: 'POST', pattern: /^\/api\/v1\/scripts\/[^/]+\/execute\/?$/ },
  // #7109 — the same race on the two single-device Run Script callers. Both
  // pass executeScriptOnDevices the runInDbContext runner and wrap their own
  // reads and writes in short withAuthDbAccessContext blocks. The mobile
  // registration covers EVERY quick action the route handles (reboot, wake,
  // run_script): the non-script actions run their whole body in one
  // withAuthDbAccessContext, so they keep the single-transaction behaviour
  // they had under the request tx.
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/devices\/[^/]+\/actions\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/remediation-suggestions\/[^/]+\/execute\/?$/ },
  // PR #7939 (AI Suggested Fixes W2) — Generate and Research call
  // requestResearch, which provisions the research agent and admits a run in
  // their own system transactions and enqueues the BullMQ job after that
  // admission commits. Under the ambient request transaction each click pinned
  // a second (and third) pooled connection (#2417 / #6671). requestResearch now
  // refuses a held context; the handlers run their reads in short
  // withAuthDbAccessContext phases and call it with none held.
  { method: 'POST', pattern: /^\/api\/v1\/remediation-suggestions\/(?:generate|research)\/?$/ },
  // #7943 — AI agents manual-run trigger. Admission
  // (createAndEnqueueAgentRun) opens its own system transaction(s) and
  // enqueues the BullMQ job after they commit; under the ambient request
  // transaction each click pinned a second pooled connection for the whole
  // admission (#2417 / #6671). The handler runs its agent + device
  // authorization reads in one short withAuthDbAccessContext and admits with
  // none held. GET on the same path (the run list) keeps the ambient tx.
  { method: 'POST', pattern: /^\/api\/v1\/ai\/agents\/[^/]+\/runs\/?$/ },
  // #7347 — manual automation trigger (both spellings). The handler inserts the
  // automation_runs row and enqueues `execute-run`, which the automation worker
  // loads on its own connection. Under the ambient request transaction a fast
  // worker found no run and threw `Automation run not found`. The handler now
  // creates the run in a short withAuthDbAccessContext block and enqueues only
  // after it commits.
  { method: 'POST', pattern: /^\/api\/v1\/automations\/[^/]+\/(trigger|run)\/?$/ },
  // #7347 — software deployment create (both routes) and retry. Each writes
  // deployment rows and `device_commands` rows, then pushes `software_install`
  // to live agents; the agent result path reads `device_commands` on its own
  // connection, so under the ambient request transaction a fast agent's result
  // was dropped as an orphan. The handlers write every row in one short
  // withAuthDbAccessContext block with the push deferred (`deferDelivery`) and
  // call `deliver()` after it commits.
  { method: 'POST', pattern: /^\/api\/v1\/software\/(deployments|deploy)\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/software\/deployments\/[^/]+\/retry\/?$/ },
  // #13183 — fleet deployment request create. Same reason, once per
  // organization: each organization's rows are written in their own short
  // withAuthDbAccessContext block (so one organization's failure rolls back
  // only its rows) and its pushes go out after that block commits. Preview and
  // the reads keep the ambient transaction.
  { method: 'POST', pattern: /^\/api\/v1\/software\/deployment-requests\/?$/ },
  // Fleet finding remediation: the run and its targets commit in a short
  // withAuthDbAccessContext block, and its dispatch and poll jobs are queued
  // after it. The worker reads the run on its own connection.
  { method: 'POST', pattern: /^\/api\/v1\/fleet\/findings\/[^/]+\/remediate\/?$/ },
  // #6597 — manual backup runs (single device and run-all). Each creates
  // backup_jobs rows and enqueues a dispatch the backup worker picks up on its
  // own connection within milliseconds. Under the ambient request transaction
  // the worker could not see the uncommitted row: it resolved the job as a
  // pathless file backup, failed a row it could not see (0 rows), and the row
  // that committed afterwards sat `pending` until the stale reaper failed it
  // with "Backup dispatch never completed". The handlers now create the rows
  // in a short withAuthDbAccessContext block and enqueue strictly after it
  // commits — the same shape as the #6849 patch-job route.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/jobs\/run\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/backup\/jobs\/run-all\/?$/ },
  // #7947 W8a bulk cancel — same connection-hold reason as devices/bulk/site.
  // runBulkItems cancels each job (status-guarded UPDATE, then the queued
  // dispatch removal and the stop command) in its own short caller-scoped
  // transaction, up to BACKUP_JOB_BULK_MAX. Under the ambient request
  // transaction one pooled connection would sit idle-in-transaction for the
  // whole batch (#1105). The handler reads nothing outside those transactions.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/jobs\/bulk\/?$/ },
  // #14784 row cancel: the device is told to stop only after the cancel has
  // committed, and the answer says whether that reached it.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/jobs\/[^/]+\/cancel\/?$/ },
  // On-demand MSSQL / Hyper-V backups. Each creates a backup_jobs row and
  // dispatches a backup write whose storage access is resolved at delivery,
  // on the delivery path's own connection: a helper that reports brokered
  // writes gets a write session only for a job that connection can see.
  // Under the ambient request transaction the job was still uncommitted when
  // the command was pushed, so the helper was sent the storage destination
  // instead — and the handler then held the transaction across a device wait
  // of up to 10 minutes. The handlers create the job in a short
  // withAuthDbAccessContext block and dispatch strictly after it commits.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/mssql\/backup\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/backup\/hyperv\/backup\/?$/ },
  // Requests that send a command and wait for the device's answer: 60 to 120 s
  // for one command, and the file routes send up to 100 one after the other.
  // Under the request transaction the connection is idle in transaction all that
  // time; a database with `idle_in_transaction_session_timeout` ends it, and the
  // caller gets a plain 500 for something the device may have done (#1105 class).
  // The handlers check in a short caller-scoped context, write the command (and
  // its audit entry) and wait with none held, and read again what they need in a
  // second short context before they store a result. The other routes of the same
  // two system tools files wait 15 to 30 s and have the same shape.
  // Contract: routes/deviceWaits.contract.test.ts.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/hyperv\/discover\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/backup\/hyperv\/(?:checkpoints|vm-state)\/[^/]+\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/backup\/mssql\/(?:discover|verify)\/[^/]+\/?$/ },
  // HEAD too: Hono answers it with the GET handler.
  { method: 'GET', pattern: SYSTEM_TOOLS_DEVICE_READS },
  { method: 'HEAD', pattern: SYSTEM_TOOLS_DEVICE_READS },
  { method: 'POST', pattern: /^\/api\/v1\/system-tools\/devices\/[^/]+\/processes\/[^/]+\/kill\/?$/ },
  {
    method: 'POST',
    pattern: /^\/api\/v1\/system-tools\/devices\/[^/]+\/files\/(?:upload|copy|move|mkdir|delete|trash\/restore|trash\/purge)\/?$/,
  },
  // Checking a replaced storage key (routes/backup/storageCredentials.ts)
  // calls the storage provider with that key, against a TENANT-CONTROLLED
  // endpoint. The handler reads and records in short withAuthDbAccessContext
  // blocks and makes the storage call with no context held.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/storage-credentials\/[^/]+\/check\/?$/ },
  // PSA connection "Test connection" — constructs a real PSA adapter and calls
  // the remote PSA API (psaFetch, 20s timeout) against a TENANT-CONTROLLED
  // baseUrl; a blackholed host would otherwise pin a pooled connection
  // idle-in-transaction for the whole call. The handler wraps the connection
  // read+decrypt and the result persist in their own short withDbAccessContext
  // blocks (see withAuthDbAccessContext in middleware/auth.ts) and runs the HTTP call
  // between them.
  { method: 'POST', pattern: /^\/api\/v1\/psa\/connections\/[^/]+\/test\/?$/ },
  // Ticket import sources and runs (#8313 W4, spec 2026-10-19 §5.6–§5.7).
  // Create, edit and preflight call the module's connect (and catalog)
  // against a TENANT-CONTROLLED base URL through safeFetch, which refuses to
  // run inside a held DB context; each handler reads and writes in short
  // withAuthDbAccessContext blocks around the call. Starting a run commits
  // the run row before enqueueing its first slice, or the worker could take
  // the job before the row is visible.
  { method: 'POST', pattern: /^\/api\/v1\/ticket-imports\/sources\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/ticket-imports\/sources\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/ticket-imports\/sources\/[^/]+\/preflight\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/ticket-imports\/sources\/[^/]+\/runs\/?$/ },
  // Removing a source's created contacts (#8313 W4b, spec §5.13): one short
  // transaction per contact, each under its own locks, so a batch of 500
  // holds no lock (source, org, contacts) across the whole batch.
  { method: 'POST', pattern: /^\/api\/v1\/ticket-imports\/sources\/[^/]+\/created-contacts\/remove\/?$/ },
  // Naming the report's source people (#8313 W6, spec §5.10) calls the
  // module against the tenant-controlled base URL through safeFetch, which
  // refuses to run inside a held DB context.
  { method: 'POST', pattern: /^\/api\/v1\/ticket-imports\/sources\/[^/]+\/source-users\/resolve\/?$/ },
  // PSA company import (#3246), both halves.
  //
  // PREVIEW walks the PSA's own pagination — up to PSA_COMPANY_LIST_CAP/100
  // requests at the 20s psaFetch timeout each, against a TENANT-CONTROLLED
  // baseUrl. Holding a pooled connection idle-in-transaction across that is the
  // same #1105 pool-poison as the /test route, only an order of magnitude
  // longer, so it is rate-limited AND context-self-managed.
  //
  // COMMIT makes no outbound call, but `commitOrgImport` opens its own
  // transaction per row group inside a SYSTEM db context (the new org's id
  // cannot be in the caller's accessible_org_ids yet). Wrapping an ambient
  // request transaction around hundreds of those pins a second connection for
  // the entire import for no benefit — the seam's writes are deliberately not
  // atomic across groups, so the outer tx buys no atomicity either.
  //
  // Both handlers read the connection through short `withAuthDbAccessContext`
  // blocks and do everything else outside any context.
  { method: 'POST', pattern: /^\/api\/v1\/psa\/connections\/[^/]+\/import\/preview\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/psa\/connections\/[^/]+\/import\/?$/ },
  // PSA alert-ticket pickers (#10499 W2-A): up to three live PSA listings
  // (boards, priorities, a board's statuses) at the 20s psaFetch timeout
  // against a TENANT-CONTROLLED baseUrl — the same #1105 shape as /test. The
  // handler reads the connection in a short withAuthDbAccessContext block and
  // calls the PSA outside any context. The config GET/PUT stay ambient.
  { method: 'GET', pattern: /^\/api\/v1\/psa\/connections\/[^/]+\/alert-ticketing\/options\/?$/ },
  // Live agent session listing — the handler issues a `list_sessions` command to
  // the agent and awaits the round-trip for up to LIST_SESSIONS_TIMEOUT_MS (10s).
  // That await is a network wait on a customer device, not a DB operation, so
  // holding a pooled connection idle-in-transaction across it is the same #1105
  // pool-poison as the routes above. A handful of concurrent dashboard tabs
  // polling this route is enough to exhaust the pool and 503 the whole API.
  // The handler reads the device row through a short `withAuthDbAccessContext`
  // block and makes the agent call outside any context.
  { method: 'GET', pattern: /^\/api\/v1\/devices\/[^/]+\/sessions\/live\/?$/ },
  // #3922 — LLM provider catalog fidelity verification. The handler runs the
  // full two-stage harness against an operator-supplied provider endpoint: a
  // direct tool_use/tool_result round-trip (60s client timeout) AND a real
  // Agent SDK subprocess session (150s timeout). Holding a pooled connection
  // idle-in-transaction for up to minutes per call is the #1105 pool-poison
  // class, and `safeFetch`'s own `assertOutsideHeldDbContext` tripwire throws
  // in CI when it is called inside a held context — which the guarded fetch in
  // the harness would do on every verification. The handler reads the revision
  // and writes the verification through the service's own short
  // `withSystemDbAccessContext` blocks, with the harness call between them.
  { method: 'POST', pattern: /^\/api\/v1\/admin\/llm-provider-catalog\/revisions\/[^/]+\/verify\/?$/ },
  // #3905 — quote send and re-send. `sendQuote`/`resendQuote` take a FOR UPDATE
  // lock on the quote (and, when sending a revision, on its PARENT) and the
  // handler then renders the proposal PDF and runs the outbound mail
  // round-trip. Held inside the request transaction that was: a pooled
  // connection pinned idle-in-transaction for the whole render + SMTP/Mailgun
  // call (the #1105 pool-poison class), AND — worse — the parent quote's row
  // locked while the customer still holds a live accept link for it, so their
  // own POST /accept blocked behind our mail server. The handlers now open a
  // short `withAuthDbAccessContext` block for the state transition and run the
  // returned deferred (services/quoteLifecycle.ts, DeferredQuoteEmail) after it
  // COMMITS, so no lock and no connection is held across delivery.
  //
  // `bulk-send` is deliberately ABSENT: `runBulkIsolated` already gives each
  // item its own short transaction, and the per-item deferred runs after that
  // item commits — the ambient request transaction it keeps holds no quote lock.
  { method: 'POST', pattern: /^\/api\/v1\/quotes\/[^/]+\/send\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/quotes\/[^/]+\/resend\/?$/ },
  // Accept on behalf (spec 2026-09-21 §4). The handler runs the accept under
  // runOutsideDbContext(withSystemDbAccessContext(...)) because
  // partner_invoice_sequences is partner-axis and invisible to an org-scoped
  // context (#1375), and the whole accept must be ONE transaction.
  // runOutsideDbContext alone does NOT release the middleware's ambient
  // transaction, so without this entry the request pins TWO pooled connections
  // for the length of the accept. The handler opens its own short
  // withAuthDbAccessContext for the org-scoped lookup instead.
  { method: 'POST', pattern: /^\/api\/v1\/quotes\/[^/]+\/accept-on-behalf\/?$/ },
  // Record signed agreement (#8865 W1c) — the agreement counterpart of
  // accept-on-behalf, same reason: the handler reads the org owner + template
  // in a short withAuthDbAccessContext, then runs the request insert + freeze
  // as ONE transaction under runOutsideDbContext(withSystemDbAccessContext).
  // Without this entry the ambient request transaction stays held alongside
  // the system one — two pooled connections for the whole freeze.
  { method: 'POST', pattern: /^\/api\/v1\/contracts\/agreement-requests\/record-signed\/?$/ },
  // Agreement request send (#9075 W2b) — the quotes/:id/send shape: the
  // handler runs the draft→sent transition in a short withAuthDbAccessContext
  // and the returned deferred email (agreementRequestLifecycle,
  // DeferredAgreementRequestEmail) after it COMMITS, so no request-row lock
  // and no pooled connection is held across SMTP. `/link` and `/void` stay on
  // the ambient transaction (they mail nothing). The public
  // /agreements/public/* routes need no entry: they carry no auth middleware,
  // so no ambient transaction is ever opened there.
  { method: 'POST', pattern: /^\/api\/v1\/contracts\/agreement-requests\/[^/]+\/send\/?$/ },
  // #9075 W3b — remind re-mails the same link: identical shape to send (a short
  // auth transaction for the counter bump, the deferred email after it commits).
  { method: 'POST', pattern: /^\/api\/v1\/contracts\/agreement-requests\/[^/]+\/remind\/?$/ },
  // #3922 review round 2 — revision AUTHORING is the second network-touching
  // route on this surface, and the quieter one. `createRevision` runs
  // `validateBaseUrl` → `assertSafeUrl` on the operator-supplied base URL,
  // which is a real `dns.lookup` against a host the operator chose, BEFORE any
  // of its DB work. A blackholed or merely slow resolver therefore held a
  // pooled connection idle-in-transaction for the whole resolution — the
  // #1105 pool-poison class without a single byte of payload leaving the box.
  // `createRevision` wraps its reads and its insert in their own short
  // `withSystemDbAccessContext` block, run strictly AFTER the URL check, so
  // the handler needs no ambient transaction at all.
  { method: 'POST', pattern: /^\/api\/v1\/admin\/llm-provider-catalog\/[^/]+\/revisions\/?$/ },
  // Task A9 (tool-catalog W1) — the tool test-call route dispatches a real
  // outbound MCP call via executeTenantTool (the remote server's own
  // latency, no bounded timeout on our side beyond the client's). The
  // handler wraps its lookups in a short withAuthDbAccessContext block and
  // resolver/executor manage their own short system-scoped contexts around
  // the network call, so the ambient request transaction must not be held
  // across it.
  { method: 'POST', pattern: /^\/api\/v1\/tool-sources\/[^/]+\/tools\/[^/]+\/test\/?$/ },
  // #6098 — sync-github fetches the GitHub release + manifest
  // (RELEASE_FETCH_TIMEOUT_MS=30s) via syncFromGitHub. authMiddleware
  // previously wrapped the whole handler in the request's ambient
  // withDbAccessContext (scope=system, from requireScope("system")), pinning
  // a pooled connection idle-in-transaction across that fetch — the same
  // class of hazard the boot-time syncBinaries() call had. binarySync's
  // writes (upsertVersion et al.) now open their own short
  // withSystemDbAccessContext around just the write, so the handler needs no
  // ambient context; writeRouteAudit already manages its own (via
  // createAuditLogAsync's runOutsideDbContext + withSystemDbAccessContext).
  { method: 'POST', pattern: /^\/api\/v1\/agent-versions\/sync-github\/?$/ },
  // Disk Cleanup v2 W03 (spec §13 #5). `cleanup-execute` claims its pinned run
  // (`UPDATE … WHERE status='previewed' RETURNING`) and must COMMIT that claim
  // before dispatching, for two reasons the ambient request transaction defeats:
  //   - a concurrent execute on the same run must see `running` and get a 409,
  //     which it cannot while the claim is uncommitted in another transaction;
  //   - a crash between the deletes and the finalise must leave the row
  //     `running`, not roll it back to `previewed` — the files are already gone,
  //     and re-offering that candidate set is a lie about the device's state.
  // The dispatch itself is an agent round-trip bounded by
  // CLEANUP_EXECUTE_BUDGET_MS (240s); holding a pooled connection
  // idle-in-transaction across it is the #1105 pool-poison class on its own.
  // The handler opens its own short `withAuthDbAccessContext` blocks around the
  // claim and the finalise, and runs the dispatch between them.
  { method: 'POST', pattern: /^\/api\/v1\/devices\/[^/]+\/filesystem\/cleanup-execute\/?$/ },
  // #6337 — SNMP monitoring config save/patch. Both handlers enqueue an
  // immediate poll (`enqueueSnmpPoll` → bullmq `Queue.add`, up to three Redis
  // round-trips) once the template changes. Under the ambient request
  // transaction that enqueue STARTED inside the held context even when left
  // unawaited, tripping the #1105 held-transaction tripwire on every template
  // save (and failing the request under DB_CONTEXT_TRIPWIRE_STRICT).
  // `runOutsideDbContext` would only silence the warning — it cannot close the
  // middleware's outer transaction. The handlers now wrap all their DB work in
  // one short `withAuthDbAccessContext` block and enqueue after it commits,
  // which also means the queued poll can no longer read a row that is still
  // uncommitted.
  { method: 'PUT', pattern: /^\/api\/v1\/monitoring\/assets\/[^/]+\/snmp\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/monitoring\/assets\/[^/]+\/snmp\/?$/ },
  // #6008 W01 — the three backup-provider routes that make a REAL Cove
  // JSON-RPC call inside the handler (Login + EnumeratePartners, 30s timeout,
  // against an OPERATOR-SUPPLIED host). Held inside the request transaction
  // that pins a pooled connection idle-in-transaction for the whole round trip
  // (#1105), and `safeFetch`'s own `assertOutsideHeldDbContext` tripwire throws
  // in CI when it happens. Each handler wraps its reads and writes in short
  // `withAuthDbAccessContext` blocks with the network call between them.
  //
  // `/connections/:id/sync` and DELETE `/connections/:id` are deliberately
  // ABSENT: neither makes an outbound call (sync only enqueues), so both keep
  // the ambient transaction — the same call as `push-bulk` above.
  { method: 'POST', pattern: /^\/api\/v1\/backup\/providers\/connections\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/backup\/providers\/connections\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/backup\/providers\/connections\/[^/]+\/test\/?$/ },
  // #8164 W01b — the same three for the EDR provider connections: each makes a
  // REAL vendor `testConnection` call (GravityZone `getApiKeyDetails` against an
  // operator-supplied Access URL) and so must not hold the request transaction
  // across it (#1105). The handlers wrap their DB work in short
  // `withAuthDbAccessContext` blocks. `/connections/:id/sync`, DELETE and
  // `PUT /tenants/:id/mapping` make no outbound call and keep the ambient tx.
  { method: 'POST', pattern: /^\/api\/v1\/edr\/connections\/?$/ },
  { method: 'PATCH', pattern: /^\/api\/v1\/edr\/connections\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/edr\/connections\/[^/]+\/test\/?$/ },
  // #8167 W03 PR-B — vendor push opt-in / opt-out / test event: each makes a
  // vendor push-settings call between short `withAuthDbAccessContext` phases.
  { method: 'POST', pattern: /^\/api\/v1\/edr\/connections\/[^/]+\/push\/?$/ },
  { method: 'DELETE', pattern: /^\/api\/v1\/edr\/connections\/[^/]+\/push\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/edr\/connections\/[^/]+\/push\/test\/?$/ },
  // #8167 W03 — EDR response actions. `dispatchEdrAction` must COMMIT its
  // `edr_actions` row (and audit) before the one vendor call, and must not hold
  // a pooled connection across vendor HTTP (#1105): impossible inside the
  // ambient request transaction. It asserts no context is held and opens its
  // own short caller-scoped / system contexts. `GET /edr/actions` keeps the tx.
  { method: 'POST', pattern: /^\/api\/v1\/edr\/actions\/?$/ },
  // Caller verification (#6354 W01): the three Graph-backed operations
  // (directory picker search, authoritative sync, manual binding) each open
  // short `withAuthDbAccessContext` phases around a Microsoft Graph read, so
  // no request transaction is held across the outbound call. Ordinary
  // verification reads/writes keep the ambient transaction.
  { method: 'GET', pattern: /^\/api\/v1\/orgs\/[^/]+\/caller-verification-directory-users\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/orgs\/[^/]+\/caller-verification-directory-sync\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/orgs\/[^/]+\/contacts\/[^/]+\/caller-verification-bindings\/?$/ },
  // #6849 — configuration-policy "run now" patch-job creation calls
  // enqueuePatchJob (BullMQ `Queue.add`, a Redis round-trip) inside the
  // handler. Under the ambient request transaction that enqueue could START
  // before the new patch_jobs row committed: the execute-patch-job worker
  // reads its own transaction, still sees no row, logs "not found", and
  // finishes. The row is stranded `scheduled` until the #1733 reconcile sweep
  // re-enqueues it ~2 minutes later (a same-shape, lower-impact race than
  // #6632/#6848, filed separately rather than widen that PR). The handler
  // writes the job row(s) in a short withAuthDbAccessContext block and
  // enqueues each one strictly after that block commits.
  { method: 'POST', pattern: /^\/api\/v1\/configuration-policies\/[^/]+\/patch-job\/?$/ },
  // Bulk patch install (#13852 W6a2): the same shape for the patch jobs it
  // writes, one per organization, each enqueued strictly after the block that
  // wrote it commits.
  { method: 'POST', pattern: /^\/api\/v1\/patches\/install\/?$/ },
  // #6593 — Gmail inbound connect. createGmailConnection reads the org + Google
  // Workspace credential in short withSystemDbAccessContext blocks, then makes a
  // domain-wide-delegation probe to Google (Gmail history + OpenID identity, a
  // multi-hundred-ms round trip) BETWEEN those blocks, then writes the connected
  // row in a final short block. Under the auth middleware's ambient request
  // transaction that Google probe runs inside a held pooled connection — the #1105
  // pool-poison class (a hang at concurrency >= pool size). runOutsideDbContext in
  // the service only swaps the ALS proxy; it cannot close the outer transaction, so
  // the route must own its context. The Microsoft /connect only builds a consent URL.
  { method: 'POST', pattern: /^\/api\/v1\/tickets\/mailbox\/connect\/gmail\/?$/ },
  // IMAP likewise authenticates and opens the folder between short DB scopes.
  { method: 'POST', pattern: /^\/api\/v1\/tickets\/mailbox\/connect\/imap\/?$/ },
  // #3127 — the four chat message-send routes. When a session's turn is
  // blocked only on approval waits, the handler settles those waits and then
  // waits (bounded, TURN_SETTLE_WAIT_MS) for the turn to conclude — no DB work,
  // but under the ambient request transaction it pinned one pooled connection
  // idle-in-transaction per resent message for the whole wait. Each handler now
  // runs its read phase and its dispatch phase in two short contexts and does
  // the settle wait — and the AI budget reservation, which opens its own system
  // transaction — between them, with no context held. clientAiAuth and
  // helperAuth consult this registry too; of the sibling routes only the attach
  // stream and the add-in's Stop (both below) opt out as well.
  { method: 'POST', pattern: /^\/api\/v1\/ai\/sessions\/[^/]+\/messages\/?$/ },
  // #9427 — the AI chat attach stream stays open for a whole turn. It reads the
  // owner-bound session in one short withAuthDbAccessContext before streaming
  // and does no DB work inside the stream; under the ambient request
  // transaction it would pin a pooled connection for the turn's length (#1105).
  { method: 'GET', pattern: /^\/api\/v1\/ai\/sessions\/[^/]+\/stream\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/ai\/script-builder\/sessions\/[^/]+\/messages\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/client-ai\/sessions\/[^/]+\/messages\/?$/ },
  { method: 'POST', pattern: /^\/api\/v1\/helper\/chat\/sessions\/[^/]+\/messages\/?$/ },
  // AI for Office: Stop waits (bounded, INTERRUPT_WAIT_MS) for the assistant to
  // confirm. It reads the session in one short context and does everything after
  // that, the wait included, with no context held.
  { method: 'POST', pattern: /^\/api\/v1\/client-ai\/sessions\/[^/]+\/stop\/?$/ },
  // Assist thread and console presence release their scoped connection before contacting Redis.
  { method: 'GET', pattern: /^\/api\/v1\/helper\/requests\/[0-9a-f-]{36}\/?$/i },
  { method: 'HEAD', pattern: /^\/api\/v1\/helper\/requests\/[0-9a-f-]{36}\/?$/i },
  { method: 'PUT', pattern: /^\/api\/v1\/tickets\/[0-9a-f-]{36}\/assist-presence\/?$/i },
  { method: 'DELETE', pattern: /^\/api\/v1\/tickets\/[0-9a-f-]{36}\/assist-presence\/?$/i },
  // Assist mutations finish their credential-scoped read before opening the writing transaction.
  { method: 'POST', pattern: /^\/api\/v1\/helper\/requests(?:\/[^/]+\/(?:read|replies|attachments))?\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/helper\/requests\/[^/]+\/attachments\/[^/]+\/?$/ },
  // #10190 W04: the helper config names the caller-verify logo by the sha the
  // heartbeat's promptIdentity block carries, through the heartbeat's own
  // resolver. On a device-cache miss that resolver opens a short system read
  // of its own (and may start a background logo load); under the ambient
  // request transaction that read would hold a second pooled connection
  // (#1105 / #2417). The handler reads permissions and branding in one short
  // helper context (helperDbAccessContext) and resolves the logo after it.
  { method: 'GET', pattern: /^\/api\/v1\/helper\/config\/?$/ },
  // AI model registry W05 (#7603, D12): the continuation route makes a
  // provider call (the summary) and takes/settles a budget reservation in
  // their own system transactions; it must not hold the request's connection
  // across any of them (#1105). It reads the owner-bound source session and
  // writes the new session in two short withAuthDbAccessContext phases.
  { method: 'POST', pattern: /^\/api\/v1\/ai\/sessions\/[^/]+\/continue\/?$/ },
  // AI model registry W05 (#7603): the chat / agent model pickers judge every
  // permitted offering through the candidate loader, which opens its own short
  // system transactions (up to the 200-candidate cap). Under the ambient
  // request transaction each would hold a second pooled connection (#1105 /
  // #2417). The handler reads the owner-bound session in one short
  // withAuthDbAccessContext and runs the loader reads with no context held.
  { method: 'GET', pattern: /^\/api\/v1\/ai\/models\/choices\/(chat|ai-agents)\/?$/ },
  // #8333: the recovery-media catalog looks up the signed release manifest
  // (safeFetch, 1-2 s) once per arch. Its only DB work is the permission gate,
  // which opens its own short context; the handler itself is read-only and
  // touches no table, so it needs no ambient request transaction.
  { method: 'GET', pattern: /^\/api\/v1\/backup\/bmr\/boot-media\/?$/ },
  // Wisp autonomy ladder W03b (#12956): the trust report and the canary report
  // each read in ONE repeatable-read, READ ONLY transaction they open
  // themselves in the reader's own access context (the grant check, the
  // counts, the promotion and the graduation from one snapshot; the few reads
  // that need system visibility are raised on that same transaction, see
  // `withSystemReadInReadOnlyTransaction`). Under the ambient request
  // transaction that would hold a second pooled connection (#1105 / #2417).
  // The handlers check org access and the site rule from the auth context
  // before the report opens. HEAD runs the GET handler (Hono), so it opts out
  // too. `/suspensions` and `/acknowledge` keep the ambient tx.
  { method: 'GET', pattern: /^\/api\/v1\/ai\/agents\/wisp-trust\/?$/ },
  { method: 'HEAD', pattern: /^\/api\/v1\/ai\/agents\/wisp-trust\/?$/ },
  { method: 'GET', pattern: /^\/api\/v1\/ai\/agents\/wisp-trust\/canary\/?$/ },
  { method: 'HEAD', pattern: /^\/api\/v1\/ai\/agents\/wisp-trust\/canary\/?$/ },
];

/**
 * True when the given request opts out of the auth middleware's auto
 * request-transaction (it manages its own short DB access contexts so a slow
 * outbound HTTP call isn't made inside a held transaction — #1448). Consulted by
 * every middleware that opens one: auth.ts, portal/auth.ts, clientAiAuth.ts and
 * helperAuth.ts.
 */
export function isSelfManagedDbContextRoute(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return SELF_MANAGED_DB_CONTEXT_ROUTES.some(
    (route) => route.method === upper && route.pattern.test(path) && (route.when?.() ?? true)
  );
}
