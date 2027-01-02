import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchAndApplyPreferences, fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { ListFetchError } from '../../lib/fetchAllSites';
import { runAction, ActionError } from '../../lib/runAction';
import { watchOutcome } from '../../lib/watchOutcome';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { useFieldsLock } from '../../hooks/useFieldsLock';
import { findSentTicket } from './sentTicketMatch';
import { useOutcomeCheck } from '../../hooks/useOutcomeCheck';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { getJwtClaims, loginPathWithNext } from '../../lib/authScope';
import { coerceFormResponses, type TicketFormField } from '@breeze/shared';
import { useHashState } from '@/lib/useHashState';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { formatList } from '@/lib/i18n/format';
import CreateTicketDeviceField from './CreateTicketDeviceField';
import TicketFormFields from './TicketFormFields';
import { FieldReadFailed, TICKET_FIELD_CLASS, TicketCategoryField, TicketDescriptionField, TicketPriorityField, TicketSubjectField, ticketDraftBody, useTicketCategories } from './ticketDraft';
import { checkFormAnswers } from './ticketFormAnswerErrors';
import type { TicketPriority } from './ticketConfig';
import { isUuid } from './ticketsPageHash';
import { TICKET_TYPE_ORDER, isTicketType, ticketTypeLabelKey, type TicketType } from './ticketType';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useTicketRequesters } from '../../lib/ticketRequesters';
import TicketRequesterOptions, { TicketRequesterFailures } from './TicketRequesterOptions';
import { useUnsavedForms } from '../settings/unsavedForms';
import { OrgChoice, type OrgChoiceOption } from '../shared/OrgChoice';
import OutcomeNotice from '../shared/OutcomeNotice';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { PageHeader } from '../shared/PageHeader';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import { showToast } from '../shared/Toast';

interface CreatedTicket { id: string; internalNumber: string | null }
interface AvailableTicketForm {
  id: string; name: string; description: string | null; categoryId: string | null;
  fields: TicketFormField[]; defaultPriority: TicketPriority | null; titleTemplate: string | null;
}

// Sentinel for the "type a requester manually" choice in the select.
const MANUAL_REQUESTER = '__manual__';
/** The server keeps no more of a subject. */
const SUBJECT_MAX = 255;
/** `createTicketSchema` refuses a longer description. */
const DESCRIPTION_MAX = 50_000;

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
  const [orgs, setOrgs] = useState<OrgChoiceOption[]>([]);
  const [orgsRead, setOrgsRead] = useState(false);
  const categoryRead = useTicketCategories();
  const { categories } = categoryRead;
  // The category of the picked form, while no categories are there to adopt it from.
  const awaitedFormCategory = useRef<string | null>(null);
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
  // After a lost answer: the check in the ticket list, and what it came to when the ticket was not found.
  const lostAnswer = useOutcomeCheck();
  const { check: checkOutcome } = lostAnswer;
  const [notFound, setNotFound] = useState<string | null>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  // What is typed from the press on would be lost when the page goes to the ticket.
  const locked = saving || created;
  const { fields: fieldsRef, hold: holdFocus } = useFieldsLock(locked, submitRef);
  const [deviceLinkFailed, setDeviceLinkFailed] = useState(false);
  // Without it the device list is refused, so no device is offered.
  const { permissions, can } = usePermissions();
  const mayLinkDevice = can('devices', 'read');
  // The shell reads them once for a session. A link that waits for them asks itself,
  // to know when that has ended: a read that failed must not hold the ticket.
  const awaitsPermissions = !!linkedDeviceId && !permissions;
  const [permissionsReadEnded, setPermissionsReadEnded] = useState(false);
  useEffect(() => {
    if (!awaitsPermissions) return;
    let gone = false;
    setPermissionsReadEnded(false);
    void fetchAndApplyPreferences().then(() => { if (!gone) setPermissionsReadEnded(true); });
    return () => { gone = true; };
  }, [awaitsPermissions]);
  const selectedForm = forms.find((f) => f.id === formId) ?? null;
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    orgId: orgId || undefined,
    includeIds: [deviceId, linkedDeviceId].filter(Boolean),
    enabled: !!orgId && mayLinkDevice,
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
        : fetchAllOrganizationsFrom<OrgChoiceOption>('/orgs/organizations').catch((err: unknown) => {
            if (err instanceof ListFetchError) return err;
            throw err;
          });
      const orgResult = await orgsPromise;
      if (isOrgScoped) {
        setOrgId(claims.orgId as string);
        setOrgLocked(true);
      } else if (orgResult && !(orgResult instanceof ListFetchError)) {
        setOrgs(orgResult);
        setOrgsRead(true);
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

  useEffect(() => { void loadOptions(); }, [loadOptions]);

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
  // nothing. In the pass where the organization changes, or where the list is
  // first asked for, even the state is the previous one, so that pass is skipped.
  // A list that is not asked for says 'truncated' too: while the permissions
  // are not known, that is no answer about the device. When their read has ended
  // without them, the link is given up as well.
  const linkedDeviceScope = useRef({ orgId, mayLinkDevice });
  useEffect(() => {
    const before = linkedDeviceScope.current;
    if (before.orgId !== orgId || before.mayLinkDevice !== mayLinkDevice) {
      linkedDeviceScope.current = { orgId, mayLinkDevice };
      return;
    }
    if (!orgId || !linkedDeviceId || (!permissions && !permissionsReadEnded)) return;
    const state = deviceOptions.state;
    const found = (state === 'ready' || state === 'truncated') && deviceOptions.options.some((d) => d.id === linkedDeviceId);
    if (!found && state !== 'truncated' && state !== 'error') return;
    setDeviceId(found ? linkedDeviceId : '');
    setPrefilledDeviceId(found ? linkedDeviceId : '');
    setDeviceLinkFailed(!found);
    setLinkedDeviceId('');
  }, [orgId, mayLinkDevice, permissions, permissionsReadEnded, linkedDeviceId, deviceOptions.state, deviceOptions.options, setLinkedDeviceId]);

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
    // A link or the header can name one that is not in the list, or not yet: nobody has seen its name.
    ...(orgLocked || orgs.some((o) => o.id === orgId) ? [] : [t('common:labels.organization')]),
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
    const pressedAt = Date.now();
    const outcome = watchOutcome();
    holdFocus();
    setSaving(true);
    setNotFound(null);
    const open = (made: CreatedTicket) => {
      ticketCreated = true;
      // The ticket is saved: the way to it must not ask about unsaved work.
      flushSync(() => setCreated(true));
      const ticket = `/tickets#${made.internalNumber ?? made.id}`;
      // The queue lists the header's organization: it goes to the ticket's own, or the ticket could not open there (#13748).
      if (orgScope.scope === 'org' && orgScope.orgId !== orgId) {
        void applyOrgSwitch(orgId, t('common:layout.org.toast.switched', { name: orgs.find((o) => o.id === orgId)?.name ?? '' }), ticket);
      } else void navigateTo(ticket);
    };
    try {
      const pickedRequester = requesters.find((option) => option.id === requesterId);
      const result = await runAction<{ data: CreatedTicket; requesterContactLinked?: boolean }>({
        request: outcome.sent(() => fetchWithAuth('/tickets', {
          method: 'POST',
          body: JSON.stringify({
            orgId,
            ...ticketDraftBody({ subject, description, categoryId, priority: priorityTouched ? priority : undefined }),
            deviceId: deviceId || undefined,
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
        })),
        errorFallback: t('createTicketPage.creationFailed'),
        successMessage: (r) => t('createTicketPage.createdToast', { number: r.data.internalNumber ?? '' }),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
        parseSuccess: (data) => requireApiAnswer(data) as { data: CreatedTicket; requesterContactLinked?: boolean },
        suppressErrorToast: outcome.suppressErrorToast,
      });
      if (result.requesterContactLinked === false) {
        showToast({ type: 'warning', message: t('requesterPicker.notLinked') });
      }
      open(result.data);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      if (!outcome.isNotKnown()) return;
      // No answer came: the list says whether the ticket was made.
      const sentTicket = {
        orgId, subject: subject.trim().slice(0, SUBJECT_MAX), description, pressedAt,
        ...(selectedForm ? { form: { name: selectedForm.name, fields: selectedForm.fields, responses: responses ?? {} } } : {}),
      };
      const answer = await checkOutcome(() => findSentTicket(sentTicket), (found) => !!(found.made || found.maybe));
      if (answer === 'gone' || answer === 'stopped') return;
      const { made, maybe } = answer?.value ?? {};
      if (made) {
        showToast({ type: 'success', message: t('createTicketPage.createdToast', { number: made.internalNumber ?? '' }) });
        open(made);
        return;
      }
      setNotFound(!answer ? t('createTicketPage.notKnown')
        : maybe ? t('createTicketPage.maybeThis', { number: maybe.internalNumber ?? '', subject: maybe.subject })
          : t('createTicketPage.notInList'));
    } finally {
      sent.current = ticketCreated;
      setSaving(false);
    }
  }, [canSubmit, checkOutcome, holdFocus, orgId, subject, description, deviceId, categoryId, priority, priorityTouched, ticketType, requesterId, requesterName, requesterEmail, saveRequesterContact, requesters, selectedForm, formValues, orgScope.scope, orgScope.orgId, orgs, t]);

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
      <fieldset ref={fieldsRef} disabled={locked} className="min-w-0 space-y-4">
      <StateRegion label={t('createTicketPage.title')} className="space-y-4">
      <PageHeader title={t('createTicketPage.title')} headingTestId="create-ticket-heading" />
      {!orgLocked && (
        <div>
          <OrgChoice
            id="ct-org"
            testId="create-ticket-org-input"
            label={t('common:labels.organization')}
            labelClassName="text-sm font-medium"
            options={orgs}
            first={{ id: '', name: t('createTicketPage.selectOrganization') }}
            value={orgId}
            // The header or the address chooses before the list is read.
            chosenName={orgsRead ? undefined : t('common:states.loading')}
            busy={!orgsRead}
            onChange={(next) => (clearedByOrgChange().length > 0 ? setAskedOrg(next) : changeOrg(next))}
            className={TICKET_FIELD_CLASS}
          />
        </div>
      )}
      {forms.length > 0 && (
        <div>
          <label className="mb-1 block text-sm font-medium" htmlFor="ct-form">{t('createTicketPage.startFromForm')}</label>
          <select
            id="ct-form"
            data-testid="create-ticket-form-picker"
            className={TICKET_FIELD_CLASS}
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
      <TicketSubjectField id="ct-subject" testId="create-ticket-subject-input" value={subject} onChange={setSubject} required={!selectedForm} />
      <TicketDescriptionField id="ct-desc" testId="create-ticket-description-input" value={description} onChange={setDescription} maxLength={DESCRIPTION_MAX} rows={5} />
      <StateRegion label={t('createTicketPage.requesterOptional')}>
        <label className="text-sm font-medium" htmlFor="ct-requester">{t('createTicketPage.requesterOptional')}</label>
        <select
          id="ct-requester"
          value={requesterId}
          onChange={(e) => { setRequesterId(e.target.value); setSaveRequesterContact(false); }}
          disabled={!orgId}
          className={TICKET_FIELD_CLASS}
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
              className={TICKET_FIELD_CLASS}
              data-testid="create-ticket-requester-name-input"
            />
            <input
              type="email"
              value={requesterEmail}
              onChange={(e) => { setRequesterEmail(e.target.value); setSaveRequesterContact(false); }}
              maxLength={255}
              placeholder={t('createTicketPage.emailOptional')}
              aria-label={t('createTicketPage.requesterEmail')}
              className={TICKET_FIELD_CLASS}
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
          <TicketCategoryField
            id="ct-cat"
            testId="create-ticket-category-input"
            failedTestId="create-ticket-categories-failed"
            value={categoryId}
            onChange={(next) => { chosen.current.categoryId = next; setCategoryId(next); }}
            read={categoryRead}
          />
        </StateRegion>
        <TicketPriorityField
          id="ct-pri"
          testId="create-ticket-priority-input"
          value={priority}
          onChange={(next) => { chosen.current.priority = next; setPriority(next); setPriorityTouched(true); }}
        />
        <div>
          <label className="text-sm font-medium" htmlFor="ct-type">{t('createTicketPage.type')}</label>
          <select
            id="ct-type"
            value={ticketType}
            onChange={(e) => { if (isTicketType(e.target.value)) setTicketType(e.target.value); }}
            className={TICKET_FIELD_CLASS}
            data-testid="create-ticket-type-input"
          >
            {TICKET_TYPE_ORDER.map((type) => (
              <option key={type} value={type}>{t(/* i18n-dynamic */ ticketTypeLabelKey(type))}</option>
            ))}
          </select>
        </div>
      </div>
      </fieldset>
      {lostAnswer.state && (
        <OutcomeNotice
          id="ct-not-known"
          state={lostAnswer.state}
          message={t('createTicketPage.notKnown')}
          onRetry={lostAnswer.retry}
          returnFocus={() => submitRef.current?.focus()}
          testId="create-ticket-not-known"
          retryTestId="create-ticket-check-again"
        />
      )}
      {notFound && <p role="alert" className="text-sm text-destructive" data-testid="create-ticket-outcome">{notFound}</p>}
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
          ref={submitRef}
          type="submit"
          disabled={created || !canSubmit}
          // Not `disabled`, which would drop the focus of whoever pressed it.
          aria-disabled={saving || undefined}
          aria-describedby={!canSubmit ? 'ct-submit-hint' : lostAnswer.state ? 'ct-not-known' : undefined}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="create-ticket-submit"
        >
          {(saving && !lostAnswer.state) || created ? t('createTicketPage.creating') : t('createTicketPage.createTicket')}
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
          items: formatList(askedOrg === null ? [] : clearedByOrgChange()),
        })}
        confirmLabel={t('createTicketPage.orgChange.confirm')}
        cancelLabel={t('createTicketPage.orgChange.keep')}
        confirmTestId="create-ticket-org-change-confirm"
        dialogTestId="create-ticket-org-change"
      />
    </form>
  );
}
