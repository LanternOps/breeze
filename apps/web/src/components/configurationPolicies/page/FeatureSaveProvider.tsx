import { useMemo, useState, type ReactNode } from 'react';
import { FeatureSaveContext, FeatureSaveViewContext, type FeatureSaveActions } from './featureSaveContext';
import { useLostAnswer } from './useLostAnswer';

export default function FeatureSaveProvider({ children }: { children: ReactNode }) {
  const lost = useLostAnswer();
  const [saidOnce, sayOnce] = useState<string | null>(null);
  const { readUntilKnown } = lost;
  const actions = useMemo<FeatureSaveActions>(() => ({ readUntilKnown, sayOnce }), [readUntilKnown]);
  const view = useMemo(() => ({ lost, saidOnce }), [lost, saidOnce]);
  return (
    <FeatureSaveContext.Provider value={actions}>
      <FeatureSaveViewContext.Provider value={view}>{children}</FeatureSaveViewContext.Provider>
    </FeatureSaveContext.Provider>
  );
}
