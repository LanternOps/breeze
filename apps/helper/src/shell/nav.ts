import { createContext, useContext } from 'react';

import type { TabId } from './tabs';

/**
 * What the shell shows: one of the registered tabs, or the Notifications
 * list (not a registered tab: it appears only while it has entries, §3).
 */
export type ShellView = TabId | 'notifications';

export interface ShellNav {
  tab: ShellView;
  go: (tab: ShellView) => void;
}

export const ShellNavContext = createContext<ShellNav | null>(null);

/** The current view and a way to change it (tiles, tray events, links). */
export function useShellNav(): ShellNav {
  const nav = useContext(ShellNavContext);
  if (!nav) throw new Error('useShellNav must be used inside the Assist shell');
  return nav;
}
