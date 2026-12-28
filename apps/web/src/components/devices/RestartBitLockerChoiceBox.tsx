import { useTranslation } from 'react-i18next';

type Props = {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Hidden where a BitLocker suspend can never apply. */
  visible: boolean;
  /** Shown but locked, e.g. while Force reboot asks for the step-up factor. */
  disabled?: boolean;
  /** Why it is locked; shown as a tooltip while `disabled`. */
  disabledReason?: string;
};

/**
 * "Don't suspend BitLocker this time" (#13204): per-restart override of a
 * patch policy that suspends BitLocker before restarts. Callers send
 * `bitLockerChoice: 'none'` when it is ticked.
 */
export default function RestartBitLockerChoiceBox({ checked, onChange, visible, disabled = false, disabledReason }: Props) {
  const { t } = useTranslation('devices');
  if (!visible) return null;
  return (
    <label className="flex items-start gap-2 text-sm" title={disabled ? disabledReason : undefined}>
      <input
        type="checkbox"
        data-testid="restart-bitlocker-none"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 disabled:opacity-50"
      />
      <span>
        <span className="block font-medium">{t('restartBitLockerChoice.label')}</span>
        <span className="block text-xs text-muted-foreground">{t('restartBitLockerChoice.hint')}</span>
      </span>
    </label>
  );
}
