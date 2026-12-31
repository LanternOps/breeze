import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Cloud, CloudOff, HardDriveDownload, Clock, AlertTriangle } from 'lucide-react';

import { fetchDeviceOneDriveState, type OneDriveDeviceState } from '../../lib/api/onedrive';
import { formatTimeAgo } from '../../lib/formatTime';
import { ReadRegion } from '../shared/states/ReadRegion';
import { useRead } from '../shared/states/useRead';

type DeviceOneDriveTabProps = {
  deviceId: string;
};

// The three Known Folder Move targets the agent reports on. Any folder absent
// from `kfmFolderStates` is treated as `unknown` rather than dropped.
const KFM_FOLDERS = ['Desktop', 'Documents', 'Pictures'] as const;

const KFM_BADGES: Record<string, { className: string }> = {
  redirected: { className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
  not_redirected: { className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  unknown: { className: 'bg-slate-100 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300' },
};

/**
 * Entitled libraries arrive as raw `TenantAutoMount` registry composites
 * (`tenantId=…&siteId=…&webUrl=<encoded>&version=1`). Decode the `webUrl=`
 * segment into a readable `host/path` label; the full composite stays in the
 * row's `title` attribute so the exact value is still inspectable.
 */
function entitledLabel(composite: string): string {
  const match = /webUrl=([^&]*)/.exec(composite);
  if (!match || !match[1]) return composite;
  try {
    return decodeURIComponent(match[1]).replace(/^https?:\/\//i, '');
  } catch {
    return composite;
  }
}

/** The agent sends two drift codes; any other text is shown as it arrives. */
function driftReasonLabel(t: TFunction<'common'>, reason: string): string {
  switch (reason) {
    case 'not_mounted':
      return t('common:longTail.onedrive.driftReasons.not_mounted');
    case 'not_mounted_ambiguous':
      return t('common:longTail.onedrive.driftReasons.not_mounted_ambiguous');
    default:
      return reason;
  }
}

function StatusChip({
  icon,
  label,
  className,
  testId,
}: {
  icon: React.ReactNode;
  label: string;
  className: string;
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${className}`}
    >
      {icon}
      {label}
    </span>
  );
}

const readState = async (deviceId: string): Promise<{ state: OneDriveDeviceState | null }> => ({
  state: await fetchDeviceOneDriveState(deviceId),
});

export function DeviceOneDriveTab({ deviceId }: DeviceOneDriveTabProps) {
  const { t } = useTranslation('common');
  const read = useRead(deviceId, readState);
  return (
    <ReadRegion
      read={read}
      label={t('longTail.onedrive.deviceLoading')}
      errorTitle={t('longTail.onedrive.deviceLoadFailed')}
      layout="block"
      testId="device-onedrive"
    >
      {({ state }) =>
        state === null ? (
          <div
            data-testid="device-onedrive-empty"
            className="rounded-md border border-dashed px-4 py-12 text-center text-sm text-muted-foreground"
          >
            {t('longTail.onedrive.deviceEmpty')}
          </div>
        ) : (
          <OneDriveState state={state} />
        )
      }
    </ReadRegion>
  );
}

function OneDriveState({ state }: { state: OneDriveDeviceState }) {
  const { t } = useTranslation('common');
  const lastReportedLabel = Number.isNaN(new Date(state.lastReportedAt).getTime())
    ? state.lastReportedAt
    : formatTimeAgo(state.lastReportedAt);

  return (
    <div className="space-y-6">
      {/* Status header chips */}
      <div data-testid="device-onedrive-header" className="flex flex-wrap items-center gap-2">
        {state.signedIn ? (
          <StatusChip
            testId="device-onedrive-signedin"
            icon={<Cloud className="h-3.5 w-3.5" />}
            label={t('devices:recordWords.onedrive.signedIn')}
            className="bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
          />
        ) : (
          <StatusChip
            testId="device-onedrive-signedin"
            icon={<CloudOff className="h-3.5 w-3.5" />}
            label={t('devices:recordWords.onedrive.notSignedIn')}
            className="bg-slate-100 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300"
          />
        )}
        <StatusChip
          testId="device-onedrive-fod"
          icon={<HardDriveDownload className="h-3.5 w-3.5" />}
          label={t('devices:recordWords.onedrive.filesOnDemand', { state: state.filesOnDemandOn ? t('devices:recordWords.onedrive.on') : t('devices:recordWords.onedrive.off') })}
          className={
            state.filesOnDemandOn
              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
              : 'bg-slate-100 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300'
          }
        />
        <StatusChip
          testId="device-onedrive-version"
          icon={<Cloud className="h-3.5 w-3.5" />}
          label={`OneDrive ${state.oneDriveVersion ?? t('devices:recordWords.onedrive.kfm.unknown')}`}
          className="bg-slate-100 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300"
        />
        <StatusChip
          testId="device-onedrive-lastreported"
          icon={<Clock className="h-3.5 w-3.5" />}
          label={t('devices:recordWords.onedrive.reported', { time: lastReportedLabel })}
          className="bg-slate-100 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300"
        />
      </div>

      {/* Known Folder Move */}
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('devices:recordWords.onedrive.knownFolders')}</h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {KFM_FOLDERS.map((folder) => {
            // An unknown map (null: over what the server stores) shows every folder as unknown.
            const stateVal = state.kfmFolderStates?.[folder] ?? 'unknown';
            const badge = KFM_BADGES[stateVal] ?? KFM_BADGES.unknown;
            return (
              <div key={folder} className="rounded-md border bg-card px-3 py-2">
                <div className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `devices:recordWords.onedrive.folder.${folder}`)}</div>
                <span
                  data-testid={`onedrive-kfm-${folder}`}
                  className={`mt-1 inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ${badge.className}`}
                >
                  {t(/* i18n-dynamic */ `devices:recordWords.onedrive.kfm.${KFM_BADGES[stateVal] ? stateVal : 'unknown'}`)}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {/* Libraries */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{t('devices:recordWords.onedrive.entitled')}</h3>
          {state.entitledLibraries === null ? (
            <p data-testid="onedrive-entitled-unknown" className="text-sm text-muted-foreground">{t('devices:recordWords.onedrive.overLimit')}</p>
          ) : state.entitledLibraries.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('devices:recordWords.onedrive.noneEntitled')}</p>
          ) : (
            <ul className="space-y-1">
              {state.entitledLibraries.map((composite, idx) => (
                <li
                  key={composite}
                  data-testid={`onedrive-entitled-${idx}`}
                  title={composite}
                  className="truncate rounded-md border bg-card px-3 py-2 text-sm"
                >
                  {entitledLabel(composite)}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{t('devices:recordWords.onedrive.mounted')}</h3>
          {state.mountedLibraries === null ? (
            <p data-testid="onedrive-mounted-unknown" className="text-sm text-muted-foreground">{t('devices:recordWords.onedrive.overLimit')}</p>
          ) : state.mountedLibraries.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('devices:recordWords.onedrive.noneMounted')}</p>
          ) : (
            <ul className="space-y-1">
              {state.mountedLibraries.map((path, idx) => (
                <li
                  key={path}
                  data-testid={`onedrive-mounted-${idx}`}
                  className="truncate rounded-md border bg-card px-3 py-2 text-sm"
                >
                  {path}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Drift */}
      {state.driftEntries === null && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{t('devices:recordWords.onedrive.drift')}</h3>
          <p data-testid="onedrive-drift-unknown" className="text-sm text-muted-foreground">{t('devices:recordWords.onedrive.overLimit')}</p>
        </section>
      )}
      {state.driftEntries !== null && state.driftEntries.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{t('devices:recordWords.onedrive.drift')}</h3>
          <div className="space-y-1">
            {state.driftEntries.map((entry, idx) => (
              <div
                key={entry.libraryId}
                data-testid={`onedrive-drift-${idx}`}
                className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-300"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <div className="font-medium">{entry.displayName}</div>
                  <div className="text-xs">{driftReasonLabel(t, entry.reason)}</div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export default DeviceOneDriveTab;
