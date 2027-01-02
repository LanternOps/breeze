import { useLayoutEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, Hourglass, Plug } from 'lucide-react';
// Initializes the shared i18next singleton before any island renders translated text.
import '../../../lib/i18n';
import { replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import { usePageHistory } from '../../../lib/usePageHistory';
import ConnectionsTab from './ConnectionsTab';
import DeprecationsTab from './DeprecationsTab';
import HealthTab from './HealthTab';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../../shared/OverflowTabs';

/**
 * /admin/system (spec 2026-09-23-system-connections-page-design.md §4, D7).
 * Platform-admin, read-only deployment status. Tabs: Connections (default),
 * Deprecations and Health (spec 2026-10-30-system-health-admin-design). The selected tab lives in the hash. An old link
 * says `?tab=`: the Astro route parses that server-side and passes `initialTab`, so SSR
 * and hydration agree, and the address is then rewritten to the hash.
 */

export type SystemTab = 'connections' | 'deprecations' | 'health';

const TABS: readonly SystemTab[] = ['connections', 'deprecations', 'health'];
const TAB_ID_PREFIX = 'system-tab-';
const TAB_ICONS = {
  connections: <Plug className="h-4 w-4" aria-hidden />,
  deprecations: <Hourglass className="h-4 w-4" aria-hidden />,
  health: <Activity className="h-4 w-4" aria-hidden />,
} satisfies Record<SystemTab, ReactNode>;

export function parseSystemTab(value: string | null | undefined): SystemTab {
  if (value === 'deprecations' || value === 'health') return value;
  return 'connections';
}

// React says that a layout effect does nothing on the server, where there is no address to rewrite.
const useBeforePaint = typeof window === 'undefined' ? () => {} : useLayoutEffect;

/** An old link's `?tab=` becomes the hash, in place. A tab that the hash names already counts. */
function rewriteOldLink() {
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  const tab = parseSystemTab(params.get('tab'));
  if (!params.has('tab')) return;
  const named = (TABS as readonly string[]).includes(hash.slice(1));
  params.delete('tab');
  const query = params.toString();
  replaceUrl(`${pathname}${query ? `?${query}` : ''}${named ? hash : tab === 'connections' ? '' : `#${tab}`}`);
}

export default function SystemPage({ initialTab = 'connections' }: { initialTab?: SystemTab }) {
  const { t } = useTranslation('admin');
  usePageHistory();
  // Before the hash is read: effects run in their order.
  useBeforePaint(rewriteOldLink, []);
  const [tab, setTab] = useHashState<SystemTab>(initialTab, parseSystemTab);

  const select = (next: SystemTab) => {
    window.location.hash = next;
    setTab(next);
  };

  const tabLabel = (id: SystemTab) => {
    if (id === 'connections') return t('admin.systemPage.tabs.connections');
    if (id === 'deprecations') return t('admin.systemPage.tabs.deprecations');
    return t('admin.systemPage.tabs.health');
  };

  return (
    <div className="p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{t('admin.systemPage.title')}</h1>
        <p className="text-sm text-muted-foreground mt-1 max-w-3xl">{t('admin.systemPage.description')}</p>
      </div>

      <OverflowTabs
        tabs={TABS.map((id) => ({ id, label: tabLabel(id), icon: TAB_ICONS[id] }))}
        activeTab={tab}
        onTabChange={(id) => select(parseSystemTab(id))}
        testIdPrefix={TAB_ID_PREFIX}
        ariaLabel={t('admin.systemPage.tabs.label')}
        mobileMode="scroll"
      />

      <div role="tabpanel" id={overflowPanelId(tab, TAB_ID_PREFIX)} aria-labelledby={overflowTabId(tab, TAB_ID_PREFIX)}>
        {tab === 'connections' ? <ConnectionsTab /> : tab === 'health' ? <HealthTab /> : <DeprecationsTab />}
      </div>
    </div>
  );
}
