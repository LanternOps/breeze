// What the manual-asset window shows once the server has made an asset whose
// serial number another asset has already. The form is gone by then: the asset
// exists, and a second "Create" would make a second one.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { EntityLink } from '../shared/EntityLink';
import type { Device } from './deviceTypes';
import { fetchManualAssetForEdit } from './list/manualAssetForEdit';

/** The `DUPLICATE_SERIAL` warning of `POST /devices/manual`. */
export interface DuplicateSerial {
  code: string;
  message: string;
  /** Absent when the person may not see the other asset. */
  existing?: {
    id: string;
    name: string;
    siteId: string;
    opens: { kind: 'manual' | 'device' | 'networkDevice'; id: string } | null;
  };
}

export function ManualAssetCreated({ asset, duplicate, onOpen }: {
  asset: Device;
  duplicate: DuplicateSerial;
  onOpen: (asset: Device) => void;
}) {
  const { t } = useTranslation('devices');
  const ref = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  // The button that had the focus is gone with the form.
  useEffect(() => {
    alive.current = true;
    ref.current?.focus();
    return () => { alive.current = false; };
  }, []);

  const twin = duplicate.existing;
  const openTwin = async () => {
    if (!twin || reading) return;
    setReading(true);
    setFailed(false);
    let found: Partial<Device> | null = null;
    try {
      found = await fetchManualAssetForEdit({ id: twin.id, orgId: asset.orgId, siteId: twin.siteId, hostname: twin.name });
    } catch (err) {
      console.error('[ManualAssetCreated] manual asset read failed:', err);
    }
    if (!alive.current) return;
    setReading(false);
    if (found) onOpen(found as Device);
    else setFailed(true);
  };

  return (
    <div className="space-y-3">
      <div ref={ref} tabIndex={-1} role="status" data-testid="manual-asset-created" className="space-y-2 rounded-md text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <p className="font-medium text-foreground">{t('manualAssetModal.created.title', { name: asset.displayName || asset.hostname })}</p>
        <p data-testid="manual-asset-duplicate-warning" className="rounded-md border border-warning/30 bg-warning/15 px-3 py-2 text-warning-ink">
          {t(/* i18n-dynamic */ twin ? 'manualAssetModal.created.duplicateNamed' : 'manualAssetModal.created.duplicate')}{' '}
          {twin && (twin.opens?.kind === 'manual' ? (
            <button
              type="button"
              data-testid="manual-asset-open-duplicate"
              onClick={() => void openTwin()}
              aria-disabled={reading}
              className="inline-flex min-h-[24px] items-center rounded-sm font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {twin.name}
            </button>
          ) : twin.opens ? (
            <EntityLink kind={twin.opens.kind} id={twin.opens.id} name={twin.name} />
          ) : (
            <span className="font-medium">{twin.name}</span>
          ))}
        </p>
      </div>
      {failed && twin && (
        <p role="alert" className="text-sm text-destructive">{t('manualAssetModal.created.openFailed', { name: twin.name })}</p>
      )}
    </div>
  );
}
