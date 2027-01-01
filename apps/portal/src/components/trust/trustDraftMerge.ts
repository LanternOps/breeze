import type { PortalTrustDraftFields } from '@/lib/trustEditorApi';

/**
 * Three-way merge for the trust page editor. The customer edits `base`; the provider saved meanwhile, so the page is
 * now `fresh`. What the customer changed stays on top, everything else follows the provider.
 *
 * Only the two text fields can conflict. A switch (and each control is one) has two positions, so two people who both
 * moved it from the same place put it in the same place.
 */

const TEXT_FIELDS = ['securityContactEmail', 'websiteUrl'] as const;
const SWITCH_FIELDS = ['showPercentages', 'showDeviceCount'] as const;

export type TrustTextField = (typeof TEXT_FIELDS)[number];
/** What a "changed by your provider" mark hangs on: a field, or one control of the hidden list. */
export type TrustDraftMark = keyof PortalTrustDraftFields | `control:${string}`;

export interface TrustDraftMerge {
  form: PortalTrustDraftFields;
  /** Changed by the provider and not by the customer: now shows the provider's value. */
  providerChanged: TrustDraftMark[];
  /** Changed by both, to different values: still shows the customer's, and the customer has to choose. */
  conflicts: TrustTextField[];
}

/** Text as the API stores it: trimmed, blank means "none". */
export const draftText = (v: string | null): string | null => v?.trim() || null;

/**
 * `unconfirmed` holds the patches sent without an answer. One of them may have arrived after all; a fresh value that
 * equals it is the customer's own, never the provider's.
 */
export function mergeTrustDraft(
  base: PortalTrustDraftFields,
  form: PortalTrustDraftFields,
  fresh: PortalTrustDraftFields,
  unconfirmed: readonly Partial<PortalTrustDraftFields>[] = [],
): TrustDraftMerge {
  const merged: PortalTrustDraftFields = { ...fresh };
  const providerChanged: TrustDraftMark[] = [];
  const conflicts: TrustTextField[] = [];

  for (const field of TEXT_FIELDS) {
    const theirs = draftText(fresh[field]);
    const mine = draftText(form[field]);
    const ours = unconfirmed.some((patch) => patch[field] !== undefined && draftText(patch[field]) === theirs);
    const before = ours ? theirs : draftText(base[field]);
    if (mine === before) {
      if (theirs !== before) providerChanged.push(field);
      continue;
    }
    merged[field] = form[field];
    if (theirs !== before && theirs !== mine) conflicts.push(field);
  }

  /** The merged position of one switch. */
  const settle = (mark: TrustDraftMark, before: boolean, mine: boolean, theirs: boolean, sent: (boolean | undefined)[]) => {
    const from = sent.includes(theirs) ? theirs : before;
    if (mine !== from) return mine;
    if (theirs !== from) providerChanged.push(mark);
    return theirs;
  };

  for (const field of SWITCH_FIELDS) {
    merged[field] = settle(field, base[field], form[field], fresh[field], unconfirmed.map((patch) => patch[field]));
  }

  const ids = new Set([...fresh.hiddenControlIds, ...form.hiddenControlIds, ...base.hiddenControlIds]);
  merged.hiddenControlIds = [...ids].filter((id) =>
    settle(
      `control:${id}`,
      base.hiddenControlIds.includes(id),
      form.hiddenControlIds.includes(id),
      fresh.hiddenControlIds.includes(id),
      unconfirmed.map((patch) => patch.hiddenControlIds?.includes(id)),
    ));

  return { form: merged, providerChanged, conflicts };
}
