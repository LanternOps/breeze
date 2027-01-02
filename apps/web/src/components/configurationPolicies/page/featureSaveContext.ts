import { createContext } from 'react';
import type { FeatureLink } from '../featureTabs/types';
import type { SentLink } from './storedFeatureLink';
import type { LostAnswer } from './useLostAnswer';

/**
 * Between the one save of every feature tab (`useFeatureLink`) and the page:
 * PolicyFeatureEditor provides it, so no tab has to know about it. Without a
 * provider (a tab on its own) a save works as it did.
 */
export type FeatureSaveActions = {
  readUntilKnown: LostAnswer['readUntilKnown'];
  /** This message stands in the tab's banner only; the line by Save does not repeat it. */
  sayOnce: (message: string | null) => void;
  /** This feature's own link as it is stored, as far as the page knows. */
  stored: () => FeatureLink | null;
  /** `link` is what is stored now; the form keeps what was sent, unsaved. */
  keepMine: (link: FeatureLink, mine: SentLink) => void;
  /** The settings the form kept unsaved, until the next save. */
  kept: () => SentLink | null;
};

export const FeatureSaveContext = createContext<FeatureSaveActions | null>(null);

/** What FeatureTabShell shows of it. */
export type FeatureSaveView = { lost: LostAnswer; saidOnce: string | null };

export const FeatureSaveViewContext = createContext<FeatureSaveView | null>(null);
