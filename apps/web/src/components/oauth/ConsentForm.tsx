import { useEffect, useMemo, useState, useRef, type RefObject } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { McpGrantableDomain, McpToolListMode, ResolvedMcpToolListMode } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import McpDomainPicker, { isMcpDomainSelectionValid } from '../shared/McpDomainPicker';
import McpToolListModeField from '../shared/McpToolListModeField';
// Initializes the shared i18next singleton. This page's layout has no Sidebar
// (which is what pulls i18n in elsewhere), so without this every t() call here
// renders its raw key.
import '../../lib/i18n';

interface PartnerOption {
  partnerId: string;
  partnerName: string;
  // MCP-OAUTH-01: the partner-policy-narrowed scope set for THIS partner
  // (provider-supported ∩ requested ∩ displayed ∩ that partner's
  // mcp_allowed_scopes), computed authoritatively by the API. Optional so
  // older/partial responses degrade to the top-level `scopes` fallback
  // rather than crashing.
  effectiveScopes?: string[];
  // #12429: the mode of the user's newest active connection to this app for
  // THIS partner, and what it resolves to. Optional for an older API.
  prior_mcp_tool_list_mode?: McpToolListMode | null;
  effective_mcp_tool_list_mode?: ResolvedMcpToolListMode;
}

interface InteractionDetails {
  uid: string;
  client: {
    client_id: string;
    // MCP-OAUTH-08: UNVERIFIED, client-supplied DCR metadata. Rendered as
    // ordinary escaped React text and always labelled unverified — never
    // treated as a trusted identity.
    display_name: string;
    verification: 'unverified';
    // The exact callback the authorization code will be delivered to, and its
    // origin. Empty strings signal missing metadata → fail-closed render.
    redirect_uri: string;
    redirect_origin: string;
    // B-W03 (#6157): 'metadata_document' = the client_id is an https URL whose
    // host publishes the app's details (CIMD). That host is NOT a verified
    // identity — the integration stays labelled unverified. Optional so an
    // older API that omits them renders as before.
    registration?: 'metadata_document' | 'dynamic';
    client_id_host?: string | null;
    redirect_host?: string;
    localhost_redirect?: boolean;
  };
  scopes: string[];
  resource: string | null;
  partners: PartnerOption[];
  mcp_tool_list_default?: McpToolListMode;
  // True when this session cannot approve or deny without MFA. Optional for
  // an older API, which then refuses on submit instead.
  decision_requires_mfa?: boolean;
}

type ViewState =
  | { kind: 'loading' }
  | { kind: 'unauthenticated' }
  | { kind: 'redirect-loop' }
  | { kind: 'expired' }
  | { kind: 'error'; message: string }
  | { kind: 'no-tenants' }
  | { kind: 'ready'; details: InteractionDetails }
  | { kind: 'submitting'; details: InteractionDetails };

function isHighRiskScope(scope: string): boolean {
  return scope === 'mcp:execute';
}

function loginRedirectTarget(uid: string): string {
  const params = new URLSearchParams({ uid });
  const next = `/oauth/consent?${params.toString()}`;
  return `/auth?next=${encodeURIComponent(next)}`;
}

// Per-uid so parallel OAuth flows in the same tab don't trip each other.
function redirectGuardKey(uid: string): string {
  return `oauth-consent-redirect-attempt:${uid}`;
}

// Detects an unauthenticated → /auth → unauthenticated bounce so we don't
// pinball forever when the auth cookie can't be set (3rd-party cookie
// blocking, CSP, sandboxed iframe). Returns true on the second hit and
// clears the marker so a manual retry can succeed.
function detectRedirectLoop(uid: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const key = redirectGuardKey(uid);
    const prior = window.sessionStorage.getItem(key);
    if (prior) {
      window.sessionStorage.removeItem(key);
      return true;
    }
    window.sessionStorage.setItem(key, String(Date.now()));
    return false;
  } catch (err) {
    // sessionStorage unavailable (cookies/storage blocked) — assume looping
    // since the surrounding bounce is most likely caused by the same block.
    console.warn('[consent] sessionStorage unavailable; treating as redirect loop', err);
    return true;
  }
}

function clearRedirectGuard(uid: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(redirectGuardKey(uid));
  } catch {
    // Same storage block as detectRedirectLoop — nothing to clear, nothing to do.
  }
}

export interface ConsentFormProps {
  uid: string;
}

export default function ConsentForm({ uid }: ConsentFormProps) {
  const { t } = useTranslation('common');
  // A refusal the API marks with a code is shown in the user's language.
  const refusalMessage = (body: { code?: unknown } | null | undefined): string | undefined =>
    body?.code === 'interaction_not_in_this_browser'
      ? t('longTail.oauth.ConsentForm.errors.notThisBrowser')
      : body?.code === 'MFA_REQUIRED'
        ? t('errors:MFA_REQUIRED')
        : undefined;
  const [state, setState] = useState<ViewState>({ kind: 'loading' });
  const [partnerId, setPartnerId] = useState<string>('');
  // null = every tool; a restricted list is posted as `mcp_domains` (#6156).
  const [mcpDomains, setMcpDomains] = useState<McpGrantableDomain[] | null>(null);
  // null = inherit the deployment default; posted as `mcp_tool_list_mode` (#12429).
  const [toolListMode, setToolListMode] = useState<McpToolListMode | null>(null);

  // Re-consent starts from the selected partner's own prior mode, so choosing
  // another partner starts over from that one's.
  const selectPartner = (partner: PartnerOption | undefined) => {
    setPartnerId(partner?.partnerId ?? '');
    setToolListMode(partner?.prior_mcp_tool_list_mode ?? null);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithAuth(`/oauth/interaction/${encodeURIComponent(uid)}`);
        if (cancelled) return;
        if (res.status === 401) {
          if (detectRedirectLoop(uid)) {
            setState({ kind: 'redirect-loop' });
            return;
          }
          // Fallback state for environments where navigation is blocked (tests).
          window.location.href = loginRedirectTarget(uid);
          setState({ kind: 'unauthenticated' });
          return;
        }
        // Any non-401 response means auth worked (or the link is dead) — clear
        // the bounce marker so the user's NEXT consent flow starts fresh.
        clearRedirectGuard(uid);
        if (res.status === 404) {
          setState({ kind: 'expired' });
          return;
        }
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          if (cancelled) return;
          setState({
            kind: 'error',
            message: refusalMessage(body) ?? body?.message ?? t('longTail.oauth.ConsentForm.errors.requestFailed', { status: res.status }),
          });
          return;
        }
        const details = (await res.json()) as InteractionDetails;
        if (cancelled) return;
        if (details.partners.length === 0) {
          setState({ kind: 'no-tenants' });
          return;
        }
        selectPartner(details.partners[0]);
        setState({ kind: 'ready', details });
      } catch (err) {
        if (cancelled) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : t('longTail.oauth.ConsentForm.errors.network') });
      }
    })();
    return () => { cancelled = true; };
  }, [uid]);

  // The refusal takes the place of the button that was pressed, so its title takes the focus.
  const titleRef = useRef<HTMLHeadingElement>(null);
  const decided = useRef(false);
  useEffect(() => {
    if (state.kind === 'error' && decided.current) titleRef.current?.focus();
  }, [state.kind]);

  const submit = async (approve: boolean) => {
    if (state.kind !== 'ready') return;
    decided.current = true;
    setState({ kind: 'submitting', details: state.details });
    try {
      const res = await fetchWithAuth(`/oauth/interaction/${encodeURIComponent(uid)}/consent`, {
        method: 'POST',
        body: JSON.stringify({
          partner_id: partnerId,
          approve,
          mcp_domains: approve ? mcpDomains : null,
          mcp_tool_list_mode: approve ? toolListMode : null,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setState({
          kind: 'error',
          message: refusalMessage(body) ?? body?.message ?? t('longTail.oauth.ConsentForm.errors.submissionFailed', { status: res.status }),
        });
        return;
      }
      const { redirectTo } = (await res.json()) as { redirectTo: string };
      window.location.href = redirectTo;
    } catch (err) {
      setState({ kind: 'error', message: err instanceof Error ? err.message : t('longTail.oauth.ConsentForm.errors.network') });
    }
  };

  if (state.kind === 'loading') return <ConsentShell><p className="text-sm text-muted-foreground">{t('longTail.oauth.ConsentForm.loading')}</p></ConsentShell>;

  if (state.kind === 'unauthenticated') {
    return (
      <ConsentShell title={t('longTail.oauth.ConsentForm.signInTitle')}>
        <p className="text-sm text-muted-foreground">
          {t('longTail.oauth.ConsentForm.signInDescription')}
        </p>
        <a
          href={loginRedirectTarget(uid)}
          className="inline-flex h-10 items-center justify-center rounded-md bg-emerald-600 px-4 text-sm font-medium text-white transition hover:bg-emerald-700"
        >
          {t('longTail.oauth.ConsentForm.signInAction')}
        </a>
      </ConsentShell>
    );
  }

  if (state.kind === 'redirect-loop') {
    // Reached after one bounce through /auth that came right back here as 401.
    // Almost always a cookie/storage block — surface a hard stop instead of
    // pinballing the user.
    return (
      <ConsentShell title={t('longTail.oauth.ConsentForm.redirectLoopTitle')}>
        <p className="text-sm text-muted-foreground">
          {t('longTail.oauth.ConsentForm.redirectLoopDescription')}
        </p>
        <a
          href={loginRedirectTarget(uid)}
          className="inline-flex h-10 items-center justify-center rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
        >
          {t('common:actions.retry')}
        </a>
      </ConsentShell>
    );
  }

  if (state.kind === 'expired') {
    return (
      <ConsentShell title={t('longTail.oauth.ConsentForm.expiredTitle')}>
        <p className="text-sm text-muted-foreground">
          {t('longTail.oauth.ConsentForm.expiredDescription')}
        </p>
      </ConsentShell>
    );
  }

  if (state.kind === 'no-tenants') {
    return (
      <ConsentShell title={t('longTail.oauth.ConsentForm.noTenantsTitle')}>
        <p className="text-sm text-muted-foreground">
          {t('longTail.oauth.ConsentForm.noTenantsDescription')}
        </p>
      </ConsentShell>
    );
  }

  if (state.kind === 'error') {
    return (
      <ConsentShell title={t('common:states.error')} titleRef={titleRef} error={state.message} />
    );
  }

  const details = state.details;
  const submitting = state.kind === 'submitting';

  // MCP-OAUTH-01 (design §1): render the SELECTED partner's authoritative
  // effective scope set, not the raw client-requested/displayed set — a
  // read-only or execute-disabled partner's policy may narrow it. Fall back
  // to `details.scopes` if no partner is selected yet or the field is
  // absent, so this never crashes on a partial/older response.
  const selectedPartner = details.partners.find((p) => p.partnerId === partnerId);
  const selectedPartnerScopes = selectedPartner?.effectiveScopes ?? details.scopes;

  const displayName = details.client.display_name?.trim() || details.client.client_id;
  const isMetadataDocument = details.client.registration === 'metadata_document';
  const showClientIdSubtitle = displayName !== details.client.client_id;

  // MCP-OAUTH-08: fail closed if we can't show the user where the
  // authorization code will actually be routed. Approving without a verified
  // callback destination is exactly the phishing case this screen guards
  // against, so render a hard stop instead of an Approve button.
  const redirectUri = details.client.redirect_uri?.trim() ?? '';
  const redirectOrigin = details.client.redirect_origin?.trim() ?? '';
  if (!redirectUri || !redirectOrigin) {
    return (
      <ConsentShell
        title={t('longTail.oauth.ConsentForm.missingRedirectTitle')}
        error={t('longTail.oauth.ConsentForm.missingRedirectDescription')}
      />
    );
  }

  return (
    <ConsentShell
      title={t('longTail.oauth.ConsentForm.consentTitle', { displayName })}
      subtitle={showClientIdSubtitle ? t('longTail.oauth.ConsentForm.clientId', { clientId: details.client.client_id }) : undefined}
    >
      <UnverifiedNotice />

      {isMetadataDocument && details.client.client_id_host && (
        <p data-testid="oauth-metadata-host" className="text-xs text-muted-foreground break-all">
          {t('longTail.oauth.ConsentForm.metadataHostedAt', { host: details.client.client_id_host })}
        </p>
      )}

      <CallbackDestination origin={redirectOrigin} />

      {isMetadataDocument && details.client.localhost_redirect === true && (
        <div
          data-testid="oauth-localhost-warning"
          role="alert"
          className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-300"
        >
          {t('longTail.oauth.ConsentForm.localhostRedirectWarning')}
        </div>
      )}

      <ScopeList scopes={selectedPartnerScopes} />

      <McpDomainPicker
        idPrefix="consent"
        variant="consent"
        value={mcpDomains}
        onChange={setMcpDomains}
        disabled={submitting}
      />

      <McpToolListModeField
        idPrefix="consent"
        variant="connection"
        value={toolListMode}
        effective={
          toolListMode === (selectedPartner?.prior_mcp_tool_list_mode ?? null)
            ? selectedPartner?.effective_mcp_tool_list_mode ?? null
            : null
        }
        deploymentDefault={details.mcp_tool_list_default ?? 'full'}
        onChange={setToolListMode}
        disabled={submitting}
      />

      {details.partners.length > 1 && (
        <TenantPicker
          partners={details.partners}
          value={partnerId}
          onChange={(id) => selectPartner(details.partners.find((p) => p.partnerId === id))}
          disabled={submitting}
        />
      )}

      {details.decision_requires_mfa ? (
        <div
          role="alert"
          className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-300"
        >
          <p>{t('errors:MFA_REQUIRED')}</p>
          <p className="mt-1">
            {t('longTail.oauth.ConsentForm.mfaNextStep')}{' '}
            <a href="/auth/mfa/setup" className="font-medium underline">
              {t('longTail.oauth.ConsentForm.mfaSetupAction')}
            </a>
          </p>
        </div>
      ) : (
      <div className="flex gap-3 pt-2">
        <button
          type="button"
          onClick={() => submit(true)}
          aria-disabled={submitting || undefined}
          disabled={!partnerId || !isMcpDomainSelectionValid(mcpDomains)}
          className="inline-flex h-10 flex-1 items-center justify-center rounded-md bg-emerald-600 px-4 text-sm font-medium text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
        >
          {submitting ? t('longTail.oauth.ConsentForm.approving') : t('longTail.oauth.ConsentForm.approve')}
        </button>
        <button
          type="button"
          onClick={() => submit(false)}
          aria-disabled={submitting || undefined}
          className="inline-flex h-10 items-center justify-center rounded-md border border-input bg-transparent px-4 text-sm font-medium transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
        >
          {t('longTail.oauth.ConsentForm.deny')}
        </button>
      </div>
      )}

      <p className="pt-2 text-xs text-muted-foreground">
        <Trans
          i18nKey="longTail.oauth.ConsentForm.revokeHint"
          ns="common"
          components={{
            // A new tab: leaving this page would end the request.
            appsLink: <a href="/account/connected-apps" target="_blank" rel="noopener noreferrer" className="font-medium text-foreground underline" />,
          }}
        />
      </p>
    </ConsentShell>
  );
}

function ConsentShell({
  title,
  subtitle,
  error,
  titleRef,
  children,
}: {
  title?: string;
  subtitle?: string;
  error?: string;
  titleRef?: RefObject<HTMLHeadingElement | null>;
  children?: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      {title && <h2 ref={titleRef} tabIndex={-1} className="text-base font-semibold tracking-tight focus:outline-hidden">{title}</h2>}
      {subtitle && (
        <p className="mt-1 font-mono text-xs text-muted-foreground break-all">{subtitle}</p>
      )}
      {/* In the page from the first state on: a region that comes with its text is not read everywhere. */}
      <div role="alert" className="text-sm text-red-600 not-empty:mt-4">{error}</div>
      {children && <div className={`mt-4 space-y-4 ${title ? '' : 'mt-0'}`}>{children}</div>}
    </div>
  );
}

// MCP-OAUTH-08: an always-on "unverified" banner. The display name is
// self-reported DCR metadata (an attacker can register a client literally
// named "Microsoft 365"), so we tell the user Breeze has NOT vouched for this
// integration's identity and to rely on the callback destination below.
function UnverifiedNotice() {
  const { t } = useTranslation('common');
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-700/60 dark:bg-amber-950/40">
      <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">
        {t('longTail.oauth.ConsentForm.unverifiedLabel')}
      </p>
      <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
        {t('longTail.oauth.ConsentForm.unverifiedDescription')}
      </p>
    </div>
  );
}

// MCP-OAUTH-08: show the EXACT callback origin the authorization code will be
// delivered to. `origin` is client-controlled but rendered as ordinary
// escaped React text (never dangerouslySetInnerHTML), so a hostile value can
// only ever appear as inert text.
function CallbackDestination({ origin }: { origin: string }) {
  const { t } = useTranslation('common');
  return (
    <div>
      <p className="text-sm font-medium">{t('longTail.oauth.ConsentForm.callbackLabel')}</p>
      <p
        data-testid="oauth-callback-origin"
        className="mt-1 font-mono text-sm break-all text-foreground"
      >
        {origin}
      </p>
    </div>
  );
}

function ScopeList({ scopes }: { scopes: string[] }) {
  const { t } = useTranslation('common');
  const items = useMemo(() => (scopes.length ? scopes : ['mcp:read', 'mcp:write']), [scopes]);
  const scopeLabels: Record<string, string> = {
    'mcp:read': t('longTail.oauth.ConsentForm.scopes.mcpRead'),
    'mcp:write': t('longTail.oauth.ConsentForm.scopes.mcpWrite'),
    'mcp:execute': t('longTail.oauth.ConsentForm.scopes.mcpExecute'),
    openid: t('longTail.oauth.ConsentForm.scopes.openid'),
    offline_access: t('longTail.oauth.ConsentForm.scopes.offlineAccess'),
  };
  return (
    <div>
      <p className="text-sm font-medium">{t('longTail.oauth.ConsentForm.scopeIntro')}</p>
      <ul className="mt-2 space-y-1.5 text-sm text-muted-foreground">
        {items.map((scope) => (
          <li key={scope} className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className={`mt-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                isHighRiskScope(scope) ? 'bg-red-500' : 'bg-emerald-500'
              }`}
            />
            <span className={isHighRiskScope(scope) ? 'font-medium text-red-700' : undefined}>
              {scopeLabels[scope] ?? scope}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TenantPicker({
  partners,
  value,
  onChange,
  disabled,
}: {
  partners: PartnerOption[];
  value: string;
  onChange: (id: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="space-y-2">
      <label htmlFor="oauth-tenant" className="text-sm font-medium">
        {t('longTail.oauth.ConsentForm.tenantPickerLabel')}
      </label>
      <select
        id="oauth-tenant"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className="block h-10 w-full rounded-md border border-input bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
      >
        {partners.map((p) => (
          <option key={p.partnerId} value={p.partnerId}>{p.partnerName}</option>
        ))}
      </select>
    </div>
  );
}
