import { useEffect, useState, useSyncExternalStore } from 'react';

import { AssistantTab } from '../assistant/AssistantTab';
import WorkspacePanel from '../components/workspace/WorkspacePanel';
import { useT } from '../i18n/uiContext';
import { useShellNav } from './nav';

// At or above this inner width the assistant rides as a side panel next to
// Files; below it there is no room, so the toggle opens the Assistant tab.
export const SHELL_WIDE_MIN = 720;

function subscribeWidth(onChange: () => void) {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}
const widthSnapshot = () => window.innerWidth;

export function useIsWide(): boolean {
  return useSyncExternalStore(subscribeWidth, widthSnapshot, () => SHELL_WIDE_MIN) >= SHELL_WIDE_MIN;
}

/** Files (the Workspace extension), with the assistant beside it on wide windows. */
export function FilesTab() {
  const t = useT();
  const { go } = useShellNav();
  const isWide = useIsWide();
  const [panelOpen, setPanelOpen] = useState(false);

  // Shrinking below the breakpoint with the panel open moves the chat to the
  // Assistant tab; the draft is the shell's, so the text rides along.
  useEffect(() => {
    if (!isWide && panelOpen) {
      setPanelOpen(false);
      go('assistant');
    }
  }, [isWide, panelOpen, go]);

  const toggle = () => {
    if (isWide) setPanelOpen((open) => !open);
    else go('assistant');
  };
  const split = isWide && panelOpen;

  return (
    <div className="ws-files">
      <div className="ws-files-bar">
        <button
          type="button"
          onClick={toggle}
          className="helper-btn helper-btn-sm helper-chat-toggle"
          data-testid="chat-toggle"
          aria-pressed={split}
          title={split ? t('shell.chat.hide') : t('shell.chat.show')}
        >
          {t('shell.nav.chat')}
        </button>
      </div>
      <div className={`ws-files-main${split ? ' helper-shell-main-split' : ''}`}>
        <WorkspacePanel embedded onClose={() => go('home')} />
        {split && (
          <aside className="helper-chat-panel" data-testid="chat-panel">
            <AssistantTab />
          </aside>
        )}
      </div>
    </div>
  );
}
