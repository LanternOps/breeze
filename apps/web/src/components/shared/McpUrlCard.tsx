import { useEffect, useState } from 'react';
import { cn } from '../../lib/utils';
import { Trans, useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { ErrorState } from './states/ErrorState';
import { LoadingState } from './states/LoadingState';
import { StateRegion } from './states/StateRegion';

interface McpUrlCardProps {
  /** Full card with title + description (default) or compact one-liner */
  variant?: 'card' | 'compact';
  className?: string;
  /**
   * When true, show the address only if the API exposes the OAuth 2.1 discovery
   * doc, so we don't direct users to a URL their MCP client can't authenticate
   * against until the server-side flag is on. Without it the card says why; the
   * compact line (the sign-in page) renders nothing.
   */
  requireOAuth?: boolean;
}

/** `off`: the server says so, or the API has no discovery doc, which is how it looks with OAuth switched off. `failed`: nobody knows. */
type OAuthState = 'checking' | 'ready' | 'off' | 'failed';

function resolveApiBase(): string {
  return ((import.meta.env.PUBLIC_API_URL as string | undefined)?.trim() || window.location.origin).replace(/\/$/, '');
}

export default function McpUrlCard({ variant = 'card', className, requireOAuth = false }: McpUrlCardProps) {
  const { t } = useTranslation('common');
  const [url, setUrl] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [oauth, setOauth] = useState<OAuthState>(requireOAuth ? 'checking' : 'ready');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const base = resolveApiBase();
    setUrl(`${base}/api/v1/mcp/sse`);
    if (!requireOAuth) return;
    let cancelled = false;
    void (async () => {
      // Never rejects. A failed read, like an older server, leaves `mcpOAuth` undefined: then the address is asked.
      await useFeaturesStore.getState().load();
      if (cancelled) return;
      if (useFeaturesStore.getState().features.mcpOAuth === false) {
        setOauth('off');
        return;
      }
      try {
        const res = await fetch(`${base}/.well-known/oauth-authorization-server`, { method: 'GET' });
        if (!cancelled) setOauth(res.ok ? 'ready' : res.status === 404 ? 'off' : 'failed');
      } catch {
        if (!cancelled) setOauth('failed');
      }
    })();
    return () => { cancelled = true; };
  }, [requireOAuth, attempt]);

  if (oauth !== 'ready' && variant === 'compact') return null;

  const onCopy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked; user can still select the text manually.
    }
  };

  if (variant === 'compact') {
    return (
      <div className={cn('text-xs text-muted-foreground', className)}>
        <p className="mb-1">{t('shared.mcp.connecting')}</p>
        <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-2 py-1.5">
          <code className="flex-1 truncate font-mono chart-legend-xs" title={url}>
            {url || '…'}
          </code>
          <button
            type="button"
            onClick={onCopy}
            disabled={!url}
            className="shrink-0 rounded border bg-background px-2 py-0.5 chart-legend-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
          >
            {copied ? t('states.copied') : t('actions.copy')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <StateRegion label={t('shared.mcp.title')} className={cn('rounded-md border bg-card p-4', className)}>
      <h2 className="text-sm font-semibold">
        {t('shared.mcp.title')}
      </h2>
      {oauth === 'checking' && <div className="mt-3"><LoadingState layout="block" rows={2} testId="mcp-oauth-loading" /></div>}
      {oauth === 'off' && <OAuthOff />}
      {oauth === 'failed' && (
        <div className="mt-3">
          <ErrorState
            size="sm"
            title={t('shared.mcp.checkFailed')}
            onRetry={() => { setOauth('checking'); setAttempt((n) => n + 1); }}
            testId="mcp-oauth-error"
          />
        </div>
      )}
      {oauth === 'ready' && (
        <>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('shared.mcp.description')}
          </p>
          <div className="mt-3 flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2">
            <code className="flex-1 truncate font-mono text-xs" title={url}>
              {url || t('states.resolving')}
            </code>
            <button
              type="button"
              onClick={onCopy}
              disabled={!url}
              className="shrink-0 rounded-md border bg-background px-3 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              {copied ? t('states.copied') : t('actions.copy')}
            </button>
          </div>
        </>
      )}
    </StateRegion>
  );
}

/** Its own component: the sign-in page, which never draws it, has no person to ask about. */
function OAuthOff() {
  const { t } = useTranslation('common');
  const runsServer = useAuthStore((state) => state.user?.isPlatformAdmin === true);
  return (
    <p data-testid="mcp-oauth-off" className="mt-1 text-sm text-muted-foreground">
      {runsServer ? (
        <Trans
          t={t}
          i18nKey="shared.mcp.oauthOffAdmin"
          values={{ setting: 'MCP_OAUTH_ENABLED=true' }}
          components={{ code: <code className="rounded bg-muted px-1 break-all" /> }}
        />
      ) : t('shared.mcp.oauthOff')}
    </p>
  );
}
