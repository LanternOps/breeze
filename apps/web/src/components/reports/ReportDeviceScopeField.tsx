import { useMemo } from 'react';
import { Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { DeploymentTargetConfig } from '@breeze/shared';
import { DeviceTargetSelector } from '../filters/DeviceTargetSelector';

/**
 * Report types whose generator honours `config.filters.groupIds` (#13138).
 * Mirrors `deviceGroupScope: true` in apps/api/src/services/reportRegistry.ts
 * (device_inventory, software_inventory, compliance); the server refuses the
 * key on any other type, so keep the two lists equal.
 */
const GROUP_SCOPE_REPORT_TYPES: ReadonlySet<string> = new Set(['device_inventory', 'software_inventory', 'compliance']);

export function reportTypeHasGroupScope(type: string | undefined): boolean {
  return !!type && GROUP_SCOPE_REPORT_TYPES.has(type);
}

interface ReportDeviceScopeFieldProps {
  /** The report's organization; null while none is chosen yet. */
  orgId: string | null;
  /** A series: only partner-wide groups are offered (they resolve inside each organization). */
  series: boolean;
  value: string[];
  onChange: (groupIds: string[]) => void;
  reportType: string;
  /** Partner-wide ids stored on the report that are not among the listed groups. */
  onUnavailableGroupsChange?: (groupIds: string[]) => void;
}

export function ReportDeviceScopeField({
  orgId,
  series,
  value,
  onChange,
  reportType,
  onUnavailableGroupsChange,
}: ReportDeviceScopeFieldProps) {
  const { t } = useTranslation('reports');
  const target = useMemo<DeploymentTargetConfig>(
    () => (value.length > 0 ? { type: 'groups', groupIds: value } : { type: 'all' }),
    [value],
  );

  if (!reportTypeHasGroupScope(reportType)) return null;

  return (
    <div className="space-y-3" data-testid="report-device-scope">
      <div className="flex items-center gap-2">
        <Users className="h-4 w-4 text-muted-foreground" />
        <div>
          <h3 className="text-sm font-semibold">{t('reports.reportBuilder.deviceScope.title')}</h3>
          <p className="text-xs text-muted-foreground">
            {series
              ? t('reports.reportBuilder.deviceScope.seriesDescription')
              : t('reports.reportBuilder.deviceScope.description')}
          </p>
        </div>
      </div>
      <DeviceTargetSelector
        value={target}
        onChange={(next) => onChange(next.type === 'groups' ? (next.groupIds ?? []) : [])}
        modes={['all', 'groups']}
        showPreview={false}
        executionTarget={false}
        orgId={orgId ?? undefined}
        groupOwnerScope={series ? 'partner' : 'organization'}
        onUnavailableGroupsChange={onUnavailableGroupsChange}
      />
    </div>
  );
}
