import { useMemo, useState } from 'react';
import { ArrowLeft, Loader2, Monitor, RefreshCcw, Search } from 'lucide-react';
import { navigateTo } from '@/lib/navigation';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { OrgLoadFailedState } from '../shared/OrgLoadFailedState';
import { HostedDeviceList } from '../devices/DevicesPage';
import { useDeviceListPreview } from '../devices/list/useDeviceListPreview';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { deviceLiveSessionReason, type DeviceAction } from '../devices/list/deviceActions';
import { QUICK_ADD_CHIPS } from '../devices/QuickAddChips';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { CHIP_TONE } from '../shared/chipTones';

type LauncherMode = 'terminal' | 'files';

type RemoteDeviceLauncherPageProps = {
  mode: LauncherMode;
};

type ModeConfig = {
  titleKey: string;
  descriptionKey: string;
  actionLabelKey: string;
  pathPrefix: string;
};

const MODE_CONFIG: Record<LauncherMode, ModeConfig> = {
  terminal: {
    titleKey: 'remoteDeviceLauncherPage.modes.terminal.title',
    descriptionKey: 'remoteDeviceLauncherPage.modes.terminal.description',
    actionLabelKey: 'remoteDeviceLauncherPage.modes.terminal.action',
    pathPrefix: '/remote/terminal'
  },
  files: {
    titleKey: 'remoteDeviceLauncherPage.modes.files.title',
    descriptionKey: 'remoteDeviceLauncherPage.modes.files.description',
    actionLabelKey: 'remoteDeviceLauncherPage.modes.files.action',
    pathPrefix: '/remote/files'
  }
};

function formatOs(osType?: string): string {
  if (!osType) return '-';
  if (osType === 'darwin' || osType === 'macos') return 'macOS';
  return osType.charAt(0).toUpperCase() + osType.slice(1);
}

function formatLastSeen(value?: string): string {
  if (!value) return '-';
  return formatDateTime(value, { fallback: '-' });
}

/**
 * Only online devices can start a session. A connected device in maintenance
 * lists as Maintenance, so both statuses are asked for; one that is not
 * connected keeps its launch action, disabled with the reason.
 */
export const ONLINE_PRESET = {
  operator: 'AND' as const,
  conditions: [{ field: 'status', operator: 'in' as const, value: ['online', 'maintenance'] }],
};

function standardChipCondition(id: string) {
  const chip = QUICK_ADD_CHIPS.find((candidate) => candidate.id === id);
  if (!chip) throw new Error(`Unknown quick filter: ${id}`);
  return chip.condition;
}

/**
 * The standard one-click filters that can match a device on a list pinned to
 * those statuses: not Online or Offline (the preset answers them) and not
 * "Not seen 7d", which no online device is (#14316).
 */
function launcherQuickFilters(t: (key: string) => string): QuickFilter[] {
  return [
    { id: 'servers', label: t('devices:quickAddChips.chips.servers'), condition: standardChipCondition('servers') },
    { id: 'needsPatches', label: t('devices:quickAddChips.chips.needsPatches'), condition: standardChipCondition('needsPatches') },
    { id: 'critical', label: t('devices:quickAddChips.chips.critical'), condition: standardChipCondition('critical') },
    { id: 'rebootNeeded', label: t('devices:quickAddChips.chips.rebootNeeded'), condition: standardChipCondition('rebootNeeded') },
    { id: 'logShippingFailing', label: t('devices:quickAddChips.chips.logShippingFailing'), condition: standardChipCondition('logShippingFailing') },
    { id: 'lowDisk', label: t('devices:quickAddChips.chips.lowDisk'), condition: standardChipCondition('lowDisk') },
    { id: 'untagged', label: t('devices:quickAddChips.chips.untagged'), condition: standardChipCondition('untagged') },
  ];
}

/**
 * Columns the launcher shows until the account chooses its own. The
 * Organization column only draws on All organizations, so the operator can see
 * whose devices are ticked; with one organization selected it is unavailable.
 */
const LAUNCHER_COLUMNS = ['hostname', 'organization', 'os', 'status', 'lastSeen'] as const;

/**
 * The launcher's list: the shared device list, online devices only, one launch
 * action per row, and the Devices list's bulk actions on ticked rows (#13852).
 * It lists, and its actions reach, only the organization switcher's scope: one
 * organization, or every authorized one on All organizations. Until the
 * switcher resolves nothing is listed, so no row can be ticked and no
 * "all matching" request goes out. Another organization is another list
 * context, which clears the selection (ObjectList's reset key).
 */
function LauncherDeviceList({ mode }: RemoteDeviceLauncherPageProps) {
  const orgScope = useOrgScope();
  const scopedOrgId = orgScope.status === 'resolved' && orgScope.scope === 'org' ? orgScope.orgId : null;
  // Stable while the scope is the same: the list rebuilds its source when the context changes.
  const context = useMemo<DeviceListContext>(
    () => (scopedOrgId ? { scope: 'org', orgId: scopedOrgId } : { scope: 'all' }),
    [scopedOrgId],
  );
  if (orgScope.status === 'loading') {
    return (
      <div data-testid="remote-launcher-scope-loading" className="flex u-min-h-px-220 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (orgScope.status === 'error') return <OrgLoadFailedState error={orgScope.error} />;
  // This partner has no organizations: no device to launch on.
  if (orgScope.status === 'empty') return <LauncherEmptyState />;
  return <ScopedLauncherDeviceList mode={mode} context={context} />;
}

function LauncherEmptyState() {
  const { t } = useTranslation('remote');
  return (
    <div
      data-testid="remote-launcher-empty"
      className="flex u-min-h-px-220 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <Monitor className="h-8 w-8 text-muted-foreground" />
      <p className="text-sm text-muted-foreground">{t('remoteDeviceLauncherPage.noOnlineDevices')}</p>
      <a href="/devices" className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">
        {t('remoteDeviceLauncherPage.openDeviceList')}
      </a>
    </div>
  );
}

function ScopedLauncherDeviceList({ mode, context }: RemoteDeviceLauncherPageProps & { context: DeviceListContext }) {
  const { t } = useTranslation('remote');
  const { t: tDevices } = useTranslation('devices');
  const config = MODE_CONFIG[mode];
  const actionId = mode === 'terminal' ? 'open-terminal' : 'open-files';
  const pageActions = useMemo<DeviceAction[]>(
    () => [
      {
        id: actionId,
        label: t(/* i18n-dynamic */ config.actionLabelKey),
        appliesTo: (row) => {
          const reason = row.class === 'agent' ? deviceLiveSessionReason(row.status, tDevices) : undefined;
          return reason ? { reason } : true;
        },
        // Only agent devices have sessions; a manual or network asset has no launch action.
        visibleFor: (row) => row.class === 'agent',
        run: async (targets) => {
          if (targets.mode !== 'ids' || targets.ids.length !== 1) return;
          const rowId = targets.ids[0]!;
          if (!rowId.startsWith('agent:')) return;
          const deviceId = rowId.slice('agent:'.length);
          await navigateTo(`${config.pathPrefix}/${deviceId}`);
        },
        surfaces: ['row'],
        primary: true,
      },
    ],
    [actionId, config.actionLabelKey, config.pathPrefix, t, tDevices],
  );
  const quickFilters = useMemo(() => launcherQuickFilters(t), [t]);
  return (
    <HostedDeviceList
      context={context}
      list={{
        listId: `remote-launcher-${mode}`,
        label: t(/* i18n-dynamic */ config.titleKey),
        preset: { filter: ONLINE_PRESET, label: `${t('common:states.online')}, ${t('devices:deviceList.statuses.full.maintenance')}` },
        defaultColumns: LAUNCHER_COLUMNS,
        quickFilters,
        pageActions,
        testId: 'remote-launcher-list',
        emptyState: <LauncherEmptyState />,
      }}
    />
  );
}

export default function RemoteDeviceLauncherPage({ mode }: RemoteDeviceLauncherPageProps) {
  const { t } = useTranslation('remote');
  const config = MODE_CONFIG[mode];
  const preview = useDeviceListPreview();

  return (
    <div className="space-y-6">
      <LauncherHeader title={t(/* i18n-dynamic */ config.titleKey)} description={t(/* i18n-dynamic */ config.descriptionKey)} />
      {!preview.settled ? (
        <div data-testid="remote-launcher-loading" className="flex u-min-h-px-220 items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : preview.available ? (
        <LauncherDeviceList mode={mode} />
      ) : (
        <LegacyLauncherBody mode={mode} />
      )}
    </div>
  );
}

function LauncherHeader({ title, description }: { title: string; description: string }) {
  const { t } = useTranslation('remote');
  return (
    <div className="flex items-center gap-4">
      <a
        href="/remote"
        className="flex h-10 w-10 items-center justify-center rounded-md border hover:bg-muted"
        aria-label={t('remoteDeviceLauncherPage.backToRemoteAccess')}
      >
        <ArrowLeft className="h-5 w-5" />
      </a>
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <p className="text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

/** The page's old table; unreachable now, goes in W3b (#13852). */
function LegacyLauncherBody({ mode }: RemoteDeviceLauncherPageProps) {
  const { t } = useTranslation('remote');
  const config = MODE_CONFIG[mode];
  const [query, setQuery] = useState('');
  const deviceOptions = useDeviceOptions({ search: query, status: 'online', limit: 100 });

  const handleLaunch = (deviceId: string) => {
    void navigateTo(`${config.pathPrefix}/${deviceId}`);
  };

  return (
    <>
      <div className="rounded-lg border bg-card p-4">
        <div className="flex flex-col gap-3 sm:flex-row">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('remoteDeviceLauncherPage.searchPlaceholder')}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          <button
            type="button"
            onClick={deviceOptions.retry}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted"
          >
            <RefreshCcw className="h-4 w-4" />
            {t('common:actions.refresh')}
          </button>
        </div>
      </div>

      <div className="rounded-lg border bg-card">
        {deviceOptions.state === 'loading' || deviceOptions.state === 'stale' ? (
          <div className="flex u-min-h-px-220 items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : deviceOptions.state === 'error' ? (
          <div className="flex u-min-h-px-220 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="text-sm text-destructive-ink">{deviceOptions.error?.message ?? t('remoteDeviceLauncherPage.errors.loadDevices')}</p>
            <button
              type="button"
              onClick={deviceOptions.retry}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              {t('common:actions.retry')}
            </button>
          </div>
        ) : deviceOptions.options.length === 0 ? (
          <div className="flex u-min-h-px-220 flex-col items-center justify-center gap-3 p-8 text-center">
            <Monitor className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              {query.trim() ? t('remoteDeviceLauncherPage.noSearchMatches') : t('remoteDeviceLauncherPage.noOnlineDevices')}
            </p>
            <a
              href="/devices"
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              {t('remoteDeviceLauncherPage.openDeviceList')}
            </a>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{t('common:labels.device')}</th>
                  <th className="px-4 py-3">{t('remoteDeviceLauncherPage.os')}</th>
                  <th className="px-4 py-3">{t('common:labels.status')}</th>
                  <th className="px-4 py-3">{t('remoteDeviceLauncherPage.lastSeen')}</th>
                  <th className="px-4 py-3 text-right">{t('remoteDeviceLauncherPage.action')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {deviceOptions.options.map((device) => (
                  <tr key={device.id} className="hover:bg-muted/40">
                    <td className="px-4 py-3">
                      <div>
                        <p className="text-sm font-medium">{device.displayName || device.hostname}</p>
                        <p className="text-xs text-muted-foreground font-mono">{device.hostname}</p>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">{formatOs(device.osType)}</td>
                    <td className="px-4 py-3 text-sm">
                      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${CHIP_TONE.success}`}>
                        {device.status || t('common:states.online')}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">{formatLastSeen()}</td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => handleLaunch(device.id)}
                        className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
                      >
                        {t(/* i18n-dynamic */ config.actionLabelKey)}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {deviceOptions.page?.hasMore && (
        <button
          type="button"
          onClick={() => void deviceOptions.loadMore()}
          className="text-sm font-medium text-primary hover:underline"
        >
          {t('remoteDeviceLauncherPage.loadMore')}
        </button>
      )}
    </>
  );
}
