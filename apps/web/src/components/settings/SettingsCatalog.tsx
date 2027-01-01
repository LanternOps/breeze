import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Search } from 'lucide-react';
import '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useFlowsGate, useToolSourcesGate } from '../../stores/featuresStore';
import { useJwtClaims } from '../../lib/authScope';
import { useAutopayEnabled } from '../../lib/autopayVisibility';
import { useWispEnabled } from '../../lib/wispVisibility';
import { isNavGateVisible } from '../../lib/navGates';
import { usePreviewFeatures } from '../../lib/featureMaturity';
import MaturityBadge from '../shared/MaturityBadge';
import { SETTINGS_CATALOG, SETTINGS_GROUPS, type SettingsGroup } from '../../lib/settingsCatalog';
import { searchPalette } from '../../lib/paletteIndex';
import { PALETTE_VIEWS } from '../../lib/palettePages';
import { useExtensionNavigation } from '../extensions/useExtensionNavigation';

/**
 * The /settings index (#6220): one card per settings screen, grouped, searchable,
 * gated by the same `isNavGateVisible` predicate the sidebar uses. With `group`
 * it is that group's hub page (Settings → AI, W04 #10135): only that group's
 * cards, no group heading (the page title names it). `sidebarOnly` hub entries
 * never render as cards. The search is the one of Cmd+K (`searchPalette`), so a
 * word finds the same settings in both places; the index also lists the tabs
 * inside a page that the word belongs to.
 */
export default function SettingsCatalog({ group }: { group?: SettingsGroup } = {}) {
  const { t } = useTranslation(['common', 'pages', 'settings', 'billing']);
  const isPlatformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin === true);
  const permissions = useAuthStore((s) => s.user?.permissions);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const serviceManagementMode = useOrgStore((s) => s.serviceManagementMode);
  const autopayEnabled = useAutopayEnabled();
  const wispEnabled = useWispEnabled();
  const { enabled: toolSourcesEnabled } = useToolSourcesGate();
  const { enabled: flowsEnabled } = useFlowsGate();
  // Hidden features the server previews (/config, loaded by the gates above).
  const previewFeatures = usePreviewFeatures();
  const extensionNav = useExtensionNavigation();
  // An extension is loaded when its registry entry contributes navigation; the
  // hook only yields hrefs it validated as `/extensions/<name>/...`.
  const loadedExtensions = useMemo(
    () => [...new Set(extensionNav.map((link) => link.href.split('/')[2]).filter(Boolean))],
    [extensionNav],
  );
  const jwt = useJwtClaims();
  const scope = jwt.status === 'resolved' ? jwt.claims.scope : null;
  const [query, setQuery] = useState('');

  const { entries, tabs } = useMemo(() => {
    const ctx = {
      isPlatformAdmin,
      permissions,
      getScope: () => scope,
      autopayEnabled,
      toolSourcesEnabled,
      flowsEnabled,
      aiForOfficeEnabled: false,
      wispEnabled,
      serviceManagementMode,
      canManagePartnerWide,
      loadedExtensions,
      previewFeatures,
    };
    const q = query.trim();
    const translate = (key: string, fallback: string, values?: Record<string, string>) =>
      t(/* i18n-dynamic */ key, { defaultValue: fallback, ...values }) as string;
    const { settings: found, pages } = searchPalette(q, ctx, translate);
    // A card that is in the menu too is also found by its menu words.
    const foundHrefs = new Set([...found, ...pages].map((hit) => hit.href));
    // A word of a tab of its records: the hit says how to get there.
    const wayTo = new Map(pages.filter((hit) => hit.id !== hit.href && hit.id.startsWith(`${hit.href}:`)).map((hit) => [hit.href, hit.description]));
    const shown = SETTINGS_CATALOG.filter((e) => !e.sidebarOnly && (!group || e.group === group) && isNavGateVisible(e, ctx))
      .map((e) => ({
        ...e,
        title: t(/* i18n-dynamic */ e.labelKey, { defaultValue: e.name }),
        description: wayTo.get(e.href) ?? (e.descriptionKey ? t(/* i18n-dynamic */ e.descriptionKey, { defaultValue: '' }) : ''),
      }))
      .filter((e) => !q || foundHrefs.has(e.href));
    // What is left is a tab: it has no card, so it says which page it is on.
    const pageHrefs = new Set(SETTINGS_CATALOG.filter((e) => isNavGateVisible(e, ctx)).map((e) => e.href));
    const inside = group ? [] : found.filter((hit) => !pageHrefs.has(hit.href)).map((hit) => {
      const view = PALETTE_VIEWS.find((v) => v.href === hit.href);
      const page = SETTINGS_CATALOG.find((e) => e.href === (view ? view.parent : '/settings/partner'));
      return {
        href: hit.href,
        title: hit.title,
        page: page ? translate(page.labelKey, page.name) : '',
        // Of a view it is the name of its page.
        description: view ? '' : hit.description,
      };
    });
    return { entries: shown, tabs: inside };
  }, [isPlatformAdmin, permissions, canManagePartnerWide, scope, serviceManagementMode, toolSourcesEnabled, flowsEnabled, autopayEnabled, wispEnabled, loadedExtensions, previewFeatures, group, query, t]);

  return (
    <div className="space-y-6" data-testid="settings-catalog">
      <div className="relative max-w-md">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          data-testid="settings-search"
          aria-label={t('pages:settingsIndex.search.label')}
          placeholder={t('pages:settingsIndex.search.placeholder')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
      </div>

      {entries.length === 0 && tabs.length === 0 && (
        <p data-testid="settings-no-results" className="text-sm text-muted-foreground">
          {group ? (
            <>
              {t('pages:settingsIndex.noResultsAi')}{' '}
              <a href="/settings" className="text-primary hover:underline">{t('pages:settingsIndex.openAll')}</a>
            </>
          ) : t('pages:settingsIndex.noResults')}
        </p>
      )}

      {(group ? [group] : SETTINGS_GROUPS).map((g) => {
        const items = entries.filter((e) => e.group === g);
        if (items.length === 0) return null;
        return (
          <section key={g} data-testid={`settings-group-${g}`} className="space-y-3">
            {!group && (
              <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
                {t(/* i18n-dynamic */ `pages:settingsIndex.groups.${g}`)}
              </h2>
            )}
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {items.map((e) => {
                const Icon = e.icon;
                return (
                  <a
                    key={e.id}
                    href={e.href}
                    data-testid={e.id === 'billing-payments' ? 'autopay-settings-card-payments' : `settings-card-${e.id}`}
                    className="flex items-start gap-3 rounded-lg border bg-card p-4 shadow-xs transition hover:border-primary hover:shadow-md"
                  >
                    <Icon className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="space-y-1">
                      <span className="flex items-center gap-2 font-medium">
                        <span>{e.title}</span>
                        {e.feature && <MaturityBadge feature={e.feature} variant="tag" />}
                      </span>
                      {e.description && (
                        <span className="block text-sm text-muted-foreground">{e.description}</span>
                      )}
                    </span>
                  </a>
                );
              })}
            </div>
          </section>
        );
      })}

      {tabs.length > 0 && (
        <section data-testid="settings-group-tabs" className="space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            {t('pages:settingsIndex.tabs.heading')}
          </h2>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {tabs.map((tab) => (
              <a
                key={tab.href}
                href={tab.href}
                className="min-w-0 space-y-1 rounded-lg border bg-card p-4 shadow-xs transition hover:border-primary hover:shadow-md"
              >
                <span className="block font-medium">{tab.title}</span>
                <span className="block text-sm text-muted-foreground">{t('pages:settingsIndex.tabs.onPage', { page: tab.page })}</span>
                {tab.description && <span className="block text-sm text-muted-foreground">{tab.description}</span>}
              </a>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
