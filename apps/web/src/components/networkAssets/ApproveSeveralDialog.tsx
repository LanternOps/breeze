// The question before the assets of several organizations are approved at once.
import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import type { OrgCount } from './networkAssetBulkActions';

export interface ApproveSeveralDialogProps {
  /** The ticked assets of each organization; null while nothing is asked. */
  counts: OrgCount[] | null;
  onAnswer(approve: boolean): void;
}

export function ApproveSeveralDialog({ counts, onAnswer }: ApproveSeveralDialogProps) {
  const { t } = useTranslation(['networkAssets', 'common']);
  return (
    <ConfirmDialog
      open={counts !== null}
      onClose={() => onAnswer(false)}
      onConfirm={() => onAnswer(true)}
      variant="warning"
      title={t('networkAssets:actions.confirmTitle')}
      message={t('networkAssets:actions.confirmNote')}
      confirmLabel={t('networkAssets:actions.approve')}
      confirmTestId="network-assets-approve-several-confirm"
      dialogTestId="network-assets-approve-several"
    >
      <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
        {counts?.map(({ orgId, orgName, count }) => (
          <li key={orgId}>{t('networkAssets:actions.confirmLine', { organization: orgName, count })}</li>
        ))}
      </ul>
    </ConfirmDialog>
  );
}

/**
 * The `confirm` of `networkAssetBulkActions`, and what its dialog takes:
 * `const { confirm, ...question } = useApproveSeveral()` and
 * `<ApproveSeveralDialog {...question} />`. A question that is replaced or
 * whose page is gone is answered with no.
 */
export function useApproveSeveral(): ApproveSeveralDialogProps & { confirm(counts: OrgCount[]): Promise<boolean> } {
  const [counts, setCounts] = useState<OrgCount[] | null>(null);
  const waiting = useRef<((approve: boolean) => void) | null>(null);

  const settle = useCallback((approve: boolean) => {
    waiting.current?.(approve);
    waiting.current = null;
  }, []);
  useEffect(() => () => settle(false), [settle]);

  const confirm = useCallback((next: OrgCount[]) => {
    settle(false);
    setCounts(next);
    return new Promise<boolean>((resolve) => {
      waiting.current = resolve;
    });
  }, [settle]);
  const onAnswer = useCallback((approve: boolean) => {
    settle(approve);
    setCounts(null);
  }, [settle]);
  return { counts, onAnswer, confirm };
}

export default ApproveSeveralDialog;
