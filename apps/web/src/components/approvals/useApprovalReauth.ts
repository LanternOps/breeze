import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAndApplyPreferences, useAuthStore } from '@/stores/auth';
import { authenticatorCodeUsable } from '@/lib/intentApprovals';
import {
  approvalReauthDecideOpts,
  approvalReauthErrorKind,
  approvalReauthModes,
  approvalReauthSecret,
  type ApprovalReauthErrorKind,
  type ApprovalReauthMode,
  type ApprovalReauthSecret,
} from '@/lib/approvalReauth';

function without<V>(record: Record<string, V>, id: string): Record<string, V> {
  if (!(id in record)) return record;
  const next = { ...record };
  delete next[id];
  return next;
}

/**
 * #13279: the critical (L4) re-auth for an approve surface outside the
 * approvals inbox (the chat approval card, the run card's step approvals),
 * keyed by approval. A surface asks for it only once the server has answered
 * an approve with 401 `reauth_required` — these surfaces are not told an
 * action's risk tier, so they never guess — and then sends the typed password
 * or authenticator code with the next approve only.
 *
 * The secret lives in this hook's memory and nowhere else: never stored,
 * logged or put in a URL. `take` clears it as it is sent; it is put back only
 * when the approve stopped before any POST carried it (a cancelled passkey
 * scan, no approver device), exactly as the inbox does.
 */
export function useApprovalReauth() {
  const { t } = useTranslation('approvals');
  const authUser = useAuthStore((state) => state.user);
  const modes = approvalReauthModes(authUser);
  const [requiredIds, setRequiredIds] = useState<ReadonlySet<string>>(() => new Set());
  const [values, setValues] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<Record<string, ApprovalReauthMode>>({});

  // A session stored before /users/me carried `totpEnrolled` cannot say
  // whether a code is usable: ask once, and only once a re-auth is needed.
  const codeUsableUnknown = authenticatorCodeUsable(authUser) === undefined;
  const askedRef = useRef(false);
  useEffect(() => {
    if (!codeUsableUnknown || !authUser || askedRef.current || requiredIds.size === 0) return;
    askedRef.current = true;
    void fetchAndApplyPreferences();
  }, [codeUsableUnknown, authUser, requiredIds]);

  const required = (id: string): boolean => requiredIds.has(id);

  const modeFor = (id: string): ApprovalReauthMode => {
    const choice = picked[id];
    if (choice && modes.includes(choice)) return choice;
    return modes[0] ?? 'password';
  };

  /** Whether an approve may be sent: no re-auth needed, or one is typed. */
  const ready = (id: string): boolean =>
    !required(id) || (modes.length > 0 && approvalReauthSecret(modeFor(id), values[id] ?? '') !== undefined);

  /** Takes the typed secret for one approve and clears it from state. */
  const take = (id: string): ApprovalReauthSecret | undefined => {
    if (!required(id) || modes.length === 0) return undefined;
    const secret = approvalReauthSecret(modeFor(id), values[id] ?? '');
    setValues((current) => without(current, id));
    return secret;
  };

  /** Puts back a secret no POST carried, so a cancelled scan is not a retype. */
  const keepUnsent = (id: string, secret: ApprovalReauthSecret | undefined, sent: boolean) => {
    if (!secret || sent) return;
    setValues((current) => (current[id] ? current : { ...current, [id]: secret.value }));
  };

  /**
   * The re-auth meaning of a failed approve (inbox copy key), or null when it
   * has none. A `reauth_required` opens this approval's field.
   */
  const failure = (
    id: string,
    err: unknown,
    secret: ApprovalReauthSecret | undefined,
    sent: boolean,
  ): ApprovalReauthErrorKind | null => {
    keepUnsent(id, secret, sent);
    const kind = approvalReauthErrorKind(err, secret, sent);
    if (kind === 'reauthRequired') {
      setRequiredIds((current) => (current.has(id) ? current : new Set(current).add(id)));
    }
    return kind;
  };

  /** Drops every re-auth state of a settled approval, its secret included. */
  const forget = (id: string) => {
    setRequiredIds((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
    setPicked((current) => without(current, id));
    setValues((current) => without(current, id));
  };

  /**
   * Drops the state of every approval not in `liveIds` — one decided
   * elsewhere, expired, or no longer listed — so no typed secret outlives the
   * row it was typed for.
   */
  const retain = (liveIds: readonly string[]) => {
    const live = new Set(liveIds);
    const keep = <V,>(record: Record<string, V>): Record<string, V> => {
      const stale = Object.keys(record).filter((id) => !live.has(id));
      if (stale.length === 0) return record;
      const next = { ...record };
      for (const id of stale) delete next[id];
      return next;
    };
    setRequiredIds((current) => {
      const next = new Set([...current].filter((id) => live.has(id)));
      return next.size === current.size ? current : next;
    });
    setPicked(keep);
    setValues(keep);
  };

  /**
   * The approve's `decideIntentApproval` options: the secret, the call that
   * marks it sent, and this surface's own copy for `reauth_required` (the
   * shared default sends the approver to the Approvals page).
   */
  const decideOpts = (secret: ApprovalReauthSecret | undefined, onSent: () => void) => ({
    ...approvalReauthDecideOpts(secret),
    ...(secret ? { onCodeSent: onSent } : {}),
    reauthRequiredMessage: t('errors.reauthRequired'),
  });

  /** The inbox's copy for a re-auth failure. Literal keys for the key scanner. */
  const message = (kind: ApprovalReauthErrorKind): string => {
    switch (kind) {
      case 'reauthRequired': return t('errors.reauthRequired');
      case 'passwordRejected': return t('errors.passwordRejected');
      case 'passwordThrottled': return t('errors.passwordThrottled');
      case 'passwordUnavailable': return t('errors.passwordUnavailable');
      case 'codeRejected': return t('errors.codeRejected');
      case 'codeThrottled': return t('errors.codeThrottled');
      case 'codeUnavailable': return t('errors.codeUnavailable');
      case 'codeNotPermitted': return t('errors.codeNotPermitted');
    }
  };

  /** Props for `ApprovalReauthEntry`. `onEdit` runs on every edit (e.g. to clear a stale refusal). */
  const entryProps = (id: string, disabled: boolean, onEdit?: () => void) => ({
    approvalId: id,
    mode: modeFor(id),
    modes,
    value: values[id] ?? '',
    disabled,
    onChange: (value: string) => {
      setValues((current) => ({ ...current, [id]: value }));
      onEdit?.();
    },
    onModeChange: (mode: ApprovalReauthMode) => {
      onEdit?.();
      setPicked((current) => ({ ...current, [id]: mode }));
      // A password must never land in the code field, or the reverse.
      setValues((current) => without(current, id));
    },
  });

  return { required, ready, take, keepUnsent, failure, forget, retain, decideOpts, message, entryProps };
}
