import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { FeatureLink, FeatureTabProps, FeatureType } from '../featureTabs/types';
import { FeatureSaveContext, FeatureSaveViewContext, type FeatureSaveActions, type SaveAnswer, type SaveQuestion } from './featureSaveContext';
import SaveQuestionDialog from './SaveQuestionDialog';
import { withKept, type SentLink } from './storedFeatureLink';
import { useLostAnswer } from './useLostAnswer';

type FeatureSaveProviderProps = {
  featureType: FeatureType;
  /** This feature's own link, as stored. */
  link: FeatureLink | undefined;
  /** The parent policy's link of this feature. */
  parentLink?: FeatureLink;
  onLinkChanged: FeatureTabProps['onLinkChanged'];
  /** Renders the tab with the link its form is filled from. A new `fill` starts the form again. */
  children: (link: FeatureLink | undefined, onLinkChanged: FeatureTabProps['onLinkChanged'], fill: number) => ReactNode;
};

/** What a feature tab's save needs of the page. One per open feature. */
export default function FeatureSaveProvider({ featureType, link, parentLink, onLinkChanged, children }: FeatureSaveProviderProps) {
  const lost = useLostAnswer();
  const [saidOnce, sayOnce] = useState<string | null>(null);
  // Tabs fill their form from the link they get. After a save that turned out
  // not to be what is stored, they get the stored link with the person's own
  // settings in it: the form keeps them, and the next save goes to that link.
  const [fill, setFill] = useState(0);
  const [nothingSent, setNothingSent] = useState(false);
  const [question, setQuestion] = useState<SaveQuestion | null>(null);
  const resolveQuestion = useRef<((answer: SaveAnswer) => void) | null>(null);
  const focusSave = useRef(false);
  const answer = useCallback((value: SaveAnswer) => {
    const resolve = resolveQuestion.current;
    resolveQuestion.current = null;
    focusSave.current = true;
    setNothingSent(value === 'cancel');
    setQuestion(null);
    resolve?.(value);
  }, []);
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      resolveQuestion.current?.('cancel');
    };
  }, []);
  const [kept, setKept] = useState<SentLink | null>(null);
  const formLink = useMemo<FeatureLink | undefined>(
    () => (link && kept ? withKept(featureType, link, kept) : link),
    [featureType, link, kept],
  );
  const latest = useRef({ link, formLink, parentLink, onLinkChanged });
  latest.current = { link, formLink, parentLink, onLinkChanged };

  const { readUntilKnown } = lost;
  const actions = useMemo<FeatureSaveActions>(
    () => ({
      readUntilKnown,
      sayOnce: (message) => {
        setNothingSent(false);
        sayOnce(message);
      },
      left: () => left.current,
      ask: (next) =>
        new Promise((resolve) => {
          if (left.current) return resolve('cancel');
          resolveQuestion.current = resolve;
          setQuestion(next);
        }),
      load: (next) => {
        setKept(null);
        setFill((n) => n + 1);
        latest.current.onLinkChanged(next, featureType);
      },
      stored: () => latest.current.link ?? null,
      form: () => latest.current.formLink ?? null,
      parent: () => latest.current.parentLink ?? null,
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
  const takeFocus = useCallback(() => {
    const take = focusSave.current;
    focusSave.current = false;
    return take;
  }, []);
  const view = useMemo(() => ({ lost, saidOnce, nothingSent, takeFocus }), [lost, saidOnce, nothingSent, takeFocus]);
  return (
    <FeatureSaveContext.Provider value={actions}>
      <FeatureSaveViewContext.Provider value={view}>{children(formLink, handleLinkChanged, fill)}</FeatureSaveViewContext.Provider>
      <SaveQuestionDialog question={question} onAnswer={answer} />
    </FeatureSaveContext.Provider>
  );
}
