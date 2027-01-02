import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadDevicePage } from '@/lib/deviceList/deviceListClient';
import type { DeviceRow } from '@/lib/deviceList/types';
import '../../lib/i18n';

const PAGE_SIZE = 25;
/** The list route takes a search of two characters or more. */
const MIN_SEARCH = 2;

interface Props {
  /** What the asset is linked to: an enrolled device, or a discovered network asset. */
  kind: 'device' | 'asset';
  /** The asset's organization: only its devices can be linked. */
  orgId: string;
  /** The asset's saved site: the server links nothing of another one. */
  siteId: string;
  busy: boolean;
  onLink: (targetId: string) => void;
}

/**
 * Chooses what a manual asset is linked to, among every device of its
 * site: the server searches, not the page of the list behind the
 * dialog. Says how many matches it does not show.
 */
export function ManualAssetLinkPicker({ kind, orgId, siteId, busy, onLink }: Props) {
  const { t } = useTranslation('devices');
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<DeviceRow[]>([]);
  const [total, setTotal] = useState(0);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [chosen, setChosen] = useState('');
  const [attempt, setAttempt] = useState(0);
  const noteId = useId();

  const text = search.trim();
  const query = text.length >= MIN_SEARCH ? text : '';
  useEffect(() => {
    const controller = new AbortController();
    setState('loading');
    const timer = setTimeout(async () => {
      try {
        const page = await loadDevicePage(
          { scope: { orgIds: [orgId], siteIds: [siteId] }, class: kind === 'device' ? 'agent' : 'network', page: 1, pageSize: PAGE_SIZE, ...(query ? { search: query } : {}) },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setRows(page.rows);
        setTotal(page.total ?? page.rows.length);
        setChosen((id) => (page.rows.some((row) => row.id === id) ? id : ''));
        setState('ready');
      } catch (err) {
        if (controller.signal.aborted) return;
        console.warn('[ManualAssetLinkPicker] reading the devices failed:', err);
        setState('failed');
      }
    }, query ? 250 : 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [kind, orgId, siteId, query, attempt]);

  const placeholder = kind === 'device' ? t('manualAssetModal.linkDevicePlaceholder') : t('manualAssetModal.linkAssetPlaceholder');
  const searchLabel = kind === 'device' ? t('manualAssetModal.linkSearchDevices') : t('manualAssetModal.linkSearchAssets');
  const hidden = total - rows.length;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          // The full name does not fit in the box.
          placeholder={t('common:actions.search')}
          aria-label={searchLabel}
          data-testid={`manual-asset-link-${kind}-search`}
          className="w-40 rounded-md border bg-background px-2 py-1 text-sm"
        />
        <select
          data-testid={`manual-asset-link-${kind}-select`}
          aria-label={placeholder}
          aria-describedby={noteId}
          aria-busy={state === 'loading'}
          value={chosen}
          onChange={(e) => setChosen(e.target.value)}
          className="min-w-0 flex-1 basis-44 rounded-md border bg-background px-2 py-1 text-sm"
        >
          <option value="">{placeholder}</option>
          {rows.map((row) => (
            <option key={row.id} value={row.id}>
              {row.displayName || row.hostname}
            </option>
          ))}
        </select>
        <button
          type="button"
          data-testid={`manual-asset-link-${kind}-button`}
          onClick={() => {
            if (!busy) onLink(chosen);
          }}
          disabled={!chosen || state !== 'ready'}
          // Not `disabled`: the button keeps the focus while the link runs.
          aria-disabled={busy || undefined}
          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {kind === 'device' ? t('manualAssetModal.linkToDevice') : t('manualAssetModal.linkToAsset')}
        </button>
      </div>
      <p id={noteId} role="status" className="mt-1 text-xs text-muted-foreground" data-testid={`manual-asset-link-${kind}-note`}>
        {state === 'failed' ? (
          <>
            {t('manualAssetModal.linkReadFailed')}{' '}
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="font-medium underline">
              {t('common:actions.retry')}
            </button>
          </>
        ) : state === 'ready' && rows.length === 0 ? (
          t('manualAssetModal.linkNoneFound')
        ) : state === 'ready' && hidden > 0 ? (
          t('manualAssetModal.linkMoreMatches', { shown: rows.length, total })
        ) : null}
      </p>
    </div>
  );
}
