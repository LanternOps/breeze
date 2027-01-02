import { createContext } from 'react';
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
};

export const FeatureSaveContext = createContext<FeatureSaveActions | null>(null);

/** What FeatureTabShell shows of it. */
export type FeatureSaveView = { lost: LostAnswer; saidOnce: string | null };

export const FeatureSaveViewContext = createContext<FeatureSaveView | null>(null);
