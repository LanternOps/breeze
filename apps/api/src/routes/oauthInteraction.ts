import { Hono } from 'hono';
import { isCimdClientId } from '../oauth/cimdHosts';
import { isLoopbackRedirectHost } from '../oauth/redirectUriPolicy';
import { HTTPException } from 'hono/http-exception';
import { errors as oidcErrors } from 'oidc-provider';
import type { HttpBindings } from '@hono/node-server';
import { and, eq } from 'drizzle-orm';
import {
  mcpDomainsInputSchema,
  mcpToolListModeInputSchema,
  normalizeMcpDomainsInput,
  type McpGrantableDomain,
  type McpToolListMode,
} from '@breeze/shared';
import { getProvider } from '../oauth/provider';
import { setGrantBreezeMeta } from '../oauth/adapter';
import { isAcceptedResourceIndicator } from '../oauth/resourceIndicators';
import { computeEffectiveMcpScopes } from '../oauth/effectiveScopes';
import { authMiddleware, hasSatisfiedMfa, requireMfa } from '../middleware/auth';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { oauthClients, oauthClientPartnerGrants, partners, partnerUsers, users } from '../db/schema';
import { BILLING_URL, MCP_OAUTH_ENABLED, OAUTH_ISSUER } from '../config/env';
import { ERROR_IDS, logOauthError, logOauthInfo } from '../oauth/log';
import { writeRouteAudit } from '../services/auditEvents';
import { getPriorConnectionToolListModes } from '../services/mcpConnectionToolListMode';
import { effectiveMcpToolListMode, mcpToolListDefault } from '../services/mcpToolListMode';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const asSystem = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

export const oauthInteractionRoutes = new Hono<{ Bindings: HttpBindings }>();

export const INTERACTION_NOT_IN_THIS_BROWSER_CODE = 'interaction_not_in_this_browser';
/**
 * One message for every refusal below. The server cannot tell an older
 * request that a newer one in the same browser replaced (the provider keeps
 * one interaction cookie per browser) from a request another browser
 * started, and the text must not say anything about another user's request,
 * so it names each possible cause instead of guessing one.
 */
export const INTERACTION_NOT_IN_THIS_BROWSER_MESSAGE =
  "This authorization request can't be completed in this browser. It was started in another browser, " +
  'was replaced by a newer request started in this browser, or the session it was started in has ended ' +
  'or changed. Start the connection again from this browser.';

/** 403 with a `code` the consent page translates. */
export class InteractionNotInThisBrowserError extends HTTPException {
  readonly code = INTERACTION_NOT_IN_THIS_BROWSER_CODE;

  constructor() {
    super(403, { message: INTERACTION_NOT_IN_THIS_BROWSER_MESSAGE });
    this.name = 'InteractionNotInThisBrowserError';
  }

  // A fresh JSON Response per call, so the code survives on an app without
  // the shared error handler too.
  override getResponse(): Response {
    return Response.json({ error: this.message, message: this.message, code: this.code }, { status: 403 });
  }
}

function refuseThisBrowser(uid: string, reason: string): never {
  logOauthInfo({
    errorId: ERROR_IDS.OAUTH_INTERACTION_BROWSER_REFUSED,
    message: 'Consent request refused: not the browser that started it',
    context: { uid, reason },
  });
  throw new InteractionNotInThisBrowserError();
}

type OauthProvider = Awaited<ReturnType<typeof getProvider>>;

/**
 * Loads the interaction named in the URL and requires that the calling
 * browser is the one that started it.
 *
 * The interaction is looked up by the URL uid first, so an expired link
 * still reports 404 (the consent page shows "expired"). The browser check
 * then reads the provider's signed `_interaction` cookie through
 * `provider.interactionDetails(req, res)`: the provider sets that cookie on
 * the browser that called `/oauth/auth`, scoped to path `/` (see
 * `cookies.short` in oauth/provider.ts) and signed with
 * OAUTH_COOKIE_SECRET. The uid it names must equal the URL uid. A browser
 * with no cookie, a cookie with a missing or wrong signature, or the cookie
 * of a different request gets 403 and nothing about the request.
 *
 * Every consent decision goes through here, which is what keeps the
 * decision with the browser that will resume the flow: the provider hands
 * the authorization code to whichever browser holds the matching resume
 * cookie, and that is always the starting browser. The dashboard user check
 * (`ensureInteractionBoundToUser`) still applies on top.
 *
 * Login and consent are completed by the one decision below (the result
 * carries both), so there is no separate login step to bind. When the
 * provider needs another prompt after a resume, it sets the new uid's
 * cookie on the same redirect that opens the next consent page.
 */
async function loadInteractionForThisBrowser(provider: OauthProvider, c: any, uid: string) {
  let details: any;
  try {
    details = await (provider as any).Interaction.find(uid);
  } catch (err) {
    logOauthError({
      errorId: ERROR_IDS.OAUTH_INTERACTION_FIND_FAILED,
      message: 'Interaction.find failed unexpectedly',
      err,
      context: { uid },
    });
    throw new HTTPException(500, { message: 'failed to load interaction' });
  }
  if (!details) {
    throw new HTTPException(404, { message: 'interaction expired or mismatched' });
  }

  const incoming = c.env?.incoming;
  const outgoing = c.env?.outgoing;
  if (!incoming || !outgoing) {
    refuseThisBrowser(uid, 'no raw request to read the interaction cookie from');
  }
  let browserInteraction: { uid?: unknown } | undefined;
  try {
    browserInteraction = await (provider as any).interactionDetails(incoming, outgoing);
  } catch (err) {
    if (err instanceof oidcErrors.SessionNotFound) {
      // The provider's own reason: no cookie, the cookie's request is gone,
      // or the session it was started in ended or changed account.
      const reason = (err as { error_description?: unknown }).error_description;
      refuseThisBrowser(uid, typeof reason === 'string' && reason ? reason : err.message);
    }
    logOauthError({
      errorId: ERROR_IDS.OAUTH_INTERACTION_FIND_FAILED,
      message: 'Reading the interaction cookie failed unexpectedly',
      err,
      context: { uid },
    });
    throw new HTTPException(500, { message: 'failed to load interaction' });
  }
  if (!browserInteraction || browserInteraction.uid !== details.uid) {
    refuseThisBrowser(uid, 'cookie names a different request');
  }
  return details;
}

/**
 * Binds the interaction to the dashboard user who is currently posting.
 *
 * Runs after loadInteractionForThisBrowser has confirmed the calling browser
 * started the request; this adds the account check on top. After
 * the OIDC login prompt, `details.session.accountId` is normally pinned to
 * the user that signed in. We:
 *   1. Reject if `session.accountId` is set AND not equal to the dashboard
 *      user (that's exactly the cross-user hijack we're guarding against).
 *   2. Reject if a previous POST already pinned a different `accountId`
 *      via `lastSubmission` (set below on the success path) — this guards
 *      against the rare pre-login resume case where the session pointer
 *      hasn't populated yet but a previous user already started consent.
 *
 * Returns nothing on success; throws HTTPException 403 with code
 * `interaction_user_mismatch` on rejection so the consent UI can surface a
 * useful error message.
 */
function ensureInteractionBoundToUser(details: any, userId: string): void {
  const sessionAccountId = details.session?.accountId;
  if (typeof sessionAccountId === 'string' && sessionAccountId !== userId) {
    throw new HTTPException(403, { message: 'interaction_user_mismatch' });
  }
  const lastSubmission = (details as { lastSubmission?: { accountId?: string } }).lastSubmission;
  const lastAccountId = lastSubmission?.accountId;
  if (typeof lastAccountId === 'string' && lastAccountId !== userId) {
    throw new HTTPException(403, { message: 'interaction_user_mismatch' });
  }
}

async function parseConsentBody(
  c: any,
): Promise<{
  partner_id: string;
  approve: boolean;
  mcp_domains: McpGrantableDomain[] | null;
  mcp_tool_list_mode: McpToolListMode | null;
}> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HTTPException(400, { message: 'invalid consent request body' });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HTTPException(400, { message: 'invalid consent request body' });
  }
  const candidate = body as { partner_id?: unknown; approve?: unknown; mcp_domains?: unknown; mcp_tool_list_mode?: unknown };
  if (typeof candidate.approve !== 'boolean') {
    throw new HTTPException(400, { message: 'approve must be a boolean' });
  }
  if (typeof candidate.partner_id !== 'string' || !UUID_RE.test(candidate.partner_id)) {
    throw new HTTPException(400, { message: 'partner_id must be a valid UUID' });
  }

  // B-W02 #6156: absent/null = unrestricted. A present value must be a
  // non-empty list of grantable domains (`[]` and `core` are rejected).
  const parsedDomains = mcpDomainsInputSchema.safeParse(candidate.mcp_domains ?? null);
  if (!parsedDomains.success) {
    throw new HTTPException(400, { message: 'mcp_domains must be a non-empty list of valid tool domains' });
  }

  // #12429: absent/null = follow the deployment default.
  const parsedMode = mcpToolListModeInputSchema.safeParse(candidate.mcp_tool_list_mode ?? null);
  if (!parsedMode.success) {
    throw new HTTPException(400, { message: 'mcp_tool_list_mode must be "full" or "progressive"' });
  }

  return {
    partner_id: candidate.partner_id,
    approve: candidate.approve,
    mcp_domains: normalizeMcpDomainsInput(parsedDomains.data),
    mcp_tool_list_mode: parsedMode.data,
  };
}

if (MCP_OAUTH_ENABLED) {
  oauthInteractionRoutes.use('*', authMiddleware);

  oauthInteractionRoutes.get('/interaction/:uid', async (c) => {
    const provider = await getProvider();
    const details = await loadInteractionForThisBrowser(provider, c, c.req.param('uid'));
    const resource = details.params.resource as string | undefined;
    // #2363: accept the tight alias set (…/sse, trailing slash, …/message)
    // alongside the canonical OAUTH_RESOURCE_URL. The /oauth/auth
    // pre-handler normalizes aliases before oidc-provider stores the
    // interaction, so this is defense-in-depth for flows started before
    // that normalization existed (or paths that bypass it).
    if (resource && !isAcceptedResourceIndicator(resource)) {
      throw new HTTPException(400, { message: 'unsupported resource indicator' });
    }

    const userId = c.get('auth').user.id;
    // H1: refuse to even reveal the consent payload (client_name, scopes,
    // partner picker) to a user who didn't initiate the OAuth flow. Without
    // this an attacker with a valid dashboard JWT could use a leaked URL to
    // enumerate which client a victim is connecting and prep a follow-up.
    ensureInteractionBoundToUser(details, userId);
    const clientId = details.params.client_id as string;
    const [memberships, clientRow] = await Promise.all([
      asSystem(() =>
        db.select({ partnerId: partners.id, partnerName: partners.name })
          .from(partnerUsers)
          .innerJoin(partners, eq(partners.id, partnerUsers.partnerId))
          .where(eq(partnerUsers.userId, userId))
      ),
      asSystem(async () => {
        const [row] = await db.select({ metadata: oauthClients.metadata })
          .from(oauthClients)
          .where(eq(oauthClients.id, clientId))
          .limit(1);
        return row;
      }),
    ]);

    // Prefer the registered client_name from oauth_clients.metadata (set at
    // DCR time per RFC 7591). Fall back to the auth-request param if some
    // client somehow sent one, then to the opaque client_id as a last resort
    // so the heading never renders blank.
    //
    // MCP-OAUTH-08: this display name is UNVERIFIED, attacker-controllable DCR
    // metadata. An anonymous DCR caller picks any `client_name` it likes
    // ("Claude", "Microsoft"), so the consent UI must never present it as a
    // trusted identity. We hard-code `verification: 'unverified'` — the bit is
    // NOT derived from any client-supplied field — and ship the exact callback
    // redirect_uri + origin so the user can see where the authorization code
    // will actually be routed (the real anti-phishing signal).
    const registeredName = (clientRow?.metadata as { client_name?: unknown } | undefined)?.client_name;
    const displayName =
      (typeof registeredName === 'string' && registeredName.trim()) ||
      (typeof (details.params as any).client_name === 'string' && (details.params as any).client_name) ||
      clientId;

    // The redirect_uri for THIS authorization request is where the code will
    // be delivered. Surface it (and its origin) so the user approves a
    // specific callback destination, not just a name. If it is absent or
    // unparseable we send empty strings and let the consent form fail closed
    // rather than render a consent screen missing the destination.
    const rawRedirectUri = (details.params as { redirect_uri?: unknown }).redirect_uri;
    const redirectUri = typeof rawRedirectUri === 'string' ? rawRedirectUri : '';
    let redirectOrigin = '';
    let redirectHost = '';
    if (redirectUri) {
      try {
        const parsedRedirect = new URL(redirectUri);
        redirectOrigin = parsedRedirect.origin;
        redirectHost = parsedRedirect.hostname;
      } catch {
        redirectOrigin = '';
        redirectHost = '';
      }
    }

    // B-W03 (#6157, D-B20): a Client ID Metadata Document client. Its host
    // proves only who publishes the metadata, never who the application is,
    // so `verification` stays 'unverified'. A loopback callback is called
    // out because any local process can claim a well-known name there.
    const isMetadataDocument = isCimdClientId(clientId);
    const clientIdHost = isMetadataDocument ? new URL(clientId).hostname : null;

    // On a first-visit single-step flow the prompt is `login`, and
    // `prompt.details.scopes.new` doesn't exist yet — fall back to the
    // request's scope param so the consent UI still renders the scopes
    // the user is being asked to approve. Same rationale as the
    // `displayedScopeSet` fallback in POST /consent below.
    const promptScopesNew = ((details.prompt.details as any)?.scopes?.new ?? []) as string[];
    const requestScopes =
      (details.params.scope as string | undefined)?.split(' ').filter(Boolean) ?? [];
    const displayScopes =
      promptScopesNew.length > 0 ? promptScopesNew : requestScopes;

    // MCP-OAUTH-01: attach each partner option's AUTHORITATIVE effective MCP
    // scope set (provider-supported ∩ requested ∩ displayed ∩ that partner's
    // `mcp_allowed_scopes` policy) so the consent UI can show what selecting
    // a given partner will actually grant — never the raw client-requested/
    // displayed set, which may exceed a read-only or execute-disabled
    // partner's policy. No Grant exists yet at this point in the flow.
    // #12429: what re-consenting for a given partner starts from — that
    // partner's newest active connection, never another partner's.
    const priorToolListModes = await getPriorConnectionToolListModes({
      userId,
      clientId,
      partnerIds: memberships.map((m) => m.partnerId),
    });
    const partnersWithScopes = await Promise.all(
      memberships.map(async (membership) => ({
        ...membership,
        prior_mcp_tool_list_mode: priorToolListModes.get(membership.partnerId) ?? null,
        effective_mcp_tool_list_mode: effectiveMcpToolListMode(priorToolListModes.get(membership.partnerId) ?? null),
        effectiveScopes: await computeEffectiveMcpScopes({
          requested: requestScopes,
          displayed: displayScopes,
          partnerId: membership.partnerId,
          hasGrant: false,
        }),
      })),
    );

    return c.json({
      uid: details.uid,
      client: {
        client_id: clientId,
        display_name: displayName,
        verification: 'unverified' as const,
        redirect_uri: redirectUri,
        redirect_origin: redirectOrigin,
        registration: isMetadataDocument ? 'metadata_document' as const : 'dynamic' as const,
        client_id_host: clientIdHost,
        redirect_host: redirectHost,
        localhost_redirect: redirectHost !== '' && isLoopbackRedirectHost(redirectHost),
      },
      scopes: displayScopes,
      resource: resource ?? null,
      partners: partnersWithScopes,
      mcp_tool_list_default: mcpToolListDefault(),
      // The decision below needs an MFA session; the page says so up front
      // instead of offering controls that would be refused.
      decision_requires_mfa: !hasSatisfiedMfa(c.get('auth')),
    });
  });

  // Consent mints a long-lived delegated credential, so it needs the same
  // proven MFA session as creating an API key. Registered with use() so the
  // handler below keeps its typed `uid` path parameter.
  oauthInteractionRoutes.use('/interaction/:uid/consent', requireMfa());

  oauthInteractionRoutes.post('/interaction/:uid/consent', async (c) => {
    const provider = await getProvider();
    const details = await loadInteractionForThisBrowser(provider, c, c.req.param('uid'));
    const resource = details.params.resource as string | undefined;
    // #2363: same alias acceptance as the GET handler above.
    if (resource && !isAcceptedResourceIndicator(resource)) {
      throw new HTTPException(400, { message: 'unsupported resource indicator' });
    }

    const body = await parseConsentBody(c);
    const userId = c.get('auth').user.id;
    // H1: bind the interaction to the dashboard user submitting consent. If
    // the OIDC login prompt already pinned a different accountId on the
    // session, OR if a previous POST already pinned a different user via
    // lastSubmission, fail closed with 403. Run BEFORE the deny shortcut so
    // a malicious second user can't even cancel another user's flow.
    ensureInteractionBoundToUser(details, userId);

    if (!body.approve) {
      (details as any).result = { error: 'access_denied', error_description: 'user denied access' };
      // Pin the rejecting user so a follow-up POST by a different user
      // hits the lastSubmission mismatch check above.
      (details as any).lastSubmission = { accountId: userId };
      await (details as any).save((details as any).exp - Math.floor(Date.now() / 1000));
      return c.json({ redirectTo: `${OAUTH_ISSUER}/oauth/auth/${details.uid}` });
    }

    const { hasAccess, orgId } = await asSystem(async () => {
      const [membership] = await db.select().from(partnerUsers)
        .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, body.partner_id)))
        .limit(1);
      if (!membership) return { hasAccess: false, orgId: null as string | null };

      const [u] = await db.select({ partnerId: users.partnerId, orgId: users.orgId })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return {
        hasAccess: true,
        orgId: u && u.partnerId === body.partner_id ? u.orgId : null,
      };
    });
    if (!hasAccess) throw new HTTPException(403, { message: 'not a member of this partner' });

    let partnerRow: { status: string } | undefined;
    try {
      [partnerRow] = await asSystem(async () =>
        db
          .select({ status: partners.status })
          .from(partners)
          .where(eq(partners.id, body.partner_id))
          .limit(1),
      );
    } catch (err) {
      logOauthError({
        errorId: ERROR_IDS.OAUTH_CONSENT_PARTNER_STATUS_FAILED,
        message: 'Failed to fetch partner status during consent',
        err,
        context: { uid: c.req.param('uid'), partnerId: body.partner_id },
      });
      throw new HTTPException(500, { message: 'failed to verify partner status' });
    }
    if (!partnerRow) {
      logOauthError({
        errorId: ERROR_IDS.OAUTH_CONSENT_PARTNER_STATUS_FAILED,
        message: 'Partner row missing despite confirmed membership — possible data integrity issue',
        err: new Error('partner row missing'),
        context: { uid: c.req.param('uid'), partnerId: body.partner_id },
      });
      throw new HTTPException(404, { message: 'partner not found' });
    }
    if (partnerRow.status !== 'active') {
      if (BILLING_URL) {
        // Hand off to breeze-billing. On payment success, breeze-billing
        // flips partners.status='active' and returns the user to
        // /oauth/consent?uid=<UID>, where this handler falls through to
        // grant.save() below.
        let billingUrl: URL;
        try {
          billingUrl = new URL(BILLING_URL);
        } catch (err) {
          logOauthError({
            errorId: ERROR_IDS.OAUTH_CONSENT_PARTNER_STATUS_FAILED,
            message: 'BILLING_URL is not a valid URL — cannot redirect inactive partner',
            err,
            context: { BILLING_URL, uid: c.req.param('uid') },
          });
          throw new HTTPException(500, { message: 'billing service misconfigured' });
        }
        billingUrl.searchParams.set('uid', c.req.param('uid'));
        return c.json({ redirectTo: billingUrl.toString() });
      }
      throw new HTTPException(402, { message: 'subscription_required' });
    }

    const grant = new (provider as any).Grant({
      accountId: userId,
      clientId: details.params.client_id as string,
    });
    const promptDetails = (details.prompt.details as any) ?? {};
    const missingOidcScopes =
      (promptDetails.missingOIDCScope as string[] | undefined) ??
      (promptDetails.scopes?.new as string[] | undefined) ??
      [];
    if (missingOidcScopes.length) grant.addOIDCScope(missingOidcScopes.join(' '));

    const missingResourceScopes =
      (promptDetails.missingResourceScopes as Record<string, string[]> | undefined) ?? {};
    // MCP-OAUTH-01 (Fix round 1): oidc-provider's `checkResource` runs at
    // /oauth/auth time, BEFORE a partner is chosen (hasGrant:false at that
    // point), so `missingResourceScopes[OAUTH_RESOURCE_URL]` is populated
    // with the client's FULL requested scope set — never narrowed by any
    // partner policy. `Grant.addResourceScope` UNIONS with prior values
    // (oidc-provider lib/models/grant.js addResourceScope), so if this loop
    // wrote that unfiltered set here, the later partner-policy-narrowed
    // `addResourceScope` call below could never shrink it back down. Skip
    // the MCP resource here entirely — the effective-scopes call below owns
    // it exclusively and unconditionally, so it is the ONLY write the MCP
    // resource ever receives. Non-MCP resources (if any) are unaffected.
    // (#2363 interplay) The MCP resource may be keyed by an accepted alias
    // (…/sse, trailing slash, …/message) on flows that predate or bypass the
    // /oauth/auth normalization, so match the full accepted set — not just
    // the canonical OAUTH_RESOURCE_URL — or an alias-keyed flow would get
    // the unfiltered union write this skip exists to prevent.
    for (const [res, scopes] of Object.entries(missingResourceScopes)) {
      if (isAcceptedResourceIndicator(res)) continue;
      grant.addResourceScope(res, scopes.join(' '));
    }
    // H3: only grant the intersection of (requested) ∩ (displayed). The UI
    // shows scopes from `prompt.details.scopes.new`; previously-accepted
    // scopes for this client live in `prompt.details.scopes.accepted`.
    // Granting anything outside that union would silently expand permissions
    // beyond what the consent screen shows the user.
    const requestedScopes = (details.params.scope as string | undefined)?.split(' ').filter(Boolean) ?? [];
    const displayedScopeSet = new Set<string>([
      ...((promptDetails.scopes?.new as string[] | undefined) ?? []),
      ...((promptDetails.scopes?.accepted as string[] | undefined) ?? []),
      // missingOIDCScope / missingResourceScopes also represent scopes the
      // provider expected the consent prompt to surface — include them so
      // we don't accidentally drop scopes the prompt machinery wants
      // satisfied (otherwise the provider would re-prompt forever).
      ...((promptDetails.missingOIDCScope as string[] | undefined) ?? []),
      ...Object.values(missingResourceScopes).flat(),
    ]);
    // When `prompt.details` carries no scopes at all, oidc-provider has not
    // generated consent metadata for this interaction. That happens in two
    // states: the `login` prompt (single-step login+consent, no prior OIDC
    // session), and a `consent` prompt whose only reason is `consent_prompt`
    // — the client sent `prompt=consent` but an existing grant already
    // covers every requested scope, so nothing is "new" or "missing"
    // (an MCP client re-authorizing after losing its token, 2026-09-11).
    // The consent UI in both states is rendered from `details.params.scope`
    // itself (see the GET `/interaction/:uid` handler above, and
    // `apps/web/src/components/oauth/ConsentForm.tsx`), so falling back to
    // the request's scope param here matches what the user actually saw on
    // screen. The H3 invariant — "don't grant a scope the consent UI didn't
    // display" — still holds because the request scope passed through
    // oidc-provider's `scopes` whitelist before this point. Without this
    // fallback the security check 400s `invalid_scope` on every first-visit
    // consent (regression caught by the OAuth integration test in CI smoke)
    // and on every re-consent, leaving the user unable to re-authorize.
    if (displayedScopeSet.size === 0) {
      for (const s of requestedScopes) displayedScopeSet.add(s);
    }
    const grantedScopes = requestedScopes.filter((s) => displayedScopeSet.has(s));
    if (requestedScopes.length > 0 && grantedScopes.length === 0) {
      throw new HTTPException(400, { message: 'invalid_scope' });
    }
    // MCP-OAUTH-01: recompute the MCP-scope intersection authoritatively
    // against the SELECTED partner's current `mcp_allowed_scopes` policy —
    // never trust the browser (or the earlier GET response) to have already
    // applied it. `grantedScopes` above is already the requested∩displayed
    // intersection, so it's the authoritative "requested" input here (no
    // separate `displayed` arg needed). This applies on every consent path,
    // INCLUDING the `prompt=login` single-step fallback a few lines above,
    // where `displayedScopeSet` is seeded straight from the request's own
    // scope param — that fallback only established H3 (displayed ⊇ granted);
    // it says nothing about partner policy, so without this step a POST
    // could still persist a scope the selected partner's policy forbids.
    const effectiveMcpScopes = await computeEffectiveMcpScopes({
      requested: grantedScopes,
      partnerId: body.partner_id,
      hasGrant: true,
    });
    const finalGrantedScopes = [
      ...grantedScopes.filter((s) => !s.startsWith('mcp:')),
      ...effectiveMcpScopes,
    ];
    // Grant the intersection at BOTH the OIDC and resource level. The
    // provider's consent prompt machinery checks `missingOIDCScope` against
    // the OIDC grant set even for scopes that "logically" belong to a
    // resource indicator (because they appear in the auth request's
    // `scope` parameter). Granting them in both places means the consent
    // prompt is auto-satisfied on resume.
    if (finalGrantedScopes.length) grant.addOIDCScope(finalGrantedScopes.join(' '));
    // MCP-OAUTH-01 (Fix round 1): unconditional — this is the ONLY write
    // the MCP resource ever receives (the missingResourceScopes loop above
    // explicitly skips it), so there is no earlier broader write for
    // Grant.addResourceScope's union semantics to fail to shrink.
    if (resource && effectiveMcpScopes.length) {
      grant.addResourceScope(resource, effectiveMcpScopes.join(' '));
    }

    const grantId = await grant.save();
    // We can't put `breeze` on the Grant payload — oidc-provider's
    // Grant.IN_PAYLOAD allowlist drops unknown fields on save. Stash the
    // tenancy metadata in a process-local side table keyed by grantId and in
    // the Grant DB row, then read it back in `buildExtraTokenClaims` when the
    // access token is minted.
    //
    // Fail closed: if persistence fails the Grant row exists with NULL
    // partner_id, and resuming the flow would mint a JWT with `partner_id:
    // null` that bearer middleware rejects. The Grant.save() above is
    // recoverable on a retry click since the auth code is short-lived.
    try {
      await setGrantBreezeMeta(grantId, {
        partner_id: body.partner_id,
        org_id: orgId,
        mcp_domains: body.mcp_domains,
        mcp_tool_list_mode: body.mcp_tool_list_mode,
      });
    } catch {
      // setGrantBreezeMeta already logs with errorId. Surface a generic 500
      // to the consent client; they can retry.
      throw new HTTPException(500, { message: 'failed to persist grant metadata' });
    }

    // H2 proper fix: record the (client, partner) relationship in the
    // `oauth_client_partner_grants` join table instead of stomping the
    // single-winner `oauth_clients.partner_id` column. A DCR client_id is
    // shared across every Breeze partner (Claude.ai registers once; every
    // tenant reuses the same row), so each partner needs its own visibility
    // + revocation record. INSERT-on-conflict-do-update: first consent
    // creates the row; subsequent consents bump `last_consented_at`.
    //
    // TODO(security, post-transition): once we've confirmed no callers
    // still rely on `oauth_clients.partner_id` for authorization, drop the
    // column in a follow-up migration. The adapter already writes NULL
    // there on DCR and the consent route no longer touches it.
    const clientIdForUpdate = details.params.client_id as string;
    const insertResult = await asSystem(async () => {
      const rows = await db.insert(oauthClientPartnerGrants)
        .values({ clientId: clientIdForUpdate, partnerId: body.partner_id })
        .onConflictDoUpdate({
          target: [oauthClientPartnerGrants.clientId, oauthClientPartnerGrants.partnerId],
          set: { lastConsentedAt: new Date() },
        })
        .returning({
          firstConsentedAt: oauthClientPartnerGrants.firstConsentedAt,
          lastConsentedAt: oauthClientPartnerGrants.lastConsentedAt,
        });
      return rows;
    });
    // First-consent detection: onConflictDoUpdate always returns a row, so
    // we distinguish "newly inserted" vs. "conflict-updated" by comparing
    // firstConsentedAt and lastConsentedAt — a fresh INSERT produces two
    // equal timestamps (both default to now()), whereas a conflict-update
    // bumps only `lastConsentedAt`.
    const grantRow = insertResult[0];
    const partnerGrantRecorded =
      !!grantRow &&
      grantRow.firstConsentedAt.getTime() === grantRow.lastConsentedAt.getTime();
    // LOW: emit an audit-log entry so cross-tenant activity on shared DCR
    // client rows is observable. `partner_grant_recorded` is the first
    // consent from this partner, `partner_grant_refreshed` is a re-consent
    // (e.g. the app was revoked and the user re-authorized it).
    try {
      writeRouteAudit(c as any, {
        orgId: orgId,
        action: partnerGrantRecorded
          ? 'oauth.client.partner_grant_recorded'
          : 'oauth.client.partner_grant_refreshed',
        resourceType: 'oauth_client',
        resourceId: clientIdForUpdate,
        details: {
          client_id: clientIdForUpdate,
          partner_id: body.partner_id,
          user_id: userId,
          grantId,
          mcpDomains: body.mcp_domains,
          mcpToolListMode: body.mcp_tool_list_mode,
        },
      });
    } catch (err) {
      // Audit logging is best-effort; never break the consent flow if it
      // fails. Surface to stderr/Sentry via the existing OAuth logger.
      logOauthError({
        errorId: ERROR_IDS.OAUTH_PROVIDER_SERVER_ERROR,
        message: 'Failed to write partner-grant audit event',
        err,
        context: { clientId: clientIdForUpdate, partnerId: body.partner_id },
      });
    }

    // The interaction loaded above is already the one this browser's
    // `_interaction` cookie names (loadInteractionForThisBrowser), so set the
    // result on it directly and return the canonical resume URL.
    (details as any).result = {
      login: { accountId: userId },
      consent: { grantId },
    };
    // Pin the consenting user so a follow-up POST by a different user
    // hits the H1 mismatch check on `lastSubmission` even if `details.session`
    // hasn't been populated yet (rare pre-login resume edge).
    (details as any).lastSubmission = { accountId: userId };
    await (details as any).save((details as any).exp - Math.floor(Date.now() / 1000));
    const redirectTo = `${OAUTH_ISSUER}/oauth/auth/${details.uid}`;
    return c.json({ redirectTo });
  });
}
