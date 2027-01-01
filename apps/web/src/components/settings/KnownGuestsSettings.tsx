import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Trash2 } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { ListPager } from '../shared/list/ListPager';
import ReadFailed from '../shared/ReadFailed';
import { SortableTh } from '../shared/SortableTh';
import { MissingValue } from '../shared/states';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useSortedPages } from './useSortedPages';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';

type KnownGuest = {
  id: string;
  macAddress: string;
  label: string;
  notes: string | null;
  createdAt: string;
};

const macRegex = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const NONE: KnownGuest[] = [];
/** An empty list that may be old is not known: nobody may read "there are none" from it. */
const unlessEmpty = (guests: KnownGuest[] | null) => (guests?.length ? guests : null);
const toLogin = () => { void navigateTo('/login', { replace: true }); };

/**
 * Partner-wide known guests (MAC list). List kind (spec §3.1): each row's add
 * and remove save on their own through runAction, which toasts the outcome.
 * Remove asks first (#9950): a removed MAC stops auto-approving at every org.
 */
export default function KnownGuestsSettings() {
  const { t } = useTranslation('settings');
  /** Null until the list was read once; it stays on screen while it is read again. */
  const [guests, setGuests] = useState<KnownGuest[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mac, setMac] = useState('');
  const [label, setLabel] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<KnownGuest | null>(null);
  const [removing, setRemoving] = useState(false);

  const readRef = useRef(0);
  const fetchGuests = useCallback(async () => {
    const read = ++readRef.current;
    try {
      const response = await fetchWithAuth('/partner/known-guests');
      if (!response.ok) throw new Error(`GET /partner/known-guests failed (${response.status})`);
      const data = await response.json();
      if (read !== readRef.current) return;
      setGuests(data.data ?? []);
      setLoadFailed(false);
    } catch {
      if (read !== readRef.current) return;
      setLoadFailed(true);
      setGuests(unlessEmpty);
    }
  }, []);

  const mayChange = useMayChange('organizations', 'write', { partnerWide: true });
  const list = useSortedPages({
    rows: guests ?? NONE,
    testId: 'known-guests',
    // The address of Partner settings names the open tab and nothing else.
    inAddress: false,
    valueOf: { mac: (guest) => guest.macAddress, label: (guest) => guest.label, notes: (guest) => guest.notes },
  });

  useEffect(() => { fetchGuests(); }, [fetchGuests]);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!macRegex.test(mac)) { setError(t('knownGuestsSettings.errors.invalidMac')); return; }
    if (!label.trim()) { setError(t('knownGuestsSettings.errors.labelRequired')); return; }
    setSaving(true);
    setError(null);
    try {
      await runAction({
        request: () => fetchWithAuth('/partner/known-guests', {
          method: 'POST',
          body: JSON.stringify({ macAddress: mac, label: label.trim(), notes: notes.trim() || undefined }),
        }),
        successMessage: t('partnerSettingsPage.knownGuests.added'),
        errorFallback: t('knownGuestsSettings.errors.add'),
        onUnauthorized: toLogin,
      });
      setMac(''); setLabel(''); setNotes('');
      setGuests(unlessEmpty);
      await fetchGuests();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('knownGuestsSettings.errors.add') });
    } finally {
      setSaving(false);
    }
  };

  // The dialog stays open (and Confirm retryable) on failure; runAction has
  // already toasted why.
  const handleConfirmRemove = async () => {
    const guest = pendingRemove;
    if (!guest) return;
    setRemoving(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/partner/known-guests/${guest.id}`, { method: 'DELETE' }),
        successMessage: t('partnerSettingsPage.knownGuests.removed'),
        errorFallback: t('knownGuestsSettings.errors.remove'),
        onUnauthorized: toLogin,
      });
      setPendingRemove(null);
      setGuests((prev) => prev && prev.filter((row) => row.id !== guest.id));
      await fetchGuests();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('knownGuestsSettings.errors.remove') });
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <p className="max-w-prose text-sm text-muted-foreground">
        {t('knownGuestsSettings.description')}
      </p>

      {error && (
        <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}

      <ReadOnlyNote allowed={mayChange} className="mt-4" />
      {mayChange && <form onSubmit={(e) => void handleAdd(e)} className="mt-4 flex flex-wrap gap-3">
        <input
          type="text"
          aria-label={t('knownGuestsSettings.columns.macAddress')}
          data-testid="known-guests-mac"
          placeholder={t('knownGuestsSettings.placeholders.mac')}
          value={mac}
          onChange={e => setMac(e.target.value)}
          className="h-9 w-48 rounded-md border bg-background px-3 text-sm font-mono focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <input
          type="text"
          aria-label={t('knownGuestsSettings.columns.label')}
          data-testid="known-guests-label"
          placeholder={t('knownGuestsSettings.placeholders.label')}
          value={label}
          onChange={e => setLabel(e.target.value)}
          className="h-9 flex-1 min-w-48 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <input
          type="text"
          aria-label={t('knownGuestsSettings.columns.notes')}
          placeholder={t('knownGuestsSettings.placeholders.notes')}
          value={notes}
          onChange={e => setNotes(e.target.value)}
          className="h-9 flex-1 min-w-48 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <button
          type="submit"
          data-testid="known-guests-add"
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />
          {t('common:actions.add')}
        </button>
      </form>}

      {loadFailed && (
        <div className="mt-4">
          <ReadFailed
            variant={guests ? 'warning' : 'inline'}
            message={guests ? t('common:stateParts.error.refreshFailed') : t('knownGuestsSettings.errors.load')}
            onRetry={fetchGuests}
          />
        </div>
      )}

      <div className="mt-4 rounded-md border">
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs text-muted-foreground">
              <SortableTh {...list.column('mac', t('knownGuestsSettings.columns.macAddress'))} className="px-4 py-3" />
              <SortableTh {...list.column('label', t('knownGuestsSettings.columns.label'))} className="px-4 py-3" />
              <SortableTh {...list.column('notes', t('knownGuestsSettings.columns.notes'))} className="px-4 py-3" />
              <th className="sticky right-0 bg-muted px-4 py-3 text-right font-medium">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {guests === null ? (
              !loadFailed && <tr><td colSpan={4} className="px-4 py-6 text-center text-sm text-muted-foreground">{t('common:states.loading')}</td></tr>
            ) : guests.length === 0 ? (
              <tr><td colSpan={4} className="px-4 py-6 text-center text-sm text-muted-foreground">{t('knownGuestsSettings.empty')}</td></tr>
            ) : list.pageRows.map(guest => (
              <tr key={guest.id} className="hover:bg-muted/40" data-testid={`known-guests-row-${guest.macAddress}`}>
                <td className="px-4 py-3 font-mono text-sm">{guest.macAddress}</td>
                <td className="px-4 py-3 text-sm">{guest.label}</td>
                <td className="px-4 py-3 text-sm text-muted-foreground">{guest.notes ?? <MissingValue reason="none" />}</td>
                <td className="sticky right-0 bg-card px-4 py-3 text-right">
                  {mayChange && <button
                    type="button"
                    onClick={() => setPendingRemove(guest)}
                    data-testid={`known-guests-remove-${guest.macAddress}`}
                    className="flex h-8 w-8 items-center justify-center rounded-md border border-destructive/30 text-destructive hover:bg-destructive/10 ml-auto"
                    title={t('common:actions.remove')}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.pager && <ListPager {...list.pager} />}
      </div>

      <ConfirmDialog
        open={pendingRemove !== null}
        onClose={() => { if (!removing) setPendingRemove(null); }}
        onConfirm={() => void handleConfirmRemove()}
        title={t('knownGuestsSettings.removeConfirm.title')}
        message={pendingRemove
          ? t('knownGuestsSettings.removeConfirm.message', { label: pendingRemove.label, mac: pendingRemove.macAddress })
          : ''}
        confirmLabel={t('common:actions.remove')}
        isLoading={removing}
        confirmTestId="known-guests-remove-confirm"
      />
    </div>
  );
}
