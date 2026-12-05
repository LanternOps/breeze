import { useTranslation } from 'react-i18next';

export type ApprovalReauthMode = 'password' | 'totp';

interface ApprovalReauthFieldProps {
  approvalId: string;
  mode: ApprovalReauthMode;
  /** The modes this account can use. A mode switch shows only with both. */
  modes: readonly ApprovalReauthMode[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onModeChange: (mode: ApprovalReauthMode) => void;
}

/**
 * #13133: the fresh account re-authentication a critical (L4) approval needs
 * on top of the approver-device proof. The server takes the account password
 * (`reauthPassword`) or a code from the approver's authenticator app
 * (`reauthMfaCode`, which also counts as the decision's second factor) and
 * checks it with this one approve. The inbox holds the value in memory until
 * that approve and clears it as it is sent; nothing here stores it.
 */
export function ApprovalReauthField({
  approvalId,
  mode,
  modes,
  value,
  disabled,
  onChange,
  onModeChange,
}: ApprovalReauthFieldProps) {
  const { t } = useTranslation('approvals');
  const inputId = `approval-reauth-input-${approvalId}`;
  const hintId = `approval-reauth-hint-${approvalId}`;
  const otherMode: ApprovalReauthMode = mode === 'password' ? 'totp' : 'password';
  const canSwitch = modes.includes(otherMode);
  return (
    <div className="mt-3 space-y-1" data-testid={`approval-reauth-field-${approvalId}`}>
      <label htmlFor={inputId} className="block text-sm font-medium">
        {mode === 'password' ? t('reauth.passwordLabel') : t('reauth.codeLabel')}
      </label>
      <div className="flex flex-wrap items-center gap-3">
        {mode === 'password' ? (
          <input
            id={inputId}
            type="password"
            autoComplete="current-password"
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
            aria-describedby={hintId}
            className="h-10 w-64 rounded-lg border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
            data-testid={`approval-reauth-password-${approvalId}`}
          />
        ) : (
          <input
            id={inputId}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            spellCheck={false}
            maxLength={16}
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
            aria-describedby={hintId}
            className="h-10 w-44 rounded-lg border bg-background px-3 font-mono text-sm tracking-widest focus:outline-none focus:ring-2 focus:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
            data-testid={`approval-reauth-code-${approvalId}`}
          />
        )}
        {canSwitch && (
          <button
            type="button"
            onClick={() => onModeChange(otherMode)}
            disabled={disabled}
            className="text-sm font-medium underline underline-offset-4 disabled:cursor-not-allowed disabled:opacity-50"
            data-testid={`approval-reauth-switch-${approvalId}`}
          >
            {otherMode === 'password' ? t('reauth.usePassword') : t('reauth.useCode')}
          </button>
        )}
      </div>
      <p id={hintId} className="text-xs text-muted-foreground">
        {t('reauth.hint')}
      </p>
    </div>
  );
}
