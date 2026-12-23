import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { loginPathWithNext } from '../../lib/authScope';
import { navigateTo } from '../../lib/navigation';
import { usePermissions } from '../../lib/permissions';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import '@/lib/i18n';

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
  const [available, setAvailable] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [editing, setEditing] = useState<Row | 'new' | null>(null);
  const [disconnecting, setDisconnecting] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);

  const onUnauthorized = useCallback(() => navigateTo(loginPathWithNext()), []);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    setLoadError(false);
    try {
      const response = await fetchWithAuth('/tickets/mailbox/connections', { signal });
      if (response.status === 401) {
        onUnauthorized();
        return;
      }
      if (!response.ok) throw new Error('Could not load IMAP mailboxes');
      const data = responseSchema.parse(await response.json());
      if (signal?.aborted) return;
      setAvailable(data.imapAvailable);
      setRows(data.connections.flatMap((row) => {
        const parsed = rowSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      }));
    } catch {
      if (!signal?.aborted) setLoadError(true);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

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
      setDisconnecting(null);
      await refresh();
    } catch (error) {
      if (!(error instanceof ActionError)) handleActionError(error, t('imapMailbox.disableFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (!available && !rows.length && !loadError) return null;
  const selected = editing === 'new' ? null : editing;
  return (
    <section className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
      <div>
        <h2 className="text-lg font-semibold">{t('imapMailbox.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('imapMailbox.description')}</p>
      </div>
      {loadError && <p role="alert" className="text-sm text-destructive">{t('imapMailbox.loadFailed')}</p>}
      {!available && rows.length > 0 && <p className="text-sm text-muted-foreground">{t('imapMailbox.unavailable')}</p>}
      {rows.map(row => (
        <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2">
          <div>
            <p className="text-sm font-medium">{row.mailboxAddress}</p>
            <p className="text-sm text-muted-foreground">{row.status === 'connected' ? t('imapMailbox.verified') : t('imapMailbox.disabled')}</p>
          </div>
          {canAdmin && (
            <div className="flex gap-2">
              {available && <button type="button" className={secondary} disabled={busy} onClick={() => setEditing(row)}>{t('imapMailbox.edit')}</button>}
              {row.status !== 'disabled' && <button type="button" className={secondary} disabled={busy} onClick={() => setDisconnecting(row)}>{t('imapMailbox.disable')}</button>}
            </div>
          )}
        </div>
      ))}
      {canAdmin && available && (editing ? (
        <form key={selected?.id ?? 'new'} className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => void save(event)}>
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
            <button type="submit" className={primary} disabled={busy}>{t('imapMailbox.save')}</button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setEditing(null)}>{t('imapMailbox.cancel')}</button>
          </div>
        </form>
      ) : <button type="button" className={primary} disabled={busy} onClick={() => setEditing('new')}>{t('imapMailbox.add')}</button>)}
      <ConfirmDialog open={!!disconnecting} onClose={() => setDisconnecting(null)}
        onConfirm={() => { if (disconnecting) void disable(disconnecting); }}
        title={t('imapMailbox.disable')} confirmLabel={t('imapMailbox.disable')}
        message={t('imapMailbox.disableDescription')} isLoading={busy} />
    </section>
  );
}
