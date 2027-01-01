/**
 * Portal API Client
 * Handles all API requests for the customer portal
 */

import { stripBase, withBase } from './basePath';
import { navigateTo } from './navigation';
import { safeNextPath } from './nextPath';
import { isProtectedPath } from './protectedPaths';
import { redirectToLoginAfter401 } from './session';
import { ssrClientHeaders } from './ssrClient';
// Invoice-domain enum SSOT lives in @breeze/shared (billing-enums.ts). Imported
// into local scope for the InvoiceSummary/InvoiceDetail types below and re-exported
// (type-only, erased at build) so '@/lib/api' consumers are unaffected.
import type { BackupDevicesDto, BackupOverviewDto, DashboardDto, DeviceStatus, DocumentPageSize, DocumentThemeId, EnrichedPortalDevice, InvoiceStatus, NetworkAssetsDto, NetworkOverviewDto, NetworkSitesDto, PortalHourBlockResponse, PublicQuoteCoverPage, PublicQuoteHeader, QuotePresentation, SecurityDevicesDto, SecurityOverviewDto, SlaDto, SupportUsageDto, TicketFormField, TicketType } from '@breeze/shared';
import { lineWorkedVsBilled } from '@breeze/shared';
import type { TrustPagePublicPayloadAny } from '@breeze/shared';
import type { HardwareLifecycleSummary, PortalRunDto, PortalRunsDto } from '@breeze/shared';
import type { PortalDocumentsDto, PortalOccurrencesDto, PortalServiceOverviewDto } from '@breeze/shared';

// Client API base. Empty (the default) → same-origin **relative** requests
// (`/api/v1/...`), which the reverse proxy routes to the API under `/api/*`. This
// is the production + full-stack-dev path and needs no per-origin configuration.
// Set PUBLIC_API_URL to an absolute origin only for a standalone portal dev server
// without a proxy, or a genuinely cross-origin API.
const PUBLIC_API_BASE = import.meta.env.PUBLIC_API_URL || '';
const CSRF_HEADER_NAME = 'x-breeze-csrf';
const CSRF_COOKIE_NAME = 'breeze_portal_csrf_token';

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') {
    return null;
  }

  const target = `${name}=`;
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(target)) {
      const value = trimmed.slice(target.length);
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }

  return null;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function resolveApiBase(): string {
  // Server-side (SSR): there is no window to derive same-origin from. The portal
  // container reaches the API over the internal network (e.g. http://api:3001)
  // via INTERNAL_API_URL. Fall back to PUBLIC_API_URL, then the dev default.
  if (typeof window === 'undefined') {
    const fromEnv =
      (typeof process !== 'undefined' &&
        process.env &&
        (process.env.INTERNAL_API_URL || process.env.PUBLIC_API_URL)) ||
      '';
    return (fromEnv || PUBLIC_API_BASE || 'http://localhost:3001').replace(/\/+$/, '');
  }

  // Client: empty base → same-origin relative requests (return ''). buildPortalApiUrl
  // then produces `/api/v1/...`, which the reverse proxy routes to the API. This
  // avoids the localhost:PORT trap (a loopback rewrite can't fix a port mismatch).
  if (!PUBLIC_API_BASE) {
    return '';
  }

  // Explicit absolute base: normalize, rewriting a loopback host to the current
  // origin for dev convenience.
  try {
    const parsed = new URL(PUBLIC_API_BASE, window.location.origin);
    const windowHostname = window.location.hostname;

    if (isLoopbackHostname(windowHostname) && parsed.hostname !== windowHostname) {
      parsed.hostname = windowHostname;
      return parsed.origin;
    }

    if (isLoopbackHostname(parsed.hostname) && parsed.hostname !== window.location.hostname) {
      parsed.hostname = window.location.hostname;
    }

    return parsed.origin;
  } catch {
    return PUBLIC_API_BASE;
  }
}

function buildQueryString(query?: Record<string, string | number | undefined>): string {
  if (!query) {
    return '';
  }

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.set(key, String(value));
  }

  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

/**
 * Browser-facing API path for hrefs, image `src`, and download links that end
 * up IN the rendered HTML. Always same-origin relative (`/api/v1/...`), so the
 * reverse proxy routes it. `buildPortalApiUrl` below resolves the SSR-internal
 * base (e.g. http://api:3001) for server-side fetches — rendering THAT into an
 * href leaked the internal hostname into customer HTML and tripped a hydration
 * mismatch on every document page.
 */
export type PublicApiPath = string & { readonly __brand: 'PublicApiPath' };

function stripApiPrefix(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return normalizedPath === '/api'
    ? ''
    : normalizedPath.startsWith('/api/')
      ? normalizedPath.slice(4)
      : normalizedPath;
}

export function publicApiPath(path: string): PublicApiPath {
  return `/api/v1${stripApiPrefix(path)}` as PublicApiPath;
}

export function buildPortalApiUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) {
    return path;
  }

  const apiBase = resolveApiBase();
  return `${apiBase}/api/v1${stripApiPrefix(path)}`;
}

export function buildServerForwardHeaders(request: Request): Headers {
  const headers = new Headers();
  const cookie = request.headers.get('cookie');
  const forwardedHost = request.headers.get('x-forwarded-host');
  const forwardedProto = request.headers.get('x-forwarded-proto');

  if (cookie) headers.set('cookie', cookie);
  // No Host (#9700): undici drops a caller-set Host, so the API always sees the
  // INTERNAL_API_URL host, which its FORCE_HTTPS internal-service exemption
  // keys on. The forwarded headers below are ignored by the API unless the
  // caller is a trusted proxy (it is not).
  if (forwardedHost) headers.set('x-forwarded-host', forwardedHost);
  if (forwardedProto) headers.set('x-forwarded-proto', forwardedProto);
  // The end client, so the API charges this call to it (lib/ssrClient.ts).
  for (const [name, value] of Object.entries(ssrClientHeaders(request))) headers.set(name, value);

  return headers;
}

export interface ApiRequestConfig {
  headers?: HeadersInit;
  redirectOnUnauthorized?: boolean;
  /** Abort the request after this many ms, falling into the existing
   *  network-error catch path below (so callers that already fail closed on
   *  a network error — e.g. loadPortalBranding — also fail closed on a
   *  hang, not just a hard error). Undefined = no bound, matching prior
   *  behavior for every other call site. */
  timeoutMs?: number;
}

export interface ApiResponse<T> {
  data?: T;
  error?: string;
  /** Machine-readable error code from the API body (e.g. PORTAL_TICKETS_DISABLED). */
  code?: string;
  /** The `data` payload carried BY AN ERROR body, kept separate from `data` so
   *  presence of `data` still means "the request succeeded". Some errors are
   *  renderable rather than fatal — a 410 QUOTE_SUPERSEDED carries the partner's
   *  branding so a replaced proposal can show a branded notice instead of a bare
   *  failure. */
  errorData?: unknown;
  /** The `details` object of an error body: a refusal's structured reason when the
   *  `code` alone is shared by several refusals (e.g. COLLECTION_IN_PROGRESS). */
  errorDetails?: Record<string, unknown>;
  statusCode?: number;
  headers?: Headers;
}

function clearAuth(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem('portal-auth');
}

/**
 * A dead session in the browser: to the sign-in page, carrying the signed-in
 * page the customer was on. The same rule the server applies, so both write one
 * `?next=` form; the cookie is HttpOnly and the API cleared it with the 401.
 * Only the browser knows the part after `#` (a list's page, a chosen entry), so
 * it is added here. The sign-in page refuses a `next` as a whole, so a part it
 * would not take is left out rather than costing the customer the page too.
 * Any other page goes to the plain sign-in page: its address can hold a token
 * (/invoice/<token>). A late 401 that lands on the sign-in page itself must not
 * replace the destination that page already carries.
 */
function goToSignIn(): void {
  const here = stripBase(window.location.pathname);
  if (here === '/login') return;
  if (!isProtectedPath(here)) {
    void navigateTo('/login', { replace: true });
    return;
  }
  const { search, hash } = window.location;
  const withHash = `${here}${search}${hash}`;
  redirectToLoginAfter401({
    cookies: { delete: () => {} },
    url: new URL(window.location.href),
    redirect: (path) => {
      const target = hash && safeNextPath(withHash) ? withBase(`/login?next=${encodeURIComponent(withHash)}`) : path;
      void navigateTo(target, { replace: true });
      return new Response(null);
    }
  });
}

export async function apiRequest<T>(
  endpoint: string,
  options: RequestInit = {},
  config: ApiRequestConfig = {}
): Promise<ApiResponse<T>> {
  const url = buildPortalApiUrl(endpoint);
  const method = (options.method ?? 'GET').toUpperCase();

  const headers = new Headers(config.headers);
  const optionHeaders = new Headers(options.headers);
  optionHeaders.forEach((value, key) => headers.set(key, value));

  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const csrfToken = readCookie(CSRF_COOKIE_NAME);
    if (csrfToken) {
      headers.set(CSRF_HEADER_NAME, csrfToken);
    }
  }

  try {
    const response = await fetch(url, {
      ...options,
      headers,
      credentials: 'include',
      signal: config.timeoutMs !== undefined ? AbortSignal.timeout(config.timeoutMs) : options.signal
    });

    if (response.status === 401) {
      // Callers that opt out of the login redirect (the public token-gated
      // quote routes, SSR forwarding) are NOT session-authed: a 401 there is
      // about the request's own credential (e.g. a consumed/replayed quote
      // link, #2875), not the portal session. Don't wipe a logged-in user's
      // auth state over it, and surface the API's real error body instead of
      // the hardcoded session message.
      if (config.redirectOnUnauthorized === false) {
        const body = await response.json().catch(() => ({}));
        return {
          error: body?.error || 'Session expired',
          code: typeof body?.code === 'string' ? body.code : undefined,
          statusCode: response.status,
          headers: response.headers
        };
      }
      clearAuth();
      if (typeof window !== 'undefined') {
        goToSignIn();
      }
      return {
        error: 'Session expired',
        statusCode: response.status,
        headers: response.headers
      };
    }

    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        error: body?.error || 'That didn\'t go through. Nothing was lost — try again in a moment.',
        code: typeof body?.code === 'string' ? body.code : undefined,
        errorData: body?.data,
        errorDetails: body?.details && typeof body.details === 'object' && !Array.isArray(body.details) ? body.details : undefined,
        statusCode: response.status,
        headers: response.headers
      };
    }

    return {
      data: body as T,
      statusCode: response.status,
      headers: response.headers
    };
  } catch {
    return { error: 'Network error' };
  }
}

/**
 * A list, past the browser's cache: the API lets a browser keep these answers and
 * reuse them for up to 105 seconds, so an invoice just paid would still be owed.
 */
function getList<T>(endpoint: string, config: ApiRequestConfig): Promise<ApiResponse<T>> {
  return apiRequest<T>(endpoint, { method: 'GET', cache: 'no-store' }, config);
}

export async function apiGet<T>(
  endpoint: string,
  config: ApiRequestConfig = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(endpoint, { method: 'GET' }, config);
}

export async function apiPost<T>(
  endpoint: string,
  body?: unknown,
  config: ApiRequestConfig = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(endpoint, {
    method: 'POST',
    body: body ? JSON.stringify(body) : undefined
  }, config);
}

export async function apiPut<T>(
  endpoint: string,
  body?: unknown,
  config: ApiRequestConfig = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(endpoint, {
    method: 'PUT',
    body: body ? JSON.stringify(body) : undefined
  }, config);
}

export async function apiPatch<T>(
  endpoint: string,
  body?: unknown,
  config: ApiRequestConfig = {}
): Promise<ApiResponse<T>> {
  return apiRequest<T>(endpoint, {
    method: 'PATCH',
    body: body ? JSON.stringify(body) : undefined
  }, config);
}

/** Mirrors networkAssetsQuerySchema (apps/api/src/routes/portal/schemas.ts). */
export type NetworkAssetStatusFilter = 'online' | 'offline' | 'unverified';
export interface NetworkAssetsParams {
  page?: number;
  limit?: number;
  siteId?: string;
  assetType?: string;
  status?: NetworkAssetStatusFilter;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
}

export interface PaginatedResult<T> extends ApiResponse<T[]> {
  pagination?: Pagination;
}

export interface PortalRunsResult extends PaginatedResult<PortalRunDto> {
  timezone?: string;
}

/** GET /portal/reports/lifecycle/latest response shape. Not exported from
 *  @breeze/shared (it is declared API-side only), so the portal mirrors it
 *  locally; the summary payload itself (`HardwareLifecycleSummary`) is shared. */
export interface HardwareLifecyclePortalLatestDto {
  run: { id: string; generatedAt: string };
  summary: HardwareLifecycleSummary | null;
  contact: { name: string | null; email: string } | null;
  // The org's `enable_self_service` flag (#5880) — governs whether a device
  // row's Computer cell may link to /portal/devices, which itself redirects
  // home when self-service is off.
  enableSelfService: boolean;
}

export type Device = EnrichedPortalDevice;

/** Mirrors the API's ticket_status enum. A freshly submitted ticket is 'new'
 *  (it becomes 'open' when a technician picks it up); 'pending' is waiting on
 *  the customer, 'on_hold' on something else. Keep in sync with
 *  apps/api/src/db/schema/portal.ts ticketStatusEnum. */
export type TicketStatus = 'new' | 'open' | 'pending' | 'on_hold' | 'resolved' | 'closed';
export type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface TicketSummary {
  id: string;
  ticketNumber: string;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  /**
   * Read-only classification (#8596), shown as a quiet label. Optional: an
   * older API omits it, and the portal can never set it.
   */
  ticketType?: TicketType;
  createdAt: string;
  updatedAt: string;
  sla: SlaDto;
}

export type CreatedPortalTicket = Omit<TicketSummary, 'sla'> & {
  description: string;
};

/**
 * Attachment metadata on a PUBLIC ticket comment (W08 #3902). Render-only in
 * v1 — the portal cannot upload. Never carries the storage key, backend,
 * digest or bytes; those are server-only.
 */
export interface TicketCommentAttachment {
  id: string;
  commentId: string | null;
  contentType: string;
  byteSize: number;
  originalFilename: string;
  createdAt: string;
}

export interface TicketComment {
  id: string;
  authorName: string;
  authorRole?: 'requester' | 'participant' | 'technician' | 'ai_assistant' | 'system' | null;
  /** 'portal' is the customer's own reply; 'email' is any email-authored comment. */
  authorType: string | null;
  /**
   * The portal login the inbound email resolved to, or null. `authorType` alone
   * cannot tell a customer's emailed reply from a technician's own reply linked
   * through the Outlook add-in — both are stored as 'email'. A non-null sender
   * on an 'email' comment is the only signal that the CUSTOMER wrote it.
   */
  senderPortalUserId?: string | null;
  /**
   * Set on a comment imported from another helpdesk (#8313): who wrote it
   * there. 'requester' is the customer's own reply, which has no portal login.
   */
  originalAuthorKind?: 'staff' | 'requester' | null;
  /** A reviewed AI reply (W07): the portal names the AI author instead of "Your IT team". */
  isAiReply?: boolean;
  content: string;
  createdAt: string;
  /** Absent on a reply the customer just posted locally. */
  attachments?: TicketCommentAttachment[];
}

/**
 * Browser-facing path for an attachment's bytes. Same-origin and relative so
 * the reverse proxy routes it and the SSR-internal API host never reaches
 * customer HTML (see `publicApiPath`). The portal session cookie authenticates
 * the request; the API 404s anything not on a public comment of a ticket this
 * session submitted.
 */
export function portalAttachmentContentPath(ticketId: string, attachmentId: string): PublicApiPath {
  return publicApiPath(`/portal/tickets/${ticketId}/attachments/${attachmentId}/content`);
}

export interface TicketDetails extends TicketSummary {
  description: string;
  startedBy?: { name: string } | null;
  /** Plain text. Set only on a resolved or closed ticket whose note is for the requester. */
  resolutionNote?: string | null;
  comments: TicketComment[];
}

/**
 * A request of the viewer's that staff merged into another ticket (#8972, spec
 * §6.1). `mergedInto` is set only while the viewer may read that ticket;
 * `survivorDeleted` means it was deleted since, and nothing else of it is sent.
 */
export interface PortalMergedTicket {
  merged: true;
  // ticketNumber is always present from a current API; optional so a payload
  // from an older API (which sent internalNumber instead) still type-checks.
  mergedInto: { id: string; ticketNumber?: string } | null;
  mergedAt: string | null;
  survivorDeleted: boolean;
}

export type PortalTicketDetailResult = TicketDetails | PortalMergedTicket;

// Slim portal-visible intake form (Phase 2). Mirrors the `GET /portal/tickets/forms`
// payload — no titleTemplate (the server composes the subject) and no showInPortal
// (the route already filtered to portal-visible forms).
export interface PortalTicketForm {
  id: string;
  name: string;
  description: string | null;
  categoryId: string | null;
  fields: TicketFormField[];
  defaultPriority: TicketPriority | null;
}

// createTicket accepts EITHER the legacy free-text payload OR an intake-form
// payload. On the form path the subject/description are composed server-side, so
// no `subject` key is sent (an optional free-text `description` may still ride along).
export type CreateTicketInput =
  | { subject: string; description: string; priority?: TicketPriority }
  | {
      formId: string;
      formResponses: Record<string, unknown>;
      description?: string;
      priority?: TicketPriority;
    };

export interface Asset {
  id: string;
  hostname: string;
  displayName: string | null;
  osType: string | null;
  /** `devices.status` — the `device_status` enum; there is no 'warning'. */
  status: DeviceStatus;
  lastSeenAt: string | null;
}

// Re-export the shared InvoiceStatus (imported at the top of this file) so portal
// components keep importing it from '@/lib/api' unchanged.
export type { InvoiceStatus, PublicQuoteHeader };

/** Branding on a customer document payload (mirrors `CustomerDocumentBrandingDto`). */
export interface CustomerDocumentBranding {
  partnerName: string | null;
  contactEmail?: string | null;
  logoUrl: string | null;
  primaryColor: string | null;
  theme: DocumentThemeId;
  pageSize: DocumentPageSize;
}

export interface InvoiceSummary {
  id: string;
  invoiceNumber: string | null;
  /** Derived human handle: the accepted proposal's title, else the first
   *  customer-visible line's name. Always present on list rows; null for a
   *  bare invoice. */
  title: string | null;
  status: InvoiceStatus;
  currencyCode: string;
  issueDate: string | null;
  dueDate: string | null;
  total: string;
  amountPaid: string;
  balance: string;
  // Snapshotted deposit due at quote acceptance; null when the invoice has no
  // deposit. Present on both the list select and the detail payload.
  depositDue: string | null;
}

// Intentional duplicate of SellerSnapshot in apps/api/src/services/sellerSnapshot.ts
// and apps/web/src/components/billing/invoiceTypes.ts — api/web/portal can't share a *runtime*
// package; keep in sync. (Type-only `@breeze/shared` imports are fine — erased at build, as above.)
export interface SellerSnapshot {
  name: string | null;
  address: {
    line1: string | null;
    line2: string | null;
    city: string | null;
    region: string | null;
    postalCode: string | null;
    country: string | null;
  } | null;
  phone: string | null;
  email: string | null;
  website: string | null;
}

export interface InvoiceLine {
  /** The invoice_lines id: an opaque row key (the document's `document-line-*-<id>` test ids). */
  id: string;
  ticketNumber: string | null;
  ticketCategory?: string | null;
  /** Line title; NULL on legacy lines where `description` holds the title (#3319). */
  name: string | null;
  description: string;
  quantity: string;
  unitPrice: string;
  lineTotal: string;
  taxable: boolean;
  /** #6467: worked minutes for a time_entry line — drives the worked-vs-billed
   *  disclosure note, never rendered from `description`. Null for
   *  non-time-entry lines and legacy rows predating the column; optional
   *  because older test fixtures and API responses predate the field. */
  workedMinutes?: number | null;
  /** #8604: the partner-local day (YYYY-MM-DD) the line was worked. Non-null only
   *  when the invoice prints dates and the line is a dated time-entry line. */
  workDate?: string | null;
}

/** #6467 — one line naming the worked time whenever it differs from the
 *  billed quantity (§3.5). Sourced from `workedMinutes` (structured data),
 *  never from `description` — an edit to the description can't erase it.
 *  Returns null when the line isn't a time_entry line, or the two agree.
 *  Portal has no i18n runtime (unlike web/PDF), so — like every other string
 *  on this page — the note is plain English; that gap is pre-existing and
 *  portal-wide, not specific to this note. */
export function lineWorkedVsBilledNote(l: { quantity: string; workedMinutes?: number | null }): string | null {
  const wb = lineWorkedVsBilled(l);
  return wb ? `${wb.worked} h worked · ${wb.billed} h billed` : null;
}

import type {InvoiceAutopayOffer as InvoiceAutopayDisclosure} from '@breeze/shared';
export type {InvoiceAutopayOffer as InvoiceAutopayDisclosure} from '@breeze/shared';
export interface SaveForAutopayInput { saveForAutopay: boolean; consentAccepted?: true; disclosureHash?: string }

export function invoiceAutopayInput(saveForAutopay: boolean, disclosure?: InvoiceAutopayDisclosure | null): SaveForAutopayInput {
  return saveForAutopay && disclosure?.eligible
    ? { saveForAutopay: true, consentAccepted: true, disclosureHash: disclosure.disclosureHash }
    : { saveForAutopay: false };
}

import type { AutopayConfirmationRelease, BankAutopayOffer, BankPayInput, InvoicePayResult } from '@breeze/shared';
export type { AutopayConfirmationRelease, BankAutopayOffer, BankPayInput, InvoicePayResult } from '@breeze/shared';

import type { CustomerInvoiceAutopayStatus } from '@breeze/shared';
export interface InvoiceDetail {
  bankAutopay?: BankAutopayOffer | null;
  autopay?: InvoiceAutopayDisclosure | null;
  /** D-4: how this invoice will be paid automatically, if it will be. */
  autopayStatus?: CustomerInvoiceAutopayStatus | null;
  /** Automatic payments are on with a usable method: the page offers no setup. */
  autopayEnrolled?: boolean;
  // The detail header is a separate serialization boundary on the API and
  // does not carry the list's derived `title`.
  invoice: Omit<InvoiceSummary, 'title'> & {
    subtotal: string;
    taxTotal: string;
    taxRate: string | null;
    billToName: string | null;
    notes: string | null;
    sellerSnapshot?: SellerSnapshot | null;
    termsAndConditions?: string | null;
    /** #8604: resolved line grouping; 'day' only when dates are on. */
    lineGrouping?: 'entry' | 'day';
    /** The status pill the customer sees (never 'draft'); #9414. */
    displayStatus: Exclude<InvoiceStatus, 'draft'> | null;
    billToAddress?: SellerSnapshot['address'];
    billToTaxId?: string | null;
    /** The short document terms line (invoices.terms). */
    terms?: string | null;
  };
  lines: InvoiceLine[];
  /** `invoice.documentLocale ?? partner locale ?? 'en'` — the language the document prints in. */
  documentLocale: string;
  /** Partner branding for the document (theme and page size are the invoice's frozen
   *  presentation, D14). Optional only for API responses that predate it, in which
   *  case the view falls back to GET /portal/branding. */
  branding?: CustomerDocumentBranding;
  /** #7509: whether the partner can take online payment. `false` hides the Pay
   *  CTA; absent (older API / fixtures) is treated as available — the pay route
   *  still 409s as the backstop. */
  onlinePaymentAvailable?: boolean;
  /** #7824: server-side autopay collection in flight (same reservation the pay
   *  route's 409 uses). Non-null disables the Pay button; null/absent = none. */
  collectionInProgress?: { amount: string; actionRequired?: boolean } | null;
}

export type QuoteStatus =
  | 'draft'
  | 'sent'
  | 'viewed'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'converted'
  // The portal list returns every non-draft quote, so it will receive this the
  // moment quotes can be superseded. Declared here to keep the union honest;
  // the dedicated "replaced" rendering lands with the rest of the portal work.
  | 'superseded';

export interface QuoteSummary {
  id: string;
  quoteNumber: string | null;
  /** The proposal's own title (quotes.title); null when the MSP gave it none. */
  title: string | null;
  status: QuoteStatus;
  currencyCode: string;
  issueDate: string | null;
  expiryDate: string | null;
  total: string;
}

/** Server-serialized shape of a `contract` quote block's `content`, once the
 *  API has resolved the pinned template version and substituted its variables
 *  (apps/api's contractTemplateRender.ts — renderContractBlocksForClient /
 *  ContractClientBlockContent). Every portal/public quote route builds `content`
 *  from that exact function; only the authenticated admin quote editor (a
 *  different app, apps/web) additionally attaches the raw `authoring` fields
 *  (templateId/templateVersionId/variableValues) via a SEPARATE admin-only
 *  code path (attachContractAuthoring) that the portal never calls. `authoring`
 *  is typed `never` here so a portal component that tried to read it would be
 *  a compile error, not just something the runtime field-by-field narrowing
 *  below happens to skip. */
export interface QuoteContractBlockContent {
  label?: string;
  templateName: string;
  versionNumber: number;
  sourceType: 'authored' | 'uploaded';
  renderedHtml: string | null;
  fileUrl: string | null;
  authoring?: never;
}

/** Server-serialized shape of a `table` quote block's `content` (mirrors
 *  `quoteTableContentSchema` in @breeze/shared/validators/quotes.ts). Column
 *  labels and cell values are sanitized server-side with the inline-only
 *  profile before ever reaching the portal, same precedent as rich_text. */
export interface QuoteTableContent {
  columns: Array<{ label: string; align?: 'left' | 'center' | 'right' }>;
  rows: Array<{ cells: string[] }>;
  caption?: string;
  zebra?: boolean;
  headerStyle?: 'accent' | 'plain';
}

/** Server-serialized shape of a `callout` quote block's `content` (mirrors
 *  `quoteCalloutContentSchema` in @breeze/shared/validators/quotes.ts). `html`
 *  is sanitized server-side, same precedent as rich_text. */
export interface QuoteCalloutContent {
  variant: 'info' | 'accent' | 'warn';
  title?: string;
  html: string;
}

export interface QuoteBlock {
  id: string;
  blockType: string;
  content: Record<string, unknown> | null;
  sortOrder: number;
}

export interface QuoteLine {
  id: string;
  blockId?: string | null;
  /** Product/display title; falls back to `description` for legacy lines with no
   *  distinct name (mirrors the web renderer's lineTitle/lineBlurb split). */
  name?: string | null;
  description: string;
  quantity: string;
  unitPrice: string;
  lineTotal: string;
  taxable?: boolean;
  recurrence: string;
  customerVisible: boolean;
  sortOrder: number;
  contractLineType?: 'per_device' | 'per_device_role' | 'per_device_group' | 'per_seat' | null;
  deviceRoles?: string[] | null;
  deviceGroupId?: string | null;
  deviceGroupName?: string | null;
  siteId?: string | null;
  siteName?: string | null;
  includedQuantity?: string | null;
  overageMode?: 'bill' | 'flag' | null;
  overageUnitPrice?: string | null;
  descriptorUnresolved?: boolean;
  /** Server-built relative path to this line's product thumbnail (uploaded image
   *  or its catalog item's), or null when the line has no image. Resolve via
   *  buildPortalApiUrl before use. */
  imageUrl?: string | null;
}

export interface QuoteHeader extends QuoteSummary {
  introNotes?: string | null;
  terms?: string | null;
  subtotal?: string;
  taxRate?: string | null;
  taxTotal?: string;
  oneTimeTotal?: string;
  monthlyRecurringTotal?: string;
  annualRecurringTotal?: string;
  /** Amount invoiced on accept (one-time + one-time tax); derived server-side. */
  dueOnAcceptanceTotal?: string;
  /** Deposit config (persisted); type 'none' or a null amount means no deposit. */
  depositType?: string | null;
  depositAmount?: string | null;
  /** Deposit due at acceptance, or null when no valid deposit is configured. */
  depositDueTotal?: string | null;
  /** Per-category subtotals over customer-visible lines; empty categories omitted. */
  categoryBreakdown?: { category: string; oneTimeTotal: string; monthlyTotal: string; annualTotal: string }[];
  billToName?: string | null;
  sellerSnapshot?: SellerSnapshot | null;
  termsAndConditions?: string | null;
  /** The authored cover page, spread straight from the quote row (jsonb), so
   *  older rows may lack fields — treat a missing showPreparedBy as true. */
  coverPage?: Partial<PublicQuoteCoverPage> | null;
}

export interface QuoteBranding {
  partnerName: string;
  logoUrl: string | null;
  primaryColor: string | null;
  /** The MSP's published support contact, so the PUBLIC proposal page can offer
   *  a prospect a way to reach the company asking them to sign. Optional: older
   *  API responses and fixtures predate these fields. */
  supportEmail?: string | null;
  supportPhone?: string | null;
}

export interface QuoteDetail {
  quote: QuoteHeader & {
    /** Set when a NON-DRAFT revision has replaced this quote. The API withholds
     *  draft successors on purpose — a customer must not learn a revision is
     *  being prepared for them. */
    supersededByQuoteId?: string | null;
    /** When the quote was accepted (either by the customer or on their behalf). */
    acceptedAt?: string | null;
    /** Who recorded the acceptance. The method and reference behind an
     *  'on_behalf' acceptance are the MSP's internal evidence trail and are
     *  never sent to the portal — only the origin is. */
    acceptanceOrigin?: 'customer' | 'on_behalf' | null;
  };
  blocks: QuoteBlock[];
  lines: QuoteLine[];
  /** Optional for API responses that predate the branding field. */
  branding?: QuoteBranding;
  /** The document's resolved language (spec §3.7); absent on API responses that predate it. */
  documentLocale?: string;
  /** Resolved document theme/pageSize (Task 12). Optional: fixtures/older
   *  payloads omit it, which must read as 'classic'. */
  presentation?: QuotePresentation;
  /** Whether the signed-in person is one of the proposal's recipients, the only
   *  people who may accept or decline it. Says nothing about status or expiry.
   *  Absent on API responses that predate it, where the accept route's 403 is
   *  the only answer. */
  canAccept?: boolean;
}

export interface PortalQuoteAcceptResult {
  invoiceId: string;
  /** False when nothing was due on acceptance (only recurring lines): the
   *  invoice is still a draft the customer cannot open. Absent on API responses
   *  that predate it. */
  invoiceIssued?: boolean;
  status: string;
}

export interface PublicAgreementDetail {
  request: {
    id: string;
    status: 'sent' | 'viewed' | 'signed' | 'declined';
    coverMessage: string | null;
    expiresAt: string;            // ISO instant
    effectiveDate: string | null; // YYYY-MM-DD
    signedAt: string | null;      // ISO
    declinedAt: string | null;    // ISO
  };
  template: { name: string; versionNumber: number; sourceType: 'authored' | 'uploaded' };
  /** Server-sanitized agreement HTML (authored templates). */
  html: string | null;
  /** API-relative path '/agreements/public/<token>/file' (uploaded templates). */
  fileUrl: string | null;
  /** API-relative path '/agreements/public/<token>/signed-copy' when THIS link
   *  signed the agreement and its certified copy exists (#10695); null otherwise.
   *  Absent on portal payloads, which download by signedAgreementId instead. */
  signedCopyUrl?: string | null;
  parties: { partnerName: string; orgName: string | null };
  branding: {
    partnerName: string;
    logoUrl: string | null;
    seller: { name: string | null; lines: string[]; phone: string | null; email: string | null; website: string | null } | null;
  };
}

/** Browser-facing URL of an uploaded agreement's file (same-origin, token-scoped). */
export function publicAgreementFilePath(token: string): PublicApiPath {
  return publicApiPath(`/agreements/public/${encodeURIComponent(token)}/file`);
}

/** Browser-facing URL of an uploaded agreement's file for the signed-in portal user. */
export function portalAgreementFilePath(id: string): PublicApiPath {
  return publicApiPath(`/portal/agreements/${encodeURIComponent(id)}/file`);
}

/** Download URL of a signed agreement: the certified PDF (default) or the stored original. */
export function signedAgreementFilePath(documentId: string, copy: 'certified' | 'original' = 'certified'): PublicApiPath {
  return publicApiPath(`/portal/signed-agreements/${encodeURIComponent(documentId)}/file?copy=${copy}`);
}

/** An agreement request still awaiting signature (GET /portal/agreements). */
export interface PortalAgreementSummary {
  id: string;
  name: string;
  templateName: string | null;
  status: 'sent' | 'viewed';
  sentAt: string | null;
  expiresAt: string;
  /** The signed-in user's email is on the recipient list. */
  canSign: boolean;
}

export type PortalAgreementDetail = PublicAgreementDetail & {
  canSign: boolean;
  signedAgreementId: string | null;
  /** The org's zone (org → partner → UTC): format the request's instants in it (#10291). */
  timezone: string;
};

/** GET /portal/agreements and /portal/signed-agreements: rows plus the org zone their instants format in (#10291). */
export interface PortalAgreementListResponse<T> {
  data: T[];
  timezone: string;
}

export interface PortalSignedAgreement {
  id: string;
  name: string;
  templateName: string | null;
  versionNumber: number | null;
  sourceKind: 'quote' | 'request';
  quoteNumber: string | null;
  mime: string;
  byteSize: number;
  signerName: string | null;
  signedAt: string | null;
  acceptanceOrigin: 'customer' | 'on_behalf' | null;
  createdAt: string;
}

export interface PublicQuoteDetail {
  quote: PublicQuoteHeader;
  blocks: QuoteBlock[];
  lines: QuoteLine[];
  branding: QuoteBranding;
  /** The document's resolved language (spec §3.7); absent on API responses that predate it. */
  documentLocale?: string;
  /** Resolved document theme/pageSize (Task 12). Optional: fixtures/older
   *  payloads omit it, which must read as 'classic'. */
  presentation?: QuotePresentation;
  /** #8231: signing goes straight on to card checkout (the partner takes online
   *  payment; automatic-payment clients included). The page still
   *  gates on an amount being due; the server makes the final call on accept. */
  payOnAccept?: boolean;
}

/** #3740: what paying an accepted quote's invoice charges now (deposit-first). */
export interface PublicQuotePayment {
  amount: string;
  currencyCode: string;
  isDeposit: boolean;
  invoiceNumber: string | null;
}

/** GET /quotes/public/:token/payment — the accepted quote's payment step.
 *  `payment` is null when nothing can be paid online. */
export interface PublicQuoteAccepted {
  partnerName: string | null;
  payment: PublicQuotePayment | null;
}

export interface PublicQuoteAcceptResult {
  status: string;
  invoiceNumber: string | null;
  invoiceUrl: string | null;
  checkoutUrl?: string | null;
  payDeferred?: boolean;
  /** Present when payDeferred: the payment step to show in place of the invoice page. */
  payment?: PublicQuotePayment | null;
}

/** The public (token-gated) invoice payload — /invoices/public/:token. A VOID
 *  invoice deliberately carries only identity fields (no amounts), so most
 *  money fields are optional here. */
export interface PublicInvoiceDetail {
  bankAutopay?: BankAutopayOffer | null;
  autopay?: InvoiceAutopayDisclosure | null;
  autopayStatus?: CustomerInvoiceAutopayStatus | null;
  autopayEnrolled?: boolean;
  invoice: {
    id: string;
    invoiceNumber: string | null;
    status: InvoiceStatus;
    /** Present only on the void payload: an updated invoice exists. */
    replaced?: boolean;
    currencyCode?: string;
    issueDate?: string | null;
    dueDate?: string | null;
    subtotal?: string;
    taxRate?: string | null;
    taxTotal?: string;
    total?: string;
    amountPaid?: string;
    balance?: string;
    depositDue?: string | null;
    billToName?: string | null;
    notes?: string | null;
    sellerSnapshot?: SellerSnapshot | null;
    termsAndConditions?: string | null;
    paidAt?: string | null;
    /** #8604: resolved line grouping; 'day' only when dates are on. */
    lineGrouping?: 'entry' | 'day';
    /** Absent on the void payload (identity fields only). */
    displayStatus?: Exclude<InvoiceStatus, 'draft'> | null;
    billToAddress?: SellerSnapshot['address'];
    billToTaxId?: string | null;
    terms?: string | null;
  };
  lines: InvoiceLine[];
  /** Absent on the void payload. */
  documentLocale?: string;
  chargeNow: { amount: string; isDeposit: boolean } | null;
  payable: boolean;
  /** #7824: an autopay collection is in flight (server reservation).
   *  actionRequired: it is waiting on the customer's bank (off-session 3DS). */
  collectionInProgress?: { amount: string; actionRequired?: boolean } | null;
  branding: {
    partnerName: string;
    contactEmail: string | null;
    logoUrl: string | null;
    primaryColor: string | null;
    theme: DocumentThemeId;
    pageSize: DocumentPageSize;
  };
}

export interface Profile {
  id: string;
  orgId: string;
  orgName: string | null;
  organizationId: string;
  organizationName: string;
  email: string;
  name: string | null;
  receiveNotifications: boolean;
  status: string;
}

export interface BrandingConfig {
  id?: string;
  orgId?: string;
  name?: string;
  logoUrl?: string | null;
  faviconUrl?: string | null;
  primaryColor?: string | null;
  secondaryColor?: string | null;
  accentColor?: string | null;
  customDomain?: string | null;
  welcomeMessage?: string | null;
  supportEmail?: string | null;
  supportPhone?: string | null;
  footerText?: string | null;
  customCss?: string | null;
  enableTickets?: boolean;
  enableAssetCheckout?: boolean;
  enableSelfService?: boolean;
  enableDevices?: boolean;
  enablePasswordReset?: boolean;
  enableDashboard?: boolean;
  enableSecurity?: boolean;
  enableBackups?: boolean;
  enableReports?: boolean;
  enableSupportUsage?: boolean;
  enableService?: boolean;
  enableDocuments?: boolean;
  enableLifecycle?: boolean;
  enableHardwareHealth?: boolean;
  enableHardwareInventory?: boolean;
  enablePerformanceMetrics?: boolean;
  enableSoftwareInventory?: boolean;
  enableNetworkVisibility?: boolean;
  /** EDR framework W02 (#8166): MSP turned managed endpoint protection on for this org. */
  enableEdrVisibility?: boolean;
  /** Block hours W04 (#8179): MSP turned the Support hours card on for this org. */
  enableHourBlock?: boolean;
  /** Visibility W05 (#7735): MSP turned sensitive per-host patch detail on for this org. */
  enablePatchDetail?: boolean;
  /** Visibility W06 (#7736): MSP turned sensitive per-host CVE detail on for this org. */
  enableVulnerabilityDetail?: boolean;
  /** Environment visibility W1 (#8775): MSP turned sensitive physical placement (rack and room) on for this org. */
  enablePhysicalPlacement?: boolean;
  /** Trust Center W3d: per-USER capability, not an org flag — true only when the org
   *  turned trust-page editing on AND this portal user is an org-scoped admin
   *  contact. The API re-checks it on every trust-page request. */
  canEditTrustPage?: boolean;
  /** Curated chrome accent key (packages/shared/src/types/portalChromeAccent.ts).
   *  null/unset/unrecognized means the default ('spruce') — nothing to apply. */
  chromeAccent?: string | null;
}

export interface ListParams {
  page?: number;
  limit?: number;
}

function mapPaginatedData<T>(
  response: ApiResponse<{ data: T[]; pagination?: Pagination }>
): PaginatedResult<T> {
  if (!response.data) {
    return {
      error: response.error,
      code: response.code,
      statusCode: response.statusCode,
      headers: response.headers
    };
  }

  return {
    data: response.data.data,
    pagination: response.data.pagination,
    statusCode: response.statusCode,
    headers: response.headers
  };
}

export interface PortalSoftwareItem {
  name: string;
  version: string | null;
  vendor: string | null;
  installDate: string | null;
  lastSeen: string | null;
}
export interface PortalSoftwarePage<T = PortalSoftwareItem> {
  asOf: string;
  dataStatus: 'ok' | 'no_data';
  data: T[];
  pagination: { page: number; limit: number; total: number };
}

export type PortalPatchStatus = 'pending' | 'installed' | 'failed';
export interface PortalPatchSummaryItem {
  title: string;
  severity: string;
  version: string | null;
  kbArticleUrl: string | null;
  pendingDevices: number;
  failedDevices: number;
  installedDevices: number;
  lastCheckedAt: string | null;
}
export interface PortalDevicePatchItem {
  title: string;
  severity: string;
  version: string | null;
  kbArticleUrl: string | null;
  status: PortalPatchStatus;
  installedAt: string | null;
  installedVersion: string | null;
  availableVersion: string | null;
  lastCheckedAt: string | null;
}

export type PortalVulnerabilityStatus = 'open' | 'patched' | 'mitigated' | 'accepted';
export interface PortalVulnerabilitySummaryItem {
  cveId: string;
  description: string;
  severity: string;
  cvssScore: number | null;
  publishedAt: string | null;
  patchAvailable: boolean;
  affectedDevices: number;
}
export interface PortalVulnerabilityFindingItem {
  cveId: string;
  description: string;
  severity: string;
  cvssScore: number | null;
  publishedAt: string | null;
  patchAvailable: boolean;
  status: PortalVulnerabilityStatus;
  detectedAt: string;
  resolvedAt: string | null;
  deviceId: string;
  deviceName: string;
}

// Customer work approval (#8200): staff ask the customer to approve extra or
// after-hours work on a ticket. Dates arrive as ISO strings.
export type PortalApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

export interface PortalApproval {
  id: string;
  ticketId: string;
  ticketNumber: string;
  ticketSubject: string;
  trigger: 'budget' | 'after_hours';
  status: PortalApprovalStatus;
  revision: number;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decisionOrigin: 'customer' | 'on_behalf' | null;
  /** Staff message to the customer. */
  message: string | null;
  ask: {
    minutes: number | null;
    amount: string | null;
    currencyCode: string | null;
    coverageStartsAt: string | null;
    coverageEndsAt: string | null;
  };
  snapshot: {
    budgetMinutes: number | null;
    consumedMinutes: number | null;
    budgetAmount: string | null;
    consumedAmount: string | null;
  };
  role: 'approver' | 'notify';
  canDecide: boolean;
}

export interface PortalApprovalDecisionBody {
  /** The revision the customer was looking at; the API refuses a stale one. */
  revision: number;
  signerName: string;
  note?: string;
}

export interface PortalApprovalDecisionResult {
  status: 'approved' | 'denied';
  releasedEntryCount: number;
  stillHeldEntryCount: number;
}

export const portalApi = {
  getVulnerabilitySummary: (params: ListParams & { status?: PortalVulnerabilityStatus } = {}, config: ApiRequestConfig = {}): Promise<ApiResponse<PortalSoftwarePage<PortalVulnerabilitySummaryItem>>> =>
    apiGet<PortalSoftwarePage<PortalVulnerabilitySummaryItem>>('/portal/vulnerabilities/summary' + buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50, status: params.status ?? 'open' }), config),
  getVulnerabilityFindings: (params: ListParams & { status?: PortalVulnerabilityStatus; deviceId?: string } = {}, config: ApiRequestConfig = {}): Promise<ApiResponse<PortalSoftwarePage<PortalVulnerabilityFindingItem>>> =>
    apiGet<PortalSoftwarePage<PortalVulnerabilityFindingItem>>('/portal/vulnerabilities/findings' + buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50, status: params.status ?? 'open', deviceId: params.deviceId }), config),
  getPatchSummary: (params: ListParams = {}, config: ApiRequestConfig = {}): Promise<ApiResponse<PortalSoftwarePage<PortalPatchSummaryItem>>> =>
    apiGet<PortalSoftwarePage<PortalPatchSummaryItem>>('/portal/patches/summary' + buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 }), config),
  getDevicePatches: (deviceId: string, params: ListParams = {}, config: ApiRequestConfig = {}): Promise<ApiResponse<PortalSoftwarePage<PortalDevicePatchItem>>> =>
    apiGet<PortalSoftwarePage<PortalDevicePatchItem>>('/portal/patches/devices/' + encodeURIComponent(deviceId) + buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 }), config),
  getSoftwareSummary: (params: ListParams = {}, config: ApiRequestConfig = {}): Promise<ApiResponse<PortalSoftwarePage>> =>
    apiGet<PortalSoftwarePage>('/portal/software/summary' + buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 }), config),
  getDeviceSoftware: (deviceId: string, params: ListParams = {}, config: ApiRequestConfig = {}): Promise<ApiResponse<PortalSoftwarePage>> =>
    apiGet<PortalSoftwarePage>('/portal/software/devices/' + encodeURIComponent(deviceId) + buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 }), config),

  getDevices: async (
    params: ListParams = {},
    config: ApiRequestConfig = {}
  ): Promise<PaginatedResult<EnrichedPortalDevice>> => {
    const query = buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 });
    return mapPaginatedData(
      await getList<{
        data: EnrichedPortalDevice[];
        pagination: Pagination;
      }>(`/portal/devices${query}`, config)
    );
  },

  getApprovals: async (
    config: ApiRequestConfig = {},
    options: { pendingOnly?: boolean } = {}
  ): Promise<ApiResponse<{ data: PortalApproval[] }>> => {
    const query = buildQueryString({ status: options.pendingOnly ? 'pending' : undefined });
    return getList<{ data: PortalApproval[] }>(`/portal/approvals${query}`, config);
  },

  approveApproval: async (
    id: string,
    body: PortalApprovalDecisionBody,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PortalApprovalDecisionResult }>> => {
    return apiPost<{ data: PortalApprovalDecisionResult }>(
      `/portal/approvals/${encodeURIComponent(id)}/approve`,
      body,
      config
    );
  },

  denyApproval: async (
    id: string,
    body: PortalApprovalDecisionBody,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PortalApprovalDecisionResult }>> => {
    return apiPost<{ data: PortalApprovalDecisionResult }>(
      `/portal/approvals/${encodeURIComponent(id)}/deny`,
      body,
      config
    );
  },

  getTickets: async (
    params: ListParams = {},
    config: ApiRequestConfig = {}
  ): Promise<PaginatedResult<TicketSummary>> => {
    const query = buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 });
    const response = await getList<{ data: TicketSummary[]; pagination: Pagination }>(
      `/portal/tickets${query}`,
      config
    );
    return mapPaginatedData(response);
  },

  getTicket: async (
    id: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<PortalTicketDetailResult>> => {
    // A merged tombstone answers top-level `{ merged: true, mergedInto, mergedAt,
    // survivorDeleted? }` with no `ticket` key (#8972).
    type Body =
      | { ticket: TicketDetails; merged?: undefined }
      | { merged: true; mergedInto?: PortalMergedTicket['mergedInto']; mergedAt?: string | null; survivorDeleted?: boolean };
    const response = await apiGet<Body>(`/portal/tickets/${id}`, config);
    if (!response.data) {
      return {
        error: response.error,
        code: response.code,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    const body = response.data;
    if (body.merged === true) {
      return {
        data: {
          merged: true,
          mergedInto: body.mergedInto ?? null,
          mergedAt: body.mergedAt ?? null,
          survivorDeleted: body.survivorDeleted === true,
        },
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    return {
      data: body.ticket,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  // Portal-visible intake forms for the session org (allowlist + showInPortal
  // resolved server-side). Returns [] on any failure so callers can silently
  // degrade to the legacy free-text form.
  getTicketForms: async (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<PortalTicketForm[]>> => {
    const response = await apiGet<{ data: PortalTicketForm[] }>('/portal/tickets/forms', config);
    if (!response.data) {
      return {
        error: response.error,
        code: response.code,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    return {
      data: response.data.data,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  createTicket: async (
    data: CreateTicketInput,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<CreatedPortalTicket>> => {
    const response = await apiPost<{ ticket: CreatedPortalTicket }>(
      '/portal/tickets',
      data,
      config
    );
    if (!response.data) {
      return {
        error: response.error,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    return {
      data: response.data.ticket,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  /** Customer reply on their own ticket. The API (POST /portal/tickets/:id/comments)
   *  only accepts comments on tickets the session's portal user submitted, caps
   *  content at 5,000 chars, and returns the created public comment. */
  addTicketComment: async (
    ticketId: string,
    content: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<TicketComment>> => {
    const response = await apiPost<{ comment: TicketComment }>(
      `/portal/tickets/${ticketId}/comments`,
      { content },
      config
    );
    if (!response.data) {
      return {
        error: response.error,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }
    return {
      data: response.data.comment,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  getAssets: async (
    params: ListParams = {},
    config: ApiRequestConfig = {}
  ): Promise<PaginatedResult<Asset>> => {
    const query = buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 });
    const response = await getList<{ data: Asset[]; pagination: Pagination }>(
      `/portal/assets${query}`,
      config
    );
    return mapPaginatedData(response);
  },

  getInvoices: async (
    params: ListParams = {},
    config: ApiRequestConfig = {}
  ): Promise<PaginatedResult<InvoiceSummary>> => {
    const query = buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 50 });
    const response = await getList<{ data: InvoiceSummary[]; pagination: Pagination }>(
      `/portal/invoices${query}`,
      config
    );
    return mapPaginatedData(response);
  },

  getInvoice: async (
    id: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<InvoiceDetail>> => {
    return apiGet<InvoiceDetail>(`/portal/invoices/${id}`, config);
  },

  payInvoice: async (id: string, config: ApiRequestConfig = {}, autopay?: SaveForAutopayInput | BankPayInput): Promise<ApiResponse<InvoicePayResult>> =>
    apiPost<InvoicePayResult>(`/portal/invoices/${id}/pay`, autopay, config),

  // Cancel an autopay payment that is waiting on bank authentication so the
  // customer can pay on-session (same effect as the emailed confirm link).
  releaseAutopayConfirmation: async (id: string): Promise<ApiResponse<AutopayConfirmationRelease>> =>
    apiPost<AutopayConfirmationRelease>(`/portal/invoices/${encodeURIComponent(id)}/autopay-confirmation`, {}),

  // Verify-on-return: settle the Checkout session server-side after the customer
  // lands back on the invoice (success_url carries the session id). Idempotent — the
  // reconcile sweep is the eventual backstop if this is skipped/fails.
  settleInvoice: async (
    id: string,
    sessionId: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ settled: boolean; invoiceId?: string }>> => {
    return apiPost<{ settled: boolean; invoiceId?: string }>(
      `/portal/invoices/${id}/settle`,
      { sessionId },
      config
    );
  },

  getProfile: async (config: ApiRequestConfig = {}): Promise<ApiResponse<Profile>> => {
    const response = await apiGet<{ user: Profile }>('/portal/profile', config);
    if (!response.data) {
      return {
        error: response.error,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    return {
      data: response.data.user,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  updateProfile: async (
    data: { name?: string; receiveNotifications?: boolean },
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<Profile>> => {
    const response = await apiPatch<{ user: Profile }>('/portal/profile', data, config);
    if (!response.data) {
      return {
        error: response.error,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    return {
      data: response.data.user,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  changePassword: (
    data: { currentPassword: string; newPassword: string },
    config: ApiRequestConfig = {}
  ) => apiPost<{ success: boolean; message?: string }>('/portal/profile/password', data, config),

  getBranding: async (config: ApiRequestConfig = {}): Promise<ApiResponse<BrandingConfig>> => {
    const response = await apiGet<{ branding: BrandingConfig }>('/portal/branding', config);
    if (!response.data) {
      return {
        error: response.error,
        // `code` (sweep 2026-09-08 G5-6) used to be dropped here — the
        // account-disabled 403's code never reached loadPortalBranding, so
        // the middleware's login-redirect guard had no way to tell a disabled
        // account apart from any other branding-load failure.
        code: response.code,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    return {
      data: response.data.branding,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  // Public (unauthenticated) branding lookup by custom domain / forwarded host —
  // used for the anonymous landing/redirect path before a portal session exists.
  getBrandingByDomain: async (
    domain: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<BrandingConfig>> => {
    const response = await apiGet<{ branding: BrandingConfig }>(
      `/portal/branding/${encodeURIComponent(domain)}`,
      config
    );
    if (!response.data) {
      return {
        error: response.error,
        code: response.code,
        statusCode: response.statusCode,
        headers: response.headers
      };
    }

    return {
      data: response.data.branding,
      statusCode: response.statusCode,
      headers: response.headers
    };
  },

  getQuotes: async (
    params: ListParams = {},
    config: ApiRequestConfig = {}
  ): Promise<PaginatedResult<QuoteSummary>> => {
    const query = buildQueryString({ page: params.page ?? 1, limit: params.limit ?? 200 });
    const response = await getList<{ data: QuoteSummary[]; pagination: Pagination }>(
      `/portal/quotes${query}`,
      config
    );
    return mapPaginatedData(response);
  },

  getQuote: async (
    id: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: QuoteDetail }>> => {
    return apiGet<{ data: QuoteDetail }>(`/portal/quotes/${id}`, config);
  },

  acceptQuote: async (
    id: string,
    signerName?: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PortalQuoteAcceptResult }>> => {
    return apiPost<{ data: PortalQuoteAcceptResult }>(
      `/portal/quotes/${id}/accept`,
      signerName ? { signerName } : {},
      config
    );
  },

  declineQuote: async (
    id: string,
    reason: string | undefined,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: { status: string } }>> => {
    return apiPost<{ data: { status: string } }>(
      `/portal/quotes/${id}/decline`,
      { reason },
      config
    );
  },

  // Mint a Stripe checkout link for an accepted (converted) quote's invoice.
  payQuote: async (
    id: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: { url: string } }>> => {
    return apiPost<{ data: { url: string } }>(`/portal/quotes/${id}/pay`, undefined, config);
  },

  // Public, token-gated proposal access for prospects without a portal account.
  // These hit /quotes/public/* (NOT /portal/*) — no auth cookie required.
  getPublicQuote: async (
    token: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PublicQuoteDetail }>> => {
    return apiGet<{ data: PublicQuoteDetail }>(
      `/quotes/public/${encodeURIComponent(token)}`,
      config
    );
  },

  acceptPublicQuote: async (
    token: string,
    signerName: string,
    signerEmail?: string
  ): Promise<ApiResponse<{ data: PublicQuoteAcceptResult }>> => {
    return apiPost<{ data: PublicQuoteAcceptResult }>(
      `/quotes/public/${encodeURIComponent(token)}/accept`,
      { signerName, signerEmail },
      { redirectOnUnauthorized: false }
    );
  },

  // #3740: an accepted quote's link still reaches its invoice's payment (and
  // only that), including after accepting spent the link.
  getPublicQuotePayment: async (
    token: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PublicQuoteAccepted }>> => {
    return apiGet<{ data: PublicQuoteAccepted }>(
      `/quotes/public/${encodeURIComponent(token)}/payment`,
      { ...config, redirectOnUnauthorized: false }
    );
  },

  payPublicQuote: async (token: string): Promise<ApiResponse<{ data: { url: string } }>> =>
    apiPost<{ data: { url: string } }>(`/quotes/public/${encodeURIComponent(token)}/pay`, {}, { redirectOnUnauthorized: false }),

  declinePublicQuote: async (
    token: string,
    reason?: string
  ): Promise<ApiResponse<{ data: { status: string } }>> => {
    return apiPost<{ data: { status: string } }>(
      `/quotes/public/${encodeURIComponent(token)}/decline`,
      { reason },
      { redirectOnUnauthorized: false }
    );
  },

  getAgreements: async (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<PortalAgreementListResponse<PortalAgreementSummary>>> => {
    return apiGet<PortalAgreementListResponse<PortalAgreementSummary>>('/portal/agreements', config);
  },

  getAgreement: async (
    id: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PortalAgreementDetail }>> => {
    return apiGet<{ data: PortalAgreementDetail }>(`/portal/agreements/${encodeURIComponent(id)}`, config);
  },

  acceptAgreement: async (
    id: string,
    signerName: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: { status: 'signed'; signedAt: string; signedAgreementId: string } }>> => {
    return apiPost<{ data: { status: 'signed'; signedAt: string; signedAgreementId: string } }>(
      `/portal/agreements/${encodeURIComponent(id)}/accept`,
      { signerName },
      config
    );
  },

  declineAgreement: async (
    id: string,
    reason?: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: { status: 'declined' } }>> => {
    return apiPost<{ data: { status: 'declined' } }>(
      `/portal/agreements/${encodeURIComponent(id)}/decline`,
      { reason },
      config
    );
  },

  getSignedAgreements: async (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<PortalAgreementListResponse<PortalSignedAgreement>>> => {
    return apiGet<PortalAgreementListResponse<PortalSignedAgreement>>('/portal/signed-agreements', config);
  },

  // Public, token-gated agreement signing (no portal account). Hits
  // /agreements/public/* (NOT /portal/*): a 401 must never bounce to login.
  getPublicAgreement: async (
    token: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PublicAgreementDetail }>> => {
    return apiGet<{ data: PublicAgreementDetail }>(
      `/agreements/public/${encodeURIComponent(token)}`,
      config
    );
  },

  acceptPublicAgreement: async (
    token: string,
    signerName: string,
    signerEmail: string
  ): Promise<ApiResponse<{ data: { status: 'signed'; signedAt: string } }>> => {
    return apiPost<{ data: { status: 'signed'; signedAt: string } }>(
      `/agreements/public/${encodeURIComponent(token)}/accept`,
      { signerName, signerEmail },
      { redirectOnUnauthorized: false }
    );
  },

  declinePublicAgreement: async (
    token: string,
    reason?: string
  ): Promise<ApiResponse<{ data: { status: 'declined' } }>> => {
    return apiPost<{ data: { status: 'declined' } }>(
      `/agreements/public/${encodeURIComponent(token)}/decline`,
      { reason },
      { redirectOnUnauthorized: false }
    );
  },

  // Public, token-gated invoice access — the durable no-login view-and-pay link.
  // These hit /invoices/public/* (NOT /portal/*): no auth cookie, and a 401 must
  // never bounce an anonymous customer to the portal login.
  getPublicInvoice: async (
    token: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<{ data: PublicInvoiceDetail }>> => {
    return apiGet<{ data: PublicInvoiceDetail }>(
      `/invoices/public/${encodeURIComponent(token)}`,
      config
    );
  },

  // Public trust pages (spec trust-center §8): anonymous, no auth redirect.
  getTrustCard: async (partnerSlug: string, orgSlug: string | null, config: ApiRequestConfig = {}) =>
    apiGet<{ data: TrustCard }>(`/trust/card/${encodeURIComponent(partnerSlug)}${orgSlug ? `/${encodeURIComponent(orgSlug)}` : ''}`, { redirectOnUnauthorized: false, ...config }),
  getTrustPage: async (partnerSlug: string, orgSlug: string | null, config: ApiRequestConfig = {}) =>
    apiGet<{ data: TrustPageResponse }>(`/trust/public/${encodeURIComponent(partnerSlug)}${orgSlug ? `/${encodeURIComponent(orgSlug)}` : ''}`, { redirectOnUnauthorized: false, ...config }),
  getTrustPreview: async (token: string, config: ApiRequestConfig = {}) =>
    apiGet<{ data: TrustPageResponse }>(`/trust/public/preview/${encodeURIComponent(token)}`, { redirectOnUnauthorized: false, ...config }),

  payPublicInvoice: async (token: string, autopay?: SaveForAutopayInput | BankPayInput): Promise<ApiResponse<{ data: InvoicePayResult }>> =>
    apiPost<{ data: InvoicePayResult }>(`/invoices/public/${encodeURIComponent(token)}/pay`, autopay ?? {}, { redirectOnUnauthorized: false }),

  releasePublicAutopayConfirmation: async (token: string): Promise<ApiResponse<{ data: AutopayConfirmationRelease }>> =>
    apiPost<{ data: AutopayConfirmationRelease }>(`/invoices/public/${encodeURIComponent(token)}/autopay-confirmation`, {}, { redirectOnUnauthorized: false }),

  // Checkout verify-on-return WITHOUT the invoice token: exchanges the Stripe
  // session id for settlement + the canonical public page url (the return urls
  // deliberately carry no bearer token — see the API route).
  settlePublicReturn: async (
    sessionId: string
  ): Promise<ApiResponse<{ data: { settled: boolean; publicUrl: string | null } }>> => {
    return apiPost<{ data: { settled: boolean; publicUrl: string | null } }>(
      '/invoices/public/settle-return',
      { sessionId },
      { redirectOnUnauthorized: false }
    );
  },

  // W04 — portal dashboard
  getDashboard: (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<DashboardDto>> =>
    apiGet<DashboardDto>('/portal/dashboard', config),

  // ---- W05 — security ----
  getSecurityOverview: (
    days = 30,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<SecurityOverviewDto>> =>
    apiGet<SecurityOverviewDto>(
      `/portal/security/overview${buildQueryString({ days })}`,
      config
    ),

  getSecurityDevices: (
    params: ListParams = {},
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<SecurityDevicesDto>> =>
    apiGet<SecurityDevicesDto>(
      `/portal/security/devices${buildQueryString({
        page: params.page ?? 1,
        limit: params.limit ?? 50
      })}`,
      config
    ),

  // W06 — backups
  getBackupOverview: (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<BackupOverviewDto>> =>
    apiGet<BackupOverviewDto>('/portal/backups/overview', config),

  getBackupDevices: (
    params: ListParams = {},
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<BackupDevicesDto>> =>
    apiGet<BackupDevicesDto>(
      `/portal/backups/devices${buildQueryString({
        page: params.page ?? 1,
        limit: params.limit ?? 50,
      })}`,
      config
    ),

  // #6640 — network visibility overview
  getNetworkOverview: (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<NetworkOverviewDto>> =>
    apiGet<NetworkOverviewDto>('/portal/network/overview', config),

  // #7025 — sites that own portal-visible assets, for the Site filter.
  getNetworkSites: (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<NetworkSitesDto>> =>
    apiGet<NetworkSitesDto>('/portal/network/sites', config),

  // #6641 — per-asset list.
  getNetworkAssets: (
    params: NetworkAssetsParams = {},
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<NetworkAssetsDto>> =>
    getList<NetworkAssetsDto>(
      `/portal/network/assets${buildQueryString({
        page: params.page ?? 1,
        limit: params.limit ?? 50,
        siteId: params.siteId,
        assetType: params.assetType,
        status: params.status,
      })}`,
      config
    ),

  // ---------------------------------------------------------------------------
  // W08 — support usage
  // ---------------------------------------------------------------------------
  getSupportUsage: (
    month?: string,
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<SupportUsageDto>> =>
    apiGet<SupportUsageDto>(
      `/portal/tickets/usage${buildQueryString({ month })}`,
      config
    ),

  // Block hours W04 (#8179): read-only prepaid-hours balance. Only called
  // when branding.enableHourBlock is true (see pages/tickets/index.astro).
  getHourBlock: (
    config: ApiRequestConfig = {}
  ): Promise<ApiResponse<PortalHourBlockResponse>> =>
    apiGet<PortalHourBlockResponse>('/portal/support-usage/hour-block', config),

  // W10 — customer reports
  getReportRuns: async (
    params: ListParams = {},
    config: ApiRequestConfig = {},
  ): Promise<PortalRunsResult> => {
    const query = buildQueryString({
      page: params.page ?? 1,
      limit: params.limit ?? 20,
    });
    const response = await getList<PortalRunsDto>(
      `/portal/reports/runs${query}`,
      config,
    );
    return {
      ...mapPaginatedData(response),
      timezone: response.data?.timezone,
    };
  },

  generateReport: async (
    type:
      | 'security_compliance_posture'
      | 'executive_summary'
      | 'hardware_lifecycle',
    config: ApiRequestConfig = {},
  ): Promise<ApiResponse<PortalRunDto>> => {
    const response = await apiPost<{ data: PortalRunDto }>(
      '/portal/reports/generate',
      { type },
      config,
    );
    if (!response.data) {
      return {
        error: response.error,
        code: response.code,
        errorData: response.errorData,
        statusCode: response.statusCode,
        headers: response.headers,
      };
    }
    return {
      data: response.data.data,
      statusCode: response.statusCode,
      headers: response.headers,
    };
  },

  reportArtifactUrl: (
    runId: string,
    format: 'pdf' | 'csv',
  ): PublicApiPath =>
    publicApiPath(`/portal/reports/runs/${runId}/${format}`),

  getHardwareLifecycleLatest: (
    config: ApiRequestConfig = {},
  ): Promise<ApiResponse<HardwareLifecyclePortalLatestDto>> =>
    apiGet<HardwareLifecyclePortalLatestDto>(
      '/portal/reports/lifecycle/latest',
      config,
    ),

  // W04 — service deliverables
  getService: (
    config: ApiRequestConfig = {},
  ): Promise<ApiResponse<PortalServiceOverviewDto>> =>
    apiGet<PortalServiceOverviewDto>('/portal/service', config),

  getServiceOccurrences: (
    deliverableId: string,
    config: ApiRequestConfig = {},
  ): Promise<ApiResponse<PortalOccurrencesDto>> =>
    apiGet<PortalOccurrencesDto>(
      `/portal/service/${encodeURIComponent(deliverableId)}/occurrences`,
      config,
    ),

  getDocuments: (
    config: ApiRequestConfig = {},
  ): Promise<ApiResponse<PortalDocumentsDto>> =>
    apiGet<PortalDocumentsDto>('/portal/documents', config),

  // A browser-navigable path, not a fetch: the session cookie authenticates the
  // download and the API streams the bytes. Never a signed object-store URL
  // (spec §8).
  documentContentUrl: (documentId: string): PublicApiPath =>
    publicApiPath(`/portal/documents/${documentId}/content`),
};

export interface TrustCard { title: string; orgName: string; logoUrl: string | null; primaryColor: string | null; managedByName: string | null; summaryLine: string; publishedAt: string; lastEvaluatedAt: string | null; stale: boolean; searchIndexable: boolean; locale: string; controlsShown: number; catalogTotal: number; controlsMet: number }
export interface TrustPageResponse { payload: TrustPagePublicPayloadAny; lastEvaluatedAt: string | null; stale: boolean; preview?: boolean }

export const trustBadgePath = (p: string, o: string): PublicApiPath => publicApiPath(`/trust/public/${encodeURIComponent(p)}/${encodeURIComponent(o)}/badge.svg`);
/** `o` null = the partner-home page, which has its own document route (/trust/public/:partnerSlug/documents/:id). */
export const trustDocumentPath = (p: string, o: string | null, id: string): PublicApiPath =>
  publicApiPath(`/trust/public/${encodeURIComponent(p)}${o ? `/${encodeURIComponent(o)}` : ''}/documents/${encodeURIComponent(id)}`);
