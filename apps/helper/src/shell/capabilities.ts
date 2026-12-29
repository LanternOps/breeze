import { createContext, useContext } from 'react';

import { useWorkspaceStore } from '../stores/workspaceStore';
import { composeCapabilities, useCapabilitiesStore } from './capabilitiesStore';
import type { AssistCapabilities } from './tabs';

/**
 * What this Assist can offer right now (#13240 W02): the server's last answer
 * and the policy on this computer (`capabilitiesStore`), plus Files from the
 * Workspace extension probe. Requests stay off until W05.
 */
export function useAssistCapabilities(): AssistCapabilities {
  const files = useWorkspaceStore((s) => s.available) === true;
  const server = useCapabilitiesStore((s) => s.server);
  const local = useCapabilitiesStore((s) => s.local);
  return composeCapabilities(server, local, files);
}

const DEFAULT: AssistCapabilities = composeCapabilities(null, null, false);

/** The shell's capabilities, for tabs and tiles that show only what is available. */
export const CapabilitiesContext = createContext<AssistCapabilities>(DEFAULT);

export function useCapabilities(): AssistCapabilities {
  return useContext(CapabilitiesContext);
}
