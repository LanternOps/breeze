import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Trash2 } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { SearchBox } from '../shared/filter/SearchBox';
import { ListPager } from '../shared/list/ListPager';
import { useListFocus } from '../shared/list/useListFocus';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import ReadFailed from '../shared/ReadFailed';
import { CardActions, CardField, DataCard, ResponsiveTable } from '../shared/ResponsiveTable';
import { SortableTh } from '../shared/SortableTh';
import { EmptyState, ErrorState, LoadingState, MissingValue, NoMatchState, StateRegion } from '../shared/states';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useSortedPages } from './useSortedPages';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { STICKY_HEAD_SHADE } from '../shared/list/parts';

type KnownGuest = {
  id: string;
  macAddress: string;
  label: string;
  notes: string | null;
  createdAt: string;
};

const macRegex = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const NONE: KnownGuest[] = [];
const COLUMNS = ['mac', 'label', 'notes'] as const;
const matches = (guest: KnownGuest, wanted: string) =>
  [guest.macAddress, guest.label, guest.notes ?? ''].some((text) => text.toLowerCase().includes(wanted));
/** An empty list that may be old is not known: nobody may read "there are none" from it. */
const unlessEmpty = (guests: KnownGuest[] | null) => (guests?.length ? guests : null);
const toLogin = () => { void navigateTo('/login', { replace: true }); };

/**
 * Partner-wide known guests (MAC list). List kind (spec §3.1): each row's add
 * and remove save on their own through runAction, which toasts the outcome.
 * Remove asks first (#9950): a removed MAC stops auto-approving at every org.
 *
 * `useSortedPages`, not `ObjectList`: the address of Partner settings names the
 * open tab and nothing else, so a list that writes its state there would lose the tab.
 */
export default function KnownGuestsSettings() {
  const { t } = useTranslation('settings');
  // The route asks for the right to change what holds for every organization, too.
  const mayWrite = useMayChange('organizations', 'write', { partnerWide: true });
  /** Null until the list was read once; it stays on screen while it is read again. */
  const [guests, setGuests] = useState<KnownGuest[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reading, setReading] = useState(false);
  // The list needs more than the permission: the server's answer says so.
  const [refused, setRefused] = useState(false);
  const [errors, setErrors] = useState<{ mac?: string; label?: string }>({});
  const macRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const [mac, setMac] = useState('');
  const [label, setLabel] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<KnownGuest | null>(null);
  const [removing, setRemoving] = useState(false);

  // A removed guest takes the focused button along.
  const rootRef = useRef<HTMLDivElement>(null);
  useListFocus(rootRef, t('knownGuestsSettings.title'));

  const readRef = useRef(0);
  const fetchGuests = useCallback(async () => {
    const read = ++readRef.current;
    setReading(true);
    try {
      const response = await fetchWithAuth('/partner/known-guests');
      if (read === readRef.current) setRefused(response.status === 403);
      if (!response.ok) throw new Error(`GET /partner/known-guests failed (${response.status})`);
      const data = await response.json();
      if (read !== readRef.current) return;
      setGuests(data.data ?? []);
      setLoadFailed(false);
    } catch {
      if (read !== readRef.current) return;
      setLoadFailed(true);
      setGuests(unlessEmpty);
    } finally {
      if (read === readRef.current) setReading(false);
    }
  }, []);

  const [search, setSearch] = useState('');
  const wanted = search.trim().toLowerCase();
  const found = useMemo(() => (wanted ? (guests ?? NONE).filter((guest) => matches(guest, wanted)) : guests ?? NONE), [guests, wanted]);
  const list = useSortedPages({
    rows: found,
    testId: 'known-guests',
    // The address of Partner settings names the open tab and nothing else.
    inAddress: false,
    valueOf: { mac: (guest) => guest.macAddress, label: (guest) => guest.label, notes: (guest) => guest.notes },
  });

  useEffect(() => { fetchGuests(); }, [fetchGuests]);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const wrong = {
      mac: macRegex.test(mac) ? undefined : t('knownGuestsSettings.errors.invalidMac'),
      label: label.trim() ? undefined : t('knownGuestsSettings.errors.labelRequired'),
    };
    setErrors(wrong);
    if (wrong.mac || wrong.label) {
      (wrong.mac ? macRef : labelRef).current?.focus();
      return;
    }
    setSaving(true);
    try {
      const added = await runAction<{ data?: KnownGuest }>({
        request: () => fetchWithAuth('/partner/known-guests', {
          method: 'POST',
          body: JSON.stringify({ macAddress: mac, label: label.trim(), notes: notes.trim() || undefined }),
        }),
        successMessage: t('partnerSettingsPage.knownGuests.added'),
        errorFallback: t('knownGuestsSettings.errors.add'),
        onUnauthorized: toLogin,
      });
      setMac(''); setLabel(''); setNotes('');
      // The list shows the guest before it is read again.
      const guest = added?.data;
      setGuests((prev) => (prev && guest?.id ? [...prev.filter((row) => row.id !== guest.id), guest] : unlessEmpty(prev)));
      void fetchGuests();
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
        errorFallback: t('knownGuestsSettings.errors.remove'),
        onUnauthorized: toLogin,
      });
      // The question and the row go at once, then the message; the list is read behind them.
      setPendingRemove(null);
      setGuests((prev) => prev && prev.filter((row) => row.id !== guest.id));
      showToast({ type: 'success', message: t('partnerSettingsPage.knownGuests.removed') });
      void fetchGuests();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('knownGuestsSettings.errors.remove') });
    } finally {
      setRemoving(false);
    }
  };

  const canWrite = mayWrite && !refused;
  const columnLabel: Record<(typeof COLUMNS)[number], string> = {
    mac: t('knownGuestsSettings.columns.macAddress'),
    label: t('knownGuestsSettings.columns.label'),
    notes: t('knownGuestsSettings.columns.notes'),
  };
  const find = (next: string) => {
    setSearch(next);
    list.resetPage();
  };

  return (
    <div ref={rootRef} className="rounded-lg border bg-card p-6 shadow-xs">
      <p className="max-w-prose text-sm text-muted-foreground">
        {t('knownGuestsSettings.description')}
      </p>

      <ReadOnlyNote allowed={mayWrite || refused} className="mt-4" />
      {canWrite && <form onSubmit={(e) => void handleAdd(e)} className="mt-4 flex flex-wrap items-start gap-3">
        <div className="w-48">
        <input
          ref={macRef}
          type="text"
          aria-label={t('knownGuestsSettings.columns.macAddress')}
          data-testid="known-guests-mac"
          placeholder={t('knownGuestsSettings.placeholders.mac')}
          value={mac}
          onChange={e => { setMac(e.target.value); setErrors((prev) => ({ ...prev, mac: undefined })); }}
          aria-invalid={errors.mac ? true : undefined}
          aria-describedby={errors.mac ? 'known-guests-mac-error' : undefined}
          className={`h-9 w-full rounded-md border bg-background px-3 text-sm font-mono focus:outline-hidden focus:ring-2 focus:ring-ring ${errors.mac ? 'border-destructive' : ''}`}
        />
        {errors.mac && <p id="known-guests-mac-error" role="alert" className="mt-1 text-xs text-destructive">{errors.mac}</p>}
        </div>
        <div className="min-w-48 flex-1">
        <input
          ref={labelRef}
          type="text"
          aria-label={t('knownGuestsSettings.columns.label')}
          data-testid="known-guests-label"
          placeholder={t('knownGuestsSettings.placeholders.label')}
          value={label}
          onChange={e => { setLabel(e.target.value); setErrors((prev) => ({ ...prev, label: undefined })); }}
          aria-invalid={errors.label ? true : undefined}
          aria-describedby={errors.label ? 'known-guests-label-error' : undefined}
          className={`h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${errors.label ? 'border-destructive' : ''}`}
        />
        {errors.label && <p id="known-guests-label-error" role="alert" className="mt-1 text-xs text-destructive">{errors.label}</p>}
        </div>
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
          aria-disabled={saving || undefined}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />
          {t('common:actions.add')}
        </button>
      </form>}

      <StateRegion label={t('knownGuestsSettings.title')} className="mt-4 space-y-4">
        {loadFailed && guests && (
          <ReadFailed variant="warning" message={t('common:stateParts.error.refreshFailed')} onRetry={fetchGuests} testId="known-guests-stale" />
        )}
        {guests === null ? (
          loadFailed
            ? <ErrorState title={t('knownGuestsSettings.errors.load')} onRetry={refused ? undefined : () => void fetchGuests()} busy={reading} testId="known-guests-error" />
            : <LoadingState layout="rows" columns={4} testId="known-guests-loading" />
        ) : guests.length === 0 ? (
          <EmptyState title={t('knownGuestsSettings.empty')} variant="plain" size="sm" testId="known-guests-empty" />
        ) : (
          <>
            <SearchBox framed wait={false} value={search} onChange={find} scope={t('knownGuestsSettings.search')} className="sm:w-96" testId="known-guests-search" />
            {found.length === 0 ? (
              <NoMatchState object={t('knownGuestsSettings.object')} size="sm" onClearFilters={() => find('')} testId="known-guests-no-match" />
            ) : (
              <ResponsiveTable
                table={(
                  <table className="min-w-full divide-y">
                    <thead className="bg-muted/40">
                      <tr className="text-left text-xs text-muted-foreground">
                        {COLUMNS.map((key) => <SortableTh key={key} {...list.column(key, columnLabel[key])} className="px-4 py-3" />)}
                        {canWrite && <th className={`sticky right-0 ${STICKY_HEAD_SHADE} px-4 py-3 text-right font-medium`}>{t('common:labels.actions')}</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {list.pageRows.map((guest) => (
                        <tr key={guest.id} data-focus-row={guest.id} className="hover:bg-muted/40" data-testid={`known-guests-row-${guest.macAddress}`}>
                          <td className="px-4 py-3 font-mono text-sm">{guest.macAddress}</td>
                          <td className="px-4 py-3 text-sm">{guest.label}</td>
                          <td className="px-4 py-3 text-sm text-muted-foreground">{guest.notes ?? <MissingValue reason="none" />}</td>
                          {canWrite && (
                            <td className="sticky right-0 bg-card px-4 py-3 text-right">
                              <button
                                type="button"
                                onClick={() => setPendingRemove(guest)}
                                data-testid={`known-guests-remove-${guest.macAddress}`}
                                className="ml-auto flex h-8 w-8 items-center justify-center rounded-md border border-destructive/30 text-destructive hover:bg-destructive/10"
                                title={t('common:actions.remove')}
                                aria-label={t('knownGuestsSettings.removeGuest', { label: guest.label })}
                              >
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                cards={(
                  <>
                    {found.length > 1 && (
                      <ListSortSelect {...list.sortSelect} options={COLUMNS.map((key) => ({ key, label: columnLabel[key] }))} />
                    )}
                    {list.pageRows.map((guest) => (
                      <div key={guest.id} data-focus-row={guest.id} data-testid={`known-guests-card-${guest.macAddress}`}>
                        <DataCard>
                          <p className="break-words font-medium">{guest.label}</p>
                          <p className="font-mono text-xs text-muted-foreground">{guest.macAddress}</p>
                          <div className="mt-2">
                            <CardField label={columnLabel.notes}>{guest.notes ?? <MissingValue reason="none" />}</CardField>
                          </div>
                          {canWrite && (
                            <CardActions className="flex justify-end">
                              <button
                                type="button"
                                onClick={() => setPendingRemove(guest)}
                                data-testid={`known-guests-card-remove-${guest.macAddress}`}
                                aria-label={t('knownGuestsSettings.removeGuest', { label: guest.label })}
                                className="inline-flex items-center gap-2 rounded-md border border-destructive/30 px-3 text-sm font-medium text-destructive hover:bg-destructive/10"
                              >
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                                {t('common:actions.remove')}
                              </button>
                            </CardActions>
                          )}
                        </DataCard>
                      </div>
                    ))}
                  </>
                )}
              />
            )}
            {list.pager && <ListPager {...list.pager} />}
          </>
        )}
      </StateRegion>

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
