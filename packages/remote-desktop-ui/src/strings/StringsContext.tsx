import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { ENGLISH, viewerStrings, type ViewerStringOverrides, type ViewerStrings } from './types';

const StringsContext = createContext<ViewerStrings>(ENGLISH);

/** The texts for the components below. A new `host.strings` shows from the next render on. */
export function ViewerStringsProvider({ host, children }: {
  host: { strings?: ViewerStringOverrides };
  children: ReactNode;
}) {
  const overrides = host.strings;
  const strings = useMemo(() => viewerStrings(overrides), [overrides]);
  return <StringsContext value={strings}>{children}</StringsContext>;
}

/** The texts in use: English without a provider. */
export function useViewerStrings(): ViewerStrings {
  return useContext(StringsContext);
}

/**
 * The texts in use, as one object that never changes: each read takes the text
 * of the moment. For what outlives a change of language, such as a connection
 * or an effect that must not run again for it.
 */
export function useLiveViewerStrings(): ViewerStrings {
  const current = useRef(ENGLISH);
  current.current = useViewerStrings();
  const [live] = useState(() => new Proxy(ENGLISH, {
    get: (_english, key) => Reflect.get(current.current, key),
  }));
  return live;
}
