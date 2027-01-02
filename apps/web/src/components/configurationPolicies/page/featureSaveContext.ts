import { createContext } from 'react';
import type { OutcomeChecker } from '@/hooks/useOutcomeCheck';
import type { FeatureLink } from '../featureTabs/types';
import type { SentLink } from './storedFeatureLink';

/** Before a later save: the stored settings are not the ones the form was filled from, or could not be read. */
export type SaveQuestion = { kind: 'changed'; names: string[] } | { kind: 'removed' } | { kind: 'unread' };
export type SaveAnswer = 'mine' | 'load' | 'retry' | 'cancel';

/**
 * Between the one save of every feature tab (`useFeatureLink`) and the page:
 * PolicyFeatureEditor provides it, so no tab has to know about it. Without a
 * provider (a tab on its own) a save works as it did.
 */
export type FeatureSaveActions = {
  check: OutcomeChecker['check'];
  /** This message stands in the tab's banner only; the line by Save does not repeat it. */
  sayOnce: (message: string | null) => void;
  /** This feature's own link as it is stored, as far as the page knows. */
  stored: () => FeatureLink | null;
  /** `link` is what is stored now; the form keeps what was sent, unsaved. */
  keepMine: (link: FeatureLink, mine: SentLink) => void;
  /** The link the form was filled from: the stored one, with the settings that were kept unsaved. */
  form: () => FeatureLink | null;
  /** The parent policy's link of this feature. */
  parent: () => FeatureLink | null;
  /** The person went to another feature or page: nothing more is sent for this one. */
  left: () => boolean;
  /** Asks the person; `cancel` also when they leave the feature. */
  ask: (question: SaveQuestion) => Promise<SaveAnswer>;
  /** Drops what the form holds and fills it from `link`. */
  load: (link: FeatureLink | null) => void;
};

export const FeatureSaveContext = createContext<FeatureSaveActions | null>(null);

/** What FeatureTabShell shows of it. */
export type FeatureSaveView = {
  lost: OutcomeChecker;
  saidOnce: string | null;
  /** The last Save ended without a request: the form is still unsaved. */
  nothingSent: boolean;
  /** True once after an answered question, whose dialog took the focus from Save. */
  takeFocus: () => boolean;
};

export const FeatureSaveViewContext = createContext<FeatureSaveView | null>(null);
