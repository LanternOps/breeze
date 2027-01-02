import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import type { FeatureLink, FeatureTabProps, FeatureType } from '../featureTabs/types';
import { FeatureSaveContext, FeatureSaveViewContext, type FeatureSaveActions } from './featureSaveContext';
import type { SentLink } from './storedFeatureLink';
import { useLostAnswer } from './useLostAnswer';

type FeatureSaveProviderProps = {
  featureType: FeatureType;
  /** This feature's own link, as stored. */
  link: FeatureLink | undefined;
  onLinkChanged: FeatureTabProps['onLinkChanged'];
  /** Renders the tab with the link its form is filled from. */
  children: (link: FeatureLink | undefined, onLinkChanged: FeatureTabProps['onLinkChanged']) => ReactNode;
};

/** What a feature tab's save needs of the page. One per open feature. */
export default function FeatureSaveProvider({ featureType, link, onLinkChanged, children }: FeatureSaveProviderProps) {
  const lost = useLostAnswer();
  const [saidOnce, sayOnce] = useState<string | null>(null);
  // Tabs fill their form from the link they get. After a save that turned out
  // not to be what is stored, they get the stored link with the person's own
  // settings in it: the form keeps them, and the next save goes to that link.
  const [kept, setKept] = useState<SentLink | null>(null);
  const formLink = useMemo<FeatureLink | undefined>(
    () =>
      link && kept
        ? {
            ...link,
            inlineSettings: kept.inlineSettings ?? link.inlineSettings,
            featurePolicyId: 'featurePolicyId' in kept ? (kept.featurePolicyId ?? null) : link.featurePolicyId,
          }
        : link,
    [link, kept],
  );
  const latest = useRef({ link, kept, onLinkChanged });
  latest.current = { link, kept, onLinkChanged };

  const { readUntilKnown } = lost;
  const actions = useMemo<FeatureSaveActions>(
    () => ({
      readUntilKnown,
      sayOnce,
      stored: () => latest.current.link ?? null,
      kept: () => latest.current.kept,
      keepMine: (next, mine) => {
        setKept(mine);
        latest.current.onLinkChanged(next, featureType);
      },
    }),
    [readUntilKnown, featureType],
  );
  const handleLinkChanged = useCallback<FeatureTabProps['onLinkChanged']>(
    (next, type) => {
      if (type === featureType) setKept(null);
      latest.current.onLinkChanged(next, type);
    },
    [featureType],
  );
  const view = useMemo(() => ({ lost, saidOnce }), [lost, saidOnce]);
  return (
    <FeatureSaveContext.Provider value={actions}>
      <FeatureSaveViewContext.Provider value={view}>{children(formLink, handleLinkChanged)}</FeatureSaveViewContext.Provider>
    </FeatureSaveContext.Provider>
  );
}
