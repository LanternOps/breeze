import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { surfaceSyncWarning } from '../dnsSecurity/syncWarning';
import { Dialog } from '../shared/Dialog';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { useMayChangePolicy, type PeripheralPolicy } from './peripheralView';

export interface BlockedPeripheral {
  policyId: string;
  vendor?: string | null;
  product?: string | null;
  serialNumber?: string | null;
}

export const peripheralName = ({ vendor, product, serialNumber }: BlockedPeripheral) =>
  [vendor, product].filter(Boolean).join(' ') || serialNumber || '';

/** What can be named for one peripheral or one model. A vendor or a product alone would let far more through. */
export const allowChoices = ({ vendor, product, serialNumber }: BlockedPeripheral): Array<'one' | 'model'> =>
  [...(serialNumber ? ['one' as const] : []), ...(vendor && product ? ['model' as const] : [])];

const covers = (rule: unknown, value: string | null | undefined) => !rule || String(rule).toLowerCase() === (value ?? '').toLowerCase();

/** The choices that an exception of the policy covers already, matched as the agent matches them. */
function coveredChoices(blocked: BlockedPeripheral, policy: PeripheralPolicy): Array<'one' | 'model'> {
  const matching = (policy.exceptions ?? []).filter((rule) =>
    rule.allow === true
    && Boolean(rule.vendor || rule.product || rule.serialNumber)
    && !(rule.expiresAt && Date.parse(String(rule.expiresAt)) < Date.now())
    && covers(rule.vendor, blocked.vendor) && covers(rule.product, blocked.product) && covers(rule.serialNumber, blocked.serialNumber));
  if (matching.length === 0) return [];
  return matching.some((rule) => !rule.serialNumber) ? ['one', 'model'] : ['one'];
}

/** Lets a blocked peripheral through: an exception in the policy that stopped it. */
export default function AllowPeripheralDialog({ blocked, onClose }: { blocked: BlockedPeripheral; onClose: () => void }) {
  const { t } = useTranslation('peripherals');
  const headingId = useId();
  const group = useId();
  const { mayChange } = useMayChangePolicy();
  const { policyId, vendor, product, serialNumber } = blocked;
  const model = [vendor, product].filter(Boolean).join(' ');
  const [picked, setPicked] = useState<'one' | 'model' | null>(null);
  const [saving, setSaving] = useState(false);
  const read = useRead(`/peripherals/policies/${policyId}`, async (url, signal) =>
    (await readBody<{ data: PeripheralPolicy }>(await fetchWithAuth(url, { signal }))).data);
  const policy = read.data;
  // An event from before an exception still offers Allow, and the server would add the same one again.
  const covered = policy ? coveredChoices(blocked, policy) : [];
  const choices = allowChoices(blocked).filter((choice) => !covered.includes(choice));
  const chosen = picked ?? choices[0];

  const save = async () => {
    if (!policy || !chosen || saving) return;
    setSaving(true);
    try {
      surfaceSyncWarning(await runAction({
        request: () => fetchWithAuth('/peripherals/exceptions', {
          method: 'POST',
          body: JSON.stringify({
            policyId,
            operation: 'add',
            exception: {
              ...(vendor ? { vendor } : {}),
              ...(product ? { product } : {}),
              ...(chosen === 'one' ? { serialNumber } : {}),
              allow: true,
            },
          }),
        }),
        errorFallback: t('peripheralActivityLog.allow.failed'),
        successMessage: t('peripheralActivityLog.allow.done', { name: peripheralName(blocked), policy: policy.name }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      }));
      onClose();
    } catch (err) {
      // runAction said what went wrong; the choice stays for another try.
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={() => { if (!saving) onClose(); }} title="" labelledBy={headingId} maxWidth="md" className="p-6">
      <h2 id={headingId} className="break-words text-lg font-semibold">
        {t('peripheralActivityLog.allow.title', { name: peripheralName(blocked) })}
      </h2>
      <div className="mt-3">
        <ReadRegion read={read} label={t('peripheralActivityLog.columns.policy')} errorTitle={t('peripheralPoliciesList.errors.fetch')} layout="rows" size="sm" testId="peripheral-allow-policy">
          {(found) => !mayChange(found) ? (
            <p className="text-sm">{t('peripheralActivityLog.allow.partnerWideOnly', { policy: found.name })}</p>
          ) : (
            <>
              {covered.length > 0 && <p className="mb-2 text-sm">{t('peripheralActivityLog.allow.already', { policy: found.name })}</p>}
              {choices.length > 0 && <>
              <p className="text-sm text-muted-foreground">
                {t(/* i18n-dynamic */ `peripheralActivityLog.allow.${found.orgId === null ? 'explainPartnerWide' : 'explain'}`, { policy: found.name })}
              </p>
              <fieldset className="mt-3 space-y-2" disabled={saving}>
                <legend className="sr-only">{t('peripheralActivityLog.allow.which')}</legend>
                {choices.map((choice) => (
                  <label key={choice} className="flex items-start gap-2 text-sm">
                    <input type="radio" name={group} className="mt-0.5" checked={choice === chosen} onChange={() => setPicked(choice)} />
                    <span>{t(/* i18n-dynamic */ `peripheralActivityLog.allow.${choice}`, { model, serial: serialNumber })}</span>
                  </label>
                ))}
              </fieldset>
              </>}
            </>
          )}
        </ReadRegion>
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <button type="button" onClick={onClose} disabled={saving} className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50">
          {t('common:actions.cancel')}
        </button>
        {policy && chosen && mayChange(policy) && (
          <button type="button" onClick={() => void save()} disabled={saving} data-testid="peripheral-allow-confirm" className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
            {t('peripheralPoliciesList.actions.allow')}
          </button>
        )}
      </div>
    </Dialog>
  );
}
