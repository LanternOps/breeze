// Placeholder: a later part (W14 of #15677) fills this file.
import type { JSX } from 'react';
import type { FindingKey } from '@breeze/shared';

export interface FindingDrawerProps {
  /** The finding that is open; null for none. */
  findingKey: FindingKey | null;
  onClose(): void;
  /** An action was sent from the drawer: the list is read again. */
  onChanged(): void;
}

/** All that is known about one finding, beside the list. This version draws nothing. */
export function FindingDrawer(_props: FindingDrawerProps): JSX.Element | null {
  return null;
}
