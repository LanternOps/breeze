import { useEffect } from 'react';
import { useChatStore } from './stores/chatStore';
import { useWorkspaceStore } from './stores/workspaceStore';
import AppShell from './components/shell/AppShell';
import { installDropGuard } from './shell/dropGuard';

export default function App() {
  const connectionState = useChatStore((s) => s.connectionState);
  const initialize = useChatStore((s) => s.initialize);
  const workspaceAvailable = useWorkspaceStore((s) => s.available);
  const probeWorkspace = useWorkspaceStore((s) => s.probe);

  // Drops never navigate the window, on any screen (shell/dropGuard.ts).
  useEffect(() => installDropGuard(), []);

  useEffect(() => {
    initialize();
  }, [initialize]);

  // Probe the workspace files capability once the connection is ready.
  // 404/401 leaves available=false and the Files affordance hidden.
  useEffect(() => {
    if (connectionState === 'connected' && workspaceAvailable === null) {
      probeWorkspace();
    }
  }, [connectionState, workspaceAvailable, probeWorkspace]);

  // The window is always the whole shell: Home, This computer and the support
  // contact work with no connection, and the tabs that need one say so.
  return <AppShell />;
}
