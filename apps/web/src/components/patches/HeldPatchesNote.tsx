import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { formatNumber } from '@/lib/i18n/format';

interface LeftOutPatch {
  patchId: string;
  title: string;
  /** Held versions only. */
  version?: string | null;
  deviceCount: number;
}

interface LeftOut { patches: LeftOutPatch[]; total: number }
type Read = 'loading' | 'failed' | { held: LeftOut; deferred: LeftOut };

function parse(body: unknown): Read {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  if (!Array.isArray(data?.held) || typeof data.heldTotal !== 'number') return 'failed';
  const deferred = Array.isArray(data.deferred) ? (data.deferred as LeftOutPatch[]) : [];
  return {
    held: { patches: data.held as LeftOutPatch[], total: data.heldTotal },
    // Absent from a server of an earlier version.
    deferred: { patches: deferred, total: typeof data.deferredTotal === 'number' ? data.deferredTotal : deferred.length },
  };
}

/**
 * The held versions and the deferred patches a bulk install on these devices
 * leaves out, for its confirmation: up to five of each by name (the server's cap)
 * and the number of the rest. Nothing when there are none. A failed check does not
 * stop the install: the job leaves them out and records them itself.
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
      if (next === 'failed') console.error('[patches] what the install leaves out could not be checked', { status: response.status });
      if (current) setRead(next);
    };
    load().catch((err) => {
      console.error('[patches] what the install leaves out could not be checked', err);
      if (current) setRead('failed');
    });
    return () => { current = false; };
  }, [deviceIds]);

  if (typeof read === 'object' && read.held.total === 0 && read.deferred.total === 0) return null;
  return (
    <div role="status" data-testid="patch-install-held" className="mt-3 max-h-48 space-y-3 overflow-y-auto text-sm text-muted-foreground">
      {read === 'loading' && <p>{t('patchComplianceView.held.checking')}</p>}
      {read === 'failed' && <p>{t('patchComplianceView.held.failed')}</p>}
      {typeof read === 'object' && (
        <>
          <LeftOutList testId="patch-install-held-versions" heading={t('patchComplianceView.held.heading')} leftOut={read.held} />
          <LeftOutList testId="patch-install-deferred" heading={t('patchComplianceView.held.deferredHeading')} leftOut={read.deferred} />
        </>
      )}
    </div>
  );
}

function LeftOutList({ testId, heading, leftOut: { patches, total } }: { testId: string; heading: string; leftOut: LeftOut }) {
  const { t } = useTranslation('patches');
  if (total === 0) return null;
  const rest = total - patches.length;
  return (
    <div data-testid={testId}>
      <p>{heading}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5">
        {patches.map((patch) => (
          <li key={patch.patchId} className="break-words">
            {t('patchComplianceView.held.item', {
              title: patch.version && !patch.title.includes(patch.version) ? `${patch.title} ${patch.version}` : patch.title,
              count: patch.deviceCount,
              formatted: formatNumber(patch.deviceCount),
            })}
          </li>
        ))}
        {rest > 0 && <li>{t('patchComplianceView.held.more', { count: rest, formatted: formatNumber(rest) })}</li>}
      </ul>
    </div>
  );
}
