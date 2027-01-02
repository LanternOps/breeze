import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';

interface Props {
  open: boolean;
  /** How many flows are disabled; the record and a row disable one. */
  count?: number;
  /** The one flow, by name, where the page does not already say which it is. */
  name?: string;
  /** How many of the selected flows are not disabled, because they are not enabled. */
  leftOut?: number;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

/** The question before a disable, on the flow's record and in the list: runs in progress are cancelled. */
export function FlowDisableDialog({ open, count = 1, name, leftOut = 0, isLoading, onClose, onConfirm }: Props) {
  const { t } = useTranslation('flows');
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      onConfirm={onConfirm}
      title={name ? t('disable.titleNamed', { name }) : t('disable.title', { count })}
      message={
        <>
          {t('disable.message', { count })}
          {leftOut > 0 && <> {t('disable.leftOut', { count: leftOut })}</>}
        </>
      }
      confirmLabel={t('actions.disable')}
      isLoading={isLoading}
      confirmTestId="flow-disable-confirm"
    />
  );
}
