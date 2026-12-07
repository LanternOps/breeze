import type { ComponentType } from 'react';

import type { MessageKey } from '../i18n';
import { AssistantTab } from '../assistant/AssistantTab';
import { ComputerTab } from '../computer/ComputerTab';
import { HomeTab } from '../home/HomeTab';
import { RequestsTab } from '../requests/RequestsTab';
import { FilesTab } from './FilesTab';

/*
 * The main window's tabs (spec §3, "Structure: home first"). Adding a tab is
 * one entry here and one component; the shell renders whatever is available.
 */

export type TabId = 'home' | 'assistant' | 'requests' | 'computer' | 'files';

export interface AssistCapabilities {
  assistant: 'on' | 'off' | 'paused';
  requests: 'on' | 'off';
  files: boolean;
  /** The This computer tab: the policy's device-info switch (default on). */
  computer: boolean;
  firstTab: Exclude<TabId, 'files'>;
}

export interface TabDef {
  id: TabId;
  labelKey: MessageKey;
  available: (caps: AssistCapabilities) => boolean;
  /** A count shown on the tab (0 shows none). */
  badge?: (state: { unreadRequests: number }) => number;
  Component: ComponentType;
}

export const TABS: readonly TabDef[] = [
  { id: 'home', labelKey: 'shell.tab.home', available: () => true, Component: HomeTab },
  {
    id: 'assistant',
    labelKey: 'shell.tab.assistant',
    // A paused assistant keeps its tab and says so inside it (§3.1).
    available: (caps) => caps.assistant !== 'off',
    Component: AssistantTab,
  },
  {
    id: 'requests',
    labelKey: 'shell.tab.requests',
    available: (caps) => caps.requests === 'on',
    badge: (state) => state.unreadRequests,
    Component: RequestsTab,
  },
  { id: 'computer', labelKey: 'shell.tab.computer', available: (caps) => caps.computer, Component: ComputerTab },
  { id: 'files', labelKey: 'shell.tab.files', available: (caps) => caps.files, Component: FilesTab },
];

export function availableTabs(caps: AssistCapabilities): TabDef[] {
  return TABS.filter((tab) => tab.available(caps));
}

/** The tab the window opens on: the setting, or Home when that tab is unavailable. */
export function firstTabFor(caps: AssistCapabilities): TabId {
  return availableTabs(caps).some((tab) => tab.id === caps.firstTab) ? caps.firstTab : 'home';
}

export { useShellNav } from './nav';
