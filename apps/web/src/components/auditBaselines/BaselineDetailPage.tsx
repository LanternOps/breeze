import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Eye, BarChart3, Play } from 'lucide-react';
import { RecordPage, type RecordLoadError } from '../shared/record';
import { useRecordSource } from '../shared/record/useRecordSource';
import BaselineFormModal, { type Baseline } from './BaselineFormModal';
import BaselineOverviewTab from './BaselineOverviewTab';
import BaselineComplianceTab from './BaselineComplianceTab';
import BaselineApplyTab from './BaselineApplyTab';
import { loadBaselines, useBaselineLimit } from './baselineShared';

const osLabelKey: Record<string, string> = { windows: 'windows', macos: 'macos', linux: 'linux' };
const profileLabelKey: Record<string, string> = { cis_l1: 'cisL1', cis_l2: 'cisL2', custom: 'custom' };

type BaselineRecord = { baseline: Baseline; baselines: Baseline[]; canManage: boolean };

const NOT_FOUND: RecordLoadError = { kind: 'notFound' };

async function loadBaseline(id: string, signal: AbortSignal): Promise<BaselineRecord> {
  // Of every organization the user has: the link names the baseline, not what the header has selected.
  const { baselines, canManage } = await loadBaselines('/audit-baselines', { signal, skipOrgIdInjection: true });
  const baseline = baselines.find((b) => b.id === id);
  // The route answers a list: a baseline that does not exist is not in it.
  if (!baseline) throw NOT_FOUND;
  return { baseline, baselines, canManage };
}

export default function BaselineDetailPage({ baselineId = '' }: { baselineId?: string }) {
  const { t } = useTranslation(['security', 'common']);
  const source = useRecordSource(baselineId, loadBaseline);
  const limit = useBaselineLimit(source.record?.canManage ?? true);
  const [editing, setEditing] = useState(false);
  const word = (part: 'os' | 'profiles', keys: Record<string, string>, code: string) =>
    keys[code] ? t(/* i18n-dynamic */ `auditBaselinesBaselineOverviewTab.${part}.${keys[code]}`) : code;

  return (
    <>
      <RecordPage<BaselineRecord>
        {...source}
        // There is no link kind for a baseline; the header reads the kind only for an organization's own record.
        kind="policy"
        id={baselineId}
        object={t('auditBaselinesBaselineDetailPage.object')}
        home={{ href: '/audit-baselines', label: t('auditBaselinesBaselineDetailPage.backToAuditBaselines') }}
        copy={{ errorTitle: t('auditBaselinesBaselineDetailPage.messages.fetchFailed') }}
        testId="baseline"
        tabIdPrefix="baseline-detail-tab-"
        breadcrumbs={({ baseline }) => [
          { label: t('auditBaselinesAuditBaselinesPage.title'), href: '/audit-baselines' },
          { label: baseline.name },
        ]}
        header={({ baseline }) => ({
          title: baseline.name,
          status: {
            label: baseline.isActive ? t('auditBaselinesBaselineDetailPage.status.active') : t('auditBaselinesBaselineDetailPage.status.inactive'),
            role: baseline.isActive ? 'success' : 'neutral',
          },
          scope: { orgId: baseline.orgId },
          facts: [word('os', osLabelKey, baseline.osType), word('profiles', profileLabelKey, baseline.profile)],
          actions: limit === null
            ? [{
                id: 'edit',
                label: t('auditBaselinesBaselineOverviewTab.actions.edit'),
                appliesTo: () => true as const,
                primary: true,
                surfaces: ['record' as const],
                run: async () => setEditing(true),
              }]
            : [],
        })}
        tabs={() => [
          {
            id: 'overview',
            label: t('auditBaselinesBaselineDetailPage.tabs.overview'),
            icon: <Eye className="h-4 w-4" />,
            render: ({ baseline }) => <BaselineOverviewTab baseline={baseline} limit={limit} />,
          },
          {
            id: 'compliance',
            label: t('auditBaselinesBaselineDetailPage.tabs.compliance'),
            icon: <BarChart3 className="h-4 w-4" />,
            render: ({ baseline }) => <BaselineComplianceTab baseline={baseline} />,
          },
          {
            id: 'apply',
            label: t('auditBaselinesBaselineDetailPage.tabs.apply'),
            icon: <Play className="h-4 w-4" />,
            render: ({ baseline }) => <BaselineApplyTab baseline={baseline} />,
          },
        ]}
      />
      {editing && source.record && (
        <BaselineFormModal
          baseline={source.record.baseline}
          baselines={source.record.baselines}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void source.reload({ silent: true });
          }}
        />
      )}
    </>
  );
}
