import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ErrorState, readBody, useRead } from '../shared/states';
import PeripheralPolicyForm from './PeripheralPolicyForm';
import { useMayChangePolicy, type PeripheralIdentity, type PeripheralPolicy } from './peripheralView';

export const storedPolicyUrl = (id: string) => `/peripherals/policies/${encodeURIComponent(id)}`;
export const readStoredPolicy = async (url: string, signal?: AbortSignal) =>
  (await readBody<{ data: PeripheralPolicy }>(await fetchWithAuth(url, { signal }))).data;

/**
 * The form of a policy as it is stored now: a row of the list may be older than a colleague's
 * change, and saving it would undo that. It keeps the one it was opened with; opened again, it
 * is read again.
 */
export default function OpenPolicy({ id, allow, onClose }: {
  id: string;
  /** A peripheral to fill in as a new exception that allows it. */
  allow?: PeripheralIdentity;
  onClose: (refresh?: boolean) => void;
}) {
  const { t } = useTranslation('peripherals');
  const { mayChange } = useMayChangePolicy();
  const stored = useRead(storedPolicyUrl(id), readStoredPolicy);
  const opened = useRef<PeripheralPolicy | null>(null);
  opened.current ??= stored.data;
  if (opened.current) {
    return mayChange(opened.current)
      ? <PeripheralPolicyForm policy={opened.current} allow={allow} onClose={onClose} />
      : <p role="status" className="text-sm text-muted-foreground">{t('peripheralPoliciesList.partnerWideOnly', { policy: opened.current.name })}</p>;
  }
  return stored.error && <ErrorState title={t('peripheralPoliciesList.openFailed')} onRetry={stored.reload} testId="peripheral-policy-open-error" />;
}
