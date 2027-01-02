import '@/lib/i18n';
import { useId, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { useUnsavedForm } from '../settings/unsavedForms';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { rowsIn } from '../security/readListBody';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { formatNumber } from '@/lib/i18n/format';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useNameWithOrganization } from '../../hooks/useNameWithOrganization';
import { useOrgScope } from '../../hooks/useOrgScope';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion, readBody, useRead } from '../shared/states';
import { DETECTION_CLASSES } from './constants';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';

/** The route takes at most this many devices for one scan. */
const SCAN_MAX = 200;

type Policy = {
  id: string;
  /** Null: for every organization. */
  orgId: string | null;
  name: string;
  detectionClasses: unknown;
  isActive: boolean;
};

interface StartedScans {
  scans?: Array<{ id: string; deviceId: string; orgId: string }>;
  /** Asked for, but not the person's to scan or no longer there. */
  skippedDeviceIds?: string[];
}

type CreateScanModalProps = {
  onClose: () => void;
  onCreated: (scans: Array<{ id: string; deviceId: string; orgId: string }>) => void;
};

export default function CreateScanModal({ onClose, onCreated }: CreateScanModalProps) {
  const { t } = useTranslation('security');
  const { dataTypeLabel } = useSensitiveDataLabels();
  const allOrgs = useOrgScope().scope === 'all';
  const withOrganization = useNameWithOrganization();
  const [policyId, setPolicyId] = useState('');
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [deviceSearch, setDeviceSearch] = useState('');
  const deviceOptions = useDeviceOptions({ search: deviceSearch, includeIds: deviceIds });
  const [detectionClasses, setDetectionClasses] = useState<string[]>(['credential']);
  const chosenId = useId();
  const over = deviceIds.length - SCAN_MAX;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();

  const dirty = deviceIds.length > 0;
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: submitting, onClose });

  const policyRead = useRead('/sensitive-data/policies', async (url, signal) => {
    const json = await readBody<{ data?: Policy[] }>(await fetchWithAuth(url, { signal }));
    return rowsIn(json.data).filter((p) => p.isActive);
  });
  const policies = policyRead.data ?? [];

  const toggleClass = (cls: string) => {
    setDetectionClasses((prev) => {
      if (prev.includes(cls)) {
        return prev.length > 1 ? prev.filter((c) => c !== cls) : prev;
      }
      return [...prev, cls];
    });
  };

  const handleSubmit = async () => {
    // The line under the devices says why.
    if (over > 0) return;
    const ids = deviceIds;

    if (ids.length === 0) {
      setError(
        t('sensitiveDataCreateScanModal.errors.devicesRequired', {
          defaultValue: 'Select at least one device',
        }),
      );
      return;
    }
    if (!deviceOptions.canSubmit) {
      // `error` needs the picker's Retry; waiting would never resolve it.
      setError(
        deviceOptions.state === 'error'
          ? t('sensitiveDataCreateScanModal.errors.devicesLoadFailed', {
              defaultValue: 'The device list could not be loaded. Use Retry in the device list, then try again.',
            })
          : t('sensitiveDataCreateScanModal.errors.devicesNotReady', {
              defaultValue: 'The device list is still loading or incomplete. Wait for it to finish, then try again.',
            }),
      );
      return;
    }

    try {
      setSubmitting(true);
      setError(undefined);
      const body: Record<string, unknown> = { deviceIds: ids };
      // A policy brings its own detection classes; the chips are hidden then,
      // and posting their state would override the policy's classes (#10380).
      if (policyId) body.policyId = policyId;
      else if (detectionClasses.length > 0) body.detectionClasses = detectionClasses;

      const json = await runAction<{ data?: StartedScans }>({
        request: () => fetchWithAuth('/sensitive-data/scan', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: t('sensitiveDataCreateScanModal.errors.createScan'),
        successMessage: ({ data }) => {
          const skipped = data?.skippedDeviceIds?.length ?? 0;
          const outcome = skipped > 0 ? 'skipped' : 'scans';
          return t(/* i18n-dynamic */ `sensitiveDataCreateScanModal.started.${outcome}`, {
            scans: formatNumber(data?.scans?.length ?? 0),
            skipped: formatNumber(skipped),
          });
        },
        onUnauthorized: handleSessionExpired,
      });
      onCreated(json.data?.scans ?? []);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      setError(err instanceof Error ? err.message : t('sensitiveDataCreateScanModal.errors.createScan'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={true}
      onClose={requestClose}
      title={t('sensitiveDataCreateScanModal.title', { defaultValue: 'Create Scan' })}
      className="p-6"
    >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">
            {t('sensitiveDataCreateScanModal.title', { defaultValue: 'Create Scan' })}
          </h2>
          <button type="button" onClick={requestClose} className="rounded-md p-1 hover:bg-muted">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4 space-y-4">
          {/* Policy selector */}
          <div>
            <StateRegion label={t('sensitiveDataCreateScanModal.form.policyOptional')}>
            <label className="text-sm font-medium" htmlFor="sensitive-scan-policy">
              {t('sensitiveDataCreateScanModal.form.policyOptional', {
                defaultValue: 'Policy (optional)',
              })}
            </label>
            <select
              id="sensitive-scan-policy"
              value={policyId}
              onChange={(e) => setPolicyId(e.target.value)}
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="">
                {t('sensitiveDataCreateScanModal.form.noPolicy', {
                  defaultValue: 'No policy (manual config)',
                })}
              </option>
              {policies.map((p) => <option key={p.id} value={p.id}>{withOrganization(p.name, p.orgId)}</option>)}
            </select>
            {policyRead.error?.kind === 'forbidden' && (
              <p role="alert" className="mt-1 text-xs text-destructive" data-testid="sensitive-scan-policies-denied">
                {t('sensitiveDataCreateScanModal.errors.policiesDenied')}
              </p>
            )}
            {policyRead.error && policyRead.error.kind !== 'forbidden' && (
              <div className="mt-1">
                <ReadFailed
                  message={t('sensitiveDataCreateScanModal.errors.policiesLoadFailed')}
                  onRetry={policyRead.reload}
                  testId="sensitive-scan-policies-failed"
                  retryTestId="sensitive-scan-policies-retry"
                />
              </div>
            )}
            </StateRegion>
          </div>

          {/* Devices */}
          <div>
            <label className="text-sm font-medium">
              {t('sensitiveDataCreateScanModal.form.devices', { defaultValue: 'Devices' })}
            </label>
            <p className="text-xs text-muted-foreground">
              {t('sensitiveDataCreateScanModal.form.devicesHelp', {
                defaultValue: 'Choose the devices to scan.',
              })}
            </p>
            <div className="mt-2 rounded-md border bg-muted/10 p-2">
              <DeviceOptionPicker
                result={deviceOptions}
                selectedIds={deviceIds}
                onSelectedIdsChange={setDeviceIds}
                search={deviceSearch}
                onSearchChange={setDeviceSearch}
                showSelectAll
                // Devices of several customers have the same name.
                showSite={allOrgs}
              />
            </div>
            <p
              id={chosenId}
              role="status"
              data-testid="sensitive-scan-chosen"
              className={`mt-1 text-xs ${over > 0 ? 'text-destructive-ink' : 'text-muted-foreground'}`}
            >
              {over > 0
                ? t('sensitiveDataCreateScanModal.form.devicesTooMany', { chosen: formatNumber(deviceIds.length), max: formatNumber(SCAN_MAX), over: formatNumber(over) })
                : t('sensitiveDataCreateScanModal.form.devicesChosen', { chosen: formatNumber(deviceIds.length), max: formatNumber(SCAN_MAX) })}
            </p>
          </div>

          {/* Detection Classes */}
          {!policyId && (
            <div>
              <label className="text-sm font-medium">
                {t('sensitiveDataCreateScanModal.form.detectionClasses', {
                  defaultValue: 'Detection Classes',
                })}
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                {DETECTION_CLASSES.map((cls) => (
                  <button
                    key={cls.value}
                    type="button"
                    data-print={detectionClasses.includes(cls.value) ? 'keep' : undefined}
                    onClick={() => toggleClass(cls.value)}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                      detectionClasses.includes(cls.value)
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'hover:bg-muted'
                    }`}
                  >
                    {dataTypeLabel(cls.value)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
          )}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={requestClose} className="h-10 rounded-md border px-4 text-sm font-medium hover:bg-muted">
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={submitting}
              // Not `disabled`: it stays in reach of the keyboard, which reads the reason with it.
              aria-disabled={over > 0 || undefined}
              aria-describedby={over > 0 ? chosenId : undefined}
              className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {submitting
                ? t('sensitiveDataCreateScanModal.actions.creating', {
                    defaultValue: 'Creating...',
                  })
                : t('sensitiveDataCreateScanModal.actions.createScan', {
                    defaultValue: 'Create Scan',
                  })}
            </button>
          </div>
        </div>
      {discardDialog}
    </Dialog>
  );
}
