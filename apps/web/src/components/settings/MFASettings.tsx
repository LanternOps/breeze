import '@/lib/i18n';
import { RecoveryCodesOnPaper } from '../auth/RecoveryCodesOnPaper';
import { useTranslation } from 'react-i18next';
import type { ReactNode, RefObject } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import type { MfaMethod } from '../../stores/auth';
import CodeBoxes, { CODE_LENGTH, emptyCode, type CodeBoxesHandle } from '../auth/CodeBoxes';
import { FormError } from '../auth/FormMessage';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';

/**
 * #10650: the existing-factor proof for removing the authenticator app. A
 * passkey assertion, or a code from the authenticator itself (never SMS or a
 * recovery code — `/auth/mfa/step-up` refuses those for `remove_totp`).
 */
export type TotpRemovalProof = { method: 'passkey' } | { method: 'totp'; code: string };

/**
 * #4413 verdict of `onEnable`. `false` (or a throw) = the write was rejected;
 * `undefined`/`true` = initial enrollment succeeded (codes were issued).
 * #10650 adds two: `'backup-added'` = the authenticator was added as a backup
 * beside a passkey (the server issues NO recovery codes, so no dialog), and
 * `'not-sent'` = the passkey confirmation never completed, so the request
 * never went out and the typed code is still unspent. `'restart'` = the
 * server says the account changed under the staged setup, so this QR can
 * never be confirmed: back to the status card (the parent shows why).
 */
export type MfaEnableVerdict = void | boolean | 'backup-added' | 'not-sent' | 'restart';

type MfaManageIntent = 'recovery_codes' | 'disable_mfa' | 'remove_totp';

type MFASettingsProps = {
  children?: ReactNode;
  enabled?: boolean;
  mfaMethod?: MfaMethod | null;
  /**
   * #4018: whether this account has a password at all. `false` means an
   * SSO-provisioned (JIT) account that can never satisfy the password step-up,
   * so the enrollment gate offers a fresh IdP round-trip instead of a password
   * prompt. `undefined` is UNKNOWN (a session persisted before /users/me
   * carried the field) and must keep the password prompt — hence every check
   * below is an explicit `=== false`.
   */
  hasPassword?: boolean;
  /** Starts the IdP re-authentication round-trip. Only reachable when
   *  `hasPassword === false`. */
  onSsoReauth?: () => void | Promise<void>;
  /**
   * The parent already completed `/mfa/setup` out-of-band using an SSO
   * re-auth grant it picked up from the redirect fragment, so jump straight to
   * the QR/verify view rather than re-prompting for a proof that was already
   * spent on this page load.
   */
  ssoSetupReady?: boolean;
  /**
   * #4045: starts the IdP round-trip for a factor-MANAGEMENT action (recovery-
   * code rotation, MFA disable) of a passwordless account that already holds a
   * factor. The grant that comes back stands in for the password on that
   * action only; the existing-factor proof the view also asks for is unchanged.
   */
  onSsoReauthManage?: (intent: MfaManageIntent) => void | Promise<void>;
  /**
   * #4045: the parent picked up a management grant from the redirect fragment
   * for this action, so reopen the view the user left from.
   */
  ssoResumeView?: 'recovery' | 'disable' | 'remove-totp';
  /**
   * #4018: is the parent still holding the single-use SSO re-auth grant that
   * the terminal `/mfa/enable` call has to present?
   *
   * It lives only in the parent's React state and the `#ssoReauthGrant=`
   * fragment is stripped at mount, so a reload while the QR is on screen — or
   * a session restore, or opening the page in a second tab — loses it. Without
   * this the Verify button would post no proof at all, the server would refuse
   * it, and the user would be staring at that error on a screen with no password
   * field and no way to re-verify. Defaults to `true` so the password road and
   * any caller that does not pass it are unaffected.
   */
  ssoReauthGrantAvailable?: boolean;
  /**
   * #10650: an authenticator app is enrolled — as the primary or as the backup
   * beside a primary passkey (`GET /users/me`). `mfaMethod` alone names only
   * the primary. Absent = unknown, read as "not enrolled": the UI offers no
   * authenticator proof it cannot vouch for, and the server stays authoritative.
   */
  totpEnrolled?: boolean;
  /**
   * #10650: the live policy allows authenticator apps (`GET
   * /auth/mfa/enrollment-options`). Absent = unknown, read as allowed: the add
   * flow is offered and `/auth/mfa/setup` answers 403 if policy says no.
   */
  totpAllowed?: boolean;
  /** #10650: how many passkeys the account holds. A TOTP primary with passkeys
   *  removes the authenticator on its own (promoting a passkey) rather than
   *  switching MFA off, which the API refuses while passkeys survive. */
  passkeyCount?: number;
  /** #10650: remove the authenticator app without switching MFA off. Same
   *  verdict contract as `onDisable`. */
  onRemoveTotp?: (currentPassword: string, proof: TotpRemovalProof) => void | boolean | Promise<void | boolean>;
  phoneVerified?: boolean;
  phoneLast4?: string;
  smsAllowed?: boolean;
  /** The policy was read and refuses SMS codes; absent while that is not known. */
  smsDisallowed?: boolean;
  qrCodeDataUrl?: string;
  /**
   * #5319: the base32 TOTP secret the `/auth/mfa/setup` response already
   * returns alongside the QR image. Rendering only the QR strands anyone
   * enrolling on the device the browser is on (no second camera to scan with)
   * and anyone using a screen reader — a QR image has no accessible content.
   * Undefined only when the caller predates this or the API omitted it, in
   * which case the manual-entry block is not rendered at all.
   */
  totpSecret?: string;
  recoveryCodes?: string[];
  /**
   * #4413: resolve to `false` when the write was REJECTED (e.g. the 400
   * `mfa_code_invalid` a mistyped TOTP earns — #4470). `undefined` — what a handler that only sets
   * `errorMessage` returns — is treated as success, matching `onRequestSetup`
   * and keeping the prop back-compatible. Without a verdict the panel used to
   * collapse on every outcome, discarding a secret the server will never
   * re-issue.
   */
  onEnable?: (code: string, currentPassword: string) => MfaEnableVerdict | Promise<MfaEnableVerdict>;
  onDisable?: (code: string, currentPassword: string) => void | boolean | Promise<void | boolean>;
  /** `proofMethod: 'totp'` = a passkey-primary account proving with its
   *  authenticator backup instead of the passkey (#10650). */
  onGenerateRecoveryCodes?: (
    currentPassword: string,
    currentFactorCode: string,
    proofMethod?: 'totp',
  ) => void | boolean | Promise<void | boolean>;
  onSendRecoveryStepUpCode?: () => void | boolean | Promise<void | boolean>;
  onRequestSetup?: (currentPassword: string) => Promise<boolean> | boolean;
  onVerifyPhone?: (phoneNumber: string, currentPassword: string) => Promise<{ success: boolean; error?: string }>;
  onConfirmPhone?: (phoneNumber: string, code: string, currentPassword: string) => Promise<{ success: boolean; error?: string }>;
  onEnableSmsMfa?: (currentPassword: string) => Promise<{ success: boolean; recoveryCodes?: string[]; error?: string }>;
  errorMessage?: string;
  successMessage?: string;
  loading?: boolean;
};

type MFAView =
  | 'status'
  | 'confirm-password-setup'
  | 'setup'
  | 'disable'
  | 'remove-totp'
  | 'recovery'
  | 'phone-verify'
  | 'sms-setup'
  | { kind: 'recovery-issued'; codes?: readonly string[] };

export default function MFASettings({
  enabled = false,
  children,
  mfaMethod,
  hasPassword,
  onSsoReauth,
  onSsoReauthManage,
  ssoSetupReady = false,
  ssoResumeView,
  ssoReauthGrantAvailable = true,
  totpEnrolled,
  totpAllowed,
  passkeyCount = 0,
  onRemoveTotp,
  phoneVerified = false,
  phoneLast4,
  smsAllowed = false,
  smsDisallowed = false,
  qrCodeDataUrl,
  totpSecret,
  recoveryCodes,
  onEnable,
  onDisable,
  onGenerateRecoveryCodes,
  onSendRecoveryStepUpCode,
  onRequestSetup,
  onVerifyPhone,
  onConfirmPhone,
  onEnableSmsMfa,
  errorMessage,
  successMessage,
  loading
}: MFASettingsProps) {
  const { t } = useTranslation('settings');
  const [view, setView] = useState<MFAView>('status');
  const [digits, setDigits] = useState(emptyCode);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [secretCopyState, setSecretCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  // Authenticator apps accept the key unspaced; humans read it in groups of
  // four. Show the grouped form, copy the raw one.
  const normalizedTotpSecret = totpSecret?.replace(/\s+/g, '').toUpperCase() || undefined;
  const groupedTotpSecret = normalizedTotpSecret
    ? (normalizedTotpSecret.match(/.{1,4}/g) ?? []).join(' ')
    : undefined;
  // #4414: the regeneration is destructive and irreversible, so it is gated on
  // an explicit confirm that states the invalidation BEFORE the request goes
  // out — not on a warning the user reads after their saved codes are dead.
  const [confirmRegenerateOpen, setConfirmRegenerateOpen] = useState(false);
  // #4413: the last enrollment submit was rejected. Drives the "your QR is
  // still good, just try the next code" hint — without it a bare "Invalid MFA
  // code" reads as "start over", which is exactly what mints a second secret.
  const [enrollCodeRejected, setEnrollCodeRejected] = useState(false);
  const [localError, setLocalError] = useState<string>();
  const [localSuccess, setLocalSuccess] = useState<string>();
  const [phoneInput, setPhoneInput] = useState('');
  const [phoneDigits, setPhoneDigits] = useState(emptyCode);
  const [phoneCodeSent, setPhoneCodeSent] = useState(false);
  const [localPhoneVerified, setLocalPhoneVerified] = useState(phoneVerified);
  const [localPhoneLast4, setLocalPhoneLast4] = useState(phoneLast4);
  // Password is held in component state for the duration of the setup flow:
  // /mfa/setup and /mfa/enable both require it, and we want to avoid
  // double-prompting between the two steps. Cleared on view exit / completion.
  const [currentPassword, setCurrentPassword] = useState('');
  const [disablePassword, setDisablePassword] = useState('');
  const [recoveryPassword, setRecoveryPassword] = useState('');
  const [recoveryFactorCode, setRecoveryFactorCode] = useState('');
  // #10650: a passkey-primary account with an authenticator backup may prove
  // the rotation with a code instead (its passkey may be the thing it lost).
  const [recoveryUsesTotp, setRecoveryUsesTotp] = useState(false);
  const [removeProofMethod, setRemoveProofMethod] = useState<'passkey' | 'totp'>('passkey');
  const [removeCode, setRemoveCode] = useState('');
  const [removePassword, setRemovePassword] = useState('');
  /** The boxes of the view that is open; there is never more than one set. */
  const boxesRef = useRef<CodeBoxesHandle>(null);
  /** The card of the view that is open, and its heading. */
  const cardRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** The field that a refusal empties. */
  const emptiedFieldRef = useRef<HTMLInputElement>(null);
  /** Counts them, so that two in a row are two. */
  const [refusals, setRefusals] = useState(0);
  const phoneFieldId = useId();
  const codeHelpId = useId();
  const errorId = useId();

  /** Under way, here or in the page. What was pressed stays focusable then, and its handler does nothing. */
  const isLoading = Boolean(loading) || isSubmitting;
  const code = digits.join('');
  const phoneCode = phoneDigits.join('');
  const currentMethod = mfaMethod || (enabled ? 'totp' : null);
  // #4018: only `false` takes the SSO road. `undefined` (unknown) keeps the
  // password prompt, which is the fail-safe direction: the server rejects a
  // wrong password, whereas wrongly hiding the prompt would strand a password
  // user with a button their account cannot use.
  const isPasswordless = hasPassword === false;
  // #4018: a passwordless account whose grant has been lost cannot complete the
  // terminal write. It is not an error state to report AFTER the fact — there
  // is nothing the user can type that would fix it — so the enable action is
  // withheld and replaced by a fresh IdP round-trip.
  const needsSsoReVerify = isPasswordless && !ssoReauthGrantAvailable;
  // #10650: the Authenticator-row states. Only an explicit `true` counts as
  // enrolled, and only an explicit `false` as disallowed.
  const hasTotpBackup = currentMethod === 'passkey' && totpEnrolled === true;
  const canAddTotpBackup = enabled && currentMethod === 'passkey' && totpEnrolled !== true;
  const totpBackupDisallowed = canAddTotpBackup && totpAllowed === false;
  const totpPrimaryWithPasskeys = currentMethod === 'totp' && passkeyCount > 0;
  // Enrollment from a passkey primary adds a backup: the server confirms it
  // with a passkey assertion and issues no recovery codes.
  const isBackupEnrollment = enabled && currentMethod === 'passkey';
  const recoveryNeedsCode = currentMethod === 'totp' || currentMethod === 'sms'
    || (hasTotpBackup && recoveryUsesTotp);

  // The parent consumed an `#ssoReauthGrant=` fragment and already ran
  // /mfa/setup with it. Open the QR view directly. Deliberately keyed on the
  // prop only: once the user cancels back to 'status' this must not re-open,
  // and it won't — the effect doesn't re-run while the prop stays true.
  useEffect(() => {
    if (ssoSetupReady) setView('setup');
  }, [ssoSetupReady]);

  // #4045: same idea for the management actions — the user left for the IdP
  // from the recovery-code or disable view, so put them back on it.
  useEffect(() => {
    if (ssoResumeView) setView(ssoResumeView);
  }, [ssoResumeView]);

  const acknowledgedCodesRef = useRef(recoveryCodes);
  useEffect(() => {
    if (recoveryCodes?.length && recoveryCodes !== acknowledgedCodesRef.current
      && view === 'status' && currentMethod === 'passkey') {
      setView({ kind: 'recovery-issued' });
    }
  }, [recoveryCodes, view, currentMethod]);

  // One rule for every step that opens another view: its heading takes the focus,
  // because what was pressed is gone. Not when the person is elsewhere by then.
  const putFocus = (element: HTMLElement | null) => {
    const active = document.activeElement;
    if (!active || active === document.body || cardRef.current?.contains(active)) element?.focus();
  };
  const shownView = useRef(view);
  useEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    putFocus(headingRef.current);
  }, [view]);

  // A refusal that empties a field switches the pressed button off: the person goes on in that field.
  useEffect(() => {
    if (refusals > 0) putFocus(emptiedFieldRef.current);
  }, [refusals]);

  const resetDigits = () => {
    setDigits(emptyCode());
  };

  const resetPhoneDigits = () => {
    setPhoneDigits(emptyCode());
  };

  const handleConfirmPasswordSetup = async () => {
    if (!currentPassword || isLoading) return;
    try {
      setIsSubmitting(true);
      const result = await onRequestSetup?.(currentPassword);
      // Treat undefined (legacy/no-op) as success to keep prop optional.
      const ok = result === undefined ? true : result;
      if (ok) {
        setView('setup');
      }
    } catch {
      // Parent handler surfaces errors via the errorMessage prop. If it
      // unexpectedly throws, stay on this view so the user can retry.
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEnableSubmit = async () => {
    // A passwordless account has no password to carry from the gate above —
    // the parent supplies the SSO re-auth grant instead, so requiring a
    // non-empty password here would make the Verify button permanently inert.
    // But a passwordless account with NO grant left has no proof at all, and
    // firing the request anyway just buys a rejection on a screen with nothing
    // to retry with. Refuse to issue it; the view offers re-verification instead.
    if (isLoading || code.length !== CODE_LENGTH
      || needsSsoReVerify
      || (!isPasswordless && !currentPassword)) {
      return;
    }
    // `undefined` (a handler that only sets `errorMessage`) counts as success;
    // only an explicit `false` or a throw is a rejection.
    let verdict: MfaEnableVerdict;
    try {
      setIsSubmitting(true);
      verdict = await onEnable?.(code, currentPassword);
    } catch {
      // Parent handler surfaces errors via the errorMessage prop.
      verdict = false;
    } finally {
      setIsSubmitting(false);
    }
    // #10650: the passkey confirmation never completed, so nothing reached the
    // server and the typed code is unspent. Keep it, and the view, for a retry
    // — and do not claim the code was rejected: it was never checked.
    if (verdict === 'not-sent') return;
    if (verdict === 'restart') {
      resetDigits();
      setEnrollCodeRejected(false);
      setCurrentPassword('');
      setView('status');
      return;
    }
    const succeeded = verdict !== false;
    // Clear the digits either way: on success they are spent, on failure the
    // user needs an empty field for the NEXT 30-second code.
    resetDigits();
    setEnrollCodeRejected(!succeeded);
    if (succeeded) {
      // Clear the plaintext password as soon as the flow that needs it ends.
      setCurrentPassword('');
      // #4414: /auth/mfa/enable is the only moment the recovery codes exist
      // in plaintext. Show them once, here — the regenerate action is the
      // only other way to see any, and it destroys these.
      // #10650: a backup add issues none (the account keeps its set), so
      // there is nothing to show — back to the status card.
      setView(verdict === 'backup-added' ? 'status' : { kind: 'recovery-issued' });
    } else {
      // #4413: stay on the QR. Leaving this view discards a secret the server
      // will not re-issue, so a mistyped digit would cost a whole re-
      // enrollment — and the password collected at the gate has to survive
      // with it, or the retry is refused for an entirely different reason.
      boxesRef.current?.focusFirst();
    }
  };

  const handleDisableSubmit = async () => {
    // #4045: a passwordless account proves itself with the SSO grant the parent
    // holds, not a password; without one there is nothing to submit.
    if (isLoading || code.length !== CODE_LENGTH
      || (isPasswordless ? needsSsoReVerify : !disablePassword)) {
      return;
    }
    // Same verdict contract as enable: only `false`/throw means rejected.
    let succeeded = true;
    try {
      setIsSubmitting(true);
      succeeded = (await onDisable?.(code, disablePassword)) !== false;
    } catch {
      // Parent handler surfaces errors via the errorMessage prop.
      succeeded = false;
    } finally {
      setIsSubmitting(false);
      resetDigits();
      setDisablePassword('');
      // #4413 (same class): collapsing on a rejected code hid the error behind
      // a panel that still read "Enabled", so the user could not tell whether
      // the code or the password was wrong — or that anything had failed.
      if (succeeded) setView('status');
      else boxesRef.current?.focusFirst();
    }
  };

  const resetRemoveTotpView = () => {
    setRemoveProofMethod('passkey');
    setRemoveCode('');
    setRemovePassword('');
  };

  const openRemoveTotp = () => {
    if (isLoading) return;
    resetRemoveTotpView();
    setLocalError(undefined);
    setLocalSuccess(undefined);
    setView('remove-totp');
  };

  const removeProofReady = removeProofMethod === 'passkey' || removeCode.length === CODE_LENGTH;

  const handleRemoveTotpSubmit = async () => {
    if (isLoading || !removeProofReady
      || (isPasswordless ? needsSsoReVerify : !removePassword)) {
      return;
    }
    const proof: TotpRemovalProof = removeProofMethod === 'totp'
      ? { method: 'totp', code: removeCode }
      : { method: 'passkey' };
    let succeeded = true;
    try {
      setIsSubmitting(true);
      succeeded = (await onRemoveTotp?.(removePassword, proof)) !== false;
    } catch {
      // Parent handler surfaces errors via the errorMessage prop.
      succeeded = false;
    } finally {
      setIsSubmitting(false);
      // A code is single-use per time step, so a retry needs the next one. The
      // password survives a failure (as in enrollment, #4413) and is cleared
      // with the view.
      setRemoveCode('');
      if (succeeded) {
        resetRemoveTotpView();
        setView('status');
      } else if (proof.method === 'totp') {
        setRefusals((n) => n + 1);
      }
    }
  };

  const handleRegenerateCodes = async () => {
    if (isPasswordless ? needsSsoReVerify : !recoveryPassword) {
      setLocalError(isPasswordless
        ? t('mFASettings.ssoReauthManageHint')
        : t('mFASettings.currentPasswordIsRequired'));
      setConfirmRegenerateOpen(false);
      return;
    }
    if (recoveryNeedsCode && recoveryFactorCode.length !== CODE_LENGTH) {
      setLocalError(t('mFASettings.currentMfaCodeRequired', { defaultValue: 'A current MFA code is required' }));
      setConfirmRegenerateOpen(false);
      return;
    }

    try {
      setIsSubmitting(true);
      setLocalError(undefined);
      const verdict = hasTotpBackup && recoveryUsesTotp
        ? await onGenerateRecoveryCodes?.(recoveryPassword, recoveryFactorCode, 'totp')
        : await onGenerateRecoveryCodes?.(recoveryPassword, recoveryFactorCode);
      if (verdict !== false) {
        setView({ kind: 'recovery-issued' });
      } else {
        setRefusals((n) => n + 1);
      }
    } catch {
      // Parent handler surfaces errors via the errorMessage prop.
      setRefusals((n) => n + 1);
    } finally {
      setIsSubmitting(false);
      // The field is on this same screen, so re-typing costs one action —
      // cheap next to leaving a plaintext password in component state.
      setRecoveryPassword('');
      setRecoveryFactorCode('');
      setConfirmRegenerateOpen(false);
    }
  };

  const recoveryProofToggle = hasTotpBackup && (
    <button
      type="button"
      data-testid={recoveryUsesTotp ? 'mfa-recovery-use-passkey' : 'mfa-recovery-use-totp'}
      onClick={() => {
        if (isLoading) return;
        setRecoveryUsesTotp(!recoveryUsesTotp);
        setRecoveryFactorCode('');
        setLocalError(undefined);
      }}
      aria-disabled={isLoading || undefined}
      className="text-sm text-primary underline underline-offset-4 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
    >
      {recoveryUsesTotp ? t('stepUpPrompt.usePasskeyInstead') : t('stepUpPrompt.switchToAuthenticatorCode')}
    </button>
  );

  // #5319: the same clipboard failure modes as the recovery codes (insecure
  // context, permissions policy, no user gesture) apply here, and a silent
  // miss on the enrollment screen leaves the user with no way to finish.
  const handleCopyTotpSecret = async () => {
    if (!normalizedTotpSecret) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(normalizedTotpSecret);
      setSecretCopyState('copied');
      window.setTimeout(() => setSecretCopyState((s) => (s === 'copied' ? 'idle' : s)), 2000);
    } catch {
      setSecretCopyState('failed');
    }
  };

  const handleSendPhoneCode = async () => {
    if (isLoading || !phoneInput || !currentPassword || !onVerifyPhone) return;
    setIsSubmitting(true);
    setLocalError(undefined);
    const result = await onVerifyPhone(phoneInput, currentPassword);
    if (!result.success) {
      setLocalError(result.error);
    } else {
      setPhoneCodeSent(true);
      setLocalSuccess(t('mFASettings.verificationCodeSent'));
    }
    setIsSubmitting(false);
  };

  const handleConfirmPhone = async () => {
    if (isLoading || phoneCode.length !== CODE_LENGTH || !currentPassword || !onConfirmPhone) return;
    setIsSubmitting(true);
    setLocalError(undefined);
    const result = await onConfirmPhone(phoneInput, phoneCode, currentPassword);
    if (!result.success) {
      setLocalError(result.error);
      boxesRef.current?.focusFirst();
      resetPhoneDigits();
    } else {
      setLocalPhoneVerified(true);
      setLocalPhoneLast4(phoneInput.slice(-4));
      setLocalSuccess(t('mFASettings.phoneNumberVerified'));
      setView('status');
      resetPhoneDigits();
      setPhoneInput('');
      setPhoneCodeSent(false);
      setCurrentPassword('');
    }
    setIsSubmitting(false);
  };

  const handleEnableSms = async () => {
    if (isLoading || !currentPassword || !onEnableSmsMfa) return;
    setIsSubmitting(true);
    setLocalError(undefined);
    const result = await onEnableSmsMfa(currentPassword);
    if (!result.success) {
      setLocalError(result.error);
    } else {
      setLocalSuccess(t('mFASettings.sMSMFAEnabled'));
      setView({ kind: 'recovery-issued', codes: result.recoveryCodes ?? [] });
      setCurrentPassword('');
    }
    setIsSubmitting(false);
  };

  /** A code that is sent again makes the one in the boxes worthless, but not what was typed meanwhile. */
  const handleSendDisableCode = async () => {
    if (isLoading) return;
    const before = digits;
    const sent = await onSendRecoveryStepUpCode?.();
    if (sent !== false) setDigits((now) => (now === before ? emptyCode() : now));
  };

  const renderCodeBoxes = (value: string[], onChange: (digits: string[]) => void, autoFocus = false) => (
    <CodeBoxes
      ref={boxesRef}
      label={t('mFASettings.verificationCode')}
      digits={value}
      onChange={onChange}
      busy={isLoading}
      describedBy={`${codeHelpId} ${errorId}`}
      autoFocus={autoFocus}
    />
  );

  const displayError = localError || errorMessage;
  const displaySuccess = localSuccess || successMessage;

  const renderError = () => <FormError id={errorId}>{displayError}</FormError>;

  const renderSuccess = () => (
    <div role="status" className="empty:sr-only">
      {displaySuccess ? (
        <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
          {displaySuccess}
        </div>
      ) : null}
    </div>
  );

  // Phone verify view
  if (view === 'phone-verify') {
    return (
      <div ref={cardRef} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        {children}
        <div className="space-y-1">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mFASettings.verifyYourPhoneNumber')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('mFASettings.enterYourPhoneNumberInE164FormatToReceiveAVerificationCo')}</p>
        </div>

        <div className="space-y-2">
          <label htmlFor={phoneFieldId} className="text-sm font-medium">{t('mFASettings.phoneNumber')}</label>
          <input
            id={phoneFieldId}
            type="tel"
            value={phoneInput}
            onChange={e => setPhoneInput(e.target.value)}
            placeholder="+14155551234"
            className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            disabled={phoneCodeSent}
          />
        </div>

        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="mfa-phone-password">
            {t('mFASettings.currentPassword')}</label>
          <input
            id="mfa-phone-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={e => setCurrentPassword(e.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            readOnly={isLoading}
          />
        </div>

        {!phoneCodeSent && (
          <button
            type="button"
            onClick={handleSendPhoneCode}
            disabled={!phoneInput || !currentPassword}
            aria-disabled={isLoading || undefined}
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {isLoading ? t('mFASettings.sending') : t('mFASettings.sendCode')}
          </button>
        )}

        {phoneCodeSent && (
          <div className="space-y-2">
            {renderCodeBoxes(phoneDigits, setPhoneDigits, true)}
            <p id={codeHelpId} className="text-xs text-muted-foreground">
              {t('mFASettings.enterThe6DigitCodeSentToYourPhone')}</p>
          </div>
        )}

        {renderError()}
        {renderSuccess()}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              setView('status');
              setPhoneCodeSent(false);
              setPhoneInput('');
              setCurrentPassword('');
              resetPhoneDigits();
              setLocalError(undefined);
              setLocalSuccess(undefined);
            }}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('mFASettings.cancel')}</button>
          {phoneCodeSent && (
            <button
              type="button"
              onClick={handleConfirmPhone}
              disabled={phoneCode.length !== CODE_LENGTH || !currentPassword}
              aria-disabled={isLoading || undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isLoading ? t('mFASettings.verifying') : t('mFASettings.verifyPhone')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // SMS setup confirmation view
  if (view === 'sms-setup') {
    return (
      <div ref={cardRef} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        {children}
        <div className="space-y-1">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mFASettings.enableSMSMFA')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('mFASettings.enableSMSBasedMultiFactorAuthenticationForYourAccount')}</p>
        </div>

        <div className="rounded-md border bg-muted/30 p-4 text-sm">
          <p>
            {localPhoneLast4 || phoneLast4 ? (
              <>
                {t('mFASettings.sMSCodesWillBeSentToYourVerifiedPhoneNumberEndingIn')}{' '}
                <span className="font-mono font-medium">{localPhoneLast4 || phoneLast4}</span>.
              </>
            ) : t('mFASettings.smsWillBeSentToVerifiedPhone')}
          </p>
        </div>

        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
          {t('mFASettings.sMSMFAIsLessSecureThanAnAuthenticatorAppDueToSIMSwapping')}</div>

        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="mfa-sms-password">
            {t('mFASettings.currentPassword')}</label>
          <input
            id="mfa-sms-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={e => setCurrentPassword(e.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            readOnly={isLoading}
          />
        </div>

        {renderError()}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              setView('status');
              setCurrentPassword('');
              setLocalError(undefined);
            }}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('mFASettings.cancel')}</button>
          <button
            type="button"
            onClick={handleEnableSms}
            aria-disabled={isLoading || undefined}
            disabled={!currentPassword}
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {isLoading ? t('mFASettings.enabling') : t('mFASettings.enableSMSMFA')}
          </button>
        </div>
      </div>
    );
  }

  // Status view - shows current MFA state
  if (view === 'status' || typeof view === 'object') {
    return (
      // `gap`, not `space-y`: the message regions stand last, and take no room while they are empty.
      <div ref={cardRef} className="flex flex-col gap-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="space-y-1">
          <h2 ref={view === 'status' ? headingRef : undefined} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mFASettings.multiFactorAuthentication')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('mFASettings.addAnExtraLayerOfSecurityToYourAccount')}</p>
        </div>

        {children}

        {/* Authenticator app row */}
        <div data-testid="mfa-authenticator-row" className="flex items-center justify-between rounded-md border bg-muted/30 p-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">{t('mFASettings.authenticatorApp')}</span>
              {currentMethod === 'totp' || hasTotpBackup ? (
                <span data-testid="mfa-authenticator-status" className="rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success-ink">
                  {hasTotpBackup ? t('mFASettings.backup') : t('mFASettings.enabled')}</span>
              ) : (
                <span data-testid="mfa-authenticator-status" className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground/70 dark:text-muted-foreground">
                  {totpBackupDisallowed
                    ? t('mFASettings.notAvailable')
                    : canAddTotpBackup ? t('mFASettings.notSetUp') : t('mFASettings.disabled')}</span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {currentMethod === 'totp'
                ? t('mFASettings.yourAccountIsProtectedWithAnAuthenticatorApp')
                : hasTotpBackup
                  ? t('mFASettings.totpBackupActiveHint')
                  : totpBackupDisallowed
                    ? t('mFASettings.totpPolicyDisallowed')
                    : canAddTotpBackup
                      ? t('mFASettings.totpBackupAddHint')
                      : t('mFASettings.useAnAuthenticatorAppToGenerateVerificationCodesRecommen')}
            </p>
          </div>
          {/* #10650: the API refuses /mfa/disable while passkeys survive, so a
              TOTP primary with passkeys — like a passkey primary's backup —
              removes the authenticator on its own instead. */}
          {hasTotpBackup || totpPrimaryWithPasskeys ? (
            <button
              type="button"
              data-testid={hasTotpBackup ? 'mfa-totp-backup-remove-start' : 'mfa-totp-remove-start'}
              onClick={openRemoveTotp}
              aria-disabled={isLoading || undefined}
              className="h-9 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive-ink transition hover:bg-destructive/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('common:actions.remove')}</button>
          ) : canAddTotpBackup ? (
            totpBackupDisallowed ? null : (
              <button
                type="button"
                data-testid="mfa-totp-backup-start"
                onClick={() => {
                  if (isLoading) return;
                  setCurrentPassword('');
                  setLocalError(undefined);
                  setLocalSuccess(undefined);
                  setEnrollCodeRejected(false);
                  setView('confirm-password-setup');
                }}
                aria-disabled={isLoading || undefined}
                className="h-9 rounded-md border px-3 text-sm font-medium text-foreground transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                {t('mFASettings.addBackup')}</button>
            )
          ) : currentMethod === 'totp' ? (
            <button
              type="button"
              onClick={() => {
                resetDigits();
                setLocalError(undefined);
                setLocalSuccess(undefined);
                setView('disable');
              }}
              className="h-9 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive-ink transition hover:bg-destructive/10"
            >
              {t('mFASettings.disable')}</button>
          ) : !enabled ? (
            <button
              type="button"
              data-testid="mfa-setup-start"
              onClick={() => {
                if (isLoading) return;
                setCurrentPassword('');
                setLocalError(undefined);
                setLocalSuccess(undefined);
                setEnrollCodeRejected(false);
                setView('confirm-password-setup');
              }}
              aria-disabled={isLoading || undefined}
              className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('mFASettings.enable')}</button>
          ) : null}
        </div>

        {/* SMS codes row — where the organization allows SMS, and always for
            somebody who signs in with it: it is their second factor. */}
        {(smsAllowed || currentMethod === 'sms') && (
          <div className="flex items-center justify-between rounded-md border bg-muted/30 p-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{t('mFASettings.sMSCodes')}</span>
                {currentMethod === 'sms' ? (
                  <span className="rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success-ink">
                    {t('mFASettings.enabled')}</span>
                ) : (
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground/70 dark:text-muted-foreground">
                    {t('mFASettings.disabled')}</span>
                )}
                {localPhoneVerified && localPhoneLast4 && currentMethod !== 'sms' && (
                  <span className="text-xs text-muted-foreground">
                    {t('mFASettings.phoneVerifiedLast4', { last4: localPhoneLast4 })}
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {currentMethod === 'sms'
                  ? phoneLast4 || localPhoneLast4
                    ? t('mFASettings.smsSentToPhone', { last4: phoneLast4 || localPhoneLast4 })
                    : t('mFASettings.smsSentToVerifiedPhone')
                  : t('mFASettings.receiveVerificationCodesViaSMSAsABackup')}
              </p>
            </div>
            {currentMethod === 'sms' && smsDisallowed ? (
              // No code can be sent any more, so this factor cannot be turned off here.
              <p className="max-w-56 text-xs text-muted-foreground" data-testid="mfa-sms-not-allowed">
                {t('mFASettings.smsNoLongerAllowed')}</p>
            ) : currentMethod === 'sms' && passkeyCount > 0 ? (
              // The API refuses /mfa/disable while passkeys remain.
              <p className="max-w-56 text-xs text-muted-foreground" data-testid="mfa-sms-passkeys-first">
                {t('mFASettings.smsPasskeysFirst')}</p>
            ) : currentMethod === 'sms' ? (
              <button
                type="button"
                onClick={() => {
                  resetDigits();
                  setLocalError(undefined);
                  setLocalSuccess(undefined);
                  setView('disable');
                }}
                className="h-9 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive-ink transition hover:bg-destructive/10"
              >
                {t('mFASettings.disable')}</button>
            ) : !enabled ? (
              <button
                type="button"
                onClick={() => {
                  if (isLoading) return;
                  setLocalError(undefined);
                  setLocalSuccess(undefined);
                  if (localPhoneVerified) {
                    setCurrentPassword('');
                    setView('sms-setup');
                  } else {
                    setCurrentPassword('');
                    setView('phone-verify');
                  }
                }}
                aria-disabled={isLoading || undefined}
                className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                {localPhoneVerified ? t('mFASettings.enable') : t('mFASettings.verifyPhone')}
              </button>
            ) : null}
          </div>
        )}

        {enabled && (
          <div className="flex flex-col items-start gap-4 rounded-md border bg-muted/30 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <span className="text-sm font-medium">{t('mFASettings.recoveryCodes')}</span>
              <p className="text-xs text-muted-foreground">
                {t('mFASettings.useTheseCodesToAccessYourAccountIfYouLoseYourAuthenticat')}</p>
              {/* #4414: there is no read action here and there cannot be — the
                  server keeps only hashes. Saying so is what stops the one
                  remaining button from being mistaken for one. */}
              <p className="text-xs text-muted-foreground">
                {t('mFASettings.recoveryCodesAreShownOnceAndCannotBeDisplayedAgain')}</p>
            </div>
            <button
              type="button"
              data-testid="mfa-recovery-regenerate-start"
              onClick={() => {
                setRecoveryUsesTotp(false);
                setRecoveryFactorCode('');
                setView('recovery');
                setLocalError(undefined);
                setLocalSuccess(undefined);
              }}
              className="h-9 shrink-0 whitespace-nowrap rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive-ink transition hover:bg-destructive/10"
            >
              {t('mFASettings.regenerateRecoveryCodes')}</button>
          </div>
        )}

        {typeof view === 'object' && (
          <Dialog open onClose={() => {}} title={t('mFASettings.saveRecoveryCodes', { defaultValue: 'Save your recovery codes' })} className="p-6">
            <IssuedRecoveryCodes
              modal
              headingRef={headingRef}
              codes={view.codes ?? recoveryCodes}
              onDone={() => {
                if (view.codes === undefined) acknowledgedCodesRef.current = recoveryCodes;
                setView('status');
              }}
            />
          </Dialog>
        )}
        {renderSuccess()}
        {renderError()}
      </div>
    );
  }

  // #4045: the "user at the keyboard" proof of a factor-MANAGEMENT view for an
  // account with no password. It is a fresh IdP round-trip, not something to
  // type — so the view explains which state it is in instead of rendering a
  // password field the account can never fill.
  const renderSsoManageProof = () => (
    <div
      data-testid="mfa-sso-manage-proof"
      className="rounded-md border bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
    >
      {needsSsoReVerify ? t('mFASettings.ssoReauthManageHint') : t('mFASettings.ssoReauthManageVerified')}
    </div>
  );

  const renderSsoManageButton = (intent: MfaManageIntent, testId: string) => (
    <button
      type="button"
      data-testid={testId}
      onClick={() => { if (!isLoading) void onSsoReauthManage?.(intent); }}
      aria-disabled={isLoading || undefined}
      className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
    >
      {t('mFASettings.verifyWithYourIdentityProvider')}
    </button>
  );

  // Confirm-password gate before /mfa/setup. The server requires the user's
  // current password to attach a new TOTP factor; we collect it here and reuse
  // it for the subsequent /mfa/enable call without re-prompting.
  if (view === 'confirm-password-setup') {
    return (
      <div ref={cardRef} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        {children}
        <div className="space-y-1">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">
            {isPasswordless
              ? t('mFASettings.verifyYourIdentity')
              : t('mFASettings.confirmYourPassword')}
          </h2>
          <p className="text-sm text-muted-foreground">
            {isPasswordless
              ? t('mFASettings.thisAccountSignsInThroughAnIdentityProviderAndHasNoPassw')
              : t('mFASettings.reEnterYourAccountPasswordToStartSettingUpAnAuthenticato')}
          </p>
        </div>

        {/* #4018: a passwordless SSO account proves identity with a fresh,
            forced IdP round-trip instead of a password it does not have. */}
        {!isPasswordless && (
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="mfa-confirm-password">
              {t('mFASettings.currentPassword')}</label>
            <input
              id="mfa-confirm-password"
              data-testid="mfa-current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={e => setCurrentPassword(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && currentPassword && !isLoading) {
                  handleConfirmPasswordSetup();
                }
              }}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              readOnly={isLoading}
            />
          </div>
        )}

        {renderError()}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              setCurrentPassword('');
              setLocalError(undefined);
              setView('status');
            }}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('mFASettings.cancel')}</button>
          {isPasswordless ? (
            <button
              type="button"
              data-testid="mfa-sso-reauth"
              onClick={() => { if (!isLoading) void onSsoReauth?.(); }}
              aria-disabled={isLoading || undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('mFASettings.verifyWithYourIdentityProvider')}
            </button>
          ) : (
            <button
              type="button"
              onClick={handleConfirmPasswordSetup}
              aria-disabled={isLoading || undefined}
              disabled={!currentPassword}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isLoading ? t('mFASettings.verifying') : t('mFASettings.continue')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Setup view - QR code and verification (TOTP)
  if (view === 'setup') {
    return (
      <div ref={cardRef} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        {children}
        <div className="space-y-3">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mFASettings.setUpAuthenticator')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('mFASettings.scanThisQRCodeWithYourAuthenticatorAppThenEnterThe6Digit')}</p>
          <div className="flex items-center justify-center rounded-md border bg-muted p-4">
            {qrCodeDataUrl ? (
              <img
                src={qrCodeDataUrl}
                alt={t('mFASettings.authenticatorQRCode')}
                className="h-48 w-48"
              />
            ) : (
              <div className="flex h-48 w-48 items-center justify-center text-sm text-muted-foreground">
                {t('mFASettings.qRCodeUnavailable')}</div>
            )}
          </div>
          {/* #5319: the manual-entry key. The QR image alone is unusable when
              the authenticator lives on the device already showing this page,
              and carries no content a screen reader can read out. */}
          {groupedTotpSecret && (
            <div className="space-y-2 rounded-md border bg-muted/30 p-4">
              <p className="text-sm font-medium">{t('mFASettings.cantScanTheCode')}</p>
              <p className="text-sm text-muted-foreground">
                {t('mFASettings.enterThisSetupKeyInYourAuthenticatorAppInstead')}
              </p>
              <div className="flex flex-wrap items-center gap-3">
                {/* The sr-only label is a SIBLING, never an aria-label on the
                    <code>: an accessible name overrides the element's text, so
                    labelling it would announce "Setup key" INSTEAD of the key —
                    the exact failure this block exists to fix. */}
                <span>
                  <span className="sr-only">{t('mFASettings.setupKey')}</span>
                  <code
                    data-testid="mfa-totp-secret"
                    className="rounded-sm bg-background px-2 py-1 font-mono text-sm tracking-wider break-all select-all"
                  >
                    {groupedTotpSecret}
                  </code>
                </span>
                <button
                  type="button"
                  data-testid="mfa-copy-totp-secret"
                  onClick={handleCopyTotpSecret}
                  className="inline-flex h-9 items-center justify-center gap-2 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    aria-hidden="true"
                    className="h-4 w-4"
                  >
                    <path d="M7 3.5A1.5 1.5 0 018.5 2h3.879a1.5 1.5 0 011.06.44l3.122 3.12A1.5 1.5 0 0117 6.622V12.5a1.5 1.5 0 01-1.5 1.5h-1v-3.379a3 3 0 00-.879-2.121L10.5 5.379A3 3 0 008.379 4.5H7v-1z" />
                    <path d="M4.5 6A1.5 1.5 0 003 7.5v9A1.5 1.5 0 004.5 18h7a1.5 1.5 0 001.5-1.5v-5.879a1.5 1.5 0 00-.44-1.06L9.44 6.439A1.5 1.5 0 008.378 6H4.5z" />
                  </svg>
                  {secretCopyState === 'copied'
                    ? t('mFASettings.copiedSetupKey')
                    : t('mFASettings.copySetupKey')}
                </button>
              </div>
              {secretCopyState === 'failed' && (
                <p
                  data-testid="mfa-copy-totp-secret-error"
                  role="alert"
                  className="text-sm text-destructive-ink"
                >
                  {t('mFASettings.copySetupKeyFailed')}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="space-y-2">
          {renderCodeBoxes(digits, setDigits)}
          <p id={codeHelpId} className="text-xs text-muted-foreground">
            {t('mFASettings.enterThe6DigitCodeGeneratedByYourAuthenticatorApp')}</p>
        </div>

        {/* #4018: the single-use grant is gone (reload, restored session, or a
            second tab), so there is no proof left to send. Say so and offer the
            only thing that fixes it rather than letting the submit be refused. */}
        {needsSsoReVerify && (
          <p data-testid="mfa-sso-grant-lost" className="text-sm text-muted-foreground">
            {t('mFASettings.ssoReauthProofExpired')}
          </p>
        )}

        {renderError()}

        {/* #4413: the server's "Invalid MFA code" says nothing about whether
            the enrollment survived. It does — say so, or the user re-enrolls
            and strands the secret they just scanned. */}
        {enrollCodeRejected && (
          <p data-testid="mfa-code-rejected-hint" className="text-sm text-muted-foreground">
            {t('mFASettings.thatCodeWasNotAcceptedYourQRCodeIsStillValidWaitForThe')}
          </p>
        )}

        {/* #10650: adding a backup beside a passkey is confirmed with that
            passkey, and the browser prompt appears only on Verify. Say so
            before it does, not after. */}
        {isBackupEnrollment && !needsSsoReVerify && (
          <p data-testid="mfa-totp-backup-passkey-note" className="text-sm text-muted-foreground">
            {t('mFASettings.totpBackupVerifyNote')}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              resetDigits();
              setEnrollCodeRejected(false);
              setView('status');
            }}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('mFASettings.cancel')}</button>
          {needsSsoReVerify ? (
            <button
              type="button"
              data-testid="mfa-sso-reauth-retry"
              onClick={() => { if (!isLoading) void onSsoReauth?.(); }}
              aria-disabled={isLoading || undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('mFASettings.verifyWithYourIdentityProvider')}
            </button>
          ) : (
            <button
              type="button"
              onClick={handleEnableSubmit}
              disabled={code.length !== CODE_LENGTH}
              aria-disabled={isLoading || undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isLoading
                ? t('mFASettings.verifying')
                : isBackupEnrollment ? t('mFASettings.confirmBackupButton') : t('mFASettings.verifyAndEnable')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Disable view - requires verification
  if (view === 'disable') {
    return (
      <div ref={cardRef} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        {children}
        <div className="space-y-1">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mFASettings.disableMFA')}</h2>
          <p className="text-sm text-muted-foreground">
            {currentMethod === 'sms'
              ? t('mFASettings.enterAVerificationCodeSentToYourPhoneToDisableMFA')
              : t('mFASettings.enterAVerificationCodeToDisableMultiFactorAuthentication')}
          </p>
        </div>

        <div className="space-y-2">
          {renderCodeBoxes(digits, setDigits)}
          <p id={codeHelpId} className="text-xs text-muted-foreground">
            {currentMethod === 'sms'
              ? t('mFASettings.enterThe6DigitCodeSentToYourPhone')
              : t('mFASettings.enterThe6DigitCodeFromYourAuthenticatorApp')}
          </p>
          {/* Opening this view sends nothing; the code has to be asked for. */}
          {currentMethod === 'sms' && (
            <button
              type="button"
              data-testid="mfa-disable-send-sms"
              onClick={() => { void handleSendDisableCode(); }}
              aria-disabled={isLoading || undefined}
              className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('mFASettings.sendVerificationCode', { defaultValue: 'Send verification code' })}
            </button>
          )}
        </div>

        {isPasswordless ? renderSsoManageProof() : (
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="mfa-disable-password">
              {t('mFASettings.currentPassword')}</label>
            <input
              id="mfa-disable-password"
              type="password"
              autoComplete="current-password"
              value={disablePassword}
              onChange={e => setDisablePassword(e.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              readOnly={isLoading}
            />
            <p className="text-xs text-muted-foreground">
              {t('mFASettings.reEnterYourAccountPasswordToConfirmThisChange')}</p>
          </div>
        )}

        {renderError()}
        {currentMethod === 'sms' && renderSuccess()}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              resetDigits();
              setDisablePassword('');
              setView('status');
            }}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('mFASettings.cancel')}</button>
          {needsSsoReVerify ? renderSsoManageButton('disable_mfa', 'mfa-disable-sso-reauth') : (
            <button
              type="button"
              onClick={handleDisableSubmit}
              disabled={code.length !== CODE_LENGTH || (!isPasswordless && !disablePassword)}
              aria-disabled={isLoading || undefined}
              className="inline-flex h-10 items-center justify-center rounded-md border border-destructive/40 bg-destructive/10 px-4 text-sm font-medium text-destructive-ink transition hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isLoading ? t('mFASettings.disabling') : t('mFASettings.disableMFA')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // #10650: remove the authenticator app WITHOUT switching MFA off — the
  // backup beside a passkey primary, or a TOTP primary whose passkey is then
  // promoted. Proven by the user at the keyboard (password or IdP grant) AND
  // an existing factor: a passkey by default, or a code from the
  // authenticator itself for the user whose passkey is the thing they lost.
  if (view === 'remove-totp') {
    return (
      <div ref={cardRef} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        {children}
        <div className="space-y-1">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mFASettings.removeTotpTitle')}</h2>
          <p className="text-sm text-muted-foreground">
            {hasTotpBackup
              ? t('mFASettings.removeTotpBackupDescription')
              : t('mFASettings.removeTotpPrimaryDescription')}
          </p>
        </div>

        <div className="space-y-2">
          {removeProofMethod === 'passkey' ? (
            <p data-testid="mfa-totp-remove-passkey-note" className="text-sm text-muted-foreground">
              {t('mFASettings.removeTotpConfirmWithPasskey')}
            </p>
          ) : (
            <>
              <label className="text-sm font-medium" htmlFor="mfa-totp-remove-code">
                {t('stepUpPrompt.authenticatorCode')}
              </label>
              <input
                ref={emptiedFieldRef}
                id="mfa-totp-remove-code"
                data-testid="mfa-totp-remove-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={CODE_LENGTH}
                value={removeCode}
                onChange={e => setRemoveCode(e.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH))}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                readOnly={isLoading}
              />
            </>
          )}
          <button
            type="button"
            data-testid={removeProofMethod === 'passkey' ? 'mfa-totp-remove-use-code' : 'mfa-totp-remove-use-passkey'}
            onClick={() => {
              if (isLoading) return;
              setRemoveProofMethod(removeProofMethod === 'passkey' ? 'totp' : 'passkey');
              setRemoveCode('');
              setLocalError(undefined);
            }}
            aria-disabled={isLoading || undefined}
            className="block text-sm text-primary underline underline-offset-4 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {removeProofMethod === 'passkey'
              ? t('stepUpPrompt.switchToAuthenticatorCode')
              : t('stepUpPrompt.usePasskeyInstead')}
          </button>
        </div>

        {isPasswordless ? renderSsoManageProof() : (
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="mfa-totp-remove-password">
              {t('mFASettings.currentPassword')}</label>
            <input
              id="mfa-totp-remove-password"
              data-testid="mfa-totp-remove-password"
              type="password"
              autoComplete="current-password"
              value={removePassword}
              onChange={e => setRemovePassword(e.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              readOnly={isLoading}
            />
          </div>
        )}

        {renderError()}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              resetRemoveTotpView();
              setLocalError(undefined);
              setView('status');
            }}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('mFASettings.cancel')}</button>
          {needsSsoReVerify ? renderSsoManageButton('remove_totp', 'mfa-totp-remove-sso-reauth') : (
            <button
              type="button"
              data-testid="mfa-totp-remove-submit"
              onClick={() => { void handleRemoveTotpSubmit(); }}
              aria-disabled={isLoading || undefined}
              disabled={!removeProofReady || (!isPasswordless && !removePassword)}
              className="inline-flex h-10 items-center justify-center rounded-md border border-destructive/40 bg-destructive/10 px-4 text-sm font-medium text-destructive-ink transition hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isLoading ? t('mFASettings.removing') : t('mFASettings.removeTotpTitle')}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (view === 'recovery') {
    return (
      <div ref={cardRef} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        {children}
        <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mFASettings.recoveryGenerationTitle')}</h2>

        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="mfa-recovery-factor-code">
            {currentMethod === 'passkey'
              ? recoveryUsesTotp && hasTotpBackup
                ? t('stepUpPrompt.authenticatorCode')
                : t('mFASettings.currentPasskeyRequired', { defaultValue: 'Your current passkey will be requested' })
              : t('mFASettings.currentMfaCode', { defaultValue: 'Current MFA code' })}
          </label>
          {recoveryNeedsCode && (
            <input
              ref={emptiedFieldRef}
              id="mfa-recovery-factor-code"
              data-testid="mfa-recovery-factor-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={CODE_LENGTH}
              value={recoveryFactorCode}
              onChange={e => setRecoveryFactorCode(e.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH))}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              readOnly={isLoading}
            />
          )}
          {currentMethod === 'sms' && (
            <button
              type="button"
              data-testid="mfa-recovery-send-sms"
              onClick={() => { if (!isLoading) void onSendRecoveryStepUpCode?.(); }}
              aria-disabled={isLoading || undefined}
              className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('mFASettings.sendVerificationCode', { defaultValue: 'Send verification code' })}
            </button>
          )}
          {recoveryProofToggle}
        </div>

        {isPasswordless ? renderSsoManageProof() : (
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="mfa-recovery-password">
              {t('mFASettings.currentPassword')}</label>
            <input
              ref={recoveryNeedsCode ? undefined : emptiedFieldRef}
              id="mfa-recovery-password"
              type="password"
              autoComplete="current-password"
              value={recoveryPassword}
              onChange={e => setRecoveryPassword(e.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              readOnly={isLoading}
            />
          </div>
        )}

        {renderError()}
        {renderSuccess()}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              setRecoveryPassword('');
              setRecoveryFactorCode('');
              setRecoveryUsesTotp(false);
              setView('status');
            }}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('mFASettings.back')}</button>
          {/* #4414: one action, and it is honestly named. The label no longer
              flips to a read verb before the first press — that flip is what
              made a regeneration look like a way to look your codes up. */}
          {/* #4045: a passwordless account without a live grant gets the one
              action that can unblock it, not a button that waits forever on a
              password field it cannot fill. */}
          {needsSsoReVerify ? renderSsoManageButton('recovery_codes', 'mfa-recovery-sso-reauth') : (
            <button
              type="button"
              data-testid="mfa-recovery-regenerate"
              onClick={() => { if (!isLoading) setConfirmRegenerateOpen(true); }}
              aria-disabled={isLoading || undefined}
              disabled={(!isPasswordless && !recoveryPassword) || (
                recoveryNeedsCode && recoveryFactorCode.length !== CODE_LENGTH
              )}
              className="inline-flex h-10 items-center justify-center rounded-md border border-destructive/40 bg-destructive/10 px-4 text-sm font-medium text-destructive-ink transition hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isLoading ? t('mFASettings.generating') : t('mFASettings.regenerateRecoveryCodes')}
            </button>
          )}
        </div>

        <ConfirmDialog
          open={confirmRegenerateOpen}
          onClose={() => setConfirmRegenerateOpen(false)}
          onConfirm={() => { void handleRegenerateCodes(); }}
          title={t('mFASettings.generateNewCodesQuestion')}
          message={<span className="mt-3 block rounded-md border border-warning/40 bg-warning/10 p-3 text-foreground">{t('mFASettings.generateNewCodesWarning')}</span>}
          confirmLabel={t('mFASettings.regenerateRecoveryCodes')}
          variant="destructive"
          isLoading={isLoading}
          confirmTestId="confirm-regenerate-recovery-codes"
        />
      </div>
    );
  }

  return null;
}

export function IssuedRecoveryCodes({ codes, success, onDone, passkey = false, modal = false, headingRef }: {
  codes?: readonly string[];
  success?: string;
  onDone: () => void;
  passkey?: boolean;
  modal?: boolean;
  headingRef?: RefObject<HTMLHeadingElement | null>;
}) {
  const { t } = useTranslation('settings');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const handleCopyRecoveryCodes = async () => {
    if (!codes?.length) return;
    // #4471: writeText rejects in insecure contexts, under a permissions
    // policy, or outside a user gesture on some browsers — and this is the
    // only screen that will ever show these codes, so a silent miss here
    // costs the user their recovery path.
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopyState('copied');
      window.setTimeout(() => setCopyState((s) => (s === 'copied' ? 'idle' : s)), 2000);
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <div className={passkey || modal ? 'space-y-6' : 'space-y-6 rounded-lg border bg-card p-6 shadow-xs'}>
      <div className="space-y-1">
        {passkey && <p className="text-sm text-success-ink">{t('profilePage.passkeyAdded')}</p>}
        <h2 ref={headingRef} tabIndex={-1} id={passkey ? 'passkey-recovery-title' : undefined} className="text-lg font-semibold focus:outline-hidden">{passkey || modal ? t('mFASettings.saveRecoveryCodes', { defaultValue: 'Save your recovery codes' }) : t('mFASettings.recoveryCodes')}</h2>
        <p className="text-sm text-muted-foreground">
          {passkey ? t('mFASettings.saveRecoveryCodesDescription', { defaultValue: 'Store these somewhere safe. Each code can be used once if you lose access to your sign-in factor. These codes cannot be shown again.' }) : t('mFASettings.saveGeneratedRecoveryCodes')}
        </p>
        {!!codes?.length && <RecoveryCodesOnPaper />}
      </div>
      {codes?.length ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted/30 p-4 font-mono text-sm">
            {codes.map((recoveryCode, index) => (
              <div key={`recovery-code-${index}`} className="text-center">
                {recoveryCode}
              </div>
            ))}
          </div>
          <button
            type="button"
            data-testid="mfa-copy-recovery-codes"
            onClick={handleCopyRecoveryCodes}
            className="flex h-9 w-full items-center justify-center gap-2 rounded-md border text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 20 20"
              fill="currentColor"
              className="h-4 w-4"
            >
              <path d="M7 3.5A1.5 1.5 0 018.5 2h3.879a1.5 1.5 0 011.06.44l3.122 3.12A1.5 1.5 0 0117 6.622V12.5a1.5 1.5 0 01-1.5 1.5h-1v-3.379a3 3 0 00-.879-2.121L10.5 5.379A3 3 0 008.379 4.5H7v-1z" />
              <path d="M4.5 6A1.5 1.5 0 003 7.5v9A1.5 1.5 0 004.5 18h7a1.5 1.5 0 001.5-1.5v-5.879a1.5 1.5 0 00-.44-1.06L9.44 6.439A1.5 1.5 0 008.378 6H4.5z" />
            </svg>
            {copyState === 'copied' ? t('mFASettings.copiedCodes') : t('mFASettings.copyCodes')}</button>
          {copyState === 'failed' && (
            <p
              data-testid="mfa-copy-recovery-codes-error"
              role="alert"
              className="text-sm text-destructive-ink"
            >
              {t('mFASettings.copyCodesFailed')}
            </p>
          )}
        </div>
      ) : (
        <div
          data-testid="mfa-recovery-no-codes"
          className="rounded-md border bg-muted/30 p-4 text-center text-sm text-muted-foreground"
        >
          {t('mFASettings.existingCodesCannotBeDisplayedAgainRegeneratingIssuesA')}</div>
      )}

      {success && (
        <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
          {success}
        </div>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          data-testid="mfa-recovery-done"
          onClick={onDone}
          className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('mFASettings.done', { defaultValue: 'Done' })}
        </button>
      </div>
    </div>
  );
}
