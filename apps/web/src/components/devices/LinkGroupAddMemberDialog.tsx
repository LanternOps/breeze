import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { OSIcon } from './osIcons';
import { fetchWithAuth } from '../../stores/auth';
import { deviceLabel, type LinkGroupKind } from './linkGroupSelection';
import '../../lib/i18n';

/**
 * Picker for adding devices to an existing link group from the Linked Profiles
 * tab (#13493): a guest VM for a vm_host group, a boot profile for a multiboot
 * group. Lists only devices of the group's organization that are not linked to
 * any group. Read-only — the PATCH (and its toasts) stays in
 * DeviceLinkedProfilesTab, which is in the no-silent-mutations guarded set.
 */

/** Server-side search page size; the picker says so when a page comes back full. */
export const ADD_MEMBER_PAGE_LIMIT = 100;

/** An unknown OS string falls through to OSIcon's generic monitor. */
type OSIconOs = Parameters<typeof OSIcon>[0]['os'];

interface CandidateRow {
  id: string;
  hostname: string;
  displayName?: string | null;
  osType?: string;
  status?: string;
  linkGroupId?: string | null;
}

interface LinkGroupAddMemberDialogProps {
  kind: LinkGroupKind;
  orgId: string | null;
  memberIds: string[];
  /** How many devices may still be added (group ceiling and per-request cap). */
  room: number;
  busy: boolean;
  onConfirm: (deviceIds: string[]) => void;
  onClose: () => void;
}

export default function LinkGroupAddMemberDialog({
  kind,
  orgId,
  memberIds,
  room,
  busy,
  onConfirm,
  onClose,
}: LinkGroupAddMemberDialogProps) {
  const { t } = useTranslation('devices');
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<CandidateRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const memberKey = memberIds.join(',');

  useEffect(() => {
    const members = new Set(memberKey ? memberKey.split(',') : []);
    const controller = new AbortController();
    // Debounce typing; the first load runs immediately.
    const timer = setTimeout(async () => {
      // Without the group's org the list would span every org in scope and
      // offer devices the PATCH must refuse — show the load error instead.
      if (!orgId) {
        console.error('Link group has no orgId; cannot list candidates');
        setLoadFailed(true);
        setLoading(false);
        return;
      }
      setLoading(true);
      setLoadFailed(false);
      const params = new URLSearchParams({ limit: String(ADD_MEMBER_PAGE_LIMIT), orgId });
      if (query.trim()) params.set('search', query.trim());
      try {
        const res = await fetchWithAuth(`/devices?${params.toString()}`, { signal: controller.signal });
        if (!res.ok) {
          console.error(`Failed to load link candidates: HTTP ${res.status}`);
          setLoadFailed(true);
          return;
        }
        const body = (await res.json()) as { data?: CandidateRow[] };
        const page = Array.isArray(body.data) ? body.data : [];
        setTruncated(page.length >= ADD_MEMBER_PAGE_LIMIT);
        setRows(page.filter((d) => !d.linkGroupId && !members.has(d.id)));
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error('Failed to load link candidates:', err);
        setLoadFailed(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, query ? 250 : 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // Keyed on the member ids' VALUE: the array is rebuilt on every parent
    // render, and depending on its identity would refetch each time.
  }, [orgId, query, memberKey]);

  const toggle = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const full = selected.length >= room;
  const title = kind === 'vm_host'
    ? t('deviceLinkedProfilesTab.addMember.titleGuest')
    : t('deviceLinkedProfilesTab.addMember.titleProfile');

  return (
    <Dialog open onClose={() => { if (!busy) onClose(); }} title={title} maxWidth="lg">
      <div className="p-6" data-testid="linked-profiles-add-dialog">
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {kind === 'vm_host'
            ? t('deviceLinkedProfilesTab.addMember.descriptionGuest')
            : t('deviceLinkedProfilesTab.addMember.descriptionProfile')}{' '}
          {t('deviceLinkedProfilesTab.addMember.remaining', { count: room })}
        </p>

        <div className="relative mt-4">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('deviceLinkedProfilesTab.addMember.search')}
            aria-label={t('deviceLinkedProfilesTab.addMember.search')}
            data-testid="linked-profiles-add-search"
            className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm"
          />
        </div>

        <div className="mt-3 max-h-72 space-y-1 overflow-y-auto rounded-md border p-2" data-testid="linked-profiles-add-list">
          {loading && rows.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">{t('deviceLinkedProfilesTab.addMember.loading')}</p>
          ) : loadFailed ? (
            <p className="px-3 py-2 text-sm text-destructive" data-testid="linked-profiles-add-error">
              {t('deviceLinkedProfilesTab.addMember.loadFailed')}
            </p>
          ) : rows.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground" data-testid="linked-profiles-add-empty">
              {t('deviceLinkedProfilesTab.addMember.empty')}
            </p>
          ) : (
            rows.map((d) => {
              const checked = selected.includes(d.id);
              const disabled = busy || (!checked && full);
              return (
                <label
                  key={d.id}
                  data-testid={`linked-profiles-add-option-${d.id}`}
                  className={`flex items-center gap-3 rounded-md px-3 py-2 text-sm transition ${disabled ? 'opacity-50' : 'cursor-pointer hover:bg-muted'} ${checked ? 'bg-muted' : ''}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggle(d.id)}
                    className="h-4 w-4 rounded border-border"
                  />
                  <OSIcon os={d.osType as OSIconOs} className="h-4 w-4 shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{deviceLabel(d)}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {d.hostname}
                      {d.status ? ` · ${d.status}` : ''}
                    </span>
                  </span>
                </label>
              );
            })
          )}
        </div>
        {truncated && !loadFailed && (
          <p className="mt-2 text-xs text-muted-foreground">
            {t('deviceLinkedProfilesTab.addMember.truncated', { max: ADD_MEMBER_PAGE_LIMIT })}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            data-testid="linked-profiles-add-cancel"
            onClick={onClose}
            disabled={busy}
            className="rounded-md border px-4 py-2 text-sm hover:bg-muted disabled:opacity-50"
          >
            {t('deviceLinkedProfilesTab.addMember.cancel')}
          </button>
          <button
            type="button"
            data-testid="linked-profiles-add-confirm"
            disabled={selected.length === 0 || busy}
            onClick={() => onConfirm(selected)}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {t('deviceLinkedProfilesTab.addMember.confirm', { count: selected.length })}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
