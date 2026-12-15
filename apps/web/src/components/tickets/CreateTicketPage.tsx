import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { ListFetchError } from '../../lib/fetchAllSites';
import { runAction, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { getJwtClaims, loginPathWithNext } from '../../lib/authScope';
import { buildResponseValidator, coerceFormResponses, type TicketFormField } from '@breeze/shared';
import { useHashState } from '@/lib/useHashState';
import TicketFormFields from './TicketFormFields';
import type { TicketPriority } from './ticketConfig';
import { isUuid } from './ticketsPageHash';
import { TICKET_TYPE_ORDER, isTicketType, ticketTypeLabelKey, type TicketType } from './ticketType';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { loadTicketRequesters, type TicketRequesterOption } from '../../lib/ticketRequesters';
import TicketRequesterOptions from './TicketRequesterOptions';
import { showToast } from '../shared/Toast';

interface Option { id: string; name: string }
interface CategoryOption { id: string; name: string; parentId: string | null }
interface AvailableTicketForm {
  id: string; name: string; description: string | null; categoryId: string | null;
  fields: TicketFormField[]; defaultPriority: TicketPriority | null; titleTemplate: string | null;
}

// Sentinel for the "type a requester manually" choice in the select.
const MANUAL_REQUESTER = '__manual__';

/** Pure parser for `#orgId=<id>` (the organization record's Tickets tab links
 *  here as `/tickets/new#orgId=<id>` — #5075 W03), fed to `useHashState` so the
 *  read happens post-mount rather than in a `useState` initializer. This page
 *  is server-rendered (`client:load`), so reading `window.location.hash`
 *  directly in the initializer would render `''` on the server and the real
 *  org id on the client's first paint — the #2421 hydration-mismatch class
 *  (see `ContractWorkspace.tsx`'s identical `presetOrgId` pattern for the
 *  contracts equivalent of this same deep link). */
function parseOrgIdHash(hash: string): string | undefined {
  return new URLSearchParams(hash).get('orgId') || undefined;
}

/** `#deviceId=<id>` beside the organization (Start chat links here with both).
 *  A malformed id is dropped here: the options route answers 400 to one, which
 *  would leave the form unable to submit. */
function parseDeviceIdHash(hash: string): string | undefined {
  const id = new URLSearchParams(hash).get('deviceId')?.toLowerCase();
  return id && isUuid(id) ? id : undefined;
}

export default function CreateTicketPage() {
  const { t } = useTranslation('tickets');
  const orgScope = useOrgScope();
  const orgDefaultApplied = useRef(false);
  const [orgs, setOrgs] = useState<Option[]>([]);
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [orgId, setOrgId] = useHashState('', parseOrgIdHash);
  const [orgLocked, setOrgLocked] = useState(false);
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [deviceId, setDeviceId] = useState('');
  // The device a link asked for, until the selected organization's options say
  // whether it belongs there. It is never submitted from here.
  const [linkedDeviceId, setLinkedDeviceId] = useHashState('', parseDeviceIdHash);
  const [categoryId, setCategoryId] = useState('');
  const [priority, setPriority] = useState<TicketPriority>('normal');
  // Routing rules fill fields the caller did not choose, so priority is only
  // sent once the user (or a picked intake form's default) actually set it.
  const [priorityTouched, setPriorityTouched] = useState(false);
  // #7900: staff pick the type at creation; Incident is the default.
  const [ticketType, setTicketType] = useState<TicketType>('incident');
  const [requesters, setRequesters] = useState<TicketRequesterOption[]>([]);
  const [requesterId, setRequesterId] = useState('');
  const [requesterName, setRequesterName] = useState('');
  const [requesterEmail, setRequesterEmail] = useState('');
  const [saveRequesterContact, setSaveRequesterContact] = useState(false);
  const [forms, setForms] = useState<AvailableTicketForm[]>([]);
  const [formId, setFormId] = useState('');
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [deviceSearch, setDeviceSearch] = useState('');
  const selectedForm = forms.find((f) => f.id === formId) ?? null;
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    orgId: orgId || undefined,
    includeIds: [deviceId, linkedDeviceId].filter(Boolean),
    enabled: !!orgId,
  });

  const loadOptions = useCallback(async () => {
    setLoadError(false);
    const claims = getJwtClaims();
    const isOrgScoped = claims.scope === 'organization' && !!claims.orgId;
    try {
      // Org-scoped users can't list organizations (and don't need to — the org
      // is fixed by the session); skip the call instead of dead-ending on 403.
      const orgsPromise = isOrgScoped
        ? Promise.resolve(null)
        : fetchAllOrganizationsFrom<{ id: string; name: string }>('/orgs/organizations').catch((err: unknown) => {
            if (err instanceof ListFetchError) return err;
            throw err;
          });
      const [orgResult, catRes] = await Promise.all([orgsPromise, fetchWithAuth('/ticket-categories')]);
      if (isOrgScoped) {
        setOrgId(claims.orgId as string);
        setOrgLocked(true);
      } else if (orgResult && !(orgResult instanceof ListFetchError)) {
        setOrgs(orgResult.map((o) => ({ id: o.id, name: o.name })));
      } else {
        // 403 here usually means an org-scoped session whose token landed after
        // mount — re-read the claims before declaring failure.
        const late = getJwtClaims();
        if (orgResult instanceof ListFetchError && orgResult.status === 403 && late.scope === 'organization' && late.orgId) {
          setOrgId(late.orgId);
          setOrgLocked(true);
        } else {
          setLoadError(true);
          return;
        }
      }
      if (catRes.ok) {
        const cb = await catRes.json();
        setCategories(
          (cb.data ?? [])
            .filter((c: { isActive: boolean }) => c.isActive)
            .map((c: { id: string; name: string; parentId?: string | null }) => ({
              id: c.id,
              name: c.name,
              parentId: c.parentId ?? null
            }))
        );
      }
      // else: category is an optional field — degrade to "None" rather than blocking the form.
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => { void loadOptions(); }, [loadOptions]);

  // Resolve the header default once after hydration; explicit links and edits win.
  useEffect(() => {
    if (orgDefaultApplied.current || !orgScope.ready) return;
    orgDefaultApplied.current = true;
    if (orgScope.scope === 'org') setOrgId((current) => current || orgScope.orgId);
  }, [orgScope.ready, orgScope.scope, orgScope.orgId, setOrgId]);

  // Build "Parent / Child" labels for category options; plain name when no parent.
  const categoryLabel = useMemo(() => {
    const byId = new Map(categories.map((c) => [c.id, c]));
    return (c: CategoryOption) => {
      const parent = c.parentId ? byId.get(c.parentId) : undefined;
      return parent ? `${parent.name} / ${c.name}` : c.name;
    };
  }, [categories]);

  useEffect(() => {
    if (!orgId) { setDeviceId(''); return; }
    // Reset on every org change — a stale deviceId from the previous org would
    // submit a cross-org device (the select only LOOKS cleared once options swap).
    setDeviceId('');
  }, [orgId]);

  // Resolve the linked device against the current organization's options:
  // - 'ready' or 'truncated' with the id present selects it;
  // - 'truncated' without it means the device is not in this organization (the
  //   hook's state for an id it could not find, which also keeps submit
  //   blocked until now), so the field is cleared rather than left on an
  //   earlier choice;
  // - 'error' gives the link up, so the field does not stay locked.
  // 'loading' and 'stale' still show the previous query's options and decide
  // nothing. In the pass where the organization changes, even the state is
  // the previous organization's, so that pass is skipped.
  const linkedDeviceOrg = useRef(orgId);
  useEffect(() => {
    if (linkedDeviceOrg.current !== orgId) {
      linkedDeviceOrg.current = orgId;
      return;
    }
    if (!orgId || !linkedDeviceId) return;
    const state = deviceOptions.state;
    const found = (state === 'ready' || state === 'truncated') && deviceOptions.options.some((d) => d.id === linkedDeviceId);
    if (!found && state !== 'truncated' && state !== 'error') return;
    setDeviceId(found ? linkedDeviceId : '');
    setLinkedDeviceId('');
  }, [orgId, linkedDeviceId, deviceOptions.state, deviceOptions.options, setLinkedDeviceId]);

  // Contacts and portal users follow the organization. Reset
  // the selection on org change so a stale requester from the previous org can't
  // be submitted — the API rejects a cross-org requester, but clear it up front.
  useEffect(() => {
    setRequesterId(''); setRequesterName(''); setRequesterEmail('');
    setSaveRequesterContact(false);
    setRequesters([]);
    if (!orgId) return;
    // `cancelled` guards against a late response from a previous org clobbering
    // the current list (mirrors the device effect's reset intent).
    let cancelled = false;
    void loadTicketRequesters(orgId).then((options) => { if (!cancelled) setRequesters(options); });
    return () => { cancelled = true; };
  }, [orgId]);

  // Intake forms follow the org. They're purely additive — a fetch failure must
  // silently degrade to the blank-ticket path (no picker, no toast). Reset the
  // selection + entered values on every org change so nothing leaks across orgs.
  useEffect(() => {
    setForms([]); setFormId(''); setFormValues({}); setFormErrors({});
    if (!orgId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth(`/ticket-forms/available?orgId=${encodeURIComponent(orgId)}`);
        if (cancelled) return;
        if (res.ok) {
          const body = await res.json();
          setForms((body.data ?? []) as AvailableTicketForm[]);
        } else {
          // Forms are additive — degrade to a blank ticket (no toast), but leave
          // a breadcrumb so a broken picker isn't invisible in the console.
          console.warn('[create-ticket] forms fetch failed', res.status);
        }
      } catch (err) {
        if (!cancelled) console.warn('[create-ticket] forms fetch failed', err);
        /* forms are additive — degrade to a blank ticket */
      }
    })();
    return () => { cancelled = true; };
  }, [orgId]);

  const submit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    // With a form selected the server composes the subject from titleTemplate, so
    // a blank subject is fine; without a form the subject stays required.
    if (!orgId || (!subject.trim() && !selectedForm) || !deviceOptions.canSubmit) return;

    // Validate the form responses client-side for inline errors before POSTing.
    // The API re-validates authoritatively — this is a UX fast-path, not the gate.
    let responses: Record<string, unknown> | undefined;
    if (selectedForm) {
      const coerced = coerceFormResponses(selectedForm.fields, formValues);
      const parsed = buildResponseValidator(selectedForm.fields).safeParse(coerced);
      if (!parsed.success) {
        const errs: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? '');
          // 'invalid_type: received undefined' on a missing required field reads badly — normalize.
          if (key && !errs[key]) errs[key] = issue.code === 'invalid_type' && coerced[key] === undefined ? 'This field is required' : issue.message;
        }
        // Guard against a silent no-op: if no issue mapped to a field key, surface
        // a generic form-level error so validation failure is never invisible.
        if (Object.keys(errs).length === 0) {
          errs.__form = 'Some responses are invalid. Please review the form and try again.';
        }
        setFormErrors(errs);
        return;
      }
      setFormErrors({});
      responses = parsed.data as Record<string, unknown>;
    }

    setSaving(true);
    try {
      const pickedRequester = requesters.find((option) => option.id === requesterId);
      const created = await runAction<{ data: { id: string; internalNumber: string | null }; requesterContactLinked?: boolean }>({
        request: () => fetchWithAuth('/tickets', {
          method: 'POST',
          body: JSON.stringify({
            orgId,
            subject: subject.trim() || undefined,
            description: description.trim() || undefined,
            deviceId: deviceId || undefined,
            categoryId: categoryId || undefined,
            ...(priorityTouched ? { priority } : {}),
            ticketType,
            // Requester: a selected contact/login or a free-text name/email. Omit
            // everything when left blank — the API then defaults the requester to
            // the creating staff member (legacy behaviour).
            ...(pickedRequester?.contactId ? { requesterContactId: pickedRequester.contactId }
              : requesterId && requesterId !== MANUAL_REQUESTER ? { submittedBy: requesterId } : {}),
            ...(requesterId === MANUAL_REQUESTER && requesterName.trim() ? { submitterName: requesterName.trim() } : {}),
            ...(requesterId === MANUAL_REQUESTER && requesterEmail.trim() ? {
              submitterEmail: requesterEmail.trim(),
              ...(saveRequesterContact ? { saveRequesterContact: true } : {}),
            } : {}),
            ...(selectedForm ? { formId: selectedForm.id, formResponses: responses } : {})
          })
        }),
        errorFallback: t('createTicketPage.creationFailed'),
        successMessage: (r) => t('createTicketPage.createdToast', { number: r.data.internalNumber ?? '' }),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      if (created.requesterContactLinked === false) {
        showToast({ type: 'warning', message: t('requesterPicker.notLinked') });
      }
      void navigateTo(`/tickets#${created.data.internalNumber ?? created.data.id}`);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setSaving(false);
    }
  }, [orgId, subject, description, deviceId, categoryId, priority, priorityTouched, ticketType, requesterId, requesterName, requesterEmail, saveRequesterContact, requesters, selectedForm, formValues, t, deviceOptions.canSubmit]);

  const selectCls = 'w-full rounded-md border bg-background px-2.5 py-1.5 text-sm';

  if (loadError) {
    return (
      <div className="mx-auto max-w-2xl space-y-4">
        <h1 className="text-xl font-semibold" data-testid="create-ticket-heading">{t('createTicketPage.title')}</h1>
        <div className="py-12 text-center" data-testid="create-ticket-load-error">
          <p className="text-sm text-muted-foreground">{t('createTicketPage.orgsLoadFailed')}</p>
          <button type="button" onClick={() => void loadOptions()} className="mt-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="create-ticket-load-retry">{t('common:actions.retry')}</button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="mx-auto max-w-2xl space-y-4" data-testid="create-ticket-form">
      <h1 className="text-xl font-semibold" data-testid="create-ticket-heading">{t('createTicketPage.title')}</h1>
      {!orgLocked && (
        <div>
          <label className="text-sm font-medium" htmlFor="ct-org">{t('common:labels.organization')}</label>
          <select id="ct-org" value={orgId} onChange={(e) => { orgDefaultApplied.current = true; setOrgId(e.target.value); }} required className={selectCls} data-testid="create-ticket-org-input">
            <option value="">{t('createTicketPage.selectOrganization')}</option>
            {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </div>
      )}
      {forms.length > 0 && (
        <div>
          <label className="mb-1 block text-sm font-medium" htmlFor="ct-form">{t('createTicketPage.startFromForm')}</label>
          <select
            id="ct-form"
            data-testid="create-ticket-form-picker"
            className={selectCls}
            value={formId}
            onChange={(e) => {
              const next = forms.find((f) => f.id === e.target.value) ?? null;
              setFormId(e.target.value);
              setFormErrors({});
              if (next) {
                const defaults: Record<string, unknown> = {};
                for (const f of next.fields) if (f.defaultValue !== undefined) defaults[f.key] = f.defaultValue;
                setFormValues(defaults);
                // Only adopt the form's category when it's actually in the loaded
                // options — otherwise we'd invisibly attach an inactive/unloaded
                // category the user can neither see nor change.
                if (next.categoryId && categories.some((c) => c.id === next.categoryId)) setCategoryId(next.categoryId);
                if (next.defaultPriority) { setPriority(next.defaultPriority); setPriorityTouched(true); }
              } else {
                setFormValues({});
              }
            }}
          >
            <option value="">{t('createTicketPage.blankTicketOption')}</option>
            {forms.map((f) => (<option key={f.id} value={f.id}>{f.name}</option>))}
          </select>
          {selectedForm?.description && <p className="mt-1 text-xs text-muted-foreground">{selectedForm.description}</p>}
        </div>
      )}
      {selectedForm && (
        <>
          {formErrors.__form && (
            <p className="text-sm text-destructive" data-testid="create-ticket-form-error">{formErrors.__form}</p>
          )}
          <TicketFormFields
            fields={selectedForm.fields}
            values={formValues}
            errors={formErrors}
            onChange={(key, value) => setFormValues((v) => ({ ...v, [key]: value }))}
          />
        </>
      )}
      <div>
        <label className="text-sm font-medium" htmlFor="ct-subject">{t('createTicketPage.subject')}</label>
        <input id="ct-subject" value={subject} onChange={(e) => setSubject(e.target.value)} required={!selectedForm} maxLength={255} className={selectCls} data-testid="create-ticket-subject-input" />
      </div>
      <div>
        <label className="text-sm font-medium" htmlFor="ct-desc">{t('common:labels.description')}</label>
        <textarea id="ct-desc" value={description} onChange={(e) => setDescription(e.target.value)} rows={5} className={selectCls} data-testid="create-ticket-description-input" />
      </div>
      <div>
        <label className="text-sm font-medium" htmlFor="ct-requester">{t('createTicketPage.requesterOptional')}</label>
        <select
          id="ct-requester"
          value={requesterId}
          onChange={(e) => { setRequesterId(e.target.value); setSaveRequesterContact(false); }}
          disabled={!orgId}
          className={selectCls}
          data-testid="create-ticket-requester-input"
        >
          <option value="">{t('createTicketPage.defaultYou')}</option>
          <TicketRequesterOptions options={requesters} />
          <option value={MANUAL_REQUESTER}>{t('createTicketPage.someoneElse')}</option>
        </select>
        <p className="mt-1 text-xs text-muted-foreground">{t('requesterPicker.limitHint')}</p>
        {requesterId === MANUAL_REQUESTER && (
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input
              value={requesterName}
              onChange={(e) => setRequesterName(e.target.value)}
              maxLength={255}
              placeholder={t('common:labels.name')}
              aria-label={t('createTicketPage.requesterName')}
              className={selectCls}
              data-testid="create-ticket-requester-name-input"
            />
            <input
              type="email"
              value={requesterEmail}
              onChange={(e) => { setRequesterEmail(e.target.value); setSaveRequesterContact(false); }}
              maxLength={255}
              placeholder={t('createTicketPage.emailOptional')}
              aria-label={t('createTicketPage.requesterEmail')}
              className={selectCls}
              data-testid="create-ticket-requester-email-input"
            />
            <label className="flex items-start gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                checked={saveRequesterContact}
                onChange={(e) => setSaveRequesterContact(e.target.checked)}
                disabled={!requesterEmail.trim()}
                data-testid="create-ticket-save-requester-contact"
                className="mt-1"
              />
              <span>
                {t('requesterPicker.saveContact')}
                <span className="block text-xs text-muted-foreground">{t('requesterPicker.saveContactHint')}</span>
              </span>
            </label>
          </div>
        )}
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div>
          <label className="text-sm font-medium" htmlFor="ct-device">{t('createTicketPage.deviceOptional')}</label>
          <input
            type="search"
            aria-label="Search devices"
            value={deviceSearch}
            onChange={(e) => setDeviceSearch(e.target.value)}
            disabled={!orgId || deviceOptions.state === 'loading'}
            placeholder="Search devices"
            className={`${selectCls} mb-1`}
          />
          <select id="ct-device" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} disabled={!orgId || !!linkedDeviceId} className={selectCls} data-testid="create-ticket-device-input">
            <option value="">{t('common:labels.none')}</option>
            {deviceOptions.options.map((d) => <option key={d.id} value={d.id}>{d.displayName ?? d.hostname}</option>)}
          </select>
          {deviceOptions.state === 'error' && <p role="alert" className="mt-1 text-xs text-destructive">{deviceOptions.error?.message}</p>}
          {deviceOptions.page?.hasMore && <button type="button" onClick={() => void deviceOptions.loadMore()} className="mt-1 text-xs text-primary">Load more</button>}
        </div>
        <div>
          <label className="text-sm font-medium" htmlFor="ct-cat">{t('createTicketPage.category')}</label>
          <select id="ct-cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className={selectCls} data-testid="create-ticket-category-input">
            <option value="">{t('common:labels.none')}</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{categoryLabel(c)}</option>)}
          </select>
        </div>
        <div>
          <label className="text-sm font-medium" htmlFor="ct-pri">{t('createTicketPage.priority')}</label>
          <select id="ct-pri" value={priority} onChange={(e) => { setPriority(e.target.value as TicketPriority); setPriorityTouched(true); }} className={selectCls} data-testid="create-ticket-priority-input">
            <option value="low">{t('createTicketPage.priorityOptions.low')}</option><option value="normal">{t('createTicketPage.priorityOptions.normal')}</option><option value="high">{t('createTicketPage.priorityOptions.high')}</option><option value="urgent">{t('createTicketPage.priorityOptions.urgent')}</option>
          </select>
        </div>
        <div>
          <label className="text-sm font-medium" htmlFor="ct-type">{t('createTicketPage.type')}</label>
          <select
            id="ct-type"
            value={ticketType}
            onChange={(e) => { if (isTicketType(e.target.value)) setTicketType(e.target.value); }}
            className={selectCls}
            data-testid="create-ticket-type-input"
          >
            {TICKET_TYPE_ORDER.map((type) => (
              <option key={type} value={type}>{t(/* i18n-dynamic */ ticketTypeLabelKey(type))}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <a href="/tickets" className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="create-ticket-cancel">{t('common:actions.cancel')}</a>
        <button type="submit" disabled={saving || !orgId || (!subject.trim() && !selectedForm) || !deviceOptions.canSubmit} className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50" data-testid="create-ticket-submit">
          {saving ? t('createTicketPage.creating') : t('createTicketPage.createTicket')}
        </button>
      </div>
    </form>
  );
}
