import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  ChevronDown, ChevronRight, Edit, Globe, Loader2,
  Monitor, Network, Plus, Trash2, X,
} from 'lucide-react';
import { makeOrgFetch } from '../organizations/record/orgRecordFetch';
import { asList } from '@/lib/asList';
import { buildRemoteProxyPageUrl } from '@/lib/remoteTunnelUrls';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { ListPager } from '../shared/list/ListPager';
import { SortableTh } from '../shared/SortableTh';
import { usePermissions } from '@/lib/permissions';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { SortedPages, useSortedPages } from './useSortedPages';
import { EntityLink, entityHref } from '../shared/EntityLink';
import { ErrorState, LoadingState, NoMatchState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';

type AllowlistRule = {
  id: string; siteId: string; pattern: string; description: string;
  source: 'discovery' | 'policy' | 'manual'; enabled: boolean; assetName?: string;
};
type ActiveTunnel = {
  id: string; siteId: string | null; type: 'vnc' | 'proxy'; targetHost: string; targetPort: number;
  deviceId: string; /** Absent from an API that does not send it. */
  deviceName?: string | null; startedAt: string | null; createdAt: string;
};
type Props = {
  orgId: string;
  sites?: Array<{ id: string; name: string }>;
};

const BADGE: Record<string, string> = {
  discovery: 'bg-blue-50 text-blue-700',
  policy: 'bg-purple-50 text-purple-700',
  manual: 'bg-gray-50 text-gray-700',
};
const SOURCE_LABEL_KEYS: Record<AllowlistRule['source'], string> = {
  discovery: 'orgRemoteAccessSettings.allowlist.sources.discovery',
  policy: 'orgRemoteAccessSettings.allowlist.sources.policy',
  manual: 'orgRemoteAccessSettings.allowlist.sources.manual',
};

/** `host:port`, with an IPv6 address in brackets. */
const tunnelTarget = (tunnel: ActiveTunnel): string =>
  `${tunnel.targetHost.includes(':') ? `[${tunnel.targetHost}]` : tunnel.targetHost}:${tunnel.targetPort}`;

/** `GET /tunnels` answers this many at most, the newest, without a total. */
const TUNNELS_AT_MOST = 100;
const NO_RULES: AllowlistRule[] = [];
/** From this many sites on, the list gets a search box. */
const SITE_SEARCH_FROM = 10;

export default function OrgRemoteAccessSettings({ orgId, sites: propSites }: Props) {
  const { t } = useTranslation('settings');
  // Every request names THIS org. The tunnel allowlist routes take their org
  // from `?orgId=`, which fetchWithAuth otherwise fills from the header
  // switcher — a different org whenever the switcher is not on this page's.
  const mayChangeRules = useMayChange('devices', 'execute');
  const mayOpenTunnels = useMayChange('remote', 'access');
  const mayCloseTunnels = mayChangeRules && mayOpenTunnels;
  const opensSites = usePermissions().can('sites', 'read');
  const orgFetch = useMemo(() => makeOrgFetch(orgId), [orgId]);
  const [fetchedSites, setFetchedSites] = useState<Array<{ id: string; name: string }>>([]);
  const sites = propSites ?? fetchedSites;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [allowlists, setAllowlists] = useState<Record<string, AllowlistRule[]>>({});
  const [sitesLoading, setSitesLoading] = useState(!propSites);
  const [sitesError, setSitesError] = useState<LoadError | null>(null);
  const [siteSearch, setSiteSearch] = useState('');
  const [allowlistErrors, setAllowlistErrors] = useState<Record<string, LoadError | null>>({});
  const [tunnelsError, setTunnelsError] = useState<LoadError | null>(null);
  const [tunnels, setTunnels] = useState<ActiveTunnel[]>([]);
  const [addFor, setAddFor] = useState<string | null>(null);
  const [rulePattern, setRulePattern] = useState('');
  const [ruleDesc, setRuleDesc] = useState('');
  const [editId, setEditId] = useState<string | null>(null);
  const [editPat, setEditPat] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [loadingSites, setLoadingSites] = useState<Set<string>>(new Set());
  const [tunnelsLoading, setTunnelsLoading] = useState(false);
  // What the open question is about: the rule to delete or the tunnel to close.
  const [question, setQuestion] = useState<{ rule: AllowlistRule } | { tunnel: ActiveTunnel } | null>(null);
  const [writing, setWriting] = useState(false);

  // Every site: `/orgs/sites` answers in pages, and a site past the first one
  // could not be given a rule.
  const loadSites = useCallback(async () => {
    if (propSites) return;
    setSitesLoading(true);
    setSitesError(null);
    try {
      setFetchedSites(await fetchAllSites<{ id: string; name: string }>(
        `/orgs/sites?organizationId=${orgId}`, { orgIdOverride: orgId }, { strictShape: true },
      ));
    } catch (err) {
      setSitesError(loadErrorFromThrown(err));
    } finally {
      setSitesLoading(false);
    }
  }, [orgId, propSites]);

  useEffect(() => { void loadSites(); }, [loadSites]);

  const fetchAllowlist = useCallback(async (siteId: string) => {
    setLoadingSites(p => new Set(p).add(siteId));
    try {
      const res = await orgFetch(`/tunnels/allowlist?siteId=${siteId}`);
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) throw loadErrorFromStatus(res.status, data);
      setAllowlists(p => ({ ...p, [siteId]: asList<AllowlistRule>(data, 'rules') }));
      setAllowlistErrors(p => ({ ...p, [siteId]: null }));
    } catch (err) {
      const failure = loadErrorFromThrown(err);
      setAllowlistErrors(p => ({ ...p, [siteId]: failure }));
    } finally {
      setLoadingSites(p => { const n = new Set(p); n.delete(siteId); return n; });
    }
  }, [orgFetch]);

  const fetchTunnels = useCallback(async () => {
    setTunnelsLoading(true);
    try {
      const res = await orgFetch('/tunnels?status=active');
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) throw loadErrorFromStatus(res.status, data);
      setTunnels(asList<ActiveTunnel>(data, 'tunnels'));
      setTunnelsError(null);
    } catch (err) {
      setTunnelsError(loadErrorFromThrown(err));
    } finally { setTunnelsLoading(false); }
  }, [orgFetch]);

  useEffect(() => { fetchTunnels(); }, [fetchTunnels]);

  const toggle = (id: string) => {
    setExpanded(p => {
      const n = new Set(p);
      if (n.has(id)) { n.delete(id); } else { n.add(id); if (!allowlists[id]) fetchAllowlist(id); }
      return n;
    });
  };

  /** One change: true when the server made it. The outcome is a toast either way. */
  const change = async (request: () => Promise<Response>, successMessage: string, errorFallback: string): Promise<boolean> => {
    if (writing) return false;
    setWriting(true);
    try {
      await runAction({ request, successMessage, errorFallback, onUnauthorized: () => void navigateTo('/login', { replace: true }) });
      return true;
    } catch (err) {
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: errorFallback });
      return false;
    } finally {
      setWriting(false);
    }
  };

  const addRule = async (siteId: string) => {
    if (!rulePattern.trim()) return;
    const added = await change(
      () => orgFetch('/tunnels/allowlist', {
        method: 'POST',
        body: JSON.stringify({ direction: 'destination', siteId, pattern: rulePattern.trim(), description: ruleDesc.trim(), source: 'manual' }),
      }),
      t('orgRemoteAccessSettings.allowlist.added'),
      t('orgRemoteAccessSettings.errors.addRule'),
    );
    if (!added) return;
    setAddFor(null); setRulePattern(''); setRuleDesc('');
    await fetchAllowlist(siteId);
  };

  const updateRule = async (rule: AllowlistRule, patch: Partial<AllowlistRule>) => {
    const updated = await change(
      () => orgFetch(`/tunnels/allowlist/${rule.id}`, { method: 'PUT', body: JSON.stringify(patch) }),
      t('orgRemoteAccessSettings.allowlist.updated'),
      t('orgRemoteAccessSettings.errors.updateRule'),
    );
    if (!updated) return;
    await fetchAllowlist(rule.siteId); setEditId(null);
  };

  const confirmQuestion = async () => {
    if (!question) return;
    const done = 'rule' in question
      ? await change(
        () => orgFetch(`/tunnels/allowlist/${question.rule.id}`, { method: 'DELETE' }),
        t('orgRemoteAccessSettings.allowlist.deleted'),
        t('orgRemoteAccessSettings.errors.deleteRule'),
      )
      : await change(
        () => orgFetch(`/tunnels/${question.tunnel.id}`, { method: 'DELETE' }),
        t('orgRemoteAccessSettings.tunnels.closed'),
        t('orgRemoteAccessSettings.errors.closeTunnel'),
      );
    setQuestion(null);
    if (!done) return;
    await ('rule' in question ? fetchAllowlist(question.rule.siteId) : fetchTunnels());
  };

  const search = siteSearch.trim().toLowerCase();
  const shownSites = search ? sites.filter(site => site.name.toLowerCase().includes(search)) : sites;
  const sitePages = useSortedPages({ rows: shownSites, valueOf: {}, testId: 'remote-access-sites', inAddress: false });

  return (
    <section className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
      <div>
        <h2 className="text-lg font-semibold">{t('orgRemoteAccessSettings.title')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('orgRemoteAccessSettings.description')}
        </p>
      </div>
      <ReadOnlyNote allowed={mayChangeRules} className="" />

      <ConfirmDialog
        open={question !== null}
        onClose={() => setQuestion(null)}
        onConfirm={() => void confirmQuestion()}
        isLoading={writing}
        dialogTestId="remote-access-confirm-dialog"
        confirmTestId="remote-access-confirm"
        title={question && 'tunnel' in question
          ? t('orgRemoteAccessSettings.tunnels.closeTitle')
          : t('orgRemoteAccessSettings.allowlist.deleteTitle')}
        message={question === null ? '' : 'tunnel' in question
          ? t('orgRemoteAccessSettings.tunnels.closeMessage', { target: tunnelTarget(question.tunnel) })
          : t('orgRemoteAccessSettings.allowlist.deleteMessage', { pattern: question.rule.pattern })}
        confirmLabel={question && 'tunnel' in question ? t('orgRemoteAccessSettings.tunnels.close') : t('common:actions.delete')}
      />

      {/* Per-site accordion */}
      <div className="space-y-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">{t('orgRemoteAccessSettings.sites.title')}</h3>
        {sites.length >= SITE_SEARCH_FROM && (
          <input
            type="search"
            value={siteSearch}
            onChange={e => { setSiteSearch(e.target.value); sitePages.resetPage(); }}
            placeholder={t('orgRemoteAccessSettings.sites.search')}
            aria-label={t('orgRemoteAccessSettings.sites.search')}
            data-testid="remote-access-site-search"
            className="h-9 w-full max-w-sm rounded-md border bg-background px-3 text-sm"
          />
        )}
        <StateRegion label={t('orgRemoteAccessSettings.sites.title')} className="space-y-2">
        {sitesError ? (
          <ErrorState
            size="sm"
            testId="remote-access-sites-error"
            title={t('orgRemoteAccessSettings.errors.loadSites')}
            message={sitesError.message}
            onRetry={sitesError.retryable ? () => void loadSites() : undefined}
          />
        ) : sitesLoading ? (
          <LoadingState layout="rows" columns={1} testId="remote-access-sites-loading" />
        ) : sites.length === 0 ? (
          <p className="text-sm italic text-muted-foreground">{t('orgRemoteAccessSettings.sites.empty')}</p>
        ) : shownSites.length === 0 ? (
          <NoMatchState object={t('common:stateParts.objects.sites')} testId="remote-access-sites-no-match" onClearFilters={() => setSiteSearch('')} />
        ) : null}

        {sitePages.pageRows.map(site => {
          const open = expanded.has(site.id);
          const loading = loadingSites.has(site.id);
          const rules = allowlists[site.id] ?? NO_RULES;
          const rulesError = allowlistErrors[site.id];
          const active = tunnels.filter(t => t.siteId === site.id);

          return (
            <div key={site.id} className="rounded-lg border">
              <div className="flex items-center pr-4 hover:bg-muted/40">
              <button type="button" onClick={() => toggle(site.id)} aria-expanded={open}
                className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left text-sm font-medium">
                {open ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
                <Globe className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="flex-1">{site.name}</span>
                {active.length > 0 && (
                  <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700">
                    {t('orgRemoteAccessSettings.sites.activeCount', { count: active.length })}
                  </span>
                )}
              </button>
              {opensSites && (
                <a href={entityHref('site', site.id)} data-testid={`remote-access-site-${site.id}`}
                  aria-label={t('orgRemoteAccessSettings.sites.openNamed', { name: site.name })}
                  className="inline-flex min-h-[24px] shrink-0 items-center text-xs text-muted-foreground underline decoration-border underline-offset-4 hover:decoration-current">
                  {t('orgRemoteAccessSettings.sites.open')}
                </a>
              )}
              </div>

              {open && (
                <div className="space-y-4 border-t px-4 py-4">
                  {loading ? (
                    <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                      <Loader2 className="h-4 w-4 animate-spin" /> {t('common:states.loading')}
                    </div>
                  ) : (
                    <>
                      {/* No list of tunnels or rules says what a policy allows: point at the site's own policies. */}
                      <p className="text-sm text-muted-foreground">
                        {t('orgRemoteAccessSettings.policy.note')}{' '}
                        <a href={entityHref('site', site.id, 'policies')} data-testid={`remote-access-site-policies-${site.id}`}
                          className="text-primary underline underline-offset-4">{t('orgRemoteAccessSettings.policy.link')}</a>
                      </p>

                      {/* Destination Allowlist */}
                      <div>
                        <div className="mb-2 flex items-center justify-between">
                          <p className="text-sm font-medium">{t('orgRemoteAccessSettings.allowlist.title')}</p>
                          <button type="button" disabled={!mayChangeRules} onClick={() => { setAddFor(site.id); setRulePattern(''); setRuleDesc(''); }}
                            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">
                            <Plus className="h-3 w-3" /> {t('orgRemoteAccessSettings.allowlist.addRule')}
                          </button>
                        </div>

                        {addFor === site.id && (
                          <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-muted/30 p-3">
                            <div className="flex-1 space-y-1">
                              <label className="text-xs font-medium">{t('orgRemoteAccessSettings.allowlist.patternLabel')}</label>
                              <input type="text" value={rulePattern} onChange={e => setRulePattern(e.target.value)}
                                placeholder={t('orgRemoteAccessSettings.allowlist.patternPlaceholder')} className="h-8 w-full rounded-md border bg-background px-2 text-sm" />
                            </div>
                            <div className="flex-1 space-y-1">
                              <label className="text-xs font-medium">{t('common:labels.description')}</label>
                              <input type="text" value={ruleDesc} onChange={e => setRuleDesc(e.target.value)}
                                placeholder={t('orgRemoteAccessSettings.allowlist.descriptionPlaceholder')} className="h-8 w-full rounded-md border bg-background px-2 text-sm" />
                            </div>
                            <button type="button" onClick={() => addRule(site.id)}
                              className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90">{t('common:actions.save')}</button>
                            <button type="button" onClick={() => setAddFor(null)}
                              className="h-8 rounded-md border px-3 text-xs font-medium hover:bg-muted">{t('common:actions.cancel')}</button>
                          </div>
                        )}

                        {rulesError ? (
                          <ErrorState
                            size="sm"
                            testId={`remote-access-rules-error-${site.id}`}
                            title={t('orgRemoteAccessSettings.errors.loadAllowlist')}
                            message={rulesError.message}
                            onRetry={rulesError.retryable ? () => void fetchAllowlist(site.id) : undefined}
                          />
                        ) : rules.length === 0 ? (
                          <p className="text-xs italic text-muted-foreground">{t('orgRemoteAccessSettings.allowlist.empty')}</p>
                        ) : (
                          <SortedPages
                            rows={rules}
                            testId={`remote-access-rules-${site.id}`}
                            inAddress={false}
                            valueOf={{
                              pattern: (rule: AllowlistRule) => rule.pattern,
                              source: (rule: AllowlistRule) => t(/* i18n-dynamic */ SOURCE_LABEL_KEYS[rule.source]),
                              description: (rule: AllowlistRule) => rule.description,
                              enabled: (rule: AllowlistRule) => (rule.enabled ? 0 : 1),
                            }}
                          >{list => (<>
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="border-b text-left text-xs font-medium text-muted-foreground">
                                  <SortableTh {...list.column('pattern', t('orgRemoteAccessSettings.allowlist.columns.pattern'))} className="px-0 pb-2 pr-3" />
                                  <SortableTh {...list.column('source', t('orgRemoteAccessSettings.allowlist.columns.source'))} className="px-0 pb-2 pr-3" />
                                  <SortableTh {...list.column('description', t('common:labels.description'))} className="px-0 pb-2 pr-3" />
                                  <SortableTh {...list.column('enabled', t('common:states.enabled'))} className="px-0 pb-2 pr-3" />
                                  <th className="pb-2">{t('common:labels.actions')}</th>
                                </tr>
                              </thead>
                              <tbody>
                                {list.pageRows.map(rule => (
                                  <tr key={rule.id} className="border-b last:border-0">
                                    <td className="py-2 pr-3">
                                      {editId === rule.id
                                        ? <input type="text" value={editPat} onChange={e => setEditPat(e.target.value)}
                                            className="h-7 w-full rounded border bg-background px-2 text-xs" />
                                        : <code className="font-mono text-xs">{rule.pattern}</code>}
                                    </td>
                                    <td className="py-2 pr-3">
                                      <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${BADGE[rule.source] ?? ''}`}>
                                        {t(/* i18n-dynamic */ SOURCE_LABEL_KEYS[rule.source])}
                                      </span>
                                    </td>
                                    <td className="py-2 pr-3 text-xs text-muted-foreground">
                                      {editId === rule.id
                                        ? <input type="text" value={editDesc} onChange={e => setEditDesc(e.target.value)}
                                            className="h-7 w-full rounded border bg-background px-2 text-xs" />
                                        : <>
                                            {rule.source === 'policy' && <span className="italic">{t('orgRemoteAccessSettings.allowlist.managedByPolicy')} </span>}
                                            {rule.source === 'discovery' && rule.assetName && <span>{t('orgRemoteAccessSettings.allowlist.fromAsset', { asset: rule.assetName })} </span>}
                                            {rule.description}
                                          </>}
                                    </td>
                                    <td className="py-2 pr-3">
                                      <span className={`text-xs font-medium ${rule.enabled ? 'text-emerald-600' : 'text-muted-foreground'}`}>
                                        {rule.enabled ? t('common:labels.yes') : t('common:labels.no')}
                                      </span>
                                    </td>
                                    <td className="py-2">
                                      {rule.source === 'manual' && mayChangeRules && (
                                        <div className="flex items-center gap-1">
                                          {editId === rule.id ? (<>
                                            <button type="button" onClick={() => updateRule(rule, { pattern: editPat, description: editDesc })}
                                              className="rounded px-2 py-0.5 text-xs font-medium text-primary hover:bg-primary/10">{t('common:actions.save')}</button>
                                            <button type="button" onClick={() => setEditId(null)}
                                              className="rounded px-2 py-0.5 text-xs font-medium text-muted-foreground hover:bg-muted">{t('common:actions.cancel')}</button>
                                          </>) : (<>
                                            <button type="button" title={t('common:actions.edit')} className="rounded p-1 text-muted-foreground hover:text-foreground"
                                              onClick={() => { setEditId(rule.id); setEditPat(rule.pattern); setEditDesc(rule.description); }}>
                                              <Edit className="h-3.5 w-3.5" />
                                            </button>
                                            <button type="button" title={rule.enabled ? t('common:actions.disable') : t('common:actions.enable')}
                                              onClick={() => updateRule(rule, { enabled: !rule.enabled })}
                                              className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground">
                                              {rule.enabled ? t('common:actions.disable') : t('common:actions.enable')}
                                            </button>
                                            <button type="button" title={t('common:actions.delete')} onClick={() => setQuestion({ rule })}
                                              className="rounded p-1 text-muted-foreground hover:text-destructive">
                                              <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                          </>)}
                                        </div>
                                      )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {list.pager && <ListPager {...list.pager} />}
                          </>)}</SortedPages>
                        )}
                      </div>

                      {/* Active Tunnels */}
                      <div>
                        <div className="mb-2 flex items-center justify-between">
                          <p className="text-sm font-medium">{t('orgRemoteAccessSettings.tunnels.title')}</p>
                          <button type="button" onClick={fetchTunnels} disabled={tunnelsLoading}
                            className="text-xs text-primary underline hover:no-underline disabled:opacity-50">
                            {tunnelsLoading ? t('orgRemoteAccessSettings.tunnels.refreshing') : t('common:actions.refresh')}
                          </button>
                        </div>
                        {!tunnelsError && tunnels.length >= TUNNELS_AT_MOST && (
                          <p className="mb-2 text-xs text-muted-foreground" data-testid={`remote-access-tunnels-cut-${site.id}`}>
                            {t('orgRemoteAccessSettings.tunnels.newestOnly', { count: TUNNELS_AT_MOST })}
                          </p>
                        )}
                        {tunnelsError ? (
                          <ErrorState
                            size="sm"
                            testId={`remote-access-tunnels-error-${site.id}`}
                            title={t('orgRemoteAccessSettings.errors.loadActiveTunnels')}
                            message={tunnelsError.message}
                            busy={tunnelsLoading}
                            onRetry={tunnelsError.retryable ? () => void fetchTunnels() : undefined}
                          />
                        ) : active.length === 0 ? (
                          // Of a list that was cut nobody can say that the site has none.
                          tunnels.length < TUNNELS_AT_MOST
                            && <p className="text-xs italic text-muted-foreground">{t('orgRemoteAccessSettings.tunnels.empty')}</p>
                        ) : (
                          <SortedPages
                            rows={active}
                            complete={tunnels.length < TUNNELS_AT_MOST}
                            testId={`remote-access-tunnels-${site.id}`}
                            inAddress={false}
                            valueOf={{
                              type: (tunnel: ActiveTunnel) => t(/* i18n-dynamic */ `orgRemoteAccessSettings.tunnels.types.${tunnel.type}`),
                              target: (tunnel: ActiveTunnel) => tunnelTarget(tunnel),
                              device: (tunnel: ActiveTunnel) => tunnel.deviceName,
                              // The oldest start is the longest duration.
                              duration: (tunnel: ActiveTunnel) => -Date.parse(tunnel.startedAt ?? tunnel.createdAt),
                            }}
                          >{list => (<>
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="border-b text-left text-xs font-medium text-muted-foreground">
                                  {tunnels.length >= TUNNELS_AT_MOST ? (<>
                                    <th className="pb-2 pr-3">{t('common:labels.type')}</th>
                                    <th className="pb-2 pr-3">{t('orgRemoteAccessSettings.tunnels.columns.target')}</th>
                                    <th className="pb-2 pr-3">{t('common:labels.device')}</th>
                                    <th className="pb-2 pr-3">{t('orgRemoteAccessSettings.tunnels.columns.duration')}</th>
                                  </>) : (<>
                                    <SortableTh {...list.column('type', t('common:labels.type'))} className="px-0 pb-2 pr-3" />
                                    <SortableTh {...list.column('target', t('orgRemoteAccessSettings.tunnels.columns.target'))} className="px-0 pb-2 pr-3" />
                                    <SortableTh {...list.column('device', t('common:labels.device'))} className="px-0 pb-2 pr-3" />
                                    <SortableTh {...list.column('duration', t('orgRemoteAccessSettings.tunnels.columns.duration'))} className="px-0 pb-2 pr-3" />
                                  </>)}
                                  <th className="pb-2" />
                                </tr>
                              </thead>
                              <tbody>
                                {list.pageRows.map(tunnel => (
                                  <tr key={tunnel.id} className="border-b last:border-0">
                                    <td className="py-2 pr-3">
                                      <span className="inline-flex items-center gap-1 text-xs">
                                        {tunnel.type === 'vnc' ? <Monitor className="h-3.5 w-3.5 text-muted-foreground" />
                                          : <Network className="h-3.5 w-3.5 text-muted-foreground" />}
                                        {t(/* i18n-dynamic */ `orgRemoteAccessSettings.tunnels.types.${tunnel.type}`)}
                                      </span>
                                    </td>
                                    <td className="py-2 pr-3">
                                      {tunnel.type === 'proxy' ? (
                                        <a
                                          href={buildRemoteProxyPageUrl(tunnel.id, tunnelTarget(tunnel))}
                                          data-testid={`remote-access-tunnel-link-${tunnel.id}`}
                                          className="font-mono text-xs text-primary hover:underline"
                                        >
                                          {tunnelTarget(tunnel)}
                                        </a>
                                      ) : (
                                        <code className="font-mono text-xs">{tunnelTarget(tunnel)}</code>
                                      )}
                                    </td>
                                    <td className="py-2 pr-3 text-xs">
                                      <EntityLink kind="device" id={tunnel.deviceId} name={tunnel.deviceName ?? t('orgRemoteAccessSettings.tunnels.openDevice')} />
                                    </td>
                                    <td className="py-2 pr-3 text-xs tabular-nums">
                                      {(() => {
                                        const seconds = Math.max(0, Math.floor((Date.now() - new Date(tunnel.startedAt ?? tunnel.createdAt).getTime()) / 1000));
                                        const hours = Math.floor(seconds / 3600);
                                        const minutes = Math.floor((seconds % 3600) / 60);
                                        if (hours > 0) return t('orgRemoteAccessSettings.tunnels.durationHoursMinutes', { hours, minutes });
                                        if (minutes > 0) return t('orgRemoteAccessSettings.tunnels.durationMinutesSeconds', { minutes, seconds: seconds % 60 });
                                        return t('orgRemoteAccessSettings.tunnels.durationSeconds', { seconds });
                                      })()}
                                    </td>
                                    <td className="py-2">
                                      {mayCloseTunnels && <button type="button" onClick={() => setQuestion({ tunnel })} title={t('orgRemoteAccessSettings.tunnels.close')}
                                        className="rounded p-1 text-muted-foreground hover:text-destructive">
                                        <X className="h-3.5 w-3.5" />
                                      </button>}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {list.pager && <ListPager {...list.pager} />}
                          </>)}</SortedPages>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
        </StateRegion>
        {sitePages.pager && <ListPager {...sitePages.pager} />}
      </div>
    </section>
  );
}
