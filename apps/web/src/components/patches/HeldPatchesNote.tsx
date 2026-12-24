import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';

interface HeldPatch {
  patchId: string;
  title: string;
  version: string | null;
  deviceCount: number;
}

type Read = 'loading' | 'failed' | { held: HeldPatch[]; heldTotal: number };

function parse(body: unknown): Read {
  const data = (body as { data?: { held?: unknown; heldTotal?: unknown } } | null)?.data;
  return Array.isArray(data?.held) && typeof data.heldTotal === 'number'
    ? { held: data.held as HeldPatch[], heldTotal: data.heldTotal }
    : 'failed';
}

/**
 * The held versions a bulk install on these devices leaves out, for its
 * confirmation: up to five by name (the server's cap) and the number of the
 * rest. Nothing when there are none. A failed check does not stop the install:
 * the job leaves held versions out and records them itself.
 */
export function HeldPatchesNote({ deviceIds }: { deviceIds: readonly string[] }) {
  const { t } = useTranslation('patches');
  const [read, setRead] = useState<Read>('loading');
  useEffect(() => {
    let current = true;
    setRead('loading');
    const load = async () => {
      // runaction-exempt: read-only check of what the install would leave out; changes nothing
      const response = await fetchWithAuth('/patches/install/preview', { method: 'POST', body: JSON.stringify({ deviceIds }) });
      const next = response.ok ? parse(await response.json()) : 'failed';
      if (next === 'failed') console.error('[patches] held versions could not be checked', { status: response.status });
      if (current) setRead(next);
    };
    load().catch((err) => {
      console.error('[patches] held versions could not be checked', err);
      if (current) setRead('failed');
    });
    return () => { current = false; };
  }, [deviceIds]);

  if (read !== 'loading' && read !== 'failed' && read.heldTotal === 0) return null;
  const rest = typeof read === 'object' ? read.heldTotal - read.held.length : 0;
  return (
    <div role="status" data-testid="patch-install-held" className="mt-3 max-h-48 overflow-y-auto text-sm text-muted-foreground">
      {read === 'loading' && <p>{t('patchComplianceView.held.checking')}</p>}
      {read === 'failed' && <p>{t('patchComplianceView.held.failed')}</p>}
      {typeof read === 'object' && (
        <>
          <p>{t('patchComplianceView.held.heading')}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {read.held.map((patch) => (
              <li key={patch.patchId} className="break-words">
                {t('patchComplianceView.held.item', {
                  title: patch.version && !patch.title.includes(patch.version) ? `${patch.title} ${patch.version}` : patch.title,
                  count: patch.deviceCount,
                })}
              </li>
            ))}
            {rest > 0 && <li>{t('patchComplianceView.held.more', { count: rest })}</li>}
          </ul>
        </>
      )}
    </div>
  );
}
