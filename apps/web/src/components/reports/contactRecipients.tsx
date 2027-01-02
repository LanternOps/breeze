import { useCallback, useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { runAction, ActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { MAX_ORG_CONTACTS, readOrgContacts, type ContactOption } from './readOrgContacts';
import { seriesFriendlyError } from './series/seriesApi';

export type { ContactOption } from './readOrgContacts';

type Loaded = {
  /** Whose contacts these are: `<organization>/<report>`. */
  key: string;
  status: 'ready' | 'failed';
  /** There are more contacts than are read. */
  limited: boolean;
  contacts: ContactOption[];
  saved: ReadonlySet<string>;
  /** A change of these got no answer or an error: only the server knows, so the next save sends what is wanted. */
  unsure: ReadonlySet<string>;
};

/** What `save` could not store. */
export type ContactSaveFailure = { names: string; reason: string; sessionEnded?: boolean };
type ContactChange = { contact: ContactOption; add: boolean };

const labelOf = (contact: ContactOption) => contact.name || contact.email || contact.id;
export const namesOf = (contacts: readonly ContactOption[]) => contacts.map(labelOf).join(', ');

/**
 * Stores who receives a report that is saved, one contact after the other: one
 * that is refused does not cost the others. Null when all are stored.
 */
export async function storeContacts(
  t: TFunction,
  reportId: string,
  changes: readonly ContactChange[],
  onDone?: (contactId: string, add: boolean, stored: boolean) => void,
): Promise<ContactSaveFailure | null> {
  const failed: ContactOption[] = [];
  let reason = '';
  for (const [index, { contact, add }] of changes.entries()) {
    try {
      await runAction({
        request: async () => {
          if (add) return fetchWithAuth(`/reports/${reportId}/recipients`, { method: 'POST', body: JSON.stringify({ contactId: contact.id }) });
          const response = await fetchWithAuth(`/reports/${reportId}/recipients/${contact.id}`, { method: 'DELETE' });
          // No recipient any more: that is what was wanted.
          return response.status === 404 ? new Response('{}') : response;
        },
        errorFallback: t('reports.reportBuilder.recipients.updateFailed'),
        friendly: (code, _message, body) => seriesFriendlyError(code, body),
        // Every contact that failed is named in one message.
        suppressErrorToast: () => true,
      });
      onDone?.(contact.id, add, true);
    } catch (err) {
      reason ||= err instanceof ActionError && err.status !== 401 ? err.message : t('reports.reportBuilder.recipients.updateFailed');
      if (err instanceof ActionError && err.status === 401) {
        const rest = changes.slice(index).map((change) => change.contact);
        return { names: namesOf([...failed, ...rest]), reason, sessionEnded: true };
      }
      console.warn('[reports] could not store a report recipient', { reportId, contactId: contact.id, err });
      onDone?.(contact.id, add, false);
      failed.push(contact);
    }
  }
  return failed.length > 0 ? { names: namesOf(failed), reason } : null;
}

/** A new report exists, but not all its contacts: its own page is where the rest is done, a second Save would make another report. */
export function openWithFailedContacts(t: TFunction, reportId: string | undefined, { names, reason }: ContactSaveFailure) {
  showToast({ type: 'error', message: t('reports.reportBuilder.recipients.partFailed', { names, reason }) });
  void navigateTo(reportId ? `/reports/${reportId}/edit` : '/reports');
}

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
      const [read, recipientsResponse] = await Promise.all([
        readOrgContacts(orgId),
        reportId ? fetchWithAuth(`/reports/${reportId}/recipients`) : null,
      ]);
      if (recipientsResponse && !recipientsResponse.ok) throw new Error('Could not load report recipients');
      const recipients = recipientsResponse
        ? ((await recipientsResponse.json()) as { data?: { contactId: string; name?: string | null; email?: string | null }[] }).data ?? []
        : [];
      if (!current) return;
      const known = new Set(read.contacts.map(({ id }) => id));
      setRead({
        key,
        status: read.end === 'failed' ? 'failed' : 'ready',
        limited: read.end === 'limit',
        // Who receives the report already is shown, whether or not the contacts name them.
        contacts: [
          ...recipients.filter(({ contactId }) => !known.has(contactId)).map(({ contactId, name, email }) => ({ id: contactId, name: name ?? null, email: email ?? '' })),
          ...read.contacts,
        ],
        saved: new Set(recipients.map((recipient) => recipient.contactId)),
        unsure: new Set(),
      });
    })().catch((err: unknown) => {
      if (!current) return;
      console.warn('[ReportBuilder] could not load the report recipients', err);
      setRead({ key, status: 'failed', limited: false, contacts: [], saved: new Set(), unsure: new Set() });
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
  const pending = contacts.filter(({ id }) =>
    (isSelected(id) !== isSaved(id) || loaded?.unsure.has(id)) && (enabled || isSaved(id) || loaded?.unsure.has(id)));

  const toggle = (id: string) => setEdits({ key, wanted: { ...wanted, [id]: !isSelected(id) } });

  const markSaved = useCallback((id: string, add: boolean, stored = true) => {
    setRead((before) => {
      if (!before) return before;
      const saved = new Set(before.saved);
      const unsure = new Set(before.unsure);
      if (!stored) unsure.add(id);
      else {
        unsure.delete(id);
        if (add) saved.add(id);
        else saved.delete(id);
      }
      return { ...before, saved, unsure };
    });
  }, []);

  /** Stores each changed tick on `targetReportId`. Null when all are stored; what is stored is not sent again. */
  const save = (targetReportId: string) =>
    // Not sent to contacts at all: whoever is in doubt is taken away.
    storeContacts(t, targetReportId, pending.map((contact) => ({ contact, add: enabled && isSelected(contact.id) })), markSaved);

  /** An address that the server turned into a contact and a recipient. */
  const addSaved = (contact: ContactOption) => {
    setRead((before) => before && { ...before, contacts: [...before.contacts.filter(({ id }) => id !== contact.id), contact] });
    markSaved(contact.id, true);
  };

  return { contacts, status: loaded?.status ?? 'loading', limited: loaded?.limited ?? false, isSelected, toggle, dirty: pending.length > 0, changedNames: namesOf(pending), save, addSaved };
}

export type ContactRecipients = ReturnType<typeof useContactRecipients>;

/** Said when an organization has more contacts than a page reads. */
export function ContactsLimitNote() {
  const { t } = useTranslation('reports');
  return (
    <p data-testid="report-contacts-limit" className="text-xs text-muted-foreground">
      {t('reports.reportBuilder.recipients.limit', { max: MAX_ORG_CONTACTS })}
    </p>
  );
}

/** The contacts as checkboxes. `locked`: the person may not add a recipient. */
export function ContactRecipientsField({ recipients, locked }: { recipients: ContactRecipients; locked: boolean }) {
  const { t } = useTranslation('reports');
  const { contacts, status, limited, isSelected, toggle } = recipients;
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
      {limited && <ContactsLimitNote />}
      <div className="grid max-h-96 gap-2 overflow-y-auto sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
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
                {contact.name && contact.email && <span className="block text-xs text-muted-foreground">{contact.email}</span>}
              </span>
            </label>
          );
        })}
      </div>
    </>
  );
}
