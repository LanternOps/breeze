import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RemediatePreview } from '@breeze/shared';

import { previewRemediateVuln, summarizeSkipReasons } from '../../lib/api/vulnerabilities';
import '@/lib/i18n';

export type RemediationPreviewState =
  | { status: 'idle' | 'loading' | 'failed' }
  | { status: 'ready'; preview: RemediatePreview };

/** Reads what a remediation of `ids` would install now; null asks nothing. */
export function useRemediationPreview(ids: string[] | null, orgId?: string): RemediationPreviewState {
  const key = ids && ids.length > 0 ? ids.join(',') : null;
  const [answer, setAnswer] = useState<{ key: string; state: RemediationPreviewState } | null>(null);
  useEffect(() => {
    if (!key) return;
    let current = true;
    setAnswer(null);
    previewRemediateVuln(key.split(','), orgId).then(
      (preview) => { if (current) setAnswer({ key, state: { status: 'ready', preview } }); },
      () => { if (current) setAnswer({ key, state: { status: 'failed' } }); },
    );
    return () => { current = false; };
  }, [key, orgId]);
  if (!key) return { status: 'idle' };
  return answer?.key === key ? answer.state : { status: 'loading' };
}

/** Confirming waits for the answer, and is pointless when nothing would be installed. */
export const remediationBlocked = (state: RemediationPreviewState): boolean =>
  state.status === 'loading' || (state.status === 'ready' && state.preview.scheduled === 0);

/** How many devices get an install, and how many findings are skipped and why (#14577). */
export function RemediationPreviewText({ state }: { state: RemediationPreviewState }) {
  const { t } = useTranslation('vulnerabilities');
  if (state.status === 'idle') return null;
  let text: string;
  if (state.status !== 'ready') {
    text = state.status === 'loading' ? t('remediationPreview.loading') : t('remediationPreview.failed');
  } else {
    const { scheduled, deviceIds, skipped } = state.preview;
    const parts = [scheduled > 0
      ? t('remediationPreview.installs', { count: deviceIds.length, findings: t('outcome.findings', { count: scheduled }) })
      : t('remediationPreview.nothing')];
    if (skipped.length > 0) {
      parts.push(t('remediationPreview.skipped', { count: skipped.length, reasons: summarizeSkipReasons(skipped) }));
    }
    text = parts.join(' ');
  }
  return <p data-testid="remediation-preview" role="status" className="mt-2 text-sm font-medium">{text}</p>;
}
