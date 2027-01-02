import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { loginPathWithNext } from '../../lib/authScope';
import { navigateTo } from '../../lib/navigation';
import { usePermissions } from '../../lib/permissions';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import '@/lib/i18n';
import { useUnsavedForm } from './unsavedForms';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';

const rowSchema = z.object({
  id: z.string().uuid(),
  provider: z.literal('imap'),
  mailboxAddress: z.string(),
  status: z.string(),
  imapSettings: z.object({ host: z.string(), username: z.string(), folder: z.string() }),
});
type Row = z.infer<typeof rowSchema>;
const responseSchema = z.object({
  imapAvailable: z.boolean().default(false),
  connections: z.array(z.unknown()),
});
const fieldClass = 'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const secondary = 'rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50';
const primary = 'rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50';

export default function ImapMailboxCard() {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  const canAdmin = can('ticket_mailbox', 'admin');
  // Every route that changes a mailbox asks for partner-wide access too.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const [available, setAvailable] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [editing, setEditing] = useState<Row | 'new' | null>(null);
  const [typed, setTyped] = useState(false);
  useUnsavedForm(editing !== null && typed);
  const [disconnecting, setDisconnecting] = useState<Row | null>(null);
  const [rebaselining, setRebaselining] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);

  const onUnauthorized = useCallback(() => navigateTo(loginPathWithNext()), []);
  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const read = ++readRef.current;
    const overtaken = () => signal?.aborted || read !== readRef.current;
    setLoadError(null);
    try {
      const response = await fetchWithAuth('/tickets/mailbox/connections', { signal });
      if (response.status === 401) {
        onUnauthorized();
        return;
      }
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const data = responseSchema.parse(await response.json());
      if (overtaken()) return;
      setAvailable(data.imapAvailable);
      setRows(data.connections.flatMap((row) => {
        const parsed = rowSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      }));
    } catch (err) {
      if (!overtaken()) setLoadError(loadErrorFromThrown(err));
    }
  }, [onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  async function retryLoad() {
    setRetrying(true);
    await refresh();
    setRetrying(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = form.elements.namedItem('password');
    if (password instanceof HTMLInputElement) password.value = '';
    setBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth('/tickets/mailbox/connect/imap', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.fromEntries(fields)),
        }),
        errorFallback: t('imapMailbox.saveFailed'),
        successMessage: t('imapMailbox.saved'),
        onUnauthorized,
      });
      setEditing(null);
      await refresh();
    } catch (error) {
      if (!(error instanceof ActionError)) handleActionError(error, t('imapMailbox.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function disable(row: Row) {
    setBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/mailbox/connections/${row.id}`, { method: 'DELETE' }),
        errorFallback: t('imapMailbox.disableFailed'),
        successMessage: t('imapMailbox.disabled'),
        onUnauthorized,
      });
      // The question goes and the mailbox reads as off at once; the list is read behind them.
      setDisconnecting(null);
      setRows((shown) => shown.map((r) => (r.id === row.id ? { ...r, status: 'disabled' } : r)));
      void refresh();
    } catch (error) {
      if (!(error instanceof ActionError)) handleActionError(error, t('imapMailbox.disableFailed'));
    } finally {
      setBusy(false);
    }
  }

  const asking = disconnecting !== null || rebaselining !== null;
  const notePressed = useDialogReturnFocus(asking, asking);

  async function rebaseline(row: Row) {
    setBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/mailbox/connections/${row.id}/imap/rebaseline`, { method: 'POST' }),
        errorFallback: t('imapMailbox.rebaselineFailed'),
        successMessage: t('imapMailbox.rebaselined'),
        onUnauthorized,
      });
      setRebaselining(null);
      await refresh();
    } catch (error) {
      if (!(error instanceof ActionError)) handleActionError(error, t('imapMailbox.rebaselineFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (!available && !rows.length && !loadError && !retrying) return null;
  const partnerWideReason = canAdmin && !canManagePartnerWide && (available || rows.length > 0) ? 'imap-partner-wide-reason' : undefined;
  const off = busy || !canManagePartnerWide;
  const selected = editing === 'new' ? null : editing;
  return (
    <section onClickCapture={notePressed} className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
      <div>
        <h2 className="text-lg font-semibold">{t('imapMailbox.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('imapMailbox.description')}</p>
      </div>
      {partnerWideReason ? (
        <p id={partnerWideReason} className="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground" data-testid="imap-partner-wide-needed">
          {t('imapMailbox.changeNeedsPartnerWide')}
        </p>
      ) : null}
      <StateRegion label={t('imapMailbox.title')} className="empty:hidden">
        {loadError ? (
          <LoadErrorState error={loadError} onRetry={() => void retryLoad()} title={t('imapMailbox.loadFailed')} size="sm" testId="imap-mailbox-error" />
        ) : retrying ? (
          <LoadingState layout="block" testId="imap-mailbox-loading" />
        ) : null}
      </StateRegion>
      {!available && rows.length > 0 && <p className="text-sm text-muted-foreground">{t('imapMailbox.unavailable')}</p>}
      {rows.map(row => {
        const paused = row.status === 'rebaseline_required';
        return (
        <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2">
          <div>
            <p className="text-sm font-medium">{row.mailboxAddress}</p>
            <p className="text-sm text-muted-foreground">{row.status === 'connected' ? t('imapMailbox.verified') : paused ? t('imapMailbox.paused') : t(/* i18n-dynamic */ `imapMailbox.status.${row.status}`)}</p>
            {paused && <p className="text-sm text-muted-foreground">{t('imapMailbox.pausedNotice')}</p>}
          </div>
          {canAdmin && (
            <div className="flex gap-2">
              {paused && <button type="button" className={secondary} disabled={off} aria-describedby={partnerWideReason} onClick={() => setRebaselining(row)}>{t('imapMailbox.rebaseline')}</button>}
              {available && <button type="button" className={secondary} disabled={off} aria-describedby={partnerWideReason} onClick={() => { setEditing(row); setTyped(false); }}>{t('imapMailbox.edit')}</button>}
              {row.status !== 'disabled' && <button type="button" className={secondary} disabled={off} aria-describedby={partnerWideReason} onClick={() => setDisconnecting(row)}>{t('imapMailbox.disable')}</button>}
            </div>
          )}
        </div>
        );
      })}
      {canAdmin && available && (editing ? (
        <form key={selected?.id ?? 'new'} className="grid gap-3 sm:grid-cols-2" onChange={(event) => setTyped(Array.from(event.currentTarget.elements).some((field) => field instanceof HTMLInputElement && field.value !== field.defaultValue))} onSubmit={(event) => void save(event)}>
          <label className="space-y-1 text-sm">{t('imapMailbox.address')}
            <input className={fieldClass} name="mailboxAddress" type="email" required maxLength={254} readOnly={!!selected} defaultValue={selected?.mailboxAddress} />
          </label>
          <label className="space-y-1 text-sm">{t('imapMailbox.host')}
            <input className={fieldClass} name="host" required maxLength={254} defaultValue={selected?.imapSettings.host} />
          </label>
          <label className="space-y-1 text-sm">{t('imapMailbox.username')}
            <input className={fieldClass} name="username" required maxLength={512} autoComplete="off" defaultValue={selected?.imapSettings.username} />
          </label>
          <label className="space-y-1 text-sm">{t('imapMailbox.password')}
            <input className={fieldClass} name="password" type="password" required maxLength={1024} autoComplete="new-password" />
          </label>
          <label className="space-y-1 text-sm">{t('imapMailbox.folder')}
            <input className={fieldClass} name="folder" required maxLength={512} defaultValue={selected?.imapSettings.folder ?? 'INBOX'} />
          </label>
          <div className="flex items-end gap-2 sm:col-span-2">
            <button type="submit" className={primary} disabled={off} aria-describedby={partnerWideReason}>{t('imapMailbox.save')}</button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setEditing(null)}>{t('imapMailbox.cancel')}</button>
          </div>
        </form>
      ) : <button type="button" className={primary} disabled={off} aria-describedby={partnerWideReason} onClick={() => { setEditing('new'); setTyped(false); }}>{t('imapMailbox.add')}</button>)}
      <ConfirmDialog open={!!disconnecting} onClose={() => setDisconnecting(null)}
        onConfirm={() => { if (disconnecting) void disable(disconnecting); }}
        title={t('imapMailbox.disable')} confirmLabel={t('imapMailbox.disable')}
        message={t('imapMailbox.disableDescription')} isLoading={busy} />
      <ConfirmDialog open={!!rebaselining} onClose={() => setRebaselining(null)}
        onConfirm={() => { if (rebaselining) void rebaseline(rebaselining); }}
        title={t('imapMailbox.rebaseline')} confirmLabel={t('imapMailbox.rebaseline')}
        message={t('imapMailbox.rebaselineDescription')} isLoading={busy} />
    </section>
  );
}
