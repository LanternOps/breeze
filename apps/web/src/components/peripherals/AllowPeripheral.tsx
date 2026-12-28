import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { rowsIn } from '../security/readListBody';
import { readBody, useRead } from '../shared/states';
import OpenPolicy, { ClosableNote } from './OpenPolicy';
import { blockersOf, useMayChangePolicy, type PeripheralIdentity, type PolicyInForce } from './peripheralView';

export interface BlockedPeripheral extends PeripheralIdentity {
  deviceId: string;
  deviceName?: string | null;
  peripheralType: string;
  policyId: string;
  policyName: string;
}

/**
 * Allows a peripheral that an event says was blocked. The event is history: the policies in
 * force on that device now decide which form is opened, and which others are named beside it.
 */
export default function AllowPeripheral({ event, onClose }: { event: BlockedPeripheral; onClose: () => void }) {
  const { t } = useTranslation('peripherals');
  const { mayChange } = useMayChangePolicy();
  const [chosen, setChosen] = useState<string | null>(null);
  const read = useRead(`/peripherals/devices/${encodeURIComponent(event.deviceId)}/effective`, async (url, signal) =>
    rowsIn((await readBody<{ data?: PolicyInForce[] }>(await fetchWithAuth(url, { signal }))).data));
  const device = event.deviceName || event.deviceId.slice(0, 8);

  if (!read.data) {
    // Not known what applies today: the policy of the event is the best guess, and the form says that it is one.
    if (read.error) return <OpenPolicy id={event.policyId} allow={event} allowNote={t('peripheralActivityLog.inForce.unknown', { device })} onClose={onClose} />;
    return <p role="status" className="text-sm text-muted-foreground">{t('common:states.loading')}</p>;
  }

  const nameOf = ({ id, name }: PolicyInForce) => name ?? id.slice(0, 8);
  const blockers = blockersOf(read.data, event.peripheralType);
  const current = blockers.some((one) => one.id === event.policyId);
  // One device class has one policy in force. The event does not tell the class, so with two
  // policies nobody but the person can say in which one the exception is needed.
  const id = chosen ?? (current && blockers.length === 1 ? event.policyId : null);
  if (id) {
    const others = blockers.filter((one) => one.id !== id);
    const note = others.length > 0
      ? t('peripheralActivityLog.inForce.others', { device, policies: others.map((one) => `“${nameOf(one)}”`).join(', ') })
      : undefined;
    return <OpenPolicy key={id} id={id} allow={event} allowNote={note} onClose={onClose} />;
  }
  return (
    <ClosableNote onClose={onClose}>
      <div role="status" className="space-y-2 text-sm">
        <p>
          {current ? t('peripheralActivityLog.inForce.several', { device }) : [
            t('peripheralActivityLog.inForce.notThisOne', { policy: event.policyName, device }),
            t(/* i18n-dynamic */ `peripheralActivityLog.inForce.${blockers.length > 0 ? 'these' : 'none'}`),
          ].join(' ')}
        </p>
        {blockers.map((one) => (mayChange({ orgId: one.source === 'partner' ? null : undefined }) ? (
          <button
            key={one.id}
            type="button"
            onClick={() => setChosen(one.id)}
            className="mr-2 inline-flex min-h-8 max-w-full items-center rounded-md border bg-background px-3 py-1 text-left text-xs font-medium hover:bg-muted"
          >
            {t('peripheralActivityLog.inForce.allowIn', { policy: nameOf(one) })}
          </button>
        ) : (
          <p key={one.id} className="text-muted-foreground">{t('peripheralPoliciesList.partnerWideOnly', { policy: nameOf(one) })}</p>
        )))}
      </div>
    </ClosableNote>
  );
}
