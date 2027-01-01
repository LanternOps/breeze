import { useTranslation } from 'react-i18next';
import type { SnapshotDeviceGroup } from './RestoreSnapshotStep';
import '../../lib/i18n';

const SELECT_CLASS = 'w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm';
const LABEL_CLASS = 'block text-xs font-medium text-muted-foreground';

/**
 * The device first, then one of its snapshots, as in the first step of a
 * restore: a snapshot is never chosen across devices.
 */
export default function SnapshotPicker({ groups, deviceKey, onDeviceChange, options, snapshotId, onSnapshotChange }: {
  groups: SnapshotDeviceGroup[];
  deviceKey: string | null;
  onDeviceChange: (key: string) => void;
  /** The snapshots of the chosen device. */
  options: { id: string; text: string }[];
  /** Empty while none of them is chosen. */
  snapshotId: string;
  onSnapshotChange: (id: string) => void;
}) {
  const { t } = useTranslation('backup');
  return (
    <div className="grid min-w-0 flex-1 gap-3 md:grid-cols-2">
      <div className="min-w-0 space-y-1">
        <label htmlFor="snapshot-browser-device" className={LABEL_CLASS}>{t('restoreWizard.device')}</label>
        <select
          id="snapshot-browser-device"
          data-testid="snapshot-browser-device"
          className={SELECT_CLASS}
          value={deviceKey ?? ''}
          onChange={(event) => onDeviceChange(event.target.value)}
        >
          <option value="" disabled>{t('restoreWizard.selectADevice')}</option>
          {groups.map((group) => (
            <option key={group.key} value={group.key}>
              {t('restoreWizard.deviceOption', { device: group.deviceName || t('restoreWizard.unknownDevice'), count: group.snapshots.length })}
            </option>
          ))}
        </select>
      </div>
      {deviceKey !== null && (
        <div className="min-w-0 space-y-1">
          <label htmlFor="snapshot-browser-picker" className={LABEL_CLASS}>{t('snapshotBrowser.snapshot')}</label>
          <select
            id="snapshot-browser-picker"
            className={SELECT_CLASS}
            value={snapshotId}
            onChange={(event) => onSnapshotChange(event.target.value)}
          >
            {snapshotId === '' && <option data-testid="snapshot-pick-again" value="" disabled>{t('restoreWizard.selectASnapshot')}</option>}
            {options.map(({ id, text }) => <option key={id} value={id}>{text}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}
