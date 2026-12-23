import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';

interface Props {
  open: boolean;
  /** How many flows are disabled; the record and a row disable one. */
  count?: number;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

/** The question before a disable, on the flow's record and in the list: runs in progress are cancelled. */
export function FlowDisableDialog({ open, count = 1, isLoading, onClose, onConfirm }: Props) {
  const { t } = useTranslation('flows');
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('disable.title', { count })}
      message={t('disable.message', { count })}
      confirmLabel={t('actions.disable')}
      isLoading={isLoading}
      confirmTestId="flow-disable-confirm"
    />
  );
}
