import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Loader2, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  DEFAULT_ASSURANCE_FLOOR,
  MAX_REACHABLE_ASSURANCE,
  type RiskTier,
  type AssuranceLevel,
} from '@breeze/shared';
import {
  getAuthenticatorPolicyState,
  putAuthenticatorPolicy,
  type AuthenticatorPolicy,
  type AuthenticatorPolicyState,
} from '../../stores/authenticatorPolicy';
import { ApproverAssuranceDefaultNotice, formatPolicyDate } from '../approvals/ApproverAssuranceNotice';
import { runAction, ActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import AccessDenied from '../shared/AccessDenied';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import PermissionFieldset, { useMayChange } from './PermissionFieldset';
import { useUnsavedForm } from './unsavedForms';
import { LEVEL_LABEL_KEYS, TIERS, TIER_LABEL_KEYS } from './approvalSecurityLabels';

type EnforcementChoice = 'inherit' | 'required' | 'not_required';

function choiceOf(requireEnrollment: boolean | null): EnforcementChoice {
  if (requireEnrollment === null) return 'inherit';
  return requireEnrollment ? 'required' : 'not_required';
}
const REQUIRE_ENROLLMENT_FOR: Record<EnforcementChoice, boolean | null> = {
  inherit: null,
  required: true,
  not_required: false,
};

/** What a save would store, for comparing the form with what is stored. */
function storedForm(policy: AuthenticatorPolicy): string {
  return JSON.stringify([
    TIERS.map((tier) => policy.floorOverrides[tier] ?? DEFAULT_ASSURANCE_FLOOR[tier]),
    policy.requireEnrollment,
    policy.requireEnrollment === true ? policy.enforceFrom : null,
  ]);
}

/** The card's own address, `/settings/partner#approval-security` (see `CARD_HASHES`). */
const CARD_ID = 'approval-security';

/**
 * Approval security, on the Security tab of Partner settings: the one editor of
 * the rule for every organization. Sets the per-tier required assurance floor
 * (raise-only above the Breeze default), whether an approver device is required
 * (Platform default / Required / Not required), and the grace cutoff for an
 * explicit Required choice. It has a route, a permission and a Save of its own,
 * so it stands beside the form that the header Save sends.
 */
export default function PartnerApprovalSecurityCard({ onDirtyChange }: { /** For the status line of the page, which has no other view of this card. */ onDirtyChange?: (dirty: boolean) => void } = {}) {
  const { t, i18n } = useTranslation('settings');
  const mayRead = useMayChange('users', 'read');
  const mayChange = useMayChange('users', 'write', { partnerWide: true });
  const section = useRef<HTMLElement>(null);
  const [policy, setPolicy] = useState<AuthenticatorPolicy | null>(null);
  const [serverState, setServerState] = useState<AuthenticatorPolicyState | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // The form as it was sent: only an untouched form follows the read after a save.
  const sent = useRef<AuthenticatorPolicy | null>(null);
  // Only the newest read counts, and a save makes every read before it old.
  const newestRead = useRef(0);
  const isDirty = policy !== null && serverState !== null && storedForm(policy) !== storedForm(serverState.policy);
  useUnsavedForm(isDirty);
  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  // The tab opens at its top; an address that names this card opens the card, once
  // it has its height: before that the page is too short to scroll to it.
  const settled = !mayRead || !isLoading;
  useEffect(() => {
    if (settled && window.location.hash === `#${CARD_ID}`) section.current?.scrollIntoView?.({ block: 'start' });
  }, [settled]);

  useEffect(() => {
    if (!mayRead) return;
    let active = true;
    const read = ++newestRead.current;
    const isCurrent = () => active && read === newestRead.current;
    (async () => {
      try {
        const state = await getAuthenticatorPolicyState();
        if (!state?.policy || !state.effective) throw new Error('no approval-security policy in the answer');
        if (isCurrent()) {
          setServerState(state);
          setPolicy((shown) => (shown === sent.current ? state.policy : shown));
        }
      } catch (err) {
        console.error('[approval-security] the policy was not read', err);
        // After a save the form stays: what it shows is what was stored.
        if (isCurrent() && !sent.current) setLoadFailed(true);
      } finally {
        if (active) setIsLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [mayRead, reloadKey]);

  function setTierLevel(tier: RiskTier, level: AssuranceLevel) {
    setPolicy((prev) =>
      prev ? { ...prev, floorOverrides: { ...prev.floorOverrides, [tier]: level } } : prev,
    );
  }

  async function handleSave() {
    if (!policy) return;
    setIsSaving(true);
    sent.current = policy;
    newestRead.current += 1;
    try {
      await runAction({
        request: () =>
          putAuthenticatorPolicy({
            ...policy,
            // Only an explicit Required choice carries its own date.
            enforceFrom: policy.requireEnrollment === true ? policy.enforceFrom : null,
          }),
        successMessage: t('orgApprovalSecurityTab.toasts.saved'),
        errorFallback: t('orgApprovalSecurityTab.errors.save'),
      });
      setServerState((state) => (state ? { ...state, policy } : state));
      // Reload so the inherited value / notice reflect what was saved.
      setReloadKey((k) => k + 1);
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('orgApprovalSecurityTab.errors.save') });
      }
    } finally {
      setIsSaving(false);
    }
  }

  const retry = () => {
    setLoadFailed(false);
    setIsLoading(true);
    setReloadKey((k) => k + 1);
  };

  const frame = (content: ReactNode) => (
    <section ref={section} id={CARD_ID} className="scroll-mt-20 rounded-lg border bg-card p-6 shadow-xs" data-testid="partner-approval-security-card">
      <div className="mb-6 flex items-start gap-3">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h3 className="text-base font-semibold">{t('orgApprovalSecurityTab.title')}</h3>
          <p className="text-sm text-muted-foreground">{t('orgApprovalSecurityTab.description')}</p>
        </div>
      </div>
      <StateRegion label={t('orgApprovalSecurityTab.title')}>{content}</StateRegion>
    </section>
  );

  if (!mayRead) return frame(<AccessDenied testId="partner-approval-security-denied" />);
  if (loadFailed) {
    return frame(<ErrorState title={t('orgApprovalSecurityTab.errors.load')} onRetry={retry} testId="partner-approval-security-error" />);
  }
  if (isLoading || !policy) return frame(<LoadingState layout="block" testId="partner-approval-security-loading" />);

  const choice = choiceOf(policy.requireEnrollment);
  const platformDefaultDate = serverState?.platformDefault.enforceFrom
    ? formatPolicyDate(serverState.platformDefault.enforceFrom, i18n.language)
    : null;

  return frame(
    <PermissionFieldset allowed={mayChange} className="space-y-6">
      {serverState && serverState.policy.requireEnrollment === null && <ApproverAssuranceDefaultNotice effective={serverState.effective} />}

      <div className="space-y-3" data-testid="floor-overrides">
        {TIERS.map((tier) => {
          const floor = DEFAULT_ASSURANCE_FLOOR[tier];
          const current = policy.floorOverrides[tier] ?? floor;
          return (
            <div key={tier} className="flex items-center justify-between gap-4 rounded-md border p-3">
              <span className="text-sm font-medium capitalize">
                {t(/* i18n-dynamic */ TIER_LABEL_KEYS[tier])}
              </span>
              <select
                data-testid={`level-${tier}`}
                className="rounded-md border bg-background px-2 py-1 text-sm"
                value={current}
                onChange={(e) => setTierLevel(tier, Number(e.target.value) as AssuranceLevel)}
              >
                {/* raise-only: options below the Breeze floor are not offered */}
                {([1, 2, 3, 4] as AssuranceLevel[])
                  .filter((lvl) => lvl >= floor)
                  .map((lvl) => (
                    // Levels an approver device cannot produce for this tier
                    // are shown but disabled; the server refuses them too.
                    <option key={lvl} value={lvl} disabled={lvl > MAX_REACHABLE_ASSURANCE[tier]}>
                      {t(/* i18n-dynamic */ LEVEL_LABEL_KEYS[lvl])}
                    </option>
                  ))}
              </select>
            </div>
          );
        })}
        <p className="text-xs text-muted-foreground" data-testid="floor-unreachable-hint">
          {t('orgApprovalSecurityTab.unreachableLevelHint')}
        </p>
      </div>

      <div className="space-y-2">
        <label className="block text-sm">
          <span className="mb-1 block font-medium">{t('orgApprovalSecurityTab.requireEnrollment')}</span>
          <select
            data-testid="enforcement-choice"
            className="rounded-md border bg-background px-2 py-1 text-sm"
            value={choice}
            onChange={(e) =>
              setPolicy({
                ...policy,
                requireEnrollment: REQUIRE_ENROLLMENT_FOR[e.target.value as EnforcementChoice],
              })
            }
          >
            <option value="inherit">{t('orgApprovalSecurityTab.enforcement.inherit')}</option>
            <option value="required">{t('orgApprovalSecurityTab.enforcement.required')}</option>
            <option value="not_required">{t('orgApprovalSecurityTab.enforcement.notRequired')}</option>
          </select>
        </label>
        {choice === 'inherit' && platformDefaultDate && (
          <div className="rounded-md bg-muted/50 p-3 text-sm" data-testid="enforcement-inherited">
            <p>{t('orgApprovalSecurityTab.enforcement.inheritedValue', { date: platformDefaultDate })}</p>
            <p className="text-muted-foreground">{t('orgApprovalSecurityTab.enforcement.inheritedSource')}</p>
          </div>
        )}
        {choice === 'required' && (
          <p className="text-sm text-muted-foreground">{t('orgApprovalSecurityTab.enforcement.requiredHint')}</p>
        )}
        {choice === 'not_required' && (
          <p className="text-sm text-muted-foreground">{t('orgApprovalSecurityTab.enforcement.notRequiredHint')}</p>
        )}
      </div>

      {choice === 'required' && (
        <label className="block text-sm">
          <span className="mb-1 block text-muted-foreground">
            {t('orgApprovalSecurityTab.enforceFrom')}
          </span>
          <input
            type="date"
            data-testid="enforce-from"
            className="rounded-md border bg-background px-2 py-1"
            value={policy.enforceFrom ? policy.enforceFrom.slice(0, 10) : ''}
            onChange={(e) =>
              setPolicy({
                ...policy,
                enforceFrom: e.target.value ? new Date(e.target.value).toISOString() : null,
              })
            }
          />
          <span className="mt-1 block text-xs text-muted-foreground">
            {t('orgApprovalSecurityTab.enforceFromHint')}
          </span>
        </label>
      )}

      <button
        type="button"
        data-testid="save-approval-security"
        onClick={handleSave}
        disabled={isSaving}
        className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-60"
      >
        {isSaving && <Loader2 className="h-4 w-4 animate-spin" />}
        {t('common:actions.save')}
      </button>
    </PermissionFieldset>,
  );
}
