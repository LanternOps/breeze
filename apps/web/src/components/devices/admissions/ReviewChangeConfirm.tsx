// A group save that moves groups into or out of review (#13824 A3b, API
// contract C7), and the offer that follows a narrowed reviewed rule:
//
//  - `ReviewChangeConfirm`: the 409 GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED
//    answer, one entry per changed group, with what its jobs run on before and
//    after the save and what runs on it. Confirm resends the save with
//    `confirmReviewChange` (`toReviewConfirmations`).
//  - `ReviewRemovalOffer`: after a save leaves admitted devices the new rule
//    no longer matches (`execution.removalProposed`), offers to remove them.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  ERROR_CODES,
  type GroupConsumer,
  type GroupReviewChange,
  type GroupReviewChangeConfirmation,
} from '@breeze/shared';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { showToast } from '../../shared/Toast';
import { ActionError } from '@/lib/runAction';
import { useCanOpenPartnerReview } from '../../filters/GroupExecutionNotice';
import { reviewListHref } from './admissionHash';
import { PartialAdmissionDecisionError, decideAdmissions, fetchAllAdmissions } from './admissionApi';

export const REVIEW_CHANGE_CONFIRMATION_REQUIRED = ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED;

const CONSUMER_KINDS: readonly GroupConsumer['kind'][] = ['policy_assignment', 'automation', 'flow'];

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function readChange(value: unknown): GroupReviewChange | null {
  if (!value || typeof value !== 'object') return null;
  const change = value as Partial<GroupReviewChange>;
  const effect = change.effect as Partial<GroupReviewChange['effect']> | undefined;
  if (typeof change.groupId !== 'string' || (change.direction !== 'enter' && change.direction !== 'exit')) return null;
  if (!isCount(change.revision) || !effect || !isCount(effect.runsOnBefore) || !isCount(effect.runsOnAfter)) return null;
  const consumers = Array.isArray(effect.consumers) ? effect.consumers : [];
  return {
    groupId: change.groupId,
    direction: change.direction,
    revision: change.revision,
    effect: {
      runsOnBefore: effect.runsOnBefore,
      runsOnAfter: effect.runsOnAfter,
      consumers,
      consumersTotal: isCount(effect.consumersTotal) ? effect.consumersTotal : consumers.length,
      ...(effect.consumersHidden && typeof effect.consumersHidden === 'object' ? { consumersHidden: effect.consumersHidden } : {}),
    },
  };
}

/**
 * The changes of a 409 GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED body, or null
 * when the body is not one (or lists nothing a person could confirm).
 */
export function readReviewChanges(body: unknown): GroupReviewChange[] | null {
  if (!body || typeof body !== 'object') return null;
  const { code, changes } = body as { code?: unknown; changes?: unknown };
  if (code !== REVIEW_CHANGE_CONFIRMATION_REQUIRED || !Array.isArray(changes)) return null;
  const read = changes.map(readChange);
  if (read.length === 0 || read.some((change) => change === null)) return null;
  return read as GroupReviewChange[];
}

/** Every listed change, bound to the revision the person saw. */
export function toReviewConfirmations(changes: readonly GroupReviewChange[]): GroupReviewChangeConfirmation[] {
  return changes.map(({ groupId, direction, revision }) => ({ groupId, direction, revision }));
}

export interface ReviewChangeSavedGroup {
  id: string;
  name: string;
  /** A person of one organization cannot open a partner-wide group's review list: no link for them. */
  partnerWide: boolean;
}

function kindLabel(t: TFunction, kind: GroupConsumer['kind']): string {
  if (kind === 'policy_assignment') return t('deviceGroupForm.reviewChange.kind.policy_assignment');
  if (kind === 'automation') return t('deviceGroupForm.reviewChange.kind.automation');
  return t('deviceGroupForm.reviewChange.kind.flow');
}

function hiddenLabel(t: TFunction, kind: GroupConsumer['kind'], count: number): string {
  if (kind === 'policy_assignment') return t('deviceGroupForm.reviewChange.hidden.policy_assignment', { count });
  if (kind === 'automation') return t('deviceGroupForm.reviewChange.hidden.automation', { count });
  return t('deviceGroupForm.reviewChange.hidden.flow', { count });
}

function Consumers({ effect }: { effect: GroupReviewChange['effect'] }) {
  const { t } = useTranslation('devices');
  const hidden = effect.consumersHidden ?? {};
  const hiddenTotal = CONSUMER_KINDS.reduce((sum, kind) => sum + (hidden[kind] ?? 0), 0);
  const more = Math.max(0, effect.consumersTotal - effect.consumers.length - hiddenTotal);
  if (effect.consumersTotal === 0) {
    return <p className="text-xs text-muted-foreground">{t('deviceGroupForm.reviewChange.usedByNothing')}</p>;
  }
  return (
    <div className="text-xs">
      <p className="font-medium text-foreground">{t('deviceGroupForm.reviewChange.usedBy')}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
        {effect.consumers.map((consumer) => (
          <li key={`${consumer.kind}:${consumer.id}`}>
            {kindLabel(t, consumer.kind)}: <span className="text-foreground">{consumer.name}</span>
          </li>
        ))}
        {CONSUMER_KINDS.filter((kind) => (hidden[kind] ?? 0) > 0).map((kind) => (
          <li key={`hidden:${kind}`}>{hiddenLabel(t, kind, hidden[kind] ?? 0)}</li>
        ))}
        {more > 0 && <li>{t('deviceGroupForm.reviewChange.more', { count: more })}</li>}
      </ul>
    </div>
  );
}

function ChangeEntry({ change, savedGroup }: { change: GroupReviewChange; savedGroup: ReviewChangeSavedGroup }) {
  const { t } = useTranslation('devices');
  const isSaved = change.groupId.toLowerCase() === savedGroup.id.toLowerCase();
  // A group that references another by id is an organization group (a
  // partner-wide rule cannot name a group), so only the saved group can be
  // partner-wide here.
  const canOpenPartnerReview = useCanOpenPartnerReview();
  const linkable = !(isSaved && savedGroup.partnerWide) || canOpenPartnerReview;
  const { runsOnBefore, runsOnAfter } = change.effect;
  return (
    <li data-testid={`review-change-entry-${change.groupId}`} className="space-y-2 rounded-md border bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">
          {isSaved
            ? t('deviceGroupForm.reviewChange.thisGroup', { name: savedGroup.name })
            : t('deviceGroupForm.reviewChange.otherGroup')}
        </p>
        <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
          {change.direction === 'enter' ? t('deviceGroupForm.reviewChange.enters') : t('deviceGroupForm.reviewChange.leaves')}
        </span>
      </div>
      {change.direction === 'enter' ? (
        <p className="text-xs text-muted-foreground">
          {t('deviceGroupForm.reviewChange.runsOnMembersNow', { count: runsOnBefore })}{' '}
          {t('deviceGroupForm.reviewChange.enterEffect')}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t('deviceGroupForm.reviewChange.runsOnAdmittedNow', { count: runsOnBefore })}{' '}
          {t('deviceGroupForm.reviewChange.runsOnMembersAfter', { count: runsOnAfter })}
        </p>
      )}
      {change.direction === 'enter' && linkable && (
        // A new tab: following the link must not leave the unsaved form.
        <a
          href={reviewListHref(change.groupId, 'proposed')}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex text-xs font-medium text-primary underline underline-offset-4"
        >
          {t('deviceGroupForm.reviewChange.openReviewList')}
          <span className="sr-only"> {t('deviceGroupForm.reviewChange.opensInNewTab')}</span>
        </a>
      )}
      <Consumers effect={change.effect} />
    </li>
  );
}

export interface ReviewChangeConfirmProps {
  /** The changes to confirm; null keeps the dialog closed. */
  changes: GroupReviewChange[] | null;
  /** The confirmed resend was answered with new changes. */
  changedAgain?: boolean;
  savedGroup: ReviewChangeSavedGroup;
  /** The confirmed save is in flight. */
  saving: boolean;
  onConfirm(confirmations: GroupReviewChangeConfirmation[]): void;
  onCancel(): void;
}

export function ReviewChangeConfirm({ changes, changedAgain, savedGroup, saving, onConfirm, onCancel }: ReviewChangeConfirmProps) {
  const { t } = useTranslation('devices');
  return (
    <ConfirmDialog
      open={changes !== null}
      onClose={onCancel}
      onConfirm={() => changes && onConfirm(toReviewConfirmations(changes))}
      title={t('deviceGroupForm.reviewChange.title')}
      message={t('deviceGroupForm.reviewChange.message')}
      confirmLabel={t('deviceGroupForm.reviewChange.confirm')}
      cancelLabel={t('deviceGroupForm.reviewChange.keepEditing')}
      variant="warning"
      isLoading={saving}
      confirmTestId="review-change-confirm-submit"
      dialogTestId="review-change-confirm"
    >
      {changedAgain && (
        <p data-testid="review-change-changed-again" role="status" className="mb-3 text-sm text-warning-ink">
          {t('deviceGroupForm.reviewChange.changedAgain')}
        </p>
      )}
      <ul className="max-h-80 space-y-3 overflow-y-auto">
        {(changes ?? []).map((change) => (
          <ChangeEntry key={`${change.groupId}:${change.direction}`} change={change} savedGroup={savedGroup} />
        ))}
      </ul>
    </ConfirmDialog>
  );
}

export interface ReviewRemovalOfferProps {
  /** The organization group and how many admitted devices its rule no longer matches; null keeps it closed. */
  offer: { groupId: string; count: number } | null;
  /** Called once the person decided (and any removal finished, whatever its outcome). */
  onDone(): void;
}

/**
 * "Also remove the N admitted devices the new rule does not match". Declining
 * keeps them admitted; the review list shows them as proposed for removal.
 */
export function ReviewRemovalOffer({ offer, onDone }: ReviewRemovalOfferProps) {
  const { t } = useTranslation('devices');
  const [removing, setRemoving] = useState(false);

  const remove = async (groupId: string) => {
    const errorFallback = t('deviceGroupForm.reviewChange.removal.failed');
    setRemoving(true);
    // How many the removal was for, once the review list is read.
    let removalTotal: number | null = null;
    try {
      const list = await fetchAllAdmissions(groupId, { state: 'removal_proposed' });
      const deviceIds = list?.devices.map((device) => device.id) ?? [];
      if (!list || deviceIds.length === 0) {
        showToast({ type: 'info', message: t('deviceGroupForm.reviewChange.removal.nothingLeft') });
        return;
      }
      removalTotal = list.truncated ? Math.max(list.counts.removalProposed, deviceIds.length) : deviceIds.length;
      const total = removalTotal;
      const decided = await decideAdmissions(
        groupId,
        { action: 'remove', deviceIds, groupRevision: list.groupRevision },
        { errorFallback },
      );
      const removed = decided.outcomes.ok;
      showToast(removed === total
        ? { type: 'success', message: t('deviceGroupForm.reviewChange.removal.removed', { count: removed }) }
        : { type: 'warning', message: t('deviceGroupForm.reviewChange.removal.partial', { removed, total }) });
    } catch (err) {
      if (err instanceof PartialAdmissionDecisionError) {
        // runAction toasted the failed batch; the batches before it were saved.
        showToast({
          type: 'warning',
          message: t('deviceGroupForm.reviewChange.removal.partial', { removed: err.committed.outcomes.ok, total: removalTotal ?? err.committed.results.length }),
        });
      }
      // runAction already toasted a refused decision; a failed read is not an ActionError.
      if (!(err instanceof ActionError)) {
        console.warn('[ReviewRemovalOffer] removal failed', err);
        showToast({ type: 'error', message: errorFallback });
      }
    } finally {
      setRemoving(false);
      onDone();
    }
  };

  return (
    <ConfirmDialog
      open={offer !== null}
      // Escape while the removal runs must not settle the offer twice.
      onClose={() => { if (!removing) onDone(); }}
      onConfirm={() => offer && void remove(offer.groupId)}
      title={t('deviceGroupForm.reviewChange.removal.title')}
      message={t('deviceGroupForm.reviewChange.removal.message', { count: offer?.count ?? 0 })}
      confirmLabel={t('deviceGroupForm.reviewChange.removal.confirm')}
      cancelLabel={t('deviceGroupForm.reviewChange.removal.keep')}
      variant="destructive"
      isLoading={removing}
      confirmTestId="review-removal-confirm"
      dialogTestId="review-removal-offer"
    >
      <p className="text-sm text-muted-foreground">{t('deviceGroupForm.reviewChange.removal.keepNote')}</p>
    </ConfirmDialog>
  );
}
