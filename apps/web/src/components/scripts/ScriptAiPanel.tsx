import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Undo2, Redo2 } from 'lucide-react';
import { useScriptAiStore, buildEditorContext } from '@/stores/scriptAiStore';
import ScriptAiMessages from './ScriptAiMessages';
import ScriptAiInput from './ScriptAiInput';
import type { ScriptFormBridge } from '@/stores/scriptAiStore';

interface ScriptAiPanelProps {
  bridge: ScriptFormBridge;
}

export default function ScriptAiPanel({ bridge }: ScriptAiPanelProps) {
  const { t } = useTranslation('scripts');
  const {
    closePanel,
    sessionId,
    createSession,
    closeSession,
    interruptResponse,
    setBridge,
    hasApplied,
    hasReverted,
    revert,
    redo,
    error,
    clearError,
  } = useScriptAiStore();

  // Register the form bridge
  useEffect(() => {
    setBridge(bridge);
    return () => setBridge(null);
  }, [bridge, setBridge]);

  // Create session when panel mounts for the first time
  useEffect(() => {
    if (!sessionId) {
      createSession(buildEditorContext(bridge));
    }
  }, [sessionId, createSession, bridge]);

  // Cleanup session on unmount — interrupt first if streaming
  useEffect(() => {
    return () => {
      const { isStreaming } = useScriptAiStore.getState();
      if (isStreaming) {
        interruptResponse().then(() => closeSession()).catch((err) => console.warn('[ScriptAiPanel] Cleanup failed:', err));
      } else {
        closeSession().catch((err) => console.warn('[ScriptAiPanel] Cleanup failed:', err));
      }
    };
  }, [closeSession, interruptResponse]);

  return (
    <div className="flex u-h-px-600 w-96 shrink-0 flex-col overflow-hidden border-l bg-background">
      {/* Header */}
      <div className="flex items-center justify-between border-b px-3 py-2">
        <span className="text-sm font-medium">{t('scriptAiPanel.title')}</span>
        <div className="flex items-center gap-1">
          {hasReverted && (
            <button
              type="button"
              onClick={redo}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
              title={t('scriptAiPanel.actions.redoTitle')}
            >
              <Redo2 className="h-3 w-3" />
              {t('scriptAiPanel.actions.redo')}
            </button>
          )}
          {hasApplied && (
            <button
              type="button"
              onClick={revert}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
              title={t('scriptAiPanel.actions.revertTitle')}
            >
              <Undo2 className="h-3 w-3" />
              {t('scriptAiPanel.actions.revert')}
            </button>
          )}
          <button
            type="button"
            onClick={closePanel}
            aria-label={t('common:actions.close')}
            className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div className="border-b bg-destructive/10 px-3 py-2">
          <div className="flex items-start justify-between gap-2">
            <p className="text-xs text-destructive">{error}</p>
            <button onClick={clearError} className="text-xs text-destructive hover:underline">
              {t('scriptAiPanel.actions.dismiss')}
            </button>
          </div>
        </div>
      )}

      {/* Messages */}
      <ScriptAiMessages />

      {/* Input */}
      <ScriptAiInput />
    </div>
  );
}
