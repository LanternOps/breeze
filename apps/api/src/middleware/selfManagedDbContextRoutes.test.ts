import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSelfManagedDbContextRoute } from './selfManagedDbContextRoutes';

// #1448 — these two routes opt OUT of the auth middleware's auto
// request-transaction so the Stripe Checkout HTTP call isn't made inside a held
// DB transaction. The predicate is a security-relevant contract: a route that
// wrongly matches loses its ambient RLS transaction; a pay route that wrongly
// fails to match re-pins a pooled connection across the network call.
describe('isSelfManagedDbContextRoute', () => {
  const MATCH: ReadonlyArray<[string, string]> = [
    ['GET', '/api/v1/sso/step-up/device-move/options'],
    ['POST', '/api/v1/sso/step-up/device-move/start'],
    ['GET', `/api/v1/sso/step-up/device-move/result/${'a'.repeat(64)}`],
    // Asset "Check now" (#14322): the pending stamp commits before the wait.
    ['POST', '/api/v1/discovery/assets/3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f/probe'],
    ['POST', '/api/v1/discovery/assets/3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f/probe/'],
    ['POST', '/api/v1/devices/bulk/commands'],
    ['POST', '/api/v1/devices/bulk/commands/'],
    ['POST', '/api/v1/devices/abc-123/commands'],
    ['POST', '/api/v1/devices/abc-123/commands/'],
    ['POST', '/api/v1/devices/abc-123/auto-update'],
    ['POST', '/api/v1/devices/abc-123/auto-update/'],
    ['post', '/api/v1/devices/abc-123/auto-update'],
    ['POST', '/api/v1/devices/abc-123/filesystem/cleanup-execute'],
    // Ticket import sources and runs (#8313 W4): outbound connect / commit-then-enqueue.
    ['POST', '/api/v1/ticket-imports/sources'],
    ['PATCH', '/api/v1/ticket-imports/sources/abc-123'],
    ['POST', '/api/v1/ticket-imports/sources/abc-123/preflight'],
    ['POST', '/api/v1/ticket-imports/sources/abc-123/runs'],
    ['POST', '/api/v1/ticket-imports/sources/abc-123/created-contacts/remove'],
    ['POST', '/api/v1/ticket-imports/sources/abc-123/source-users/resolve'],
    ['POST', '/api/v1/devices/abc-123/filesystem/cleanup-execute/'],
    ['post', '/api/v1/devices/abc-123/filesystem/cleanup-execute'],
    ['POST', '/api/v1/contracts/abc-123/generate'],
    ['POST', '/api/v1/invoices/abc-123/pay-link'],
    ['POST', '/api/v1/invoices/abc-123/pay-link/'], // optional trailing slash
    ['post', '/api/v1/invoices/abc-123/pay-link'], // method is case-insensitive
    ['POST', '/api/v1/portal/invoices/def-456/pay'],
    ['POST', '/api/v1/portal/invoices/def-456/pay/'],
    // Customer-portal "Pay quote" (#3777 review F2) — createQuotePayLink →
    // createInvoicePayLink → checkout.sessions.create, same shape as the
    // invoice pay route above. Until registered, the portal auth middleware
    // pinned the request tx AND a system tx across the Stripe round-trip.
    ['POST', '/api/v1/portal/quotes/def-456/pay'],
    // Customer-portal verify-on-return (#7065): the Stripe retrieve must not run
    // under the portal request transaction.
    ['POST', '/api/v1/portal/invoices/def-456/settle'],
    ['POST', '/api/v1/portal/invoices/def-456/settle/'],
    // Invoice-page exit from an off-session 3DS payment cancels the PaymentIntent in Stripe.
    ['POST', '/api/v1/portal/invoices/def-456/autopay-confirmation'],
    ['POST', '/api/v1/invoices/public/tok-789/autopay-confirmation'],
    // #9585: the portal invoice detail and PDF read partner-axis rows in system
    // contexts of their own, outside the org transaction they open themselves.
    // HEAD runs the GET handler (Hono), so it must opt out with it.
    ['GET', '/api/v1/portal/invoices/def-456'],
    ['GET', '/api/v1/portal/invoices/def-456/'],
    ['HEAD', '/api/v1/portal/invoices/def-456'],
    ['GET', '/api/v1/portal/invoices/def-456/pdf'],
    ['GET', '/api/v1/portal/invoices/def-456/pdf/'],
    ['HEAD', '/api/v1/portal/invoices/def-456/pdf'],
    ['POST', '/api/v1/portal/quotes/def-456/pay/'],
    ['post', '/api/v1/portal/quotes/def-456/pay'], // method is case-insensitive
    ['GET', '/api/v1/portal/network/overview'],
    ['GET', '/api/v1/portal/network/overview/'],
    ['get', '/api/v1/portal/network/overview'], // method is case-insensitive
    ['GET', '/api/v1/portal/network/assets'],
    ['GET', '/api/v1/portal/network/assets/'],
    ['GET', '/api/v1/portal/network/sites'],
    ['GET', '/api/v1/portal/network/sites/'],
    ['GET', '/api/v1/portal/network/sites/health'],
    ['GET', '/api/v1/portal/network/sites/health/'],
    ['get', '/api/v1/portal/network/sites/health'], // method is case-insensitive
    // Portal logout commits its durable signed-out record in its own system
    // transaction; no portal request transaction may be held around it.
    ['POST', '/api/v1/portal/auth/logout'],
    ['POST', '/api/v1/portal/auth/logout/'],
    ['POST', '/api/v1/partner/stripe-connect/key'],
    ['POST', '/api/v1/partner/stripe-connect/key/'],
    ['GET', '/api/v1/partner/stripe-connect'],
    ['GET', '/api/v1/partner/stripe-connect/'],
    ['POST', '/api/v1/partner/stripe-connect/refresh'],
    ['POST', '/api/v1/partner/stripe-connect/refresh/'],
    // QuickBooks customer import — both page the QBO API inside the handler.
    ['GET', '/api/v1/accounting/quickbooks/customers'],
    ['GET', '/api/v1/accounting/quickbooks/customers/'],
    ['POST', '/api/v1/accounting/quickbooks/customers/import'],
    ['POST', '/api/v1/accounting/quickbooks/customers/import/'],
    // Task 5 entity-mapping routes — all four call QuickBooks HTTP inside the
    // handler (list proposals, list income accounts, verify-on-confirm, sync).
    ['GET', '/api/v1/accounting/quickbooks/mappings'],
    ['GET', '/api/v1/accounting/quickbooks/mappings/'],
    ['GET', '/api/v1/accounting/quickbooks/income-accounts'],
    ['GET', '/api/v1/accounting/quickbooks/income-accounts/'],
    ['PUT', '/api/v1/accounting/quickbooks/mappings'],
    ['PUT', '/api/v1/accounting/quickbooks/mappings/'],
    ['POST', '/api/v1/accounting/quickbooks/mappings/sync'],
    ['POST', '/api/v1/accounting/quickbooks/mappings/sync/'],
    ['put', '/api/v1/accounting/quickbooks/mappings'], // method is case-insensitive
    // Phase C Task 2 — settings refresh calls provider.fetchRealmSettings
    // (real QuickBooks HTTP) inside the handler.
    ['POST', '/api/v1/accounting/quickbooks/settings/refresh'],
    ['POST', '/api/v1/accounting/quickbooks/settings/refresh/'],
    ['post', '/api/v1/accounting/quickbooks/settings/refresh'], // method is case-insensitive
    // Phase C Task 5 — manual invoice push and remote-candidate search both
    // call QuickBooks HTTP inside the handler. push-bulk is deliberately
    // ABSENT from this list (see the NO_MATCH block below) — it only enqueues
    // to Redis and never calls QuickBooks itself.
    ['POST', '/api/v1/accounting/quickbooks/invoices/abc-123/push'],
    ['POST', '/api/v1/accounting/quickbooks/invoices/abc-123/push/'],
    ['post', '/api/v1/accounting/quickbooks/invoices/abc-123/push'], // method is case-insensitive
    ['GET', '/api/v1/accounting/quickbooks/remote-candidates'],
    ['GET', '/api/v1/accounting/quickbooks/remote-candidates/'],
    ['get', '/api/v1/accounting/quickbooks/remote-candidates'], // method is case-insensitive
    // Xero W02 — the organisation picker, cancel and settings pickers call the
    // provider live, and disconnect makes a best-effort provider-side release
    // before deleting the row; each takes a runInDbContext runner.
    ['GET', '/api/v1/accounting/xero/tenants'],
    ['GET', '/api/v1/accounting/xero/tenants/'],
    ['POST', '/api/v1/accounting/xero/tenants/select'],
    ['POST', '/api/v1/accounting/xero/tenants/cancel'],
    ['post', '/api/v1/accounting/xero/tenants/cancel/'], // method is case-insensitive
    ['GET', '/api/v1/accounting/xero/settings/options'],
    ['POST', '/api/v1/accounting/xero/disconnect'],
    ['POST', '/api/v1/accounting/quickbooks/disconnect'],
    ['POST', '/api/v1/accounting/quickbooks/disconnect/'],
    // #2190 — distributor catalog imports run a best-effort AI enrichment call
    // inside the handler.
    ['POST', '/api/v1/catalog/distributors/td-synnex/import'],
    ['POST', '/api/v1/catalog/distributors/td-synnex/import/'],
    ['POST', '/api/v1/catalog/distributors/td-synnex-ec/import'],
    ['POST', '/api/v1/catalog/distributors/td-synnex-ec/import/'],
    ['POST', '/api/v1/catalog/distributors/pax8/import'],
    ['POST', '/api/v1/catalog/distributors/pax8/import/'],
    ['post', '/api/v1/catalog/distributors/pax8/import'], // method is case-insensitive
    // PR3 — the three SSO provider routes that run OIDC discovery against a
    // tenant-controlled issuer (10s timeout) inside the handler.
    // #2787 bulk restore — runBulkIsolated opens one short transaction per
    // device; the ambient request tx would otherwise pin one pooled connection
    // (and every devices/device_commands lock it takes) across up to 500 items.
    ['POST', '/api/v1/devices/bulk/restore'],
    ['POST', '/api/v1/devices/bulk/restore/'],
    ['post', '/api/v1/devices/bulk/restore'], // method is case-insensitive
    // #9796 bulk site move — one short transaction per device via runBulkIsolated.
    ['POST', '/api/v1/devices/bulk/site'],
    ['POST', '/api/v1/devices/bulk/site/'],
    // #12444 bulk flow conversion — one short transaction per Job.
    ['POST', '/api/v1/flows/conversions/bulk'],
    ['POST', '/api/v1/flows/conversions/bulk/'],
    ['POST', '/api/v1/sso/providers'],
    ['POST', '/api/v1/sso/providers/'],
    ['PATCH', '/api/v1/sso/providers/abc-123'],
    ['PATCH', '/api/v1/sso/providers/abc-123/'],
    ['patch', '/api/v1/sso/providers/abc-123'], // method is case-insensitive
    ['POST', '/api/v1/sso/providers/abc-123/test'],
    ['POST', '/api/v1/sso/providers/abc-123/test/'],
    // Pax8 line authoring may fetch commitment dependencies from Pax8.
    ['POST', '/api/v1/pax8/integration'],
    ['POST', '/api/v1/pax8/integration/'],
    ['POST', '/api/v1/pax8/orders/ord-1/lines'],
    ['POST', '/api/v1/pax8/orders/ord-1/lines/'],
    ['post', '/api/v1/pax8/orders/ord-1/lines'], // method is case-insensitive
    // Pax8 submit/reconcile phases make outbound calls between short DB txns.
    ['POST', '/api/v1/pax8/orders/ord-1/preflight'],
    ['POST', '/api/v1/pax8/orders/ord-1/preflight/'],
    ['POST', '/api/v1/pax8/orders/ord-1/submit'],
    ['POST', '/api/v1/pax8/orders/ord-1/submit/'],
    ['POST', '/api/v1/pax8/orders/ord-1/reconcile'],
    ['POST', '/api/v1/pax8/orders/ord-1/reconcile/'],
    // Product form metadata proxies Pax8 HTTP after a short credential read.
    ['GET', '/api/v1/pax8/products/prod-1/provision-details'],
    ['GET', '/api/v1/pax8/products/prod-1/provision-details/'],
    ['GET', '/api/v1/pax8/products/prod-1/dependencies'],
    ['GET', '/api/v1/pax8/products/prod-1/dependencies/'],
    ['GET', '/api/v1/m365/consent/callback'],
    ['GET', '/api/v1/m365/consent/callback/'],
    ['POST', '/api/v1/m365/connections/44444444-4444-4444-8444-444444444444/retest'],
    ['POST', '/api/v1/m365/connections/44444444-4444-4444-8444-444444444444/retest/'],
    // PSA connection test — real outbound PSA API call between short contexts.
    ['POST', '/api/v1/psa/connections/conn-1/test'],
    ['POST', '/api/v1/psa/connections/conn-1/test/'],
    ['post', '/api/v1/psa/connections/conn-1/test'], // method is case-insensitive
    // PSA company import (#3246) — preview walks the PSA's pagination (many
    // 20s outbound calls); commit runs the org-import seam's own per-group
    // transactions. Neither may inherit the ambient request transaction.
    ['POST', '/api/v1/psa/connections/conn-1/import/preview'],
    ['POST', '/api/v1/psa/connections/conn-1/import/preview/'],
    ['post', '/api/v1/psa/connections/conn-1/import/preview'],
    ['POST', '/api/v1/psa/connections/conn-1/import'],
    ['POST', '/api/v1/psa/connections/conn-1/import/'],
    ['post', '/api/v1/psa/connections/conn-1/import'],
    // Alert-ticket pickers (#10499 W2-A) list boards/statuses/priorities live.
    ['GET', '/api/v1/psa/connections/conn-1/alert-ticketing/options'],
    ['GET', '/api/v1/psa/connections/conn-1/alert-ticketing/options/'],

    // Live agent session listing — awaits a 10s agent round-trip (#1105), so it
    // must not hold a pooled connection idle-in-transaction.
    ['GET', '/api/v1/devices/dev-1/sessions/live'],
    ['GET', '/api/v1/devices/dev-1/sessions/live/'],
    ['get', '/api/v1/devices/dev-1/sessions/live'],

    // LLM provider catalog fidelity verification — runs a full tool-use
    // round-trip against the provider AND spawns an Agent SDK subprocess.
    ['GET', '/api/v1/admin/tenant-export/11111111-1111-4111-8111-111111111111'],
    ['POST', '/api/v1/admin/llm-provider-catalog/revisions/rev-1/verify'],
    ['POST', '/api/v1/admin/llm-provider-catalog/revisions/rev-1/verify/'],
    ['post', '/api/v1/admin/llm-provider-catalog/revisions/rev-1/verify'],
    // Revision authoring resolves the operator-supplied base URL through
    // assertSafeUrl (a real DNS lookup) BEFORE any DB work — holding the
    // request transaction across it pins a pooled connection on a resolver
    // the operator chose the timeout of.
    ['POST', '/api/v1/admin/llm-provider-catalog/entry-1/revisions'],
    ['POST', '/api/v1/admin/llm-provider-catalog/entry-1/revisions/'],
    ['post', '/api/v1/admin/llm-provider-catalog/entry-1/revisions'],
    // #3905 — quote send/re-send render the proposal PDF and run the outbound
    // mail round-trip in the handler, and sendQuote holds a FOR UPDATE lock on
    // the quote (and a revision's PARENT) that only the commit releases.
    ['POST', '/api/v1/quotes/abc-123/send'],
    ['POST', '/api/v1/quotes/abc-123/send/'],
    ['post', '/api/v1/quotes/abc-123/send'], // method is case-insensitive
    ['POST', '/api/v1/quotes/abc-123/resend'],
    ['POST', '/api/v1/quotes/abc-123/resend/'],
    ['post', '/api/v1/quotes/abc-123/resend'], // method is case-insensitive
    // Accept on behalf (spec 2026-09-21) — the accept runs in its own system
    // context; the ambient request tx would pin a second pooled connection.
    ['POST', '/api/v1/quotes/abc-123/accept-on-behalf'],
    ['POST', '/api/v1/quotes/abc-123/accept-on-behalf/'],
    ['post', '/api/v1/quotes/abc-123/accept-on-behalf'], // method is case-insensitive
    // Record signed agreement (#8865 W1c) — same shape as accept-on-behalf:
    // short auth-context reads, then the insert + freeze in a system context.
    ['POST', '/api/v1/contracts/agreement-requests/record-signed'],
    ['POST', '/api/v1/contracts/agreement-requests/record-signed/'],
    // Agreement request send (#9075 W2b) — same shape as quotes/:id/send:
    // a short auth transaction for the transition, the email after it commits.
    ['POST', '/api/v1/contracts/agreement-requests/abc-123/send'],
    ['POST', '/api/v1/contracts/agreement-requests/abc-123/send/'],
    ['post', '/api/v1/contracts/agreement-requests/abc-123/send'], // method is case-insensitive
    // Agreement request remind (#9075 W3b) — re-mails the same link, so the
    // email must also run after the short auth transaction commits.
    ['POST', '/api/v1/contracts/agreement-requests/abc-123/remind'],
    ['POST', '/api/v1/contracts/agreement-requests/abc-123/remind/'],
    ['post', '/api/v1/contracts/agreement-requests/abc-123/remind'], // method is case-insensitive
    // Task A9 — the tool test-call route dispatches a real outbound MCP call.
    ['POST', '/api/v1/tool-sources'],
    ['PATCH', '/api/v1/tool-sources/src-1'],
    ['POST', '/api/v1/tool-sources/src-1/discover'],
    ['POST', '/api/v1/tool-sources/src-1/tools/tool-1/test'],
    ['POST', '/api/v1/tool-sources/src-1/tools/tool-1/test/'],
    ['post', '/api/v1/tool-sources/src-1/tools/tool-1/test'], // method is case-insensitive
    // #6098 — POST /agent-versions/sync-github fetches the GitHub release +
    // manifest (RELEASE_FETCH_TIMEOUT_MS=30s) inside the handler; binarySync's
    // writes now manage their own short withSystemDbAccessContext blocks, so
    // the ambient request transaction must not be held across the fetch.
    ['POST', '/api/v1/agent-versions/sync-github'],
    ['POST', '/api/v1/agent-versions/sync-github/'],
    ['post', '/api/v1/agent-versions/sync-github'], // method is case-insensitive
    // #6008 W01 — the three backup-provider routes that call Cove inside the handler.
    ['POST', '/api/v1/backup/providers/connections'],
    ['POST', '/api/v1/backup/providers/connections/'],
    ['PATCH', '/api/v1/backup/providers/connections/conn-1'],
    ['PATCH', '/api/v1/backup/providers/connections/conn-1/'],
    ['POST', '/api/v1/backup/providers/connections/conn-1/test'],
    ['POST', '/api/v1/backup/providers/connections/conn-1/test/'],
    ['post', '/api/v1/backup/providers/connections/conn-1/test'], // method is case-insensitive
    // #6849 — policy "run now" patch-job creation calls enqueuePatchJob
    // (BullMQ) inside the handler. Under the ambient request transaction the
    // execute-patch-job worker can read the new patch_jobs row before this
    // request commits, log "not found", and leave it stranded until the
    // #1733 reconcile sweep re-enqueues it ~2 minutes later. The handler now
    // writes the row(s) in a short withAuthDbAccessContext block and enqueues
    // strictly after it commits.
    ['POST', '/api/v1/configuration-policies/policy-1/patch-job'],
    ['POST', '/api/v1/configuration-policies/policy-1/patch-job/'],
    ['post', '/api/v1/configuration-policies/policy-1/patch-job'], // method is case-insensitive
    // #13852 W6a2 — bulk patch install writes one patch job per organization
    // and enqueues each strictly after the block that wrote it commits.
    ['POST', '/api/v1/patches/install'],
    ['POST', '/api/v1/patches/install/'],
    // #6593 — Gmail inbound connect makes a DWD Google probe between short DB
    // contexts; it must own its context so that probe isn't inside a held tx.
    ['POST', '/api/v1/tickets/mailbox/connect/gmail'],
    ['POST', '/api/v1/tickets/mailbox/connect/gmail/'],
    // #6597 — manual backup runs create backup_jobs rows and enqueue their
    // dispatch. Under the ambient request transaction the backup worker read
    // the row before this request committed, could not see it, and the row
    // was stranded `pending` until the stale reaper failed it.
    ['POST', '/api/v1/backup/jobs/run/device-1'],
    ['POST', '/api/v1/backup/jobs/run/device-1/'],
    ['POST', '/api/v1/backup/jobs/run-all'],
    ['POST', '/api/v1/backup/jobs/run-all/'],
    ['post', '/api/v1/backup/jobs/run-all'], // method is case-insensitive
    // #7947 W8a — bulk cancel: one short transaction per job (runBulkItems),
    // each of which may send a stop command; the batch must not pin a pooled
    // connection idle-in-transaction for up to 200 jobs.
    ['POST', '/api/v1/backup/jobs/bulk'],
    ['POST', '/api/v1/backup/jobs/bulk/'],
    // #14784 — the stop leaves for the device after the cancel has committed.
    ['POST', '/api/v1/backup/jobs/job-1/cancel'],
    ['POST', '/api/v1/backup/jobs/job-1/cancel/'],
    // On-demand MSSQL / Hyper-V backups create a backup_jobs row and dispatch
    // a backup write whose write session is minted at delivery, on another
    // connection, only for a job that connection can see — so the row must
    // commit before the dispatch.
    ['POST', '/api/v1/backup/mssql/backup'],
    ['POST', '/api/v1/backup/mssql/backup/'],
    ['POST', '/api/v1/backup/hyperv/backup'],
    ['POST', '/api/v1/backup/hyperv/backup/'],
    // #8333 — the recovery-media catalog fetches the signed release manifest
    // (safeFetch, 1-2 s) per arch; read-only, so it must not pin a connection.
    ['GET', '/api/v1/backup/bmr/boot-media'],
    ['GET', '/api/v1/backup/bmr/boot-media/'],
  ];

  const NO_MATCH: ReadonlyArray<[string, string, string]> = [
    ['GET', '/api/v1/devices/abc-123/auto-update', 'only the write route owns its context'],
    ['PATCH', '/api/v1/devices/abc-123/auto-update', 'only POST dispatches this command'],
    ['POST', '/api/v1/devices/abc-123/auto-update/extra', 'a deeper path is not the self-managed route'],
    ['GET', '/api/v1/ticket-imports/sources', 'the list keeps the ambient tx'],
    ['GET', '/api/v1/ticket-imports/sources/abc-123/created-contacts', 'the created-contacts listing keeps the ambient tx'],
    ['PUT', '/api/v1/ticket-imports/sources/abc-123/mappings', 'mappings call no source and keep the ambient tx'],
    ['POST', '/api/v1/ticket-imports/sources/abc-123/revoke', 'revoke calls no source'],
    ['DELETE', '/api/v1/ticket-imports/sources/abc-123', 'delete calls no source'],
    ['POST', '/api/v1/ticket-imports/runs/abc-123/cancel', 'cancel enqueues nothing'],
    ['GET', '/api/v1/configuration-policies/policy-1/patch-job', 'wrong method (only POST opts out)'],
    ['POST', '/api/v1/configuration-policies/policy-1/patch-settings', 'sibling route keeps the ambient tx'],
    ['GET', '/api/v1/patches/install', 'only the POST writes patch jobs'],
    ['POST', '/api/v1/patches/scan', 'scan keeps the ambient tx'],
    ['POST', '/api/v1/devices/device-1/patches/install', 'the device install keeps the ambient tx'],
    ['GET', '/api/v1/backup/jobs/run-all/preview', 'read-only preview keeps the ambient tx'],
    ['GET', '/api/v1/backup/jobs/bulk', 'only the POST is the bulk cancel'],
    ['POST', '/api/v1/backup/jobs/bulk/extra', 'deeper path is not the bulk route'],
    ['POST', '/api/v1/backup/jobs/run/device-1/extra', 'deeper path is not the run route'],
    ['POST', '/api/v1/backup/mssql/restore', 'restore sibling keeps the ambient tx'],
    ['POST', '/api/v1/backup/hyperv/restore', 'restore sibling keeps the ambient tx'],
    ['GET', '/api/v1/backup/mssql/backup', 'only the POST dispatches a backup'],
    // #6593 — the Microsoft mailbox /connect builds a consent URL with no
    // server-side Graph call, so it keeps the ambient tx; only the Gmail sibling
    // (which probes Google at connect time) opts out.
    ['POST', '/api/v1/tickets/mailbox/connect', 'M365 connect makes no outbound call at connect time'],
    ['POST', '/api/v1/devices/abc-123/filesystem/cleanup-preview', 'preview keeps ambient tx'],
    ['GET', '/api/v1/devices/abc-123/filesystem/cleanup-runs', 'history keeps ambient tx'],
    // #3905 — the /send pattern must not swallow its siblings. Losing the
    // ambient transaction on a route whose handler does NOT manage its own
    // contexts means every db call there lands on the bare pool with no RLS
    // GUC and silently affects 0 rows (#1375).
    ['POST', '/api/v1/quotes/bulk-send', 'bulk-send is one path segment, and runBulkIsolated already opens a tx per item'],
    ['POST', '/api/v1/quotes/abc-123/schedule-send', 'schedule-send only enqueues; it keeps the ambient tx'],
    ['DELETE', '/api/v1/quotes/abc-123/schedule-send', 'undo-send is DB-only'],
    ['GET', '/api/v1/quotes/abc-123/send', 'send is POST-only'],
    ['POST', '/api/v1/quotes//send', 'empty id segment must not match'],
    ['POST', '/api/v1/quotes/abc-123/send/extra', 'extra path segment must not match'],
    ['GET', '/api/v1/quotes/abc-123/share-link', 'share-link mails nothing and keeps the ambient tx'],
    ['GET', '/api/v1/quotes/abc-123/accept-on-behalf', 'accept-on-behalf is POST-only'],
    ['GET', '/api/v1/contracts/agreement-requests/record-signed', 'record-signed is POST-only'],
    ['POST', '/api/v1/contracts/agreement-requests/record-signed/extra', 'extra path segment must not match'],
    ['GET', '/api/v1/contracts/agreement-requests/abc-123/link', 'copy link mails nothing and keeps the ambient tx'],
    ['POST', '/api/v1/contracts/agreement-requests/abc-123/void', 'void is DB-only (its Redis revoke is runAfterDbContextCommit)'],
    ['GET', '/api/v1/contracts/agreement-requests/abc-123/send', 'send is POST-only'],
    ['POST', '/api/v1/contracts/agreement-requests//send', 'empty id segment must not match'],
    ['POST', '/api/v1/contracts/agreement-requests/abc-123/send/extra', 'extra path segment must not match'],
    ['GET', '/api/v1/contracts/agreement-requests/abc-123/remind', 'remind is POST-only'],
    ['POST', '/api/v1/contracts/agreement-requests//remind', 'empty id segment must not match'],
    ['POST', '/api/v1/contracts/agreement-requests/abc-123/remind/extra', 'extra path segment must not match'],
    ['POST', '/api/v1/agreements/public/tok/accept', 'public routes carry no auth middleware, so no ambient tx exists to release'],
    ['GET', '/api/v1/invoices/abc-123/pay-link', 'wrong method (only POST opts out)'],
    ['GET', '/api/v1/portal/invoices/def-456/pay', 'wrong method'],
    ['POST', '/api/v1/invoices/abc-123', 'invoice route without /pay-link'],
    ['POST', '/api/v1/invoices/abc-123/pay', 'partner route has no plain /pay'],
    ['POST', '/api/v1/portal/invoices/def-456/pay-link', 'portal route has no /pay-link'],
    ['POST', '/api/v1/invoices/abc-123/pay-link/extra', 'extra path segment must not match'],
    ['POST', '/api/v1/invoices//pay-link', 'empty id segment must not match'],
    ['POST', '/api/v1/portal/invoices/def-456/pay/confirm', 'deeper portal path must not match'],
    ['GET', '/api/v1/portal/invoices/def-456/settle', 'portal settle is POST-only'],
    ['GET', '/api/v1/portal/invoices', 'the portal invoice list keeps the ambient org tx'],
    ['GET', '/api/v1/portal/invoices/', 'the portal invoice list keeps the ambient org tx'],
    ['GET', '/api/v1/portal/invoices//pdf', 'empty id segment must not match'],
    ['GET', '/api/v1/portal/invoices/def-456/pdf/extra', 'deeper portal PDF path must not match'],
    ['POST', '/api/v1/portal/invoices/def-456', 'only the GET (and HEAD) detail read opts out'],
    ['GET', '/api/v1/portal/quotes/def-456', 'the portal quote detail keeps the ambient org tx'],
    ['GET', '/api/v1/portal/auth/logout', 'portal logout is POST-only'],
    ['POST', '/api/v1/portal/auth/login', 'portal login keeps its own handling'],
    ['POST', '/api/v1/portal/invoices//settle', 'empty id segment must not match'],
    ['GET', '/api/v1/portal/quotes/def-456/pay', 'portal quote pay is POST-only'],
    ['POST', '/api/v1/portal/quotes/def-456/accept', 'accept/decline are DB-only and keep the ambient org tx'],
    ['POST', '/api/v1/portal/quotes/def-456/decline', 'accept/decline are DB-only and keep the ambient org tx'],
    ['POST', '/api/v1/portal/quotes//pay', 'empty id segment must not match'],
    ['POST', '/api/v1/portal/network/overview', 'network overview is GET-only'],
    ['GET', '/api/v1/portal/network', 'only the overview, assets, sites and sites/health endpoints are self-managed'],
    ['GET', '/api/v1/portal/network/overview/extra', 'extra path segment must not match'],
    ['POST', '/api/v1/portal/network/assets', 'network assets is GET-only'],
    ['GET', '/api/v1/portal/network/assets/extra', 'extra path segment must not match'],
    ['POST', '/api/v1/portal/network/sites', 'network sites is GET-only'],
    ['POST', '/api/v1/portal/network/sites/health', 'network site health is GET-only'],
    ['GET', '/api/v1/portal/network/sites/extra', 'extra path segment must not match'],
    ['GET', '/api/v1/portal/network/sites/health/extra', 'extra path segment must not match'],
    ['POST', '/api/v1/portal/quotes/def-456/pay/confirm', 'deeper portal quote path must not match'],
    ['POST', '/api/v1/invoices', 'collection route'],
    ['DELETE', '/api/v1/partner/stripe-connect', 'disconnect is DB-only and keeps the ambient transaction'],
    ['GET', '/api/v1/tool-sources/src-1/tools/tool-1/test', 'test-call is POST-only'],
    ['POST', '/api/v1/tool-sources/src-1/tools/tool-1', 'PATCH tool route has no outbound call and keeps the ambient tx'],
    ['POST', '/api/v1/tool-sources/src-1/tools/tool-1/test/extra', 'extra path segment must not match'],
    ['POST', '/api/v1/tool-sources//tools/tool-1/test', 'empty source id segment must not match'],
    ['POST', '/api/v1/tool-sources/src-1/tools//test', 'empty tool id segment must not match'],
    ['GET', '/api/v1/accounting/quickbooks', 'accounting status route does only DB work — keep ambient tx'],
    ['POST', '/api/v1/accounting/quickbooks/customers', 'POST to the list route (only GET + /customers/import opt out)'],
    ['GET', '/api/v1/accounting/quickbooks/customers/import', 'import is POST-only'],
    ['POST', '/api/v1/accounting/quickbooks/customers/import/extra', 'extra segment must not match'],
    // Task 5 — every OTHER accounting route (connect/callback/status/settings
    // PATCH) does only DB work and MUST keep the ambient RLS transaction.
    // (Disconnect opted out in Xero W02: it now makes a provider-side release.)
    ['POST', '/api/v1/accounting/quickbooks/mappings', 'POST to the mappings route (only GET/PUT opt out)'],
    ['DELETE', '/api/v1/accounting/quickbooks/mappings', 'DELETE to the mappings route is not a route at all'],
    ['GET', '/api/v1/accounting/quickbooks/mappings/extra', 'extra segment must not match'],
    ['GET', '/api/v1/accounting/quickbooks/income-accounts/extra', 'extra segment must not match'],
    ['POST', '/api/v1/accounting/quickbooks/income-accounts', 'income-accounts is GET-only'],
    ['GET', '/api/v1/accounting/quickbooks/mappings/sync', 'sync is POST-only'],
    ['PUT', '/api/v1/accounting/quickbooks/mappings/sync', 'sync is POST-only, not PUT'],
    ['POST', '/api/v1/accounting/quickbooks/mappings/sync/extra', 'extra segment must not match'],
    // Phase C Task 2 — refresh is POST-only, and the sibling PATCH .../settings
    // route (no /refresh) makes no outbound call — keep the ambient tx.
    ['GET', '/api/v1/accounting/quickbooks/settings/refresh', 'refresh is POST-only'],
    ['POST', '/api/v1/accounting/quickbooks/settings/refresh/extra', 'extra segment must not match'],
    ['PATCH', '/api/v1/accounting/quickbooks/settings', 'plain settings PATCH does only DB work'],
    // Phase C Task 5 — push-bulk only enqueues to Redis (never calls
    // QuickBooks), so it must NOT match despite sharing the /invoices/ prefix
    // with the single-invoice push route above.
    ['POST', '/api/v1/accounting/quickbooks/invoices/push-bulk', 'bulk enqueue is DB/Redis-only, no outbound QuickBooks call'],
    ['GET', '/api/v1/accounting/quickbooks/invoices/abc-123/push', 'invoice push is POST-only'],
    ['POST', '/api/v1/accounting/quickbooks/invoices/abc-123/push/extra', 'extra segment must not match'],
    ['POST', '/api/v1/accounting/quickbooks/invoices//push', 'empty invoiceId segment must not match'],
    ['POST', '/api/v1/accounting/quickbooks/remote-candidates', 'remote-candidates is GET-only'],
    ['GET', '/api/v1/accounting/quickbooks/remote-candidates/extra', 'extra segment must not match'],
    // Xero W02 — only the picker/cancel/options/disconnect routes opt out.
    ['GET', '/api/v1/accounting/xero', 'status route stays DB-only (no provider calls) — keep ambient tx'],
    ['PATCH', '/api/v1/accounting/xero/settings', 'plain settings PATCH does only DB work'],
    ['GET', '/api/v1/accounting/xero/connect', 'connect builds a URL with no outbound call'],
    ['POST', '/api/v1/accounting/xero/tenants', 'the tenant list is GET-only'],
    ['GET', '/api/v1/accounting/xero/tenants/select', 'select is POST-only'],
    ['GET', '/api/v1/accounting/xero/tenants/cancel', 'cancel is POST-only'],
    ['POST', '/api/v1/accounting/xero/tenants/select/extra', 'extra segment must not match'],
    ['POST', '/api/v1/accounting/xero/settings/options', 'settings options is GET-only'],
    ['GET', '/api/v1/accounting/xero/settings/options/extra', 'extra segment must not match'],
    ['GET', '/api/v1/accounting/xero/disconnect', 'disconnect is POST-only'],
    ['POST', '/api/v1/accounting/xero/disconnect/extra', 'extra segment must not match'],
    // #2190 — the other distributor routes (status/config/test/search/lookup/pricing)
    // do only DB work — keep the ambient tx.
    ['GET', '/api/v1/catalog/distributors/td-synnex/status', 'status route is DB-only'],
    ['POST', '/api/v1/catalog/distributors/td-synnex/test', 'connection test is DB-only'],
    ['GET', '/api/v1/catalog/distributors/td-synnex/search', 'search is DB-only'],
    ['POST', '/api/v1/catalog/distributors/td-synnex/import/extra', 'extra segment must not match'],
    ['GET', '/api/v1/catalog/distributors/td-synnex/import', 'import is POST-only'],
    ['GET', '/api/v1/catalog/distributors/td-synnex-ec/status', 'status route is DB-only'],
    ['GET', '/api/v1/catalog/distributors/td-synnex-ec/lookup', 'lookup is DB-only'],
    ['POST', '/api/v1/catalog/distributors/td-synnex-ec/import/extra', 'extra segment must not match'],
    ['GET', '/api/v1/catalog/distributors/pax8/status', 'status route is DB-only'],
    ['GET', '/api/v1/catalog/distributors/pax8/search', 'search is DB-only'],
    ['GET', '/api/v1/catalog/distributors/pax8/pricing', 'pricing is DB-only'],
    ['POST', '/api/v1/catalog/distributors/pax8/import/extra', 'extra segment must not match'],
    ['GET', '/api/v1/catalog/distributors/pax8/import', 'import is POST-only'],
    // PR3 — every OTHER sso route does only DB work and MUST keep the ambient
    // RLS transaction. A wrong match here silently drops tenant scoping.
    ['GET', '/api/v1/sso/providers', 'list is DB-only'],
    ['GET', '/api/v1/sso/providers/abc-123', 'detail read is DB-only'],
    ['DELETE', '/api/v1/sso/providers/abc-123', 'delete is DB-only (system-context cascade)'],
    ['POST', '/api/v1/sso/providers/abc-123/status', 'status flip is DB-only'],
    ['PATCH', '/api/v1/sso/providers/abc-123/test', 'no such route; PATCH only opts out on the bare provider path'],
    ['GET', '/api/v1/sso/providers/abc-123/test', 'test is POST-only'],
    ['POST', '/api/v1/sso/providers/abc-123/test/extra', 'extra segment must not match'],
    ['POST', '/api/v1/sso/domains', 'domain routes are DB-only'],
    ['POST', '/api/v1/sso/link/start/abc-123', 'link start is DB-only'],
    ['GET', '/api/v1/pax8/orders/ord-1/lines', 'Pax8 line authoring is POST-only'],
    ['POST', '/api/v1/pax8/orders//lines', 'Pax8 order id must not be empty'],
    ['POST', '/api/v1/pax8/orders/ord-1/lines/extra', 'extra segment must not match'],
    ['GET', '/api/v1/pax8/orders/ord-1/preflight', 'Pax8 preflight is POST-only'],
    ['GET', '/api/v1/pax8/orders/ord-1/submit', 'Pax8 submit is POST-only'],
    ['GET', '/api/v1/pax8/orders/ord-1/reconcile', 'Pax8 reconcile is POST-only'],
    ['POST', '/api/v1/pax8/orders//submit', 'Pax8 order id must not be empty'],
    ['POST', '/api/v1/pax8/orders/ord-1/submit/extra', 'extra segment must not match'],
    ['POST', '/api/v1/pax8/products/prod-1/dependencies', 'Pax8 product metadata routes are GET-only'],
    ['GET', '/api/v1/pax8/products//dependencies', 'Pax8 product id must not be empty'],
    ['GET', '/api/v1/pax8/products/prod-1/dependencies/extra', 'extra segment must not match'],
    ['POST', '/api/v1/m365/consent/callback', 'callback is GET-only'],
    ['GET', '/api/v1/m365/connections/44444444-4444-4444-8444-444444444444/retest', 'retest is POST-only'],
    ['POST', '/api/v1/m365/connections//retest', 'empty connection id must not match'],
    ['POST', '/api/v1/m365/connections/44444444-4444-4444-8444-444444444444/retest/extra', 'extra segment must not match'],
    // PSA — every OTHER psa route does only DB work and MUST keep the ambient
    // RLS transaction (the sync route is a DB-free 501 stub).
    ['GET', '/api/v1/psa/connections', 'list is DB-only'],
    ['POST', '/api/v1/psa/connections', 'create is DB-only'],
    ['GET', '/api/v1/psa/connections/conn-1', 'detail read is DB-only'],
    ['PATCH', '/api/v1/psa/connections/conn-1', 'update is DB-only'],
    ['DELETE', '/api/v1/psa/connections/conn-1', 'delete is DB-only'],
    ['POST', '/api/v1/psa/connections/conn-1/sync', 'sync is a 501 stub — no outbound call'],
    ['POST', '/api/v1/psa/connections/conn-1/status', 'status flip is DB-only'],
    ['GET', '/api/v1/psa/connections/conn-1/test', 'test is POST-only'],
    ['POST', '/api/v1/psa/connections//test', 'empty connection id must not match'],
    ['POST', '/api/v1/psa/connections/conn-1/test/extra', 'extra segment must not match'],
    ['GET', '/api/v1/psa/connections/conn-1/import', 'import is POST-only'],
    ['GET', '/api/v1/psa/connections/conn-1/import/preview', 'preview is POST-only'],
    ['POST', '/api/v1/psa/connections//import', 'empty connection id must not match'],
    ['POST', '/api/v1/psa/connections//import/preview', 'empty connection id must not match'],
    ['POST', '/api/v1/psa/connections/conn-1/import/extra', 'extra segment must not match'],
    ['POST', '/api/v1/psa/connections/conn-1/import/preview/extra', 'extra segment must not match'],
    // Alert ticketing (#10499 W2-A): config GET/PUT are DB-only; only the live
    // picker listing calls the PSA.
    ['GET', '/api/v1/psa/connections/conn-1/alert-ticketing', 'config read is DB-only'],
    ['PUT', '/api/v1/psa/connections/conn-1/alert-ticketing', 'config write is DB-only'],
    ['POST', '/api/v1/psa/connections/conn-1/alert-ticketing/options', 'options is GET-only'],
    ['GET', '/api/v1/psa/connections//alert-ticketing/options', 'empty connection id must not match'],
    ['GET', '/api/v1/psa/connections/conn-1/alert-ticketing/options/extra', 'extra segment must not match'],

    // The sibling session routes do only DB work and MUST keep the ambient tx.
    ['GET', '/api/v1/devices/dev-1/sessions/active', 'active listing is DB-only'],
    ['GET', '/api/v1/devices/dev-1/sessions/history', 'history is DB-only'],
    ['POST', '/api/v1/devices/dev-1/sessions/live', 'live is GET-only'],
    ['GET', '/api/v1/devices//sessions/live', 'empty device id must not match'],
    ['GET', '/api/v1/devices/dev-1/sessions/live/extra', 'extra segment must not match'],

    // #2787 — the SINGLE restore does one device in one transaction and must
    // keep the ambient tx; losing it would put its writes on the bare pool with
    // no RLS GUC, silently affecting 0 rows (#1375).
    ['POST', '/api/v1/devices/11111111-1111-4111-8111-111111111111/restore', 'single restore keeps ambient tx'],
    ['POST', '/api/v1/devices/bulk/restore/extra', 'extra segment must not match'],
    ['GET', '/api/v1/devices/bulk/restore', 'bulk restore is POST-only'],
    ['GET', '/api/v1/devices/bulk/site', 'bulk site move is POST-only'],
    ['POST', '/api/v1/devices/bulk/site/extra', 'extra segment must not match'],
    // The single-device site move (PATCH /devices/:id) runs in one request transaction and keeps it.
    ['PATCH', '/api/v1/devices/11111111-1111-4111-8111-111111111111', 'single site move keeps ambient tx'],
    // Bulk permanent delete only validates and ENQUEUES — no slow work in the
    // handler, so it keeps the ambient transaction (same call as quotes/bulk-send).
    ['POST', '/api/v1/devices/bulk/permanent-delete', 'bulk purge only enqueues; the worker does the work'],

    // The other catalog mutations are DB-only and MUST keep the ambient tx.
    ['POST', '/api/v1/admin/tenant-export/11111111-1111-4111-8111-111111111111', 'the export is GET-only'],
    ['GET', '/api/v1/admin/llm-provider-catalog', 'catalog listing is DB-only'],
    ['POST', '/api/v1/admin/llm-provider-catalog/entry-1/activate', 'activation is DB-only'],
    ['GET', '/api/v1/admin/llm-provider-catalog/entry-1/revisions', 'revision create is POST-only'],
    ['POST', '/api/v1/admin/llm-provider-catalog//revisions', 'empty entry id must not match'],
    ['POST', '/api/v1/admin/llm-provider-catalog/entry-1/revisions/extra', 'extra segment must not match'],
    ['GET', '/api/v1/admin/llm-provider-catalog/revisions/rev-1/verify', 'verify is POST-only'],
    ['POST', '/api/v1/admin/llm-provider-catalog/revisions//verify', 'empty revision id must not match'],
    ['POST', '/api/v1/admin/llm-provider-catalog/revisions/rev-1/verify/extra', 'extra segment must not match'],
    // #6098 — the other agent-versions routes are DB-only (or, for /pinnable,
    // the whole point is a cheap tenant-scoped read) and must keep the
    // ambient RLS transaction.
    ['GET', '/api/v1/agent-versions/sync-github', 'sync-github is POST-only'],
    ['POST', '/api/v1/agent-versions/sync-github/extra', 'extra segment must not match'],
    ['POST', '/api/v1/agent-versions', 'plain upload route is DB-only'],
    ['GET', '/api/v1/agent-versions/pinnable', 'pinnable listing is DB-only'],
    // #6337 — only the SNMP config writes enqueue a poll; the other monitoring
    // asset routes are DB-only and keep the ambient RLS transaction.
    ['GET', '/api/v1/monitoring/assets/11111111-1111-4111-8111-111111111111/snmp', 'snmp read is DB-only'],
    ['DELETE', '/api/v1/monitoring/assets/11111111-1111-4111-8111-111111111111/snmp', 'snmp delete is DB-only'],
    ['PUT', '/api/v1/monitoring/assets/11111111-1111-4111-8111-111111111111', 'asset update is DB-only'],
    ['PUT', '/api/v1/monitoring/assets/11111111-1111-4111-8111-111111111111/snmp/extra', 'extra segment must not match'],
    // The provider routes that do only DB work MUST keep the ambient tx —
    // losing it would put their writes on the bare pool with no RLS GUC, where
    // forced RLS silently affects 0 rows (#1375).
    ['GET', '/api/v1/backup/providers/connections', 'listing is DB-only'],
    ['POST', '/api/v1/backup/providers/connections/conn-1/sync', 'sync only enqueues'],
    ['DELETE', '/api/v1/backup/providers/connections/conn-1', 'delete makes no outbound call'],
    ['PUT', '/api/v1/backup/providers/customers/cust-1/mapping', 'remap is DB-only'],
    ['PUT', '/api/v1/backup/providers/devices/dev-1/link', 'manual link is DB-only'],
    ['POST', '/api/v1/backup/providers/connections//test', 'empty connection id must not match'],
    ['POST', '/api/v1/backup/providers/connections/conn-1/test/extra', 'extra segment must not match'],
    ['GET', '/api/v1/backup/providers/connections/conn-1/test', 'test is POST-only'],
    ['GET', '/api/v1/backup/bmr/media', 'no outbound fetch (#8333 ruled it out)'],
    ['POST', '/api/v1/backup/bmr/boot-media', 'only the GET catalog opts out'],
  ];

  const SNMP_MATCH: ReadonlyArray<[string, string]> = [
    // #6337 — both SNMP config writes enqueue an immediate poll after their
    // own short DB context closes, so they must not inherit an ambient tx.
    ['PUT', '/api/v1/monitoring/assets/11111111-1111-4111-8111-111111111111/snmp'],
    ['PATCH', '/api/v1/monitoring/assets/11111111-1111-4111-8111-111111111111/snmp'],
  ];

  it.each(SNMP_MATCH)('opts out (#6337): %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
  });

  it.each(MATCH)('opts out: %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
  });

  it.each(NO_MATCH)('keeps ambient tx: %s %s (%s)', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(false);
  });
});

  it('opts the two system-cleanup POSTs out of the ambient transaction, and nothing else', () => {
    expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/22222222-2222-4222-8222-222222222222/filesystem/system-cleanup/run')).toBe(true);
    expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/22222222-2222-4222-8222-222222222222/filesystem/system-cleanup/list')).toBe(true);
    // The polls are plain reads — they must keep the request transaction.
    expect(isSelfManagedDbContextRoute('GET', '/api/v1/devices/22222222-2222-4222-8222-222222222222/filesystem/system-cleanup/run/44444444-4444-4444-8444-444444444444')).toBe(false);
    expect(isSelfManagedDbContextRoute('GET', '/api/v1/devices/22222222-2222-4222-8222-222222222222/filesystem/system-cleanup/list/33333333-3333-4333-8333-333333333333')).toBe(false);
    // And the file engine's routes are untouched.
    expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/22222222-2222-4222-8222-222222222222/filesystem/scan')).toBe(false);
  });

// Caller verification (#6354 W01): only the three Graph-backed operations own
// their DB context; every other verification route keeps the ambient tx.
it.each([['GET', 'caller-verification-directory-users'], ['POST', 'caller-verification-directory-sync']])('self-manages %s %s', (method, path) => {
  expect(isSelfManagedDbContextRoute(method, `/api/v1/orgs/o/${path}`)).toBe(true);
  expect(isSelfManagedDbContextRoute(method === 'GET' ? 'POST' : 'GET', `/api/v1/orgs/o/${path}`)).toBe(false);
});

it('self-manages the Graph binding POST but not ordinary verification writes', () => {
  const path = '/api/v1/orgs/o/contacts/c/caller-verification-bindings';
  expect(isSelfManagedDbContextRoute('POST', path)).toBe(true);
  expect(isSelfManagedDbContextRoute('DELETE', `${path}/b`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/orgs/o/caller-verifications')).toBe(false);
  expect(isSelfManagedDbContextRoute('PUT', '/api/v1/orgs/o/caller-verification-policy')).toBe(false);
});

// #7103 — manual Run Script creates its rows in a short committed context and
// sends only after that commit, so it cannot run inside the request tx. Only the
// execute POST opts out; the script's other routes keep the ambient tx.
// #11065 W04: Run vendor updates. The seam commits its own row and then pushes,
// so the POST holds no request transaction; the status and history reads do.
it('self-manages POST /monitors/:id/test (#13656 W2b) and no sibling monitor route', () => {
  const base = '/api/v1/monitors/22222222-2222-4222-8222-222222222222';
  expect(isSelfManagedDbContextRoute('POST', `${base}/test`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `${base}/test/`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `${base}/test`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `${base}/check`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `${base}/results`)).toBe(false);
  expect(isSelfManagedDbContextRoute('PATCH', base)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/monitors/alerts/test')).toBe(false);
});

it('self-manages POST /devices/:id/oem-updates/run and no sibling route', () => {
  const base = '/api/v1/devices/22222222-2222-4222-8222-222222222222/oem-updates';
  expect(isSelfManagedDbContextRoute('POST', `${base}/run`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `${base}/run/`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `${base}/run`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `${base}/status`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `${base}/history`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/not-a-uuid/oem-updates/run')).toBe(false);
});

it('self-manages POST /scripts/:id/execute and no sibling script route', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/scripts/abc-123/execute')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/scripts/abc-123/execute/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/scripts/abc-123/execute')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/scripts/abc-123/executions')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/scripts/abc-123/duplicate')).toBe(false);
});

// #7109 — the mobile quick-action POST and the remediation execute POST both
// reach executeScriptOnDevices, which must commit its rows before sending.
// Only those two POSTs opt out; their sibling routes keep the ambient tx.
it('self-manages POST /mobile/devices/:id/actions and no sibling mobile route', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/mobile/devices/abc-123/actions')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/mobile/devices/abc-123/actions/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/mobile/devices/abc-123/actions')).toBe(false);
  expect(isSelfManagedDbContextRoute('PATCH', '/api/v1/mobile/devices/abc-123/settings')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/mobile/alerts/abc-123/acknowledge')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/actions')).toBe(false);
});

it('self-manages POST /remediation-suggestions/:id/execute and no sibling route', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/abc-123/execute')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/abc-123/execute/')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/abc-123/elevation-request')).toBe(false);
  expect(isSelfManagedDbContextRoute('PATCH', '/api/v1/remediation-suggestions/abc-123')).toBe(false);
});

// PR #7939 fix pass A2 — Generate and Research call requestResearch, which
// provisions the research agent and admits a run in their own system
// transactions; it refuses to run under a held request transaction. Their GET
// siblings do no system work and keep the ambient tx.
it('self-manages the two research-starting remediation POSTs and no sibling route', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/generate')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/research')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/research/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/remediation-suggestions/research')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/remediation-suggestions/memory')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/abc-123/done')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/remediation-suggestions/generate/extra')).toBe(false);
});

// #7943 — the AI agents manual-run trigger admits through
// createAndEnqueueAgentRun, which opens its own system transaction(s) and
// enqueues after they commit. Only that POST opts out: the GET run list on the
// same path and every sibling agent mutation keep the ambient request tx.
it('self-manages POST /ai/agents/:id/runs and no sibling agent route', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/ai/agents/${ID}/runs`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/ai/agents/${ID}/runs/`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/ai/agents/${ID}/runs`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/agents/runs')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/ai/agents/runs/${ID}`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/ai/agents/${ID}/enable`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/ai/agents/${ID}/circuit/reset`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/ai/agents/schedules/${ID}/runs`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/fleet-design/runs')).toBe(false);
});

// #12956 W03b — the Wisp trust and canary reports open their own snapshot; the
// suspensions page and the acknowledgement keep the ambient request tx.
it('self-manages the Wisp trust and canary report GETs and no sibling', () => {
  for (const method of ['GET', 'HEAD']) {
    expect(isSelfManagedDbContextRoute(method, '/api/v1/ai/agents/wisp-trust')).toBe(true);
    expect(isSelfManagedDbContextRoute(method, '/api/v1/ai/agents/wisp-trust/')).toBe(true);
    expect(isSelfManagedDbContextRoute(method, '/api/v1/ai/agents/wisp-trust/canary')).toBe(true);
    expect(isSelfManagedDbContextRoute(method, '/api/v1/ai/agents/wisp-trust/canary/')).toBe(true);
  }
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/agents/wisp-trust/suspensions')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/agents/wisp-trust/acknowledge')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/agents/wisp-trust')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/agents/wisp-trust/canary/extra')).toBe(false);
});

// #3127 — the four chat message-send routes may settle a turn blocked on
// approval waits and then wait (bounded) for it to conclude. That wait does no
// DB work, so it must not run inside a held request transaction: each route
// owns its DB context and runs the wait between two short ones. Only the
// message-send POST opts out — every sibling chat route keeps the ambient tx.
describe('#3127 chat message-send routes', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  it.each([
    ['POST', `/api/v1/ai/sessions/${SID}/messages`],
    ['POST', `/api/v1/ai/sessions/${SID}/messages/`],
    ['post', `/api/v1/ai/sessions/${SID}/messages`],
    ['POST', `/api/v1/ai/script-builder/sessions/${SID}/messages`],
    ['POST', `/api/v1/client-ai/sessions/${SID}/messages`],
    ['POST', `/api/v1/helper/chat/sessions/${SID}/messages`],
  ])('opts out: %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
  });

  it.each([
    ['GET', `/api/v1/ai/sessions/${SID}/messages`, 'history read keeps the ambient tx'],
    ['GET', `/api/v1/client-ai/sessions/${SID}/messages`, 'history read keeps the ambient tx'],
    ['GET', `/api/v1/helper/chat/sessions/${SID}/messages`, 'history read keeps the ambient tx'],
    ['POST', `/api/v1/ai/sessions/${SID}/approve/22222222-2222-4222-8222-222222222222`, 'approve keeps the ambient tx'],
    ['POST', `/api/v1/ai/sessions/${SID}/interrupt`, 'interrupt keeps the ambient tx'],
    ['POST', `/api/v1/helper/chat/sessions/${SID}/tool-results`, 'tool-results keeps the ambient tx'],
    ['POST', `/api/v1/ai/sessions/${SID}/messages/extra`, 'extra segment must not match'],
    ['POST', '/api/v1/ai/sessions//messages', 'empty session id must not match'],
  ])('keeps ambient tx: %s %s (%s)', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(false);
  });
});

// The add-in's Stop waits (bounded) for the assistant to confirm, with no DB
// work meanwhile, so it reads the session in a short context of its own.
describe('AI for Office stop route', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  it.each([
    ['POST', `/api/v1/client-ai/sessions/${SID}/stop`],
    ['POST', `/api/v1/client-ai/sessions/${SID}/stop/`],
  ])('opts out: %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
  });

  it.each([
    ['GET', `/api/v1/client-ai/sessions/${SID}/stop`, 'only POST'],
    ['POST', `/api/v1/client-ai/sessions/${SID}/stop/extra`, 'extra segment must not match'],
    ['POST', '/api/v1/client-ai/sessions//stop', 'empty session id must not match'],
    ['POST', `/api/v1/client-ai/sessions/${SID}/close`, 'close keeps the ambient tx'],
    ['POST', `/api/v1/client-ai/sessions/${SID}/tool-results`, 'tool-results keeps the ambient tx'],
  ])('keeps ambient tx: %s %s (%s)', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(false);
  });
});

// #9427 — the AI chat attach stream holds a request open for a whole turn.
// It reads the owner-bound session in one short withAuthDbAccessContext and
// does no DB work inside the stream; under the ambient request transaction it
// would pin a pooled connection for the length of the turn (#1105).
describe('#9427 AI chat attach stream', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  it.each([
    ['GET', `/api/v1/ai/sessions/${SID}/stream`],
    ['GET', `/api/v1/ai/sessions/${SID}/stream/`],
    ['get', `/api/v1/ai/sessions/${SID}/stream`],
    ['GET', '/api/v1/ai/sessions/abc/stream'],
  ])('opts out: %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
  });

  it.each([
    ['GET', `/api/v1/ai/sessions/${SID}`, 'session read keeps the ambient tx'],
    ['POST', `/api/v1/ai/sessions/${SID}/stream`, 'only GET'],
    ['GET', `/api/v1/ai/sessions/${SID}/stream/extra`, 'extra segment must not match'],
    ['GET', '/api/v1/ai/sessions//stream', 'empty session id must not match'],
    ['GET', `/api/v1/client-ai/sessions/${SID}/stream`, 'other chat surfaces are not covered'],
  ])('keeps ambient tx: %s %s (%s)', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(false);
  });
});

it('#7347 self-manages the manual automation trigger and software deploy/retry POSTs, and no sibling route', () => {
  for (const [method, path] of <Array<[string, string]>>[
    ['POST', '/api/v1/automations/auto-1/trigger'],
    ['POST', '/api/v1/automations/auto-1/run/'],
    ['POST', '/api/v1/software/deployments'],
    ['POST', '/api/v1/software/deployments/'],
    ['POST', '/api/v1/software/deploy'],
    ['POST', '/api/v1/software/deployments/dep-1/retry'],
  ]) {
    expect(isSelfManagedDbContextRoute(method, path), `${method} ${path}`).toBe(true);
  }
  for (const [method, path] of <Array<[string, string]>>[
    ['GET', '/api/v1/automations/auto-1/run'],
    ['POST', '/api/v1/automations'],
    ['PUT', '/api/v1/automations/auto-1'],
    ['POST', '/api/v1/automations/auto-1/runs/run-1/cancel'],
    ['GET', '/api/v1/software/deployments'],
    ['POST', '/api/v1/software/deployments/dep-1/cancel'],
    ['GET', '/api/v1/software/deployments/dep-1/results'],
    ['POST', '/api/v1/software/deployments/dep-1/retry/extra'],
  ]) {
    expect(isSelfManagedDbContextRoute(method, path), `${method} ${path}`).toBe(false);
  }
});

// #13183: the fleet request create writes each organization's deployment in
// its own short transaction and pushes after each commits; preview and the
// reads keep the request context.
it('self-manages POST /software/deployment-requests and no sibling route', () => {
  for (const path of ['/api/v1/software/deployment-requests', '/api/v1/software/deployment-requests/']) {
    expect(isSelfManagedDbContextRoute('POST', path), path).toBe(true);
  }
  for (const [method, path] of <Array<[string, string]>>[
    ['POST', '/api/v1/software/deployment-requests/preview'],
    ['GET', '/api/v1/software/deployment-requests'],
    ['GET', '/api/v1/software/deployment-requests/66666666-6666-4666-8666-666666666666'],
    ['POST', '/api/v1/software/deployment-requests/66666666-6666-4666-8666-666666666666'],
  ]) {
    expect(isSelfManagedDbContextRoute(method, path), `${method} ${path}`).toBe(false);
  }
});

// Parked-device assignment: every pre-assignment route runs one short system
// context per device (and the list its own read), so none may hold the request
// transaction's connection while it does.
it('self-manages the three pre-assignment routes and nothing near them', () => {
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/pre-assignment/devices')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/pre-assignment/devices/')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/pre-assignment/devices/abc-123/assign')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/pre-assignment/devices/assign-bulk')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/pre-assignment/devices/assign-bulk/')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/pre-assignment/devices')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/pre-assignment/devices/abc-123/assign')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/move-org')).toBe(false);
});

// Deploy keys (#8318 wave D-1): mint/rotate open their own system contexts
// (holding org, then one locked transaction); revoke runs the per-device expiry.
it('self-manages the four deploy-key routes and nothing near them', () => {
  const key = '11111111-1111-4111-8111-111111111111';
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/pre-assignment/deploy-keys')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/pre-assignment/deploy-keys')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/pre-assignment/deploy-keys/')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/pre-assignment/deploy-keys/${key}/rotate`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/pre-assignment/deploy-keys/${key}/revoke`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/pre-assignment/deploy-keys/${key}/expire-devices`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/pre-assignment/deploy-keys/${key}/rotate`)).toBe(false);
  expect(isSelfManagedDbContextRoute('DELETE', `/api/v1/pre-assignment/deploy-keys/${key}`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/pre-assignment/deploy-keys/${key}/revoke/extra`)).toBe(false);
});

it('self-manages the per-rule convert-to-monitor POST (its converter opens its own serializable transaction) and no sibling route', () => {
  const rule = '11111111-1111-4111-8111-111111111111';
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/monitor-definitions/convert-from-rule/${rule}`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/monitor-definitions/convert-from-rule/${rule}/`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/monitor-definitions/convert-from-rule/${rule}`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/monitor-definitions/convert-from-rule/${rule}/extra`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/monitor-definitions')).toBe(false);
});

// AI model registry W05 (#7603): the two model pickers run many short loader
// transactions; they must not hold the request's connection meanwhile (#1105).
it.each([
  ['GET', '/api/v1/ai/models/choices/chat'],
  ['GET', '/api/v1/ai/models/choices/chat/'],
  ['GET', '/api/v1/ai/models/choices/ai-agents'],
])('W05: %s %s manages its own DB context', (method, path) => {
  expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
});
it('W05: the W04 snapshot GET /ai/models and every sibling keep the request context', () => {
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/models')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/models/choices')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/models/choices/chat')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/models/choices/chat/extra')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/models/offerings')).toBe(false);
});

// AI model registry W05 (#7603, D12): the continuation route makes a provider
// call (the summary) and must not hold the request's connection across it.
it('W05: the continuation route manages its own DB context (it makes a provider call)', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/sessions/11111111-1111-1111-1111-111111111111/continue')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/sessions/11111111-1111-1111-1111-111111111111/continue/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/ai/sessions/11111111-1111-1111-1111-111111111111/continue')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/sessions/11111111-1111-1111-1111-111111111111/continue/extra')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/ai/sessions//continue')).toBe(false);
});

it('only opts the network-bearing charge POST out of ambient context', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/invoices/abc/autopay/charge-now')).toBe(true);
  expect(isSelfManagedDbContextRoute('PATCH', '/api/v1/invoices/abc/autopay')).toBe(false);
});

it('#8167 self-manages POST /edr/actions (commit before the vendor call) and no sibling EDR read', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/edr/actions')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/edr/actions/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/edr/actions')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/edr/actions/abc-123')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/edr/endpoints')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/edr/connections/abc-123/sync')).toBe(false);
});

it('#8167 PR-B self-manages the three push routes (vendor push-settings calls) and nothing nearby', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/edr/connections/abc-123/push')).toBe(true);
  expect(isSelfManagedDbContextRoute('DELETE', '/api/v1/edr/connections/abc-123/push')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/edr/connections/abc-123/push/test')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/edr/connections/abc-123/push')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/edr/connections/abc-123/push/other')).toBe(false);
  // The public webhook has no ambient auth transaction to opt out of.
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/webhooks/edr/abc-123')).toBe(false);
});

it('#6263 W04 self-manages only the YARA rule test upload (the scan runs outside any transaction)', () => {
  const SET = '22222222-2222-4222-8222-222222222222';
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/security/yara/rule-sets/${SET}/test`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/security/yara/rule-sets/${SET}/test`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/security/yara/rule-sets/${SET}/ioc-import`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/security/yara/rule-sets/${SET}/rules`)).toBe(false);
  expect(isSelfManagedDbContextRoute('PATCH', '/api/v1/security/yara/rules/33333333-3333-4333-8333-333333333333')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/security/yara/rule-sets/not-a-uuid/test')).toBe(false);
});

it('#10057 gap 2 self-manages Scan now and the scan cancel (commit before the claim job is enqueued), not the scan reads', () => {
  const ID = '22222222-2222-4222-8222-222222222222';
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/security/scan/${ID}`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/security/scans/${ID}/cancel`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/security/scans/${ID}`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/security/scan/${ID}`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/security/scan/not-a-uuid')).toBe(false);
});

it('#8973 W4 self-manages only the portal ticket create (Gate B1), not the ticket reads or comment writes', () => {
  const T = '44444444-4444-4444-8444-444444444444';
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/portal/tickets')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/portal/tickets/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/portal/tickets')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/portal/tickets/${T}`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/portal/tickets/${T}/comments`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/portal/tickets/forms')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/tickets')).toBe(false);
});

it('#8973 W4 self-manages only the D12 apply-revision POST of the business-calendar routes', () => {
  const C = '55555555-5555-4555-8555-555555555555';
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/business-calendars/${C}/apply-revision`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', `/api/v1/business-calendars/${C}/apply-revision/preview`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `/api/v1/business-calendars/${C}/holidays`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/business-calendars')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/business-calendars/not-a-uuid/apply-revision')).toBe(false);
});

// #10190 W04 — GET /helper/config names the caller-verify logo by the sha the
// heartbeat's promptIdentity block carries. That lookup is the heartbeat's own
// resolver, which opens a short system read of its own (and may start a
// background logo load); it must run with no request transaction held (#1105).
// The handler reads permissions and branding in one short helper context.
describe('#10190 helper config', () => {
  it.each([
    ['GET', '/api/v1/helper/config'],
    ['GET', '/api/v1/helper/config/'],
    ['get', '/api/v1/helper/config'],
  ])('opts out: %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
  });

  it.each([
    ['POST', '/api/v1/helper/config', 'no such write route; a method must not borrow the opt-out'],
    ['GET', '/api/v1/helper/config/extra', 'extra segment must not match'],
    ['GET', '/api/v1/helper/device-info', 'sibling read keeps the ambient tx'],
    ['GET', '/api/v1/helper/configx', 'prefix must not match'],
  ])('keeps ambient tx: %s %s (%s)', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(false);
  });
});

// Reinstall reattach (#8318 wave 2-2): the request and the candidates read run
// their own system contexts (and Redis work) with no request transaction.
it('self-manages the reattach request and the candidates read, and nothing near them', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/reattach')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/reattach/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/devices/abc-123/reinstall-candidates')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/devices/abc-123/reattach')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/reinstall-candidates')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/reattach/extra')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/devices/abc-123')).toBe(false);
});

// #8318 wave T2: the key-change review holds the device row while it consumes
// the step-up grant; the GET is an ordinary request-context read.
it('self-manages the TPM key-change review POST only', () => {
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/tpm-baseline/mismatch')).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/tpm-baseline/mismatch/')).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/devices/abc-123/tpm-baseline')).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', '/api/v1/devices/abc-123/tpm-baseline/mismatch')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/tpm-baseline')).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', '/api/v1/devices/abc-123/tpm-baseline/mismatch/extra')).toBe(false);
});

describe('routes that wait on another host self-manage their DB context', () => {
  const ID = '3f2c1b9e-8a7d-4e6f-9c5b-1a2b3c4d5e6f';
  it.each([
    ['POST', '/api/v1/integrations/monitoring/test'],
    ['POST', '/api/v1/integrations/monitoring/test/'],
    ['POST', '/api/v1/google/connection'],
    ['POST', '/api/v1/unifi/connect'],
    ['POST', '/api/v1/unifi/test'],
    ['GET', '/api/v1/unifi/hosts'],
    // #11808 W3: adding or replacing a key validates it against UniFi first.
    ['POST', '/api/v1/unifi/keys'],
    ['PATCH', `/api/v1/unifi/keys/${ID}`],
    ['POST', `/api/v1/unifi/keys/${ID}/test`],
    ['POST', '/api/v1/pax8/integration/test'],
    ['POST', `/api/v1/catalog/${ID}/image/from-url`],
    ['POST', `/api/v1/remote/support-sessions/${ID}/end`],
    ['POST', '/api/v1/billing/portal'],
    ['POST', '/api/v1/support'],
    ['POST', `/api/v1/quotes/${ID}/images`],
    ['POST', `/api/v1/orgs/organizations/${ID}/customer-domains/${ID}/verification/check`],
  ])('self-manages %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(true);
  });

  it.each([
    ['GET', '/api/v1/integrations/monitoring'],
    ['POST', '/api/v1/integrations/monitoring'],
    ['GET', '/api/v1/google/connection'],
    ['DELETE', '/api/v1/google/connection'],
    ['POST', '/api/v1/unifi/disconnect'],
    ['GET', '/api/v1/unifi/keys'],
    ['DELETE', `/api/v1/unifi/keys/${ID}`],
    ['POST', `/api/v1/unifi/keys/${ID}/test/extra`],
    ['POST', `/api/v1/catalog/${ID}/image`],
    ['GET', `/api/v1/catalog/${ID}/image`],
    ['GET', `/api/v1/remote/support-sessions/${ID}`],
    ['POST', '/api/v1/remote/support-sessions'],
    ['GET', '/api/v1/support/download/windows'],
    ['GET', `/api/v1/quotes/${ID}/images/${ID}`],
    ['POST', `/api/v1/orgs/organizations/${ID}/customer-domains/${ID}/verification/dns`],
  ])('keeps the ambient transaction for %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(false);
  });
});

// Trust Center publish/unpublish (#9087): the publish must COMMIT before the
// serving set is reconciled and the response says "live" (spec §7), so the two
// handlers own their DB context. Every other trust-page route keeps it.
it('self-manages trust-page publish and unpublish, and no sibling trust-page route', () => {
  const base = '/api/v1/orgs/11111111-1111-4111-8111-111111111111/trust-page';
  expect(isSelfManagedDbContextRoute('POST', `${base}/publish`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `${base}/publish/`)).toBe(true);
  expect(isSelfManagedDbContextRoute('POST', `${base}/unpublish`)).toBe(true);
  expect(isSelfManagedDbContextRoute('GET', base)).toBe(false);
  expect(isSelfManagedDbContextRoute('PUT', `${base}/documents`)).toBe(false);
  expect(isSelfManagedDbContextRoute('POST', `${base}/partner-home`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `${base}/publication`)).toBe(false);
  expect(isSelfManagedDbContextRoute('GET', `${base}/publish`)).toBe(false);
});

describe('Assist writes release the helper read connection before the system transaction', () => {
  const prefix = '/api/v1/helper/requests';
  it.each(['', '/id/replies', '/id/read', '/id/attachments'])('opts the POST %s into short DB phases', path => {
    expect(isSelfManagedDbContextRoute('POST', prefix + path)).toBe(true);
  });
  it('releases the read connection before streaming attachment content', () => {
    expect(isSelfManagedDbContextRoute('GET', prefix + '/id/attachments/file-id')).toBe(true);
  });
  it.each([['GET',''], ['GET','/unread'], ['GET','/id/attachments']])('retains the ambient context for %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method!, prefix + path)).toBe(false);
  });
});

describe('Assist presence I/O uses short database phases', () => {
  const id = '816d5ec0-1111-4222-8333-444455556666';
  it.each(['GET', 'HEAD'])('releases the thread connection before %s reads presence', method => {
    expect(isSelfManagedDbContextRoute(method, `/api/v1/helper/requests/${id}`)).toBe(true);
  });
  it.each(['PUT', 'DELETE'])('releases the ticket connection before %s writes presence', method => {
    expect(isSelfManagedDbContextRoute(method, `/api/v1/tickets/${id}/assist-presence`)).toBe(true);
  });
});

describe('upload session routes (#14253)', () => {
  const base = '/api/v1/software/catalog/abc/versions/uploads';
  const mutating = [['PUT', `${base}/u1/chunks`], ['POST', `${base}/u1/complete`], ['DELETE', `${base}/u1`]] as const;

  afterEach(() => { vi.unstubAllEnvs(); });

  it('keeps the request transaction unless the upload directory is shared', () => {
    vi.stubEnv('SOFTWARE_UPLOAD_DIR', '');
    vi.stubEnv('SOFTWARE_UPLOAD_DIR_SHARED', '');
    for (const [method, path] of mutating) expect(isSelfManagedDbContextRoute(method, path), path).toBe(false);
  });

  it('manages its own context on the three mutating routes when shared', () => {
    vi.stubEnv('SOFTWARE_UPLOAD_DIR', '/srv/uploads');
    vi.stubEnv('SOFTWARE_UPLOAD_DIR_SHARED', 'true');
    for (const [method, path] of mutating) expect(isSelfManagedDbContextRoute(method, path), path).toBe(true);
    expect(isSelfManagedDbContextRoute('POST', base)).toBe(false);
    expect(isSelfManagedDbContextRoute('GET', `${base}/u1`)).toBe(false);
  });
});

describe('routes that wait for a device hold no request transaction', () => {
  const D = '816d5ec0-1111-4222-8333-444455556666';
  const V = '11111111-1111-4111-8111-111111111111';
  const tools = `/api/v1/system-tools/devices/${D}`;

  it.each([
    ['POST', `/api/v1/backup/hyperv/discover/${D}`],
    ['POST', `/api/v1/backup/hyperv/checkpoints/${D}/${V}`],
    ['POST', `/api/v1/backup/hyperv/vm-state/${D}/${V}`],
    ['POST', `/api/v1/backup/mssql/discover/${D}`],
    ['POST', `/api/v1/backup/mssql/verify/${V}`],
    ['GET', `${tools}/processes`],
    // Hono answers HEAD with the GET handler, which waits all the same.
    ['HEAD', `${tools}/processes`],
    ['GET', `${tools}/processes/4`],
    ['HEAD', `${tools}/processes/4`],
    ['POST', `${tools}/processes/4/kill`],
    ...['files', 'files/drives', 'files/download', 'files/trash'].flatMap((path) => [
      ['GET', `${tools}/${path}`],
      ['HEAD', `${tools}/${path}`],
    ]),
    ...['upload', 'copy', 'move', 'mkdir', 'delete', 'trash/restore', 'trash/purge']
      .map((path) => ['POST', `${tools}/files/${path}`]),
  ])('opts %s %s out, with and without a trailing slash', (method, path) => {
    expect(isSelfManagedDbContextRoute(method!, path!)).toBe(true);
    expect(isSelfManagedDbContextRoute(method!, `${path}/`)).toBe(true);
  });

  it.each([
    ['GET', `/api/v1/backup/hyperv/vms/${D}`],
    ['GET', `/api/v1/backup/hyperv/discover/${D}`],
    ['POST', `/api/v1/backup/hyperv/discover/${D}/extra`],
    ['POST', `/api/v1/backup/hyperv/checkpoints/${D}`],
    ['GET', `/api/v1/backup/mssql/instances/${D}`],
    ['POST', '/api/v1/backup/mssql/verify'],
    ['GET', `${tools}/services`],
    ['POST', `${tools}/services/Spooler/restart`],
    ['GET', `${tools}/tasks`],
    ['GET', `${tools}/eventlogs`],
    ['PUT', `${tools}/registry/value`],
    ['POST', `${tools}/processes`],
    ['POST', `${tools}/files`],
    ['POST', `${tools}/files/upload/extra`],
    ['GET', `${tools}/files/upload`],
  ])('keeps the request transaction for %s %s', (method, path) => {
    expect(isSelfManagedDbContextRoute(method, path)).toBe(false);
  });
});
