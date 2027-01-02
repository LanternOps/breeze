import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { AiModelsSnapshotDto } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import ConnectionsCard from './ConnectionsCard';
import ModelsCard from './ModelsCard';
import FeatureDefaultsCard from './FeatureDefaultsCard';
import { useOpenAfterRead } from '../useOpenAfterRead';
import FormCard from '../partnerSettings/FormCard';

/** Snapshot loader shared by the cards; refetch after every mutation (the server computes eligibility). */
export function useAiModelsSnapshot() {
  const [snapshot, setSnapshot] = useState<AiModelsSnapshotDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<'forbidden' | 'failed' | null>(null);

  /** `quiet` (background polling, #12456): a failed read keeps the last good snapshot instead of replacing the tab with the error screen. */
  const seq = useRef(0);
  const newest = useRef<Promise<boolean>>(Promise.resolve(true));
  /** False when it failed. An older read ends as the newest one does. */
  const load = useCallback(async (quiet: boolean): Promise<boolean> => {
    // A background poll does not take the place of the read after a save, whose failure is said.
    const mine = quiet ? seq.current : ++seq.current;
    try {
      const res = await fetchWithAuth('/ai/models');
      // An older answer never replaces a newer one.
      if (mine !== seq.current) return await newest.current;
      if (res.status === 401) { void navigateTo('/login', { replace: true }); return false; }
      if (quiet && !res.ok) return false;
      if (res.status === 403) { setError('forbidden'); return false; }
      if (!res.ok) { setError('failed'); return false; }
      const read = (await res.json()) as AiModelsSnapshotDto;
      if (mine !== seq.current) return await newest.current;
      setSnapshot(read);
      setError(null);
      return true;
    } catch (err) {
      if (mine !== seq.current) return await newest.current;
      console.error('[PartnerAiModelsTab] failed to load /ai/models', err);
      if (!quiet) setError('failed');
      return false;
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);
  const reload = useCallback(() => (newest.current = load(false)), [load]);
  const poll = useCallback(() => load(true), [load]);

  useEffect(() => { void reload(); }, [reload]);
  return { snapshot, loading, error, reload, poll };
}

export default function PartnerAiModelsTab() {
  const { t } = useTranslation('settings');
  const { snapshot, loading, error, reload, poll } = useAiModelsSnapshot();
  // Retry is a read that a saved row waits for, like the one after the save, which failed.
  const opening = useOpenAfterRead();
  // One that failed in the background says nothing and changes nothing.
  const pollAndOpen = async () => { if (await poll()) await opening.savedThenRead(null, Promise.resolve(true)); };

  if (loading) {
    return (
      <div data-testid="ai-models-loading" className="flex items-center justify-center py-12">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (error === 'forbidden') {
    return <p data-testid="ai-models-forbidden" className="text-sm text-muted-foreground">{t('aiModels.forbidden')}</p>;
  }
  const loadError = (
      <div data-testid="ai-models-load-error" role="alert" className="space-y-3">
        <p className="text-sm text-destructive">{t('aiModels.loadFailed')}</p>
        <button
          type="button"
          data-testid="ai-models-retry"
          onClick={() => { void opening.savedThenRead(null, reload()); }}
          className="rounded-md border px-3 py-1.5 text-sm font-medium transition-colors hover:bg-muted"
        >
          {t('common:actions.retry')}
        </button>
      </div>
  );
  if (!snapshot) return loadError;
  return (
    <div data-testid="ai-models-tab" className="space-y-6">
      {/* The last good list stays, with a window that was opened meanwhile and its text. */}
      {error && loadError}
      <p className="max-w-prose text-sm text-muted-foreground">{t('aiModels.subtitle')}</p>
      <ConnectionsCard snapshot={snapshot} onChanged={reload} onPoll={pollAndOpen} opening={opening} />
      <ModelsCard snapshot={snapshot} onChanged={reload} onPoll={pollAndOpen} opening={opening} />
      {/* The tab's form card: the partner settings header Save sends its draft. */}
      <FormCard className=""><FeatureDefaultsCard snapshot={snapshot} onSaved={() => opening.savedThenRead(null, reload())} /></FormCard>
      <p className="text-xs text-muted-foreground">{t('aiModels.workspaceNote')}</p>
    </div>
  );
}
