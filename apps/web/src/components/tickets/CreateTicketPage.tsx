import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { ListFetchError } from '../../lib/fetchAllSites';
import { runAction, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { getJwtClaims, loginPathWithNext } from '../../lib/authScope';
import { coerceFormResponses, type TicketFormField } from '@breeze/shared';
import { useHashState } from '@/lib/useHashState';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { resolvedFormattingLocale } from '@/lib/i18n/format';
import CreateTicketDeviceField from './CreateTicketDeviceField';
import TicketFormFields from './TicketFormFields';
import { checkFormAnswers } from './ticketFormAnswerErrors';
import type { TicketPriority } from './ticketConfig';
import { isUuid } from './ticketsPageHash';
import { TICKET_TYPE_ORDER, isTicketType, ticketTypeLabelKey, type TicketType } from './ticketType';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useTicketRequesters } from '../../lib/ticketRequesters';
import TicketRequesterOptions, { TicketRequesterFailures } from './TicketRequesterOptions';
import { useUnsavedForms } from '../settings/unsavedForms';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { PageHeader } from '../shared/PageHeader';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import { showToast } from '../shared/Toast';

interface Option { id: string; name: string }
interface CategoryOption { id: string; name: string; parentId: string | null }
interface AvailableTicketForm {
  id: string; name: string; description: string | null; categoryId: string | null;
  fields: TicketFormField[]; defaultPriority: TicketPriority | null; titleTemplate: string | null;
}

/** Under an optional field whose choices could not be read. A refusal has no Retry. */
function FieldReadFailed({ error, message, onRetry, testId }: { error: LoadError; message: string; onRetry: () => unknown; testId: string }) {
  const { t } = useTranslation('common');
  if (error.kind !== 'forbidden') return <ReadFailed message={message} onRetry={onRetry} testId={testId} retryTestId={`${testId}-retry`} />;
  return <p role="alert" className="text-xs text-muted-foreground" data-testid={testId}>{message} {t('shared.accessDenied.message')}</p>;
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
  // The category of the picked form, while no categories are there to adopt it from.
  const awaitedFormCategory = useRef<string | null>(null);
  const [categoriesError, setCategoriesError] = useState<LoadError | null>(null);
  const categoriesSeq = useRef(0);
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
  // What the person chose there: a form that is taken back leaves these.
  const chosen = useRef<{ categoryId: string; priority: TicketPriority | null }>({ categoryId: '', priority: null });
  // #7900: staff pick the type at creation; Incident is the default.
  const [ticketType, setTicketType] = useState<TicketType>('incident');
  const requesterRead = useTicketRequesters(orgId || null);
  const requesters = requesterRead.options;
  const [requesterId, setRequesterId] = useState('');
  const [requesterName, setRequesterName] = useState('');
  const [requesterEmail, setRequesterEmail] = useState('');
  const [saveRequesterContact, setSaveRequesterContact] = useState(false);
  const [forms, setForms] = useState<AvailableTicketForm[]>([]);
  const [formsError, setFormsError] = useState<LoadError | null>(null);
  const formsSeq = useRef(0);
  const [formId, setFormId] = useState('');
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  // From the press until a refusal: a created ticket is never sent again, also while the next page loads.
  const sent = useRef(false);
  const [loadError, setLoadError] = useState(false);
  const [deviceSearch, setDeviceSearch] = useState('');
  // The organization that waits for the answer to the question about what it clears.
  const [askedOrg, setAskedOrg] = useState<string | null>(null);
  // The device that a link chose: nobody loses work with it.
  const [prefilledDeviceId, setPrefilledDeviceId] = useState('');
  const [created, setCreated] = useState(false);
  const [deviceLinkFailed, setDeviceLinkFailed] = useState(false);
  // Without it the device list is refused, so no device is offered.
  const { permissions, can } = usePermissions();
  const mayLinkDevice = !permissions || can('devices', 'read');
  const selectedForm = forms.find((f) => f.id === formId) ?? null;
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    orgId: orgId || undefined,
    includeIds: [deviceId, linkedDeviceId].filter(Boolean),
    enabled: !!orgId,
  });

  // Category is an optional field: a failure is said there and never blocks the form.
  const loadCategories = useCallback(async () => {
    const seq = ++categoriesSeq.current;
    try {
      const body = await readBody<{ data?: Array<CategoryOption & { isActive: boolean }> }>(await fetchWithAuth('/ticket-categories'));
      if (seq !== categoriesSeq.current) return;
      setCategories(
        (body.data ?? [])
          .filter((c) => c.isActive)
          .map((c) => ({ id: c.id, name: c.name, parentId: c.parentId ?? null }))
      );
      setCategoriesError(null);
    } catch (err) {
      if (seq === categoriesSeq.current) setCategoriesError(loadErrorFromThrown(err));
    }
  }, []);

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
      const orgResult = await orgsPromise;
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
        }
      }
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => { void loadOptions(); void loadCategories(); }, [loadOptions, loadCategories]);

  // Resolve the header default once after hydration; explicit links and edits win.
  useEffect(() => {
    if (orgDefaultApplied.current || !orgScope.ready) return;
    orgDefaultApplied.current = true;
    if (orgScope.scope === 'org') setOrgId((current) => current || orgScope.orgId);
  }, [orgScope.ready, orgScope.scope, orgScope.orgId, setOrgId]);

  // A form picked before the categories arrived (after a Retry) still brings its own.
  useEffect(() => {
    const awaited = awaitedFormCategory.current;
    if (!awaited || categories.length === 0) return;
    awaitedFormCategory.current = null;
    if (categories.some((c) => c.id === awaited)) setCategoryId((current) => current || awaited);
  }, [categories]);

  // Build "Parent / Child" labels for category options; plain name when no parent.
  const categoryLabel = useMemo(() => {
    const byId = new Map(categories.map((c) => [c.id, c]));
    return (c: CategoryOption) => {
      const parent = c.parentId ? byId.get(c.parentId) : undefined;
      return parent ? `${parent.name} / ${c.name}` : c.name;
    };
  }, [categories]);

  useEffect(() => {
    // Reset on every org change — a stale deviceId from the previous org would
    // submit a cross-org device.
    setDeviceId('');
    setPrefilledDeviceId('');
    setDeviceLinkFailed(false);
  }, [orgId]);

  // Resolve the linked device against the current organization's options:
  // - 'ready' or 'truncated' with the id present selects it;
  // - 'truncated' without it means the device is not in this organization (the
  //   hook's state for an id it could not find, which also keeps submit
  //   blocked until now), so the field is cleared rather than left on an
  //   earlier choice;
  // - 'error' gives the link up, so the field does not stay locked.
  // Both say that the ticket has no device.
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
    setPrefilledDeviceId(found ? linkedDeviceId : '');
    setDeviceLinkFailed(!found);
    setLinkedDeviceId('');
  }, [orgId, linkedDeviceId, deviceOptions.state, deviceOptions.options, setLinkedDeviceId]);

  // Contacts and portal users follow the organization. Reset
  // the selection on org change so a stale requester from the previous org can't
  // be submitted — the API rejects a cross-org requester, but clear it up front.
  useEffect(() => {
    setRequesterId(''); setRequesterName(''); setRequesterEmail('');
    setSaveRequesterContact(false);
  }, [orgId]);

  // Intake forms follow the org. They're purely additive: a failed read is said
  // where the picker would be, and a blank ticket can still be created. The
  // number drops the answer for an organization that is no longer chosen.
  const loadForms = useCallback(async () => {
    const seq = ++formsSeq.current;
    if (!orgId) return;
    try {
      const body = await readBody<{ data?: AvailableTicketForm[] }>(await fetchWithAuth(`/ticket-forms/available?orgId=${encodeURIComponent(orgId)}`));
      if (seq !== formsSeq.current) return;
      setForms(body.data ?? []);
      setFormsError(null);
    } catch (err) {
      if (seq === formsSeq.current) setFormsError(loadErrorFromThrown(err));
    }
  }, [orgId]);

  // Reset the selection + entered values on every org change so nothing leaks across orgs.
  useEffect(() => {
    awaitedFormCategory.current = null;
    setForms([]); setFormsError(null); setFormId(''); setFormValues({}); setFormErrors({});
    setCategoryId(chosen.current.categoryId);
    setPriority(chosen.current.priority ?? 'normal');
    setPriorityTouched(chosen.current.priority !== null);
    void loadForms();
  }, [loadForms]);

  const typed = [subject, description, requesterId, categoryId, formId].some((value) => value.trim() !== '');
  const dirty = !created && (typed || deviceId !== prefilledDeviceId || priorityTouched || ticketType !== 'incident');
  useUnsavedForms({ dirty });

  // An optional device holds the ticket only once one is chosen or linked.
  const deviceHolds = !!(deviceId || linkedDeviceId) && !deviceOptions.canSubmit;
  const missing = [
    ...(orgId || orgLocked ? [] : [t('common:labels.organization')]),
    ...(subject.trim() || selectedForm ? [] : [t('createTicketPage.subject')]),
  ];
  const canSubmit = !!orgId && missing.length === 0 && !deviceHolds;

  // What the current organization owns on this form, as the question names it.
  const clearedByOrgChange = () => {
    const device = deviceOptions.options.find((d) => d.id === deviceId);
    const requester = requesterId === MANUAL_REQUESTER
      ? requesterName.trim() || requesterEmail.trim()
      : requesters.find((option) => option.id === requesterId)?.name;
    return [
      deviceId && t('createTicketPage.orgChange.device', { name: deviceDisplayLabel(device?.displayName, device?.hostname) }),
      requester && t('createTicketPage.orgChange.requester', { name: requester }),
      selectedForm && t('createTicketPage.orgChange.form', { name: selectedForm.name }),
    ].filter((item): item is string => !!item);
  };
  const changeOrg = (next: string) => { orgDefaultApplied.current = true; setOrgId(next); };

  const submit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    // With a form selected the server composes the subject from titleTemplate, so
    // a blank subject is fine; without a form the subject stays required.
    if (!canSubmit || sent.current) return;

    // Validate the form responses client-side for inline errors before POSTing.
    // The API re-validates authoritatively — this is a UX fast-path, not the gate.
    let responses: Record<string, unknown> | undefined;
    if (selectedForm) {
      const checked = checkFormAnswers(t, selectedForm.fields, coerceFormResponses(selectedForm.fields, formValues));
      if ('errors' in checked) {
        setFormErrors(checked.errors);
        return;
      }
      setFormErrors({});
      responses = checked.responses;
    }

    sent.current = true;
    let ticketCreated = false;
    setSaving(true);
    try {
      const pickedRequester = requesters.find((option) => option.id === requesterId);
      const result = await runAction<{ data: { id: string; internalNumber: string | null }; requesterContactLinked?: boolean }>({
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
      ticketCreated = true;
      if (result.requesterContactLinked === false) {
        showToast({ type: 'warning', message: t('requesterPicker.notLinked') });
      }
      // The ticket is saved: the way to it must not ask about unsaved work.
      flushSync(() => setCreated(true));
      const ticket = `/tickets#${result.data.internalNumber ?? result.data.id}`;
      // The queue lists the header's organization: it goes to the ticket's own, or the ticket could not open there (#13748).
      if (orgScope.scope === 'org' && orgScope.orgId !== orgId) {
        void applyOrgSwitch(orgId, t('common:layout.org.toast.switched', { name: orgs.find((o) => o.id === orgId)?.name ?? '' }), ticket);
      } else void navigateTo(ticket);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      sent.current = ticketCreated;
      setSaving(false);
    }
  }, [canSubmit, orgId, subject, description, deviceId, categoryId, priority, priorityTouched, ticketType, requesterId, requesterName, requesterEmail, saveRequesterContact, requesters, selectedForm, formValues, orgScope.scope, orgScope.orgId, orgs, t]);

  const selectCls = 'w-full rounded-md border bg-background px-2.5 py-1.5 text-sm';

  if (loadError) {
    return (
      <div className="mx-auto max-w-2xl space-y-4">
        <PageHeader title={t('createTicketPage.title')} headingTestId="create-ticket-heading" />
        <div className="py-12 text-center" data-testid="create-ticket-load-error">
          <p className="text-sm text-muted-foreground">{t('createTicketPage.orgsLoadFailed')}</p>
          <button type="button" onClick={() => void loadOptions()} className="mt-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="create-ticket-load-retry">{t('common:actions.retry')}</button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="mx-auto max-w-2xl space-y-4" data-testid="create-ticket-form">
      <StateRegion label={t('createTicketPage.title')} className="space-y-4">
      <PageHeader title={t('createTicketPage.title')} headingTestId="create-ticket-heading" />
      {!orgLocked && (
        <div>
          <label className="text-sm font-medium" htmlFor="ct-org">{t('common:labels.organization')}</label>
          <select id="ct-org" value={orgId} onChange={(e) => (clearedByOrgChange().length > 0 ? setAskedOrg(e.target.value) : changeOrg(e.target.value))} required className={selectCls} data-testid="create-ticket-org-input">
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
              awaitedFormCategory.current = categories.length === 0 ? next?.categoryId ?? null : null;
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
      {formsError && (
        <div>
          <p className="mb-1 text-sm font-medium">{t('createTicketPage.startFromForm')}</p>
          <FieldReadFailed error={formsError} message={t('createTicketPage.formsFailed')} onRetry={loadForms} testId="create-ticket-forms-failed" />
        </div>
      )}
      </StateRegion>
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
      <StateRegion label={t('createTicketPage.requesterOptional')}>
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
        <TicketRequesterFailures requesters={requesterRead} testId="create-ticket-requester" />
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
      </StateRegion>
      {(mayLinkDevice || deviceLinkFailed) && <CreateTicketDeviceField
        key={orgId}
        options={deviceOptions}
        deviceId={deviceId}
        onChange={setDeviceId}
        search={deviceSearch}
        onSearchChange={setDeviceSearch}
        disabled={!orgId || !mayLinkDevice}
        checking={!!orgId && !!linkedDeviceId}
        linkFailed={deviceLinkFailed}
      />}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StateRegion label={t('createTicketPage.category')}>
          <label className="text-sm font-medium" htmlFor="ct-cat">{t('createTicketPage.category')}</label>
          <select id="ct-cat" value={categoryId} onChange={(e) => { chosen.current.categoryId = e.target.value; setCategoryId(e.target.value); }} className={selectCls} data-testid="create-ticket-category-input">
            <option value="">{t('common:labels.none')}</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{categoryLabel(c)}</option>)}
          </select>
          {categoriesError && <FieldReadFailed error={categoriesError} message={t('createTicketPage.categoriesFailed')} onRetry={loadCategories} testId="create-ticket-categories-failed" />}
        </StateRegion>
        <div>
          <label className="text-sm font-medium" htmlFor="ct-pri">{t('createTicketPage.priority')}</label>
          <select id="ct-pri" value={priority} onChange={(e) => { const next = e.target.value as TicketPriority; chosen.current.priority = next; setPriority(next); setPriorityTouched(true); }} className={selectCls} data-testid="create-ticket-priority-input">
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
      <div className="flex flex-wrap items-center justify-end gap-2">
        {missing.length > 0
          ? <MissingFieldsHint id="ct-submit-hint" fields={missing} testId="create-ticket-submit-hint" />
          : deviceHolds && (
            <p id="ct-submit-hint" className="text-xs text-muted-foreground" data-testid="create-ticket-submit-hint">
              {deviceOptions.state === 'error' ? t('createTicketPage.deviceUnread') : t('createTicketPage.deviceChecking')}
            </p>
          )}
        <a href="/tickets" className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="create-ticket-cancel">{t('common:actions.cancel')}</a>
        <button
          type="submit"
          disabled={saving || created || !canSubmit}
          aria-describedby={canSubmit ? undefined : 'ct-submit-hint'}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          data-testid="create-ticket-submit"
        >
          {saving || created ? t('createTicketPage.creating') : t('createTicketPage.createTicket')}
        </button>
      </div>
      <ConfirmDialog
        open={askedOrg !== null}
        onClose={() => setAskedOrg(null)}
        onConfirm={() => { if (askedOrg !== null) changeOrg(askedOrg); setAskedOrg(null); }}
        variant="warning"
        title={askedOrg
          ? t('createTicketPage.orgChange.title', { org: orgs.find((o) => o.id === askedOrg)?.name })
          : t('createTicketPage.orgChange.titleNone')}
        message={t('createTicketPage.orgChange.message', {
          items: new Intl.ListFormat(resolvedFormattingLocale(), { style: 'long', type: 'conjunction' }).format(askedOrg === null ? [] : clearedByOrgChange()),
        })}
        confirmLabel={t('createTicketPage.orgChange.confirm')}
        cancelLabel={t('createTicketPage.orgChange.keep')}
        confirmTestId="create-ticket-org-change-confirm"
        dialogTestId="create-ticket-org-change"
      />
    </form>
  );
}
