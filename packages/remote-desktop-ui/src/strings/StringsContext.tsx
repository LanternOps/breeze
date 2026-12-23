import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { ENGLISH, viewerStrings, type ViewerStringOverrides, type ViewerStrings } from './types';

const StringsContext = createContext<ViewerStrings>(ENGLISH);

/**
 * The texts for the components below. `host.strings` is read once per host, so
 * the catalog keeps its identity: effects of the viewer depend on it.
 */
export function ViewerStringsProvider({ host, children }: {
  host: { strings?: ViewerStringOverrides };
  children: ReactNode;
}) {
  const strings = useMemo(() => viewerStrings(host.strings), [host]);
  return <StringsContext value={strings}>{children}</StringsContext>;
}

/** The texts in use: English without a provider. */
export function useViewerStrings(): ViewerStrings {
  return useContext(StringsContext);
}
