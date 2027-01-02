import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { X } from 'lucide-react';
import { ErrorState, readBody, useRead } from '../shared/states';
import PeripheralPolicyForm from './PeripheralPolicyForm';
import { PeripheralPolicyView } from './PeripheralPolicyView';
import { useMayChangePolicy, type PeripheralIdentity, type PeripheralPolicy } from './peripheralView';

export const storedPolicyUrl = (id: string) => `/peripherals/policies/${encodeURIComponent(id)}`;
export const readStoredPolicy = async (url: string, signal?: AbortSignal) =>
  (await readBody<{ data: PeripheralPolicy }>(await fetchWithAuth(url, { signal }))).data;

/** What is said in the place of the form, with a button that takes it away. */
export function ClosableNote({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const { t } = useTranslation('peripherals');
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">{children}</div>
      <button type="button" onClick={onClose} aria-label={t('common:actions.close')} className="rounded-md p-1 text-muted-foreground hover:bg-muted">
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

/**
 * The form of a policy, or its facts for somebody who may not change it, as it is stored now: a
 * row of the list may be older than a colleague's change, and saving it would undo that. It keeps
 * the one it was opened with; opened again, it is read again.
 */
export default function OpenPolicy({ id, allow, allowNote, onClose }: {
  id: string;
  /** A peripheral to fill in as a new exception that allows it. */
  allow?: PeripheralIdentity;
  /** Said beside what was filled in. */
  allowNote?: string;
  onClose: (refresh?: boolean) => void;
}) {
  const { t } = useTranslation('peripherals');
  const { mayWrite, siteLimited, mayChange } = useMayChangePolicy();
  const stored = useRead(storedPolicyUrl(id), readStoredPolicy);
  const opened = useRef<PeripheralPolicy | null>(null);
  opened.current ??= stored.data;
  if (opened.current && mayChange(opened.current)) return <PeripheralPolicyForm policy={opened.current} allow={allow} allowNote={allowNote} onClose={onClose} />;
  // The notice of the page says why a person limited to some sites only views it.
  const note = opened.current && !siteLimited && (mayWrite
    ? t('peripheralPoliciesList.partnerWideOnly', { policy: opened.current.name })
    : t('peripheralPoliciesList.viewOnly'));
  if (opened.current && !allow) return <PeripheralPolicyView policy={opened.current} note={note || ''} onClose={onClose} />;
  const said = note
    ? <p role="status" className="text-sm text-muted-foreground">{note}</p>
    : stored.error && <ErrorState title={t('peripheralPoliciesList.openFailed')} onRetry={stored.reload} testId="peripheral-policy-open-error" />;
  // From the list the address closes it; from an event nothing else would.
  if (!allow) return said;
  if (!said) return <p role="status" className="text-sm text-muted-foreground">{t('common:states.loading')}</p>;
  return <ClosableNote onClose={() => onClose()}>{said}</ClosableNote>;
}
