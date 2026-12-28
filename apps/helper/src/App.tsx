import { useEffect } from 'react';
import { useChatStore } from './stores/chatStore';
import { useWorkspaceStore } from './stores/workspaceStore';
import AppShell from './components/shell/AppShell';
import { useT } from './i18n/uiContext';
import { installDropGuard } from './shell/dropGuard';

export default function App() {
  const {
    connectionState,
    connectionError,
    initialize,
  } = useChatStore();

  const t = useT();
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

  // Connection states — full-screen gates above the shell.
  if (connectionState === 'connecting') {
    return (
      <div className="helper-container helper-center">
        <span className="helper-spinner" />
        <p>{t('connection.connecting')}</p>
      </div>
    );
  }

  if (connectionState === 'waiting-for-token') {
    return (
      <div className="helper-container helper-center">
        <span className="helper-spinner" />
        <p>{t('connection.waitingForAgent')}</p>
      </div>
    );
  }

  if (connectionState === 'error') {
    return (
      <div className="helper-container helper-center">
        <div className="helper-error-banner">
          <p>{connectionError || t('connection.failed')}</p>
          <button onClick={initialize} className="helper-btn">
            {t('connection.retry')}
          </button>
        </div>
      </div>
    );
  }

  if (connectionState === 'disconnected') {
    return (
      <div className="helper-container helper-center">
        <p>{t('connection.notConnected')}</p>
        <button onClick={initialize} className="helper-btn">
          {t('connection.connect')}
        </button>
      </div>
    );
  }

  // Connected: the shell owns the header, the tabs and Welcome. There is no
  // name prompt; the assistant knows the OS account (#13240 W01).
  return <AppShell />;
}
