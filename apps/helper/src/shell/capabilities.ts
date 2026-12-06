import { createContext, useContext } from 'react';

import { useWorkspaceStore } from '../stores/workspaceStore';
import type { AssistCapabilities } from './tabs';

/**
 * What this Assist can offer right now. #13240 W01 has no server switch yet:
 * the assistant is on, requests are off (they arrive in W05), Files follows
 * the Workspace extension probe, and the window opens on Home. W02 (Task 12)
 * feeds the assistant, requests and first-tab values from the server.
 */
export function useAssistCapabilities(): AssistCapabilities {
  const files = useWorkspaceStore((s) => s.available) === true;
  return { assistant: 'on', requests: 'off', files, firstTab: 'home' };
}

const DEFAULT: AssistCapabilities = { assistant: 'on', requests: 'off', files: false, firstTab: 'home' };

/** The shell's capabilities, for tabs and tiles that show only what is available. */
export const CapabilitiesContext = createContext<AssistCapabilities>(DEFAULT);

export function useCapabilities(): AssistCapabilities {
  return useContext(CapabilitiesContext);
}
