import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MONITOR_KINDS, monitorKindSchema, monitorSeveritySchema, type MonitorKind } from '@breeze/shared';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { fetchAllSites } from '@/lib/fetchAllSites';
import DeliveryPreview from './DeliveryPreview';
const initial = 'preview/high/all/all';
/** As long as a list waits for what a person saved. A limit that cannot be read stays unknown, and the server then decides. */
const LIMIT_READ_MS = 5_000;
function parseHash(hash: string): string | undefined {
  // The other parts of the page keep their own `&key=value` behind this choice.
  const own = hash.split('&')[0] ?? '';
  const [prefix, severity, kind, site, extra] = own.split('/');
  if (prefix !== 'preview' || extra || !monitorSeveritySchema.safeParse(severity).success) return undefined;
  if (kind !== 'all' && !monitorKindSchema.safeParse(kind).success) return undefined;
  if (site !== 'all' && !/^[0-9a-f-]{36}$/i.test(site ?? '')) return undefined;
  return own;
}
export default function DeliveryRuleSetPreview({ orgId, siteLimited = false, siteLimitUnknown = false, refreshToken, channels }: {
  orgId: string | null;
  /** The person is limited to some sites: the server answers them only for one of these, never without a site. */
  siteLimited?: boolean;
  /** That is not known yet: a question without a site would be refused if they are. */
  siteLimitUnknown?: boolean;
  refreshToken?: number; channels?: ReadonlyArray<{ id: string; name: string }>;
}) {
  const { t } = useTranslation('monitoring');
  const [hash, setHash] = useHashState<string>(initial, parseHash);
  const [, severityValue, kindValue, siteValue] = hash.split('/');
  const severity = monitorSeveritySchema.parse(severityValue);
  const kind = kindValue === 'all' ? undefined : kindValue as MonitorKind;
  const [sites, setSites] = useState<Array<{ id: string; name: string }>>([]);
  const [sitesError, setSitesError] = useState(false);
  const [sitesAttempt, readSitesAgain] = useState(0);
  /** The organization whose sites were read: an empty list before that says nothing. */
  const [sitesReadFor, setSitesReadFor] = useState<string | null>(null);
  useEffect(() => {
    let active = true; setSites([]); setSitesError(false); setSitesReadFor(null);
    if (orgId) void fetchAllSites<{ id: string; name: string }>(`/orgs/sites?organizationId=${encodeURIComponent(orgId)}`)
      .then(rows => { if (active) { setSites(rows); setSitesReadFor(orgId); } })
      .catch(() => { if (active) setSitesError(true); });
    return () => { active = false; };
  }, [orgId, sitesAttempt]);
  const [limitOverdue, setLimitOverdue] = useState(false);
  useEffect(() => {
    if (!siteLimitUnknown) return;
    const timer = setTimeout(() => setLimitOverdue(true), LIMIT_READ_MS);
    return () => { clearTimeout(timer); setLimitOverdue(false); };
  }, [siteLimitUnknown]);
  const chosen = sites.some(s => s.id === siteValue) ? siteValue : undefined;
  const site = chosen ?? (siteLimited ? sites[0]?.id : undefined);
  const noSiteToTest = siteLimited && orgId !== null && sitesReadFor === orgId && sites.length === 0;
  // Without a site there is nothing to ask for a limited person; the failed read of the sites says so itself.
  const waits = (siteLimited || (siteLimitUnknown && !limitOverdue)) && orgId !== null && site === undefined;
  const change = (severity: string, kind: string, site: string) => {
    const next = `preview/${severity}/${kind}/${site}`;
    setHash(next);
    const others = window.location.hash.replace(/^#/, '').split('&').filter(part => part.includes('='));
    // No step in the history: Back would move the address under a form that is opened later.
    replaceUrl(`${window.location.pathname}${window.location.search}#${[next, ...others].join('&')}`);
  };
  return <section className="space-y-3" data-testid="delivery-rule-set-preview">
    <h2 className="text-lg font-semibold">{t('editor.deliveryPreview.testRules')}</h2>
    <div className="flex flex-wrap gap-3">
      <label className="space-y-1 text-sm">{t('editor.fields.severity')}<select className="block h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" data-testid="delivery-preview-severity" value={severity}
        onChange={e => change(e.target.value, kindValue!, siteValue!)}>
        {(['critical', 'high', 'medium', 'low', 'info'] as const).map(s => <option key={s} value={s}>{t(/* i18n-dynamic */ `severities.${s}`)}</option>)}
      </select></label>
      <label className="space-y-1 text-sm">{t('editor.deliveryPreview.kind')}<select className="block h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" value={kindValue} data-testid="delivery-preview-kind"
        onChange={e => change(severity, e.target.value, siteValue!)}>
        <option value="all">{t('editor.deliveryPreview.noKind')}</option>
        {MONITOR_KINDS.map(k => <option key={k} value={k}>{t(/* i18n-dynamic */ `kinds.${k}`)}</option>)}
      </select></label>
      <label className="space-y-1 text-sm">{t('editor.deliveryPreview.site')}<select className="block h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" value={site ?? (siteLimited ? '' : 'all')} disabled={siteLimited && waits} data-testid="delivery-preview-site"
        onChange={e => change(severity, kindValue!, e.target.value)}>
        {!siteLimited && <option value="all">{t('editor.deliveryPreview.noSite')}</option>}
        {sites.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select></label>
    </div>
    {sitesError && <p role="alert">{t('editor.deliveryPreview.sitesFailed')} <button type="button" className="underline" data-testid="delivery-preview-sites-retry" onClick={() => readSitesAgain(n => n + 1)}>{t('common:actions.retry')}</button></p>}
    {noSiteToTest && <p role="status" className="text-sm text-muted-foreground" data-testid="delivery-preview-no-site">{t('editor.deliveryPreview.noSiteToTest')}</p>}
    {waits && !noSiteToTest && !(siteLimited && sitesError) && <p role="status" className="text-sm text-muted-foreground">{t('editor.deliveryPreview.loading')}</p>}
    {!waits && <DeliveryPreview orgId={orgId} severity={severity} kind={kind} siteId={site} refreshToken={refreshToken} channels={channels} />}
  </section>;
}
