import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { runAction, ActionError } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { seriesFriendlyError } from './series/seriesApi';

export type ContactOption = { id: string; name: string | null; email: string };

type Loaded = {
  /** Whose contacts these are: `<organization>/<report>`. */
  key: string;
  status: 'ready' | 'failed';
  contacts: ContactOption[];
  saved: ReadonlySet<string>;
};

/** What `save` could not store. */
export type ContactSaveFailure = { names: string; reason: string };

const labelOf = (contact: ContactOption) => contact.name || contact.email;

/**
 * The organization contacts a report is sent to. A tick is an edit of the form
 * like any other: `save` stores it, after the report itself.
 */
export function useContactRecipients({ orgId, reportId, enabled }: {
  orgId: string | null;
  /** Left out for a report that does not exist yet. */
  reportId?: string;
  enabled: boolean;
}) {
  const { t } = useTranslation('reports');
  const key = orgId ? `${orgId}/${reportId ?? ''}` : null;
  const [read, setRead] = useState<Loaded | null>(null);
  // Ticks belong to the contacts of one organization, never to those of the next.
  const [edits, setEdits] = useState<{ key: string | null; wanted: Record<string, boolean> }>({ key, wanted: {} });

  useEffect(() => {
    if (!enabled || !orgId || !key) return;
    let current = true;
    void (async () => {
      const [contactsResponse, recipientsResponse] = await Promise.all([
        fetchWithAuth(`/orgs/organizations/${orgId}/contacts`, { orgIdOverride: orgId }),
        reportId ? fetchWithAuth(`/reports/${reportId}/recipients`) : null,
      ]);
      if (!contactsResponse.ok || (recipientsResponse && !recipientsResponse.ok)) throw new Error('Could not load report recipients');
      const contacts = (await contactsResponse.json()) as { data?: ContactOption[] };
      const recipients = recipientsResponse ? ((await recipientsResponse.json()) as { data?: { contactId: string }[] }) : null;
      if (!current) return;
      setRead({
        key,
        status: 'ready',
        contacts: (contacts.data ?? []).filter((contact) => Boolean(contact.email)),
        saved: new Set((recipients?.data ?? []).map((recipient) => recipient.contactId)),
      });
    })().catch((err: unknown) => {
      if (!current) return;
      console.warn('[ReportBuilder] could not load the report recipients', err);
      setRead({ key, status: 'failed', contacts: [], saved: new Set() });
    });
    return () => {
      current = false;
    };
  }, [enabled, orgId, reportId, key]);

  const loaded = read?.key === key ? read : null;
  const contacts = loaded?.contacts ?? [];
  const wanted = edits.key === key ? edits.wanted : {};
  const isSaved = (id: string) => loaded?.saved.has(id) ?? false;
  const isSelected = (id: string) => wanted[id] ?? isSaved(id);
  // `enabled` false: nothing is sent to contacts, so a tick from before is not stored.
  const pending = contacts.filter(({ id }) => isSelected(id) !== isSaved(id) && (enabled || isSaved(id)));

  const toggle = (id: string) => setEdits({ key, wanted: { ...wanted, [id]: !isSelected(id) } });

  const markSaved = useCallback((id: string, selected: boolean) => {
    setRead((before) => {
      if (!before) return before;
      const saved = new Set(before.saved);
      if (selected) saved.add(id);
      else saved.delete(id);
      return { ...before, saved };
    });
  }, []);

  /** Stores each changed tick on `targetReportId`. Null when all are stored; what is stored is not sent again. */
  const save = async (targetReportId: string): Promise<ContactSaveFailure | null> => {
    const failed: string[] = [];
    let reason = '';
    for (const contact of pending) {
      const add = isSelected(contact.id);
      try {
        await runAction({
          request: () =>
            add
              ? fetchWithAuth(`/reports/${targetReportId}/recipients`, { method: 'POST', body: JSON.stringify({ contactId: contact.id }) })
              : fetchWithAuth(`/reports/${targetReportId}/recipients/${contact.id}`, { method: 'DELETE' }),
          errorFallback: t('reports.reportBuilder.recipients.updateFailed'),
          friendly: (code, _message, body) => seriesFriendlyError(code, body),
          // The caller names every contact that failed in one message.
          suppressErrorToast: () => true,
        });
        markSaved(contact.id, add);
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) throw err;
        console.warn('[ReportBuilder] could not store a report recipient', { targetReportId, contactId: contact.id, err });
        failed.push(labelOf(contact));
        reason ||= err instanceof ActionError ? err.message : t('reports.reportBuilder.recipients.updateFailed');
      }
    }
    return failed.length > 0 ? { names: failed.join(', '), reason } : null;
  };

  /** An address that the server turned into a contact and a recipient. */
  const addSaved = (contact: ContactOption) => {
    setRead((before) => before && { ...before, contacts: [...before.contacts.filter(({ id }) => id !== contact.id), contact] });
    markSaved(contact.id, true);
  };

  return { contacts, status: loaded?.status ?? 'loading', isSelected, toggle, dirty: pending.length > 0, save, addSaved };
}

export type ContactRecipients = ReturnType<typeof useContactRecipients>;

/** The contacts as checkboxes. `locked`: the person may not add a recipient. */
export function ContactRecipientsField({ recipients, locked }: { recipients: ContactRecipients; locked: boolean }) {
  const { t } = useTranslation('reports');
  const { contacts, status, isSelected, toggle } = recipients;
  return (
    <>
      <p className="text-xs font-medium text-muted-foreground">{t('reports.reportBuilder.recipients.contacts')}</p>
      {status === 'failed' && <p role="alert" className="text-xs text-destructive">{t('reports.reportBuilder.recipients.loadFailed')}</p>}
      {status === 'ready' && contacts.length === 0 && (
        <p className="text-xs text-muted-foreground">{t('reports.reportTemplates.delivery.noContacts')}</p>
      )}
      {contacts.length > 0 && (
        <p data-testid="report-recipients-when-saved" className="text-xs text-muted-foreground">
          {t('reports.reportBuilder.recipients.whenSaved')}
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
        {contacts.map((contact) => {
          const selected = isSelected(contact.id);
          return (
            <label
              key={contact.id}
              data-testid={`report-recipient-contact-${contact.id}`}
              className="flex items-center gap-2 rounded-md border p-3 text-sm"
            >
              <input type="checkbox" checked={selected} disabled={locked && !selected} onChange={() => toggle(contact.id)} />
              <span className="min-w-0 break-all">
                {labelOf(contact)}
                {contact.name && <span className="block text-xs text-muted-foreground">{contact.email}</span>}
              </span>
            </label>
          );
        })}
      </div>
    </>
  );
}
