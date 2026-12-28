/**
 * The /operator workspace (Operator Recipe Library W06 R1b): Tasks | Library.
 *
 * Tab state is `#tab=…` in the hash. A tab mounts on its first visit and then
 * stays mounted (hidden) so switching back does not refetch or lose state.
 * The Library is for the org currently selected in the org switcher; with no
 * org selected it says so instead of guessing one.
 */
import { useState, type ReactNode } from 'react';
import { ListChecks } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useHashState } from '@/lib/useHashState';
import { useOrgStore } from '../../stores/orgStore';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import OperatorTaskList from './OperatorTaskList';
import RecipeLibrary from './RecipeLibrary';
import StartRecipeForm from './StartRecipeForm';
import { readHashParam, writeHashParam } from './operatorHash';

const TABS = ['tasks', 'library'] as const;
type Tab = (typeof TABS)[number];
const TAB_PREFIX = 'operator-tab-';

export default function OperatorWorkspace() {
  const { t } = useTranslation('aiOperator');
  const orgId = useOrgStore((s) => s.currentOrgId);
  const [tab, setTab] = useHashState<Tab>('tasks', (hash) => {
    const v = readHashParam(hash, 'tab');
    return (TABS as readonly string[]).includes(v ?? '') ? (v as Tab) : undefined;
  });
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(new Set());
  const seen = new Set<Tab>([...visited, tab]);
  if (seen.size !== visited.size) setVisited(seen);

  const select = (next: Tab) => {
    setTab(next);
    writeHashParam('tab', next);
  };

  const label = (k: Tab) => (k === 'tasks' ? t('workspace.tabs.tasks') : t('workspace.tabs.library'));
  const panel = (k: Tab, body: ReactNode) => (
    <div role="tabpanel" id={overflowPanelId(k, TAB_PREFIX)} aria-labelledby={overflowTabId(k, TAB_PREFIX)} hidden={tab !== k}>
      {seen.has(k) ? body : null}
    </div>
  );

  return (
    <div className="space-y-4">
      <PageHeader icon={<ListChecks className="h-5 w-5" />} title={t('common:nav.aiTasks')} />
      <OverflowTabs
        tabs={TABS.map((k) => ({ id: k, label: label(k), icon: null }))}
        activeTab={tab}
        onTabChange={(id) => select(id as Tab)}
        ariaLabel={t('workspace.tabs.label')}
        testIdPrefix={TAB_PREFIX}
      />
      {panel('tasks', <OperatorTaskList active={tab === 'tasks'} />)}
      {panel('library', (
        <RecipeLibrary
          orgId={orgId}
          renderStart={orgId
            ? (w, close) => <StartRecipeForm workflow={w} orgId={orgId} launch={{ kind: 'library' }} onClose={close} />
            : undefined}
        />
      ))}
    </div>
  );
}
