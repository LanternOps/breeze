import { createHmac, timingSafeEqual } from 'crypto';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { getDomain } from 'tldts';
import { zValidator } from '../../lib/validation';
import {
  authMiddleware,
  dbAccessContextFromAuth,
  requireMfa,
  requirePermission,
  requireScope,
  type AuthContext,
} from '../../middleware/auth';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { buildAdminConsentUrl, isM365TenantId } from '../../services/c2cM365';
import { writeAuditEvent, writeRouteAudit } from '../../services/auditEvents';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../../services/partnerWideAccess';
import { PERMISSIONS } from '../../services/permissions';
import { captureException } from '../../services/sentry';
import {
  createAdminConsentSession,
  createIdentityVerificationSession,
  consumeConsentSession,
  hashTenantHint,
  type ConsentSession,
} from '../../services/ticketMailbox/consentSessionService';
import {
  bindVerifiedTenant,
  createGmailConnection,
  createPendingConnection,
  disableConnection,
  getMailboxConnection,
  isMailboxConnectionSnapshotCurrent,
  listMailboxConnections,
  MAILBOX_VERIFICATION_FAILED,
  markPendingConsentFailed,
  probeMailbox,
  rebaselineImapCursor,
  refreshErrorReason,
  restoreVerifiedConnection,
  setConnectedMailboxStatus,
  updateGmailHandling,
  updateTrustedArcSealers,
  type MailboxConnection,
} from '../../services/ticketMailbox/connectionService';
import {
  HANDLED_LABEL_MAX_LENGTH,
  isUsableHandledLabelName,
} from '../../services/ticketMailbox/handledLabel';
import {
  buildMicrosoftAuthorizationUrl,
  exchangeMicrosoftAuthorizationCode,
  hasMailboxConsentAdminRole,
  checkMailboxConsentAdminRoleViaGraph,
  MicrosoftIdentityVerificationError,
  verifyMicrosoftAdminIdToken,
} from '../../services/ticketMailbox/microsoftIdentity';
import {
  getMailboxCallbackUri,
  getMailboxPlatformConfig,
} from '../../services/ticketMailbox/mailboxToken';
import { ERROR_CODES } from '@breeze/shared';
import { connectImapMailbox } from '../../services/ticketMailbox/imapConnection';
import { isImapAvailable } from '../../services/ticketMailbox/imapDestination';
import { ImapProbeError } from '../../services/ticketMailbox/imapMailboxClient';
import { HostNotAllowedError } from '../../services/urlSafety';
import { getActiveSecretEncryptionKeyId, isEncryptedSecret } from '../../services/secretCrypto';

const partnerScopes = requireScope('partner', 'system');
const requireMailboxRead = requirePermission(
  PERMISSIONS.TICKET_MAILBOX_READ.resource,
  PERMISSIONS.TICKET_MAILBOX_READ.action,
);
const requireMailboxAdmin = requirePermission(
  PERMISSIONS.TICKET_MAILBOX_ADMIN.resource,
  PERMISSIONS.TICKET_MAILBOX_ADMIN.action,
);

const STATE_COOKIE = 'ticket_mailbox_oauth_state';
const STATE_TTL_SECONDS = 10 * 60;
const LABEL = 'ticket-mailbox-oauth';
type CallbackPhase = ConsentSession['phase'];
type BrowserBinding = { phase: CallbackPhase; tenantHint: string | null };

const connectBody = z.object({
  mailboxAddress: z.string().email(),
  displayName: z.string().max(120).optional(),
});

const imapConnectBody = z.object({
  mailboxAddress: z.string().trim().email().max(254),
  host: z.string().trim().min(1).max(254),
  username: z.string().min(1).max(512),
  password: z.string().min(1).max(1024).refine((password) => !isEncryptedSecret(password), 'Enter the original IMAP app password.'),
  folder: z.string().trim().min(1).max(512).default('INBOX'),
});
const gmailConnectBody = z.object({
  orgId: z.string().uuid(),
  mailboxAddress: z.string().email(),
  displayName: z.string().max(120).optional(),
});
const callbackQuery = z.object({
  state: z.string().min(1),
  tenant: z.string().optional(),
  admin_consent: z.string().optional(),
  code: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});
const idParam = z.object({ id: z.string().uuid() });
// Per-mailbox Gmail "mark handled" (#7949). label null (or blank) = off.
const gmailHandlingBody = z.object({
  label: z.string().max(HANDLED_LABEL_MAX_LENGTH * 4).nullable(),
  archive: z.boolean(),
}).strict();

// Trusted ARC sealers (#10862): lowercase domains as they appear in an ARC-Seal's d=.
const ARC_SEALER_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
// Mail providers that seal every customer's mail with one shared d=: trusting one
// would trust mail any of their customers can send, so it is never a gateway here.
// Exchange's own seal (d=microsoft.com) sits on the same chain as the gateway's,
// which makes it the easy wrong value to copy.
const SHARED_PROVIDER_SEALERS = new Set([
  'microsoft.com', 'outlook.com', 'office365.com', 'onmicrosoft.com',
  'google.com', 'gmail.com', 'googlemail.com',
]);
const trustedArcSealersBody = z.object({
  sealers: z.array(
    z.string().max(253).regex(ARC_SEALER_RE).refine(
      // getDomain is null for a public suffix or an IP: nobody's sealing domain, and
      // a mistake here would mean trusting more than one operator.
      (sealer) => getDomain(sealer, { allowPrivateDomains: true }) !== null,
      'Must be a domain name',
    ).refine(
      (sealer) => !SHARED_PROVIDER_SEALERS.has(getDomain(sealer, { allowPrivateDomains: true }) ?? sealer),
      'A mail provider\'s shared sealing domain cannot be a trusted gateway',
    ),
  ).max(10).refine((sealers) => new Set(sealers).size === sealers.length, 'Duplicate sealer'),
}).strict();

type CallbackQuery = z.infer<typeof callbackQuery>;

/**
 * Why a callback was turned away before any session work (#6936). A fixed enum:
 * the settings card maps each code to a message, and nothing from the
 * (untrusted) query string is ever reflected into the redirect.
 *  - binding_mismatch: the HttpOnly browser-binding cookie is missing or does
 *    not match the state. In practice the browser left on one host/scheme and
 *    Microsoft sent it back to another (PUBLIC_APP_URL vs the URL the user
 *    browsed), or third-party/strict cookie settings dropped it.
 *  - invalid_callback: the query is malformed or mixes fields.
 *  - expired: the state is unknown, already used, or past its TTL.
 */
export type CallbackRejectReason = 'binding_mismatch' | 'invalid_callback' | 'expired';

function rejectCallback(c: Context, reason: CallbackRejectReason, phase?: CallbackPhase): Response {
  // No DB write and no audit: the state is untrusted on every path that lands
  // here, so it must not be allowed to mutate (or even look up) a connection.
  // An abandoned row is surfaced by the list read instead (consentExpired).
  // The stdout line is for self-hosters without Sentry (`docker logs`); the
  // phase comes from the verified binding cookie, never from the query.
  console.warn('[ticketMailbox] consent callback rejected', { reason, ...(phase ? { phase } : {}) });
  return c.redirect(`/settings/ticketing?ticketMailbox=error&reason=${reason}#email`);
}

/**
 * Sanitized stdout context for a consent-callback failure. `step` names where
 * it failed; the other fields are allow-listed shapes only. Never tokens,
 * codes, state, nonce, cookies, query tenant hints or raw Microsoft text.
 */
type CallbackFailureDiag = {
  step:
    | 'provider_error'
    | 'platform_not_configured'
    | 'connection_lookup'
    | 'attempt_replaced'
    | 'identity_session_setup'
    | 'session_incomplete'
    | 'admin_role_check'
    | 'mailbox_probe'
    | 'tenant_binding'
    | 'identity_verification'
    | 'unexpected_error';
  providerError?: string;
  aadsts?: string;
  errorName?: string;
};

const PROVIDER_ERROR_CODE = /^[a-z_]{1,64}$/;
const AADSTS_CODE = /\bAADSTS\d{4,7}\b/;
const ERROR_CLASS_NAME = /^[A-Za-z]{1,64}$/;

/** Microsoft's OAuth `error` code (strict pattern) plus the bare AADSTS number
 * from `error_description`. The description text itself is never logged. */
function providerErrorDiag(query: CallbackQuery): CallbackFailureDiag {
  const aadsts = query.error_description?.match(AADSTS_CODE)?.[0];
  return {
    step: 'provider_error',
    providerError: query.error && PROVIDER_ERROR_CODE.test(query.error) ? query.error : 'unrecognized',
    ...(aadsts ? { aadsts } : {}),
  };
}

function errorClassName(error: unknown): string {
  return error instanceof Error && ERROR_CLASS_NAME.test(error.name) ? error.name : 'Error';
}
type CallbackIntent =
  | { kind: 'admin_success'; tenantHint: string }
  | { kind: 'identity_success'; code: string }
  | { kind: 'provider_error' };

function resolvePartnerId(
  auth: Pick<AuthContext, 'scope' | 'partnerId'>,
): { partnerId: string } | { error: string; status: 403 } {
  if ((auth.scope === 'partner' || auth.scope === 'system') && auth.partnerId) {
    return { partnerId: auth.partnerId };
  }
  return {
    error: 'Partner context required to manage ticket mailbox connections',
    status: 403,
  };
}

function signingSecret(): string | null {
  return process.env.APP_ENCRYPTION_KEY?.trim()
    || process.env.SECRET_ENCRYPTION_KEY?.trim()
    || process.env.SESSION_SECRET?.trim()
    || process.env.JWT_SECRET?.trim()
    || (process.env.NODE_ENV === 'production'
      ? null
      : 'test-only-ticket-mailbox-oauth-state-secret');
}

function hmac(value: string): string | null {
  const secret = signingSecret();
  return secret
    ? createHmac('sha256', secret).update(`${LABEL}-cookie:${value}`).digest('base64url')
    : null;
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function bindingCookieValue(
  phase: CallbackPhase,
  state: string,
  tenantHint: string | null = null,
): string | null {
  if (phase === 'identity_verification' && !tenantHint) return null;
  const normalizedTenant = tenantHint?.trim().toLowerCase() ?? null;
  if (normalizedTenant && !isM365TenantId(normalizedTenant)) return null;
  const signedPayload = normalizedTenant
    ? `${phase}:${state}:${normalizedTenant}`
    : `${phase}:${state}`;
  const signature = hmac(signedPayload);
  if (!signature) return null;
  return normalizedTenant
    ? `${phase}.${normalizedTenant}.${signature}`
    : `${phase}.${signature}`;
}

function readBrowserBinding(c: Context, state: string): BrowserBinding | null {
  const presented = getCookie(c, STATE_COOKIE);
  if (!presented) return null;
  const parts = presented.split('.');
  if (parts[0] === 'admin_consent' && parts.length === 2) {
    const expected = bindingCookieValue('admin_consent', state);
    if (expected && constantTimeEqual(presented, expected)) {
      return { phase: 'admin_consent', tenantHint: null };
    }
  }
  if (parts[0] === 'identity_verification' && parts.length === 3) {
    const tenantHint = parts[1]?.toLowerCase() ?? '';
    const expected = bindingCookieValue('identity_verification', state, tenantHint);
    if (expected && constantTimeEqual(presented, expected)) {
      return { phase: 'identity_verification', tenantHint };
    }
  }
  return null;
}

function setBindingCookie(
  c: Context,
  phase: CallbackPhase,
  state: string,
  tenantHint: string | null = null,
): boolean {
  const value = bindingCookieValue(phase, state, tenantHint);
  if (!value) return false;
  setCookie(c, STATE_COOKIE, value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Lax',
    path: '/',
    maxAge: STATE_TTL_SECONDS,
  });
  return true;
}

function parseCallbackIntent(phase: CallbackPhase, query: CallbackQuery): CallbackIntent | null {
  const has = (field: keyof CallbackQuery): boolean => Object.prototype.hasOwnProperty.call(query, field);
  const hasError = has('error');
  const hasCode = has('code');
  const hasTenant = has('tenant');
  const hasAdminConsent = has('admin_consent');
  const hasErrorDescription = has('error_description');
  const hasNonEmptyError = hasError && Boolean(query.error?.length);

  if (hasErrorDescription && !hasNonEmptyError) return null;

  if (phase === 'admin_consent') {
    if (hasNonEmptyError) {
      // Microsoft's admin-consent endpoint echoes `admin_consent=True` on its
      // ERROR redirect too (seen 2026-09-21: `?error=invalid_grant&
      // error_description=AADSTS50097…&admin_consent=True&state=…`), so that
      // flag must not make a genuine provider error read as malformed. A code
      // or tenant alongside an error is still ambiguous and rejected.
      return !hasCode && !hasTenant ? { kind: 'provider_error' } : null;
    }
    if (
      !hasCode
      && !hasError
      && !hasErrorDescription
      && hasTenant
      && query.tenant
      && isM365TenantId(query.tenant)
      && hasAdminConsent
      && query.admin_consent?.toLowerCase() === 'true'
    ) {
      return { kind: 'admin_success', tenantHint: query.tenant.toLowerCase() };
    }
    return null;
  }

  if (hasNonEmptyError) {
    return !hasCode && !hasTenant && !hasAdminConsent ? { kind: 'provider_error' } : null;
  }
  if (hasCode && query.code && !hasError && !hasErrorDescription && !hasTenant && !hasAdminConsent) {
    return { kind: 'identity_success', code: query.code };
  }
  return null;
}

function isOwnershipConflict(error: unknown): boolean {
  return error instanceof Error && /already owned by another partner/i.test(error.message);
}

function callbackDb<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

function auditDetails(
  session: Pick<ConsentSession, 'partnerId' | 'connectionId'>,
  connection: Pick<MailboxConnection, 'mailboxAddress'> | null,
  outcome: string,
  verifiedTenantId?: string,
  probeReason?: string,
): Record<string, unknown> {
  return {
    partnerId: session.partnerId,
    connectionId: session.connectionId,
    ...(connection ? { mailboxAddress: connection.mailboxAddress } : {}),
    ...(verifiedTenantId ? { verifiedTenantId } : {}),
    outcome,
    ...(probeReason ? { probeReason } : {}),
  };
}

const failureMessage = (reason?: string): string =>
  reason ? `${MAILBOX_VERIFICATION_FAILED}: ${reason}` : MAILBOX_VERIFICATION_FAILED;

function writeCallbackAudit(
  c: Context,
  session: ConsentSession,
  action: 'ticket_mailbox.tenant_binding_verified' | 'ticket_mailbox.verification_failed',
  details: Record<string, unknown>,
): void {
  writeAuditEvent(c, {
    orgId: null,
    action,
    resourceType: 'ticket_mailbox_connection',
    resourceId: session.connectionId,
    details,
    actorId: session.userId,
    actorType: 'user',
    result: action === 'ticket_mailbox.verification_failed' ? 'failure' : 'success',
  });
}

async function loadCallbackConnection(session: ConsentSession): Promise<MailboxConnection | null> {
  return callbackDb(() => getMailboxConnection(session.connectionId, session.partnerId));
}

async function markCallbackFailed(session: ConsentSession, reason?: string): Promise<boolean> {
  return callbackDb(() => markPendingConsentFailed(
    session.connectionId,
    session.partnerId,
    session.consentAttemptId,
    failureMessage(reason),
  ));
}

export const mailboxRoutes = new Hono();

mailboxRoutes.get(
  '/connections',
  authMiddleware,
  partnerScopes,
  requireMailboxRead,
  async (c) => {
    const resolved = resolvePartnerId(c.get('auth'));
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const list = await listMailboxConnections(resolved.partnerId);
    // The Breeze Ticketing app's public client id, served at runtime so the
    // card's Application Access Policy snippet works on prebuilt web images
    // (#6935). Never the secret; null when the app is not configured.
    // redirectUri: the exact value to register on the Entra app, from the same
    // resolver the consent flow sends to Microsoft (#6936).
    const appId = getMailboxPlatformConfig()?.clientId ?? null;
    return c.json({
      connections: list, appId, redirectUri: getMailboxCallbackUri(),
      ...(isImapAvailable() ? { imapAvailable: true } : {}),
    });
  },
);

mailboxRoutes.post(
  '/connect/imap',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('json', imapConnectBody),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    if (!isImapAvailable()) return c.json({ error: 'IMAP mailbox setup is not enabled.' }, 400);
    if (!getActiveSecretEncryptionKeyId()) {
      return c.json({ error: 'Set an active application encryption key ID before configuring IMAP.' }, 503);
    }

    const input = c.req.valid('json');
    let id: string | null;
    try {
      id = await connectImapMailbox({
        ...input, partnerId: resolved.partnerId, createdBy: auth.user.id,
      }, dbAccessContextFromAuth(auth));
    } catch (error) {
      if (error instanceof HostNotAllowedError) return c.json({ error: 'This IMAP hostname is not on the operator allowlist.' }, 400);
      if (error instanceof ImapProbeError) return c.json({ error: error.message }, 422);
      throw error;
    }
    if (!id) return c.json({ error: 'This mailbox address is in use or the connection changed. Reload and try again.' }, 409);
    writeRouteAudit(c, {
      orgId: null,
      action: 'ticket_mailbox.imap_connected',
      resourceType: 'ticket_mailbox_connection',
      resourceId: id,
      resourceName: input.mailboxAddress,
      details: { provider: 'imap' },
    });
    return c.json({ connectionId: id, status: 'connected' });
  },
);

mailboxRoutes.post(
  '/connect',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('json', connectBody),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const platform = getMailboxPlatformConfig();
    if (!platform) return c.json({ error: 'M365 ticket mailbox app is not configured' }, 400);

    const { mailboxAddress, displayName } = c.req.valid('json');
    const connection = await createPendingConnection({
      partnerId: resolved.partnerId,
      mailboxAddress,
      displayName: displayName ?? null,
      createdBy: auth.user.id,
    });
    const session = await createAdminConsentSession({
      partnerId: resolved.partnerId,
      connectionId: connection.id,
      consentAttemptId: connection.consentAttemptId,
      userId: auth.user.id,
    });
    if (!setBindingCookie(c, session.phase, session.state)) {
      return c.json({ error: 'OAuth state signing secret is not configured' }, 500);
    }

    writeRouteAudit(c, {
      orgId: null,
      action: 'ticket_mailbox.consent_initiated',
      resourceType: 'ticket_mailbox_connection',
      resourceId: connection.id,
      resourceName: connection.mailboxAddress,
      details: auditDetails(session, connection, 'initiated'),
    });

    return c.json({
      authUrl: buildAdminConsentUrl({
        clientId: platform.clientId,
        state: session.state,
        redirectUri: getMailboxCallbackUri(),
      }),
      connectionId: connection.id,
    });
  },
);

// Gmail (Google Workspace) connect. Domain-wide delegation means there is no
// OAuth redirect: the org's google_workspace_connections credential is verified
// against the mailbox (a real read) and a CONNECTED gmail row is provisioned in
// one call — the production path #6593 asked for.
mailboxRoutes.post(
  '/connect/gmail',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('json', gmailConnectBody),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);

    const { orgId, mailboxAddress, displayName } = c.req.valid('json');
    const result = await createGmailConnection({
      partnerId: resolved.partnerId,
      orgId,
      mailboxAddress,
      displayName: displayName ?? null,
      createdBy: auth.user.id,
    });
    if (!result.ok) {
      const status = result.code === 'org_not_in_partner' ? 404
        : result.code === 'no_google_connection' ? 400
        : result.code === 'org_unavailable' ? 409
        : result.code === 'connection_changed' ? 409
        : 422;
      return c.json({ error: result.error }, status);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'ticket_mailbox.gmail_connected',
      resourceType: 'ticket_mailbox_connection',
      resourceId: result.id,
      resourceName: mailboxAddress,
      details: { provider: 'gmail' },
    });
    return c.json({ connectionId: result.id, status: 'connected' });
  },
);

// Microsoft redirect target. The single-use DB session plus HttpOnly browser
// binding authenticates this public callback; browser query tenant values are
// never treated as verified ownership evidence.
//
// Every exit before a session is consumed and verified redirects back to the
// settings card via rejectCallback (no DB write) instead of a bare JSON 400 on
// the API origin (#6936). The checks themselves, and their order, are unchanged.
mailboxRoutes.get('/callback', zValidator('query', callbackQuery, (result, c) => {
  if (!result.success) return rejectCallback(c, 'invalid_callback');
}), async (c) => {
  const query = c.req.valid('query');
  const binding = readBrowserBinding(c, query.state);
  if (!binding) return rejectCallback(c, 'binding_mismatch');
  const { phase } = binding;
  const intent = parseCallbackIntent(phase, query);
  if (!intent) return rejectCallback(c, 'invalid_callback', phase);

  const session = await consumeConsentSession(query.state, phase);
  if (!session) return rejectCallback(c, 'expired', phase);
  deleteCookie(c, STATE_COOKIE, { path: '/' });

  if (phase === 'identity_verification') {
    const presentedHash = binding.tenantHint ? hashTenantHint(binding.tenantHint) : null;
    if (
      !presentedHash
      || !session.tenantHintHash
      || !constantTimeEqual(presentedHash, session.tenantHintHash)
    ) {
      return rejectCallback(c, 'binding_mismatch', phase);
    }
  }

  let connection: MailboxConnection | null = null;
  const fail = async (
    outcome: 'invalid_identity' | 'insufficient_role' | 'probe_failed' | 'ownership_conflict' | 'stale_attempt',
    redirect: 'error' | 'needs_policy' | 'stale',
    diag: CallbackFailureDiag,
    verifiedTenantId?: string,
    probeReason?: string,
  ): Promise<Response> => {
    try {
      connection ??= await loadCallbackConnection(session);
    } catch (error) {
      captureException(error instanceof Error ? error : new Error('Mailbox connection lookup failed'), c);
    }
    let rowUpdated: boolean | 'error' = 'error';
    try {
      rowUpdated = await markCallbackFailed(session, probeReason);
      if (!rowUpdated) {
        outcome = 'stale_attempt';
        redirect = 'stale';
      }
    } catch (error) {
      captureException(error instanceof Error ? error : new Error('Mailbox status update failed'), c);
    }
    // One stdout line per failed callback, so an operator without Sentry can
    // see why from `docker logs` (grep -i ticketmailbox).
    console.warn('[ticketMailbox] consent callback failed', {
      connectionId: session.connectionId,
      phase: session.phase,
      outcome,
      ...diag,
      rowUpdated,
    });
    writeCallbackAudit(
      c,
      session,
      'ticket_mailbox.verification_failed',
      auditDetails(session, connection, outcome, verifiedTenantId, probeReason),
    );
    // W01 settings consolidation (#6224): Email is now a top-level hash tab on
    // the standalone /settings/ticketing page, not an embedded sub-tab under
    // the Partner hub's #ticketing.
    return c.redirect(`/settings/ticketing?ticketMailbox=${redirect}#email`);
  };

  if (intent.kind === 'provider_error') return fail('invalid_identity', 'error', providerErrorDiag(query));

  const platform = getMailboxPlatformConfig();
  if (!platform) return fail('invalid_identity', 'error', { step: 'platform_not_configured' });

  try {
    connection = await loadCallbackConnection(session);
  } catch (error) {
    captureException(error instanceof Error ? error : new Error('Mailbox connection lookup failed'), c);
    return fail('invalid_identity', 'error', { step: 'connection_lookup' });
  }
  if (
    !connection
    || connection.consentAttemptId !== session.consentAttemptId
  ) {
    return fail('stale_attempt', 'stale', { step: 'attempt_replaced' });
  }

  if (intent.kind === 'admin_success') {
    try {
      const next = await createIdentityVerificationSession({
        partnerId: session.partnerId,
        connectionId: session.connectionId,
        consentAttemptId: session.consentAttemptId,
        userId: session.userId,
        tenantHint: intent.tenantHint,
      });
      if (
        !next.session.nonce
        || !setBindingCookie(c, next.session.phase, next.session.state, intent.tenantHint)
      ) {
        return fail('invalid_identity', 'error', { step: 'identity_session_setup' });
      }
      return c.redirect(buildMicrosoftAuthorizationUrl({
        tenantHint: intent.tenantHint,
        clientId: platform.clientId,
        redirectUri: getMailboxCallbackUri(),
        state: next.session.state,
        nonce: next.session.nonce,
        codeChallenge: next.codeChallenge,
      }));
    } catch {
      captureException(new Error('Mailbox identity setup failed'), c);
      return fail('invalid_identity', 'error', { step: 'identity_session_setup' });
    }
  }

  const tenantHint = binding.tenantHint;
  if (!tenantHint || !session.tenantHintHash || !session.nonce || !session.codeVerifier) {
    return fail('invalid_identity', 'error', { step: 'session_incomplete' });
  }

  try {
    const exchanged = await exchangeMicrosoftAuthorizationCode({
      tenantHint,
      clientId: platform.clientId,
      clientSecret: platform.clientSecret,
      redirectUri: getMailboxCallbackUri(),
      code: intent.code,
      codeVerifier: session.codeVerifier,
    });
    const claims = await verifyMicrosoftAdminIdToken(exchanged.idToken, {
      tenantHint,
      clientId: platform.clientId,
      nonce: session.nonce,
    });
    // Fast path: the wids ID token claim, when the tenant actually populates
    // it. Fallback: a live Graph directory-role lookup using the delegated
    // access token from the same exchange, for tenants where wids is absent
    // despite correct optionalClaims.idToken configuration.
    // The Graph check is bound to the ID token's oid + tid, so a delegated
    // token for any other principal or tenant can never satisfy it.
    if (!hasMailboxConsentAdminRole(claims.wids)) {
      const graphCheck = await checkMailboxConsentAdminRoleViaGraph(
        exchanged.accessToken,
        { tid: claims.tid, oid: claims.oid },
      );
      if (!graphCheck.ok) {
        // Server-side only; the user sees the unchanged insufficient_role
        // outcome. Names which check failed, never token or Graph content.
        console.warn('[ticketMailbox] consent admin-role check failed', {
          connectionId: session.connectionId,
          widsPresent: claims.wids.length > 0,
          widsAdminRole: false,
          graphCheck: graphCheck.reason,
          ...(graphCheck.status !== undefined ? { graphStatus: graphCheck.status } : {}),
        });
        // A genuine non-admin is a user outcome; anything else (missing
        // Directory.Read.All consent, Graph outage, binding mismatch) is an
        // operator problem that should alert.
        if (graphCheck.reason !== 'no_accepted_role') {
          captureException(new Error(`Mailbox consent admin-role check failed via Graph: ${graphCheck.reason}`), c);
        }
        return fail('insufficient_role', 'error', { step: 'admin_role_check' });
      }
    }

    const probe = await probeMailbox(claims.tid, connection.mailboxAddress);
    if (!probe.ok) {
      console.warn('[ticketMailbox] mailbox probe failed during consent callback', {
        connectionId: session.connectionId,
        reason: probe.reason,
      });
      captureException(new Error(`Mailbox probe failed during consent callback: ${probe.reason ?? 'unknown'}`), c);
      if (probe.kind === 'policy' || probe.kind === 'transient') {
        // #7569: consent + admin identity were verified, only the app-only mailbox
        // read failed (typically the Application Access Policy is not applied or
        // has not propagated yet). Bind the verified tenant in `error` so the card
        // shows the policy snippet + Re-test, instead of `reauth_required`, which
        // hides that step and loops the admin through re-consent.
        let bound = false;
        try {
          await callbackDb(() => bindVerifiedTenant(
            session.connectionId,
            session.partnerId,
            session.consentAttemptId,
            claims.tid,
            { microsoftOid: claims.oid, breezeUserId: session.userId },
            { status: 'error', lastError: failureMessage(probe.reason) },
          ));
          bound = true;
        } catch (error) {
          captureException(error instanceof Error ? error : new Error('Mailbox tenant binding failed'), c);
          console.warn('[ticketMailbox] tenant bind failed after probe failure', {
            connectionId: session.connectionId,
            errorName: errorClassName(error),
          });
          if (isOwnershipConflict(error)) {
            return fail('ownership_conflict', 'error', { step: 'tenant_binding' }, claims.tid);
          }
          // anything else: fall through to the re-consent failure path
        }
        if (bound) {
          console.warn('[ticketMailbox] consent callback failed', {
            connectionId: session.connectionId,
            phase: session.phase,
            outcome: 'probe_failed',
            step: 'mailbox_probe',
            probeKind: probe.kind,
            rowUpdated: true,
          });
          writeCallbackAudit(
            c,
            session,
            'ticket_mailbox.verification_failed',
            auditDetails(session, connection, 'probe_failed', claims.tid, probe.reason),
          );
          return c.redirect('/settings/ticketing?ticketMailbox=needs_policy#email');
        }
      }
      return fail('probe_failed', 'needs_policy', { step: 'mailbox_probe' }, claims.tid, probe.reason);
    }

    try {
      await callbackDb(() => bindVerifiedTenant(
        session.connectionId,
        session.partnerId,
        session.consentAttemptId,
        claims.tid,
        { microsoftOid: claims.oid, breezeUserId: session.userId },
      ));
    } catch (error) {
      captureException(error instanceof Error ? error : new Error('Mailbox tenant binding failed'), c);
      return fail(
        isOwnershipConflict(error) ? 'ownership_conflict' : 'invalid_identity',
        'error',
        { step: 'tenant_binding' },
        claims.tid,
      );
    }

    writeCallbackAudit(
      c,
      session,
      'ticket_mailbox.tenant_binding_verified',
      auditDetails(session, connection, 'verified', claims.tid),
    );
    return c.redirect('/settings/ticketing?ticketMailbox=connected#email');
  } catch (error) {
    captureException(error instanceof Error ? error : new Error('Mailbox identity verification failed'), c);
    // A MicrosoftIdentityVerificationError already logged which check failed
    // (microsoftIdentity.ts); anything else is unexpected, so name its class.
    return fail(
      'invalid_identity',
      'error',
      error instanceof MicrosoftIdentityVerificationError
        ? { step: 'identity_verification' }
        : { step: 'unexpected_error', errorName: errorClassName(error) },
    );
  }
});

mailboxRoutes.post(
  '/connections/:id/retest',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const { id } = c.req.valid('param');
    const connection = await getMailboxConnection(id, resolved.partnerId);
    if (!connection) return c.json({ error: 'Connection not found', code: ERROR_CODES.NOT_FOUND }, 404);
    if (!['connected', 'error'].includes(connection.status) || !connection.tenantId) {
      return c.json({ error: 'Mailbox re-consent required', code: ERROR_CODES.MAILBOX_RECONSENT_REQUIRED }, 409);
    }
    const snapshot = {
      id: connection.id,
      partnerId: connection.partnerId,
      tenantId: connection.tenantId,
      consentAttemptId: connection.consentAttemptId,
    };

    const probe = await probeMailbox(connection.tenantId, connection.mailboxAddress);
    let changed = true;
    if (!probe.ok) {
      if (connection.status === 'connected') {
        changed = await setConnectedMailboxStatus(
          snapshot,
          'error',
          failureMessage(probe.reason),
        );
      } else {
        // Already `error`: no status transition, but the reason may have
        // changed since the last probe (#6192) — keep lastError current so
        // verificationError doesn't go stale on the next list load.
        changed = await refreshErrorReason(snapshot, failureMessage(probe.reason));
      }
    } else if (connection.status === 'error') {
      changed = await restoreVerifiedConnection(snapshot);
    } else {
      changed = await isMailboxConnectionSnapshotCurrent(snapshot, 'connected');
    }
    if (!probe.ok) {
      console.warn('[ticketMailbox] mailbox retest probe failed', { connectionId: id, reason: probe.reason });
      captureException(new Error(`Mailbox retest probe failed: ${probe.reason ?? 'unknown'}`), c);
    }
    const outcome = changed ? (probe.ok ? 'verified' : 'probe_failed') : 'stale';
    writeRouteAudit(c, {
      orgId: null,
      action: 'ticket_mailbox.retested',
      resourceType: 'ticket_mailbox_connection',
      resourceId: id,
      resourceName: connection.mailboxAddress,
      result: changed && probe.ok ? 'success' : 'failure',
      details: auditDetails(
        { partnerId: resolved.partnerId, connectionId: id },
        connection,
        outcome,
        connection.tenantId,
        probe.ok ? undefined : probe.reason,
      ),
    });
    if (!changed) return c.json({ error: 'Mailbox connection changed during retest', code: ERROR_CODES.CONFLICT }, 409);
    return c.json({ ok: probe.ok, ...(probe.ok ? {} : { error: failureMessage(probe.reason) }) });
  },
);

// Re-baseline a paused IMAP mailbox (#10952): the sweep stopped it at
// 'rebaseline_required' when the folder's UIDVALIDITY changed under the stored
// cursor, so every UID it knows about is meaningless. Clearing the cursor makes
// the next sweep seed below the folder's current highest UID: mail already in
// the folder stays un-imported, and only mail arriving from that point on is
// ticketed. Only an IMAP row can ever sit in that status, so the status check
// is also the provider check.
mailboxRoutes.post(
  '/connections/:id/imap/rebaseline',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const { id } = c.req.valid('param');
    const connection = await getMailboxConnection(id, resolved.partnerId);
    if (!connection) return c.json({ error: 'Connection not found', code: ERROR_CODES.NOT_FOUND }, 404);
    if (connection.status !== 'rebaseline_required') {
      return c.json({ error: 'Mailbox is not paused for re-baseline', code: ERROR_CODES.CONFLICT }, 409);
    }
    const changed = await rebaselineImapCursor({
      id: connection.id,
      partnerId: connection.partnerId,
      consentAttemptId: connection.consentAttemptId,
    });
    if (!changed) {
      return c.json({ error: 'Mailbox connection changed during re-baseline', code: ERROR_CODES.CONFLICT }, 409);
    }
    writeRouteAudit(c, {
      orgId: null,
      action: 'ticket_mailbox.imap_rebaselined',
      resourceType: 'ticket_mailbox_connection',
      resourceId: id,
      resourceName: connection.mailboxAddress,
      details: auditDetails(
        { partnerId: resolved.partnerId, connectionId: id },
        connection,
        'rebaselined',
        connection.tenantId ?? undefined,
      ),
    });
    return c.json({ ok: true, status: 'connected' });
  },
);

// Edit a Gmail mailbox's "mark handled" setting: the user label added to mail
// that became a ticket (null = off) and whether that mail is also archived.
// Turning it on needs gmail.modify in the org's domain-wide delegation grant; the
// settings card says so next to the field.
mailboxRoutes.patch(
  '/connections/:id/gmail-handling',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('param', idParam),
  zValidator('json', gmailHandlingBody),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const label = body.label?.trim() ? body.label.trim() : null;
    if (label !== null && !isUsableHandledLabelName(label)) {
      return c.json({
        error: `Label must be 1 to ${HANDLED_LABEL_MAX_LENGTH} characters and not a Gmail system label (such as INBOX, TRASH or SPAM).`,
      }, 400);
    }
    const updated = await updateGmailHandling(id, resolved.partnerId, { label, archive: body.archive });
    if (!updated) return c.json({ error: 'Gmail mailbox connection not found' }, 404);
    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'ticket_mailbox.gmail_handling_updated',
      resourceType: 'ticket_mailbox_connection',
      resourceId: id,
      resourceName: updated.mailboxAddress,
      details: { provider: 'gmail', enabled: label !== null, archive: body.archive },
    });
    return c.json({ ok: true, gmailHandling: { label, archive: body.archive, error: null, errorAt: null } });
  },
);

// Edit a Microsoft 365 mailbox's trusted ARC sealers (#10862). This decides whose
// verdict lets external mail become a ticket, so it has the same gates as the
// connection itself and is audited with the list it set.
mailboxRoutes.patch(
  '/connections/:id/trusted-arc-sealers',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('param', idParam),
  zValidator('json', trustedArcSealersBody),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const { id } = c.req.valid('param');
    const { sealers } = c.req.valid('json');
    const updated = await updateTrustedArcSealers(id, resolved.partnerId, sealers);
    if (!updated) return c.json({ error: 'Microsoft 365 mailbox connection not found' }, 404);
    writeRouteAudit(c, {
      orgId: null,
      action: 'ticket_mailbox.trusted_arc_sealers_updated',
      resourceType: 'ticket_mailbox_connection',
      resourceId: id,
      resourceName: updated.mailboxAddress,
      details: { provider: 'm365', sealers },
    });
    return c.json({ ok: true, trustedArcSealers: sealers });
  },
);

mailboxRoutes.delete(
  '/connections/:id',
  authMiddleware,
  partnerScopes,
  requireMailboxAdmin,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const resolved = resolvePartnerId(auth);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const id = c.req.valid('param').id;
    const connection = await getMailboxConnection(id, resolved.partnerId);
    if (!connection) return c.json({ error: 'Connection not found', code: ERROR_CODES.NOT_FOUND }, 404);
    await disableConnection(id, resolved.partnerId);
    writeRouteAudit(c, {
      orgId: null,
      action: 'ticket_mailbox.disabled',
      resourceType: 'ticket_mailbox_connection',
      resourceId: id,
      resourceName: connection.mailboxAddress,
      details: auditDetails(
        { partnerId: resolved.partnerId, connectionId: id },
        connection,
        'disabled',
        connection.tenantId ?? undefined,
      ),
    });
    return c.json({ ok: true });
  },
);
