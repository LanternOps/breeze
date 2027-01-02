import { runAction, ActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { i18n } from '@/lib/i18n';
import { useState, useCallback, useContext, useRef } from 'react';
import { isUnknownOutcome } from '@/lib/unknownOutcome';
import { FeatureSaveContext, type FeatureSaveActions } from '../page/featureSaveContext';
import { changedSettingNames } from '../page/settingNames';
import { changedSince, readStoredLink, sameValue, wasStored, type SentLink } from '../page/storedFeatureLink';
import { usePolicyCreate } from './policyCreateContext';
import { YARA_MAX_RULE_SETS_PER_POLICY } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import { CHECK_INTERVAL_DEFAULT } from './monitorsInterval';
import type { FeatureType, FeatureLink } from './types';

type SavePayload = {
  featureType: FeatureType;
  featurePolicyId?: string | null;
  inlineSettings?: Record<string, unknown> | null;
};

/** The refusal of a first save whose link exists: an answer that was lost, or somebody else. It has no code. */
const isAlreadyLinked = (method: string, status: number, code: string | undefined): boolean =>
  method === 'POST' && status === 409 && !code;

/**
 * Somebody else may have changed the settings since the form was filled: a
 * later save reads them first, and asks before it replaces anything. Null:
 * nothing is to be sent. `current` is what the save replaces, when it was read.
 */
async function beforeLaterSave(
  page: FeatureSaveActions,
  policyId: string,
  opened: FeatureLink,
  unsure: SentLink | null,
  /** A Remove whose settings are gone already has nothing left to do. */
  whenGone?: () => void,
): Promise<{ current?: FeatureLink | null } | null> {
  for (;;) {
    const now = await readStoredLink(policyId, opened.featureType).catch(() => null);
    const read = now?.kind === 'known' ? now : null;
    if (page.left()) return null;
    if (read && !changedSince(opened, read.link)) return { current: read.link };
    // The person's own last save, which arrived after the page had looked for it.
    if (read?.link && unsure && wasStored(read.link, unsure, null)) return { current: read.link };
    if (whenGone && read && !read.link) {
      whenGone();
      return null;
    }
    const answer = await page.ask(
      !read ? { kind: 'unread' } : read.link ? { kind: 'changed', names: changedSettingNames(opened, read.link) } : { kind: 'removed' },
    );
    if (answer === 'mine') return read ? { current: read.link } : {};
    if (answer === 'retry') continue;
    if (answer === 'load' && read) page.load(read.link);
    return null;
  }
}

/**
 * A setting that its tab leaves out while it is the one of the link the form
 * was filled from; the API then keeps the stored one, and keeps apart a value
 * that nobody chose. `unset` is what the API uses for a new link without it;
 * `fallback` is what the form shows when neither its link nor the parent has one.
 */
const LEFT_OUT: Partial<Record<FeatureType, { key: string; unset?: unknown; fallback?: unknown }>> = {
  monitors: { key: 'checkIntervalSeconds', fallback: CHECK_INTERVAL_DEFAULT },
  remote_access: { key: 'consentUnavailableBehavior', unset: 'block' },
};

/**
 * The settings with the value the form shows, where the stored one is another:
 * somebody else's, or unknown. An equal one is left out. `current` is null for
 * a new link and undefined when it could not be read. What the form shows from
 * the parent, or as the default, replaces only a stored value.
 */
function withShownValue(
  featureType: FeatureType,
  settings: Record<string, unknown>,
  form: FeatureLink | null,
  current: FeatureLink | null | undefined,
  parent: FeatureLink | null,
): Record<string, unknown> {
  const setting = LEFT_OUT[featureType];
  if (!setting) return settings;
  const { key, unset, fallback } = setting;
  const { [key]: sent, ...rest } = settings;
  const stored = current?.inlineSettings?.[key];
  const shown = sent ?? form?.inlineSettings?.[key] ?? (stored === undefined ? undefined : (parent?.inlineSettings?.[key] ?? fallback));
  const same = current ? sameValue(shown, stored) : current === null && sent === undefined && sameValue(shown, unset);
  return same || shown === undefined ? rest : { ...rest, [key]: shown };
}

/** Structured failure of the last save/remove, for tabs that render code-specific UI. */
export type FeatureLinkErrorDetail = { status: number; code?: string; body?: unknown };

export function useFeatureLink(policyId: string) {
  // On the create page there is no policy yet: the first Save asks the page to
  // create it (inactive), then saves the feature on the new id (W03d C1).
  const create = usePolicyCreate();
  const page = useContext(FeatureSaveContext);
  /** The last save that got no answer and was not found. */
  const unsure = useRef<SentLink | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [errorDetail, setErrorDetail] = useState<FeatureLinkErrorDetail>();

  const save = useCallback(
    async (
      openedLinkId: string | null,
      payload: SavePayload,
      opts: {
        successMessage?: string | null;
        /** The save takes the settings away (Monitors keeps an empty link): it has its own words when it was not done. */
        removing?: boolean;
      } = {},
    ): Promise<FeatureLink | null> => {
      setSaving(true);
      setError(undefined);
      setErrorDetail(undefined);
      page?.sayOnce(null);
      /** In the banner, and nowhere else. */
      const failOnce = (message: string) => {
        page?.sayOnce(message);
        setError(message);
      };
      let targetId = policyId;
      let createdNow = false;
      if (!targetId) {
        // Never a request to `/configuration-policies//features`.
        let ensured = create ? await create.ensurePolicy() : null;
        if (ensured && !ensured.ok && ensured.settle) {
          const known = page ? await page.readUntilKnown(ensured.settle) : null;
          ensured.release?.();
          ensured = known ?? { ok: false, message: ensured.message };
        }
        if (!ensured || !ensured.ok) {
          if (ensured?.message) failOnce(ensured.message);
          else if (!ensured) setError(i18n.t('common:states.error'));
          setSaving(false);
          return null;
        }
        targetId = ensured.id;
        createdNow = ensured.created;
        // They discarded the settings while the page looked for the policy.
        if (page?.left()) {
          setSaving(false);
          return null;
        }
      }
      let ok = false;
      let known = true;
      const successMessage = opts.successMessage === null ? null : opts.successMessage ?? i18n.t('common:states.saved');
      let existingLinkId = openedLinkId;
      let before = page?.stored() ?? null;
      const gone = () => {
        page?.load(null);
        if (successMessage !== null) showToast({ type: 'success', message: successMessage });
      };
      let current: FeatureLink | null | undefined = existingLinkId ? undefined : null;
      if (page && existingLinkId && before) {
        const checked = await beforeLaterSave(page, targetId, before, unsure.current, opts.removing ? gone : undefined);
        if (!checked) {
          setSaving(false);
          return null;
        }
        current = checked.current;
        if (checked.current !== undefined) {
          before = checked.current;
          existingLinkId = before?.id ?? null;
        }
      }
      let readAgain = false;
      let sent: SentLink = {};
      try {
        const url = existingLinkId
          ? `/configuration-policies/${targetId}/features/${existingLinkId}`
          : `/configuration-policies/${targetId}/features`;
        const method = existingLinkId ? 'PATCH' : 'POST';

        const body: Record<string, unknown> = { featureType: payload.featureType };
        if (existingLinkId) {
          // PATCH — include featurePolicyId if key exists in payload (even if null, for unlinking)
          if ('featurePolicyId' in payload) body.featurePolicyId = payload.featurePolicyId ?? null;
        } else {
          // POST — only include if truthy
          if (payload.featurePolicyId) body.featurePolicyId = payload.featurePolicyId;
        }
        if (payload.inlineSettings) {
          body.inlineSettings = page
            ? withShownValue(payload.featureType, payload.inlineSettings, page.form(), current, page.parent())
            : payload.inlineSettings;
        }

        sent = body;
        const link = await runAction<FeatureLink>({
          request: () => fetchWithAuth(url, { method, body: JSON.stringify(body) }),
          parseSuccess: (value) => (value as { data: FeatureLink }).data ?? value as FeatureLink,
          errorFallback: i18n.t('common:states.error'),
          suppressErrorToast: (status, code, raw) =>
            (readAgain = isUnknownOutcome(status, code, raw) || isAlreadyLinked(method, status, code)),
          friendly: (code) => {
            if (code === 'MONITOR_NOT_ATTACHABLE') {
              return i18n.t('policies:configurationPolicies.featureTabs.monitorsTab.notAttachable');
            }
            // Security link rule-set gate (#6263 W03 securityRuleSetGate.ts, #6267).
            if (code === 'TOO_MANY_RULE_SETS') {
              return i18n.t('policies:configurationPolicies.featureTabs.securityTab.ruleSets.errors.tooMany', { max: YARA_MAX_RULE_SETS_PER_POLICY });
            }
            if (code === 'INVALID_RULE_SET_IDS') {
              return i18n.t('policies:configurationPolicies.featureTabs.securityTab.ruleSets.errors.invalidIds');
            }
            if (code === 'YARA_RULE_SET_NOT_ATTACHABLE') {
              return i18n.t('policies:configurationPolicies.featureTabs.securityTab.ruleSets.errors.notAttachable');
            }
            // A save that would newly switch on a hidden, un-previewed feature answers 404-shaped 403.
            if (code === 'FEATURE_HIDDEN') {
              return i18n.t('policies:configurationPolicies.featureTabs.featureHidden');
            }
            return undefined;
          },
          ...(successMessage === null ? {} : { successMessage }),
          onUnauthorized: () => void navigateTo('/login', { replace: true }),
        });
        ok = true;
        unsure.current = null;
        return link;
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return null;
        if (readAgain) {
          const refused = err instanceof ActionError && err.status === 409;
          if (!refused) unsure.current = sent;
          const read = () => readStoredLink(targetId, payload.featureType);
          const now = page ? await page.readUntilKnown(read) : await read().catch(() => null);
          if (now?.kind !== 'known') {
            known = false;
            failOnce(
              opts.removing
                ? i18n.t('policies:configurationPolicies.lostAnswer.removeNotKnown')
                : i18n.t('policies:configurationPolicies.lostAnswer.notKnown'),
            );
            return null;
          }
          if (now.link && wasStored(now.link, sent, before, refused)) {
            ok = true;
            unsure.current = null;
            if (successMessage !== null) showToast({ type: 'success', message: successMessage });
            return now.link;
          }
          if (opts.removing && page && !now.link) {
            gone();
            return null;
          }
          const unchanged = !!before && !!now.link && !changedSince(before, now.link);
          if (now.link && !unchanged) {
            // The feature is stored, so the page does not call its first save failed.
            ok = true;
            // A Remove has nothing to keep: the form shows what is stored.
            page?.keepMine(now.link, opts.removing ? {} : sent);
            failOnce(
              opts.removing
                ? i18n.t('policies:configurationPolicies.lostAnswer.removeDiffers')
                : i18n.t('policies:configurationPolicies.lostAnswer.differs'),
            );
          } else if (refused) {
            failOnce(err.message);
          } else {
            failOnce(
              opts.removing
                ? i18n.t('policies:configurationPolicies.lostAnswer.removeNotSaved')
                : i18n.t('policies:configurationPolicies.lostAnswer.notSaved'),
            );
          }
          return null;
        }
        if (!(err instanceof ActionError)) showToast({ type: 'error', message: i18n.t('common:states.error') });
        setError(err instanceof Error ? err.message : i18n.t('common:states.error'));
        setErrorDetail(
          err instanceof ActionError ? { status: err.status, code: err.code, body: err.body } : undefined,
        );
        return null;
      } finally {
        setSaving(false);
        if (createdNow && create && known) create.reportFirstFeatureSave({ featureType: payload.featureType, ok });
      }
    },
    [policyId, create, page]
  );

  /**
   * Remove and Reset to parent are the same delete, and each says what it did
   * (#5313: a 200 with no feedback was indistinguishable from a no-op).
   * `toParent`: the parent policy has the feature, so its settings apply again.
   * Tabs that toast their own outcome (PatchTab) pass `successMessage: null`.
   */
  const remove = useCallback(
    async (
      linkId: string,
      opts: { successMessage?: string | null; toParent?: boolean } = {},
    ): Promise<boolean> => {
      // A policy that does not exist yet has no link to remove.
      if (!policyId) return false;
      setSaving(true);
      setError(undefined);
      setErrorDetail(undefined);
      try {
        await runAction({
          request: () => fetchWithAuth(`/configuration-policies/${policyId}/features/${linkId}`, { method: 'DELETE' }),
          ...(opts.successMessage === null
            ? {}
            : {
                successMessage: opts.successMessage ?? (opts.toParent
                  ? i18n.t('policies:configurationPolicies.featureTabs.resetToParentDone')
                  : i18n.t('policies:configurationPolicies.featureTabs.removedDone')),
              }),
          errorFallback: i18n.t('common:states.error'),
          onUnauthorized: () => void navigateTo('/login', { replace: true }),
        });
        return true;
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return false;
        if (!(err instanceof ActionError)) showToast({ type: 'error', message: i18n.t('common:states.error') });
        setError(err instanceof Error ? err.message : i18n.t('common:states.error'));
        setErrorDetail(
          err instanceof ActionError ? { status: err.status, code: err.code, body: err.body } : undefined,
        );
        return false;
      } finally {
        setSaving(false);
      }
    },
    [policyId]
  );

  const clearError = useCallback(() => {
    setError(undefined);
    setErrorDetail(undefined);
  }, []);

  return { save, remove, saving, error, errorDetail, clearError };
}
