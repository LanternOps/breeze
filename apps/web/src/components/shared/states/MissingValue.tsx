import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * - `notReported`: there could be a value and none was sent.
 * - `notApplicable`: this kind of object has no such value.
 * - `unknown`: a value came that Breeze cannot read.
 * - `none`: the value is known, and it is nothing.
 */
export type MissingValueReason = 'notReported' | 'notApplicable' | 'unknown' | 'none';

export interface MissingValueProps {
  reason: MissingValueReason;
  /** The column has a "Not reported" filter: write the words, so the cell reads like the filter. */
  filterable?: boolean;
  /** Why the value is missing, as a tooltip and for screen readers. */
  hint?: string;
}

const EM_DASH = '\u2014';

/** A cell or fact with no value: a dash or a word to see, always words to hear. */
export function MissingValue({ reason, filterable = false, hint }: MissingValueProps): JSX.Element {
  const { t } = useTranslation('common');
  const words = {
    notReported: t('stateParts.missing.notReported'),
    notApplicable: t('stateParts.missing.notApplicable'),
    unknown: t('stateParts.missing.unknown'),
    none: t('stateParts.missing.none'),
  }[reason];
  const asDash = reason === 'notApplicable' || (reason === 'notReported' && !filterable);
  // Words with no hint read the same seen and heard; anything else needs its own spoken text.
  const spoken = hint ? `${words} (${hint})` : asDash ? words : null;
  return (
    <>
      <span className="text-muted-foreground" aria-hidden={spoken !== null || undefined} title={hint}>
        {asDash ? EM_DASH : words}
      </span>
      {spoken !== null && <span className="sr-only">{spoken}</span>}
    </>
  );
}
