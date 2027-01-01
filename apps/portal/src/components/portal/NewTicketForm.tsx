import { withBase } from '@/lib/basePath';
import React, { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Loader2, AlertCircle, ArrowLeft } from 'lucide-react';
import { buildResponseValidator, coerceFormResponses } from '@breeze/shared';
import { portalApi, type PortalTicketForm, type TicketPriority } from '@/lib/api';
import { cn } from '@/lib/utils';
import { navigateTo } from '@/lib/navigation';
import TicketFormFields from './TicketFormFields';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT, Notice } from './ui';

const ticketSchema = z.object({
  subject: z.string().min(5, 'Title must be at least 5 characters'),
  description: z.string().min(20, 'Tell us a little more — a couple of sentences helps us help you.'),
  // Optional: only sent when the customer changed it, so server-side routing
  // rules can fill an untouched priority.
  priority: z.enum(['low', 'normal', 'high', 'urgent']).optional()
});

type TicketFormData = z.infer<typeof ticketSchema>;

const inputCls = INPUT;

/**
 * An unsent request, kept in this tab's sessionStorage so that it survives an
 * expired session: the API's 401 sends the customer to sign in, and this form
 * unmounts with their words in it. It belongs to one person at one company, ends
 * a day after the last keystroke (as long as a session lasts), and is removed
 * once sent and on Cancel. Sign-out has to remove this key too; that control
 * lives in layouts/PortalLayout.astro.
 */
const DRAFT_KEY = 'portal:new-ticket-draft';
const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** When the question whose draft it is gets no answer: ask again, for five minutes. */
const OWNER_RETRY_MS = 10_000;
const OWNER_TRIES = 30;

const draftSchema = z.object({
  /** The chosen intake form; null = the free-text form. */
  formId: z.string().nullable(),
  subject: z.string(),
  values: z.record(z.string(), z.unknown()),
  description: z.string(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']),
  priorityTouched: z.boolean()
});
const storedDraftSchema = z.object({
  userId: z.string(),
  orgId: z.string(),
  savedAt: z.number(),
  draft: draftSchema
});

type Draft = z.infer<typeof draftSchema>;
interface DraftOwner {
  userId: string;
  orgId: string;
}

function removeDraft(): void {
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    /* storage unavailable (private mode, disabled): nothing is kept */
  }
}

function writeDraft(owner: DraftOwner, draft: Draft): void {
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ...owner, savedAt: Date.now(), draft }));
  } catch {
    /* storage unavailable or full: the draft just isn't kept */
  }
}

/** This person's own, recent draft. Anything else found in its place is removed. */
function readDraft(owner: DraftOwner): Draft | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const stored = storedDraftSchema.parse(JSON.parse(raw));
    const age = Date.now() - stored.savedAt;
    if (stored.userId === owner.userId && stored.orgId === owner.orgId && age >= 0 && age <= DRAFT_MAX_AGE_MS) {
      return stored.draft;
    }
  } catch {
    /* unreadable: treated as no draft */
  }
  removeDraft();
  return null;
}

interface NewTicketFormProps {
  /** Intake forms from the page's server-side probe of /portal/tickets/forms —
   *  the same call that gates the page, so the picker never fetches a second
   *  time on the client. Empty when the MSP has published none (or the probe
   *  failed, which the page logs): the legacy free-text form shows. */
  forms: PortalTicketForm[];
}

export function NewTicketForm({ forms }: NewTicketFormProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedForm, setSelectedForm] = useState<PortalTicketForm | null>(null);
  // True once the user picks "Something else" from the grid → legacy free-text form.
  const [showLegacy, setShowLegacy] = useState(false);

  // Controlled state for the intake-form path.
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [formDescription, setFormDescription] = useState('');
  const [formPriority, setFormPriority] = useState<TicketPriority>('normal');
  // True once the customer changed the priority (or the picked form carries a
  // default). Untouched => the key is omitted from the request.
  const [formPriorityTouched, setFormPriorityTouched] = useState(false);
  const [legacyPriorityTouched, setLegacyPriorityTouched] = useState(false);

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    formState: { errors }
  } = useForm<TicketFormData>({
    resolver: zodResolver(ticketSchema),
    defaultValues: {
      priority: 'normal'
    }
  });

  // What is typed right now, as a draft; '' while nothing is. Opening a request
  // type with its defaults is not typing.
  const legacy = watch();
  let draft: Draft | null = null;
  if (selectedForm) {
    const answered = selectedForm.fields.some((f) => (formValues[f.key] ?? '') !== (f.defaultValue ?? ''));
    if (answered || formDescription.trim()) {
      draft = {
        formId: selectedForm.id,
        subject: '',
        values: formValues,
        description: formDescription,
        priority: formPriority,
        priorityTouched: formPriorityTouched
      };
    }
  } else if (legacy.subject?.trim() || legacy.description?.trim()) {
    draft = {
      formId: null,
      subject: legacy.subject ?? '',
      values: {},
      description: legacy.description ?? '',
      priority: legacy.priority ?? 'normal',
      priorityTouched: legacyPriorityTouched
    };
  }
  const typed = draft ? JSON.stringify(draft) : '';
  const typedRef = useRef(typed);
  typedRef.current = typed;

  const [draftOwner, setDraftOwner] = useState<DraftOwner | null>(null);
  const [restored, setRestored] = useState(false);
  const draftKept = useRef(false);
  // The next draft the effect below sees is the one just restored, not new typing.
  const justRestored = useRef(false);
  // Sent or cancelled: from here on nothing is kept or brought back.
  const closed = useRef(false);

  const restoreDraft = (saved: Draft) => {
    if (saved.formId === null) {
      setSelectedForm(null);
      setShowLegacy(true);
      setValue('subject', saved.subject);
      setValue('description', saved.description);
      setValue('priority', saved.priority);
      setLegacyPriorityTouched(saved.priorityTouched);
    } else {
      const form = forms.find((f) => f.id === saved.formId);
      if (!form) return; // withdrawn since
      selectForm(form);
      setFormValues(Object.fromEntries(form.fields.filter((f) => f.key in saved.values).map((f) => [f.key, saved.values[f.key]])));
      setFormDescription(saved.description);
      setFormPriority(saved.priority);
      setFormPriorityTouched(saved.priorityTouched);
    }
    justRestored.current = true;
    setRestored(true);
  };

  // Whose draft it is comes from the session itself, not from the profile cached
  // in the browser, which can still name the person who was here before. Without
  // an answer nothing is kept or shown.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const askOwner = async (triesLeft: number) => {
      const profile = await portalApi.getProfile({ redirectOnUnauthorized: false });
      if (cancelled) return;
      if (!profile.data) {
        if (profile.statusCode !== 401 && triesLeft > 1) {
          timer = setTimeout(() => void askOwner(triesLeft - 1), OWNER_RETRY_MS);
        }
        return;
      }
      const owner = { userId: profile.data.id, orgId: profile.data.orgId };
      const saved = readDraft(owner);
      // The answer can be late: what was typed meanwhile wins.
      if (saved && !typedRef.current && !closed.current) restoreDraft(saved);
      setDraftOwner(owner);
    };
    void askOwner(OWNER_TRIES);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // Once per visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!draftOwner || closed.current) return;
    if (justRestored.current) {
      // Looking at a kept draft does not extend its day; changing it does.
      justRestored.current = false;
      draftKept.current = true;
    } else if (typed) {
      writeDraft(draftOwner, JSON.parse(typed) as Draft);
      draftKept.current = true;
    } else if (draftKept.current) {
      removeDraft();
      draftKept.current = false;
    }
  }, [draftOwner, typed]);

  const closeDraft = () => {
    closed.current = true;
    removeDraft();
  };

  const onCancel = (e: MouseEvent) => {
    // Opened in another tab or window: this form, and its text, stay.
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    closeDraft();
  };

  // Legacy free-text path — unchanged behaviour from before intake forms.
  const onSubmit = async (data: TicketFormData) => {
    setIsLoading(true);
    setError(null);

    const { priority, ...rest } = data;
    const result = await portalApi.createTicket({
      ...rest,
      ...(legacyPriorityTouched && priority ? { priority } : {})
    });

    if (result.data) {
      closeDraft();
      await navigateTo(`/tickets/${result.data.id}`);
    } else {
      setError(result.error || 'We couldn\'t send your request. Nothing you typed was lost — try again.');
    }

    setIsLoading(false);
  };

  const selectForm = (form: PortalTicketForm) => {
    setSelectedForm(form);
    setShowLegacy(false);
    setRestored(false);
    setError(null);
    setFormErrors({});
    setFormDescription('');
    setFormPriority(form.defaultPriority ?? 'normal');
    setFormPriorityTouched(form.defaultPriority != null);
    const defaults: Record<string, unknown> = {};
    for (const f of form.fields) if (f.defaultValue !== undefined) defaults[f.key] = f.defaultValue;
    setFormValues(defaults);
  };

  // Back affordance → return to the card grid and clear all intake-form state.
  const backToGrid = () => {
    setSelectedForm(null);
    setShowLegacy(false);
    setRestored(false);
    setFormValues({});
    setFormErrors({});
    setFormDescription('');
    setError(null);
  };

  const submitForm = async () => {
    if (!selectedForm) return;

    // Validate client-side for inline errors before POSTing. The API re-validates
    // authoritatively — this is a UX fast-path, not the gate.
    const coerced = coerceFormResponses(selectedForm.fields, formValues);
    const parsed = buildResponseValidator(selectedForm.fields).safeParse(coerced);
    if (!parsed.success) {
      const errs: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '');
        // 'invalid_type: received undefined' on a missing required field reads badly — normalize.
        if (key && !errs[key]) {
          errs[key] =
            issue.code === 'invalid_type' && coerced[key] === undefined
              ? 'This field is required'
              : issue.message;
        }
      }
      // Guard against a silent no-op: if no issue mapped to a field key, surface a
      // generic form-level error so validation failure is never invisible.
      if (Object.keys(errs).length === 0) {
        errs.__form = 'Some responses are invalid. Please review the form and try again.';
      }
      setFormErrors(errs);
      return;
    }

    setFormErrors({});
    setIsLoading(true);
    setError(null);

    const result = await portalApi.createTicket({
      formId: selectedForm.id,
      formResponses: parsed.data as Record<string, unknown>,
      description: formDescription.trim() || undefined,
      ...(formPriorityTouched ? { priority: formPriority } : {})
    });

    if (result.data) {
      closeDraft();
      await navigateTo(`/tickets/${result.data.id}`);
    } else {
      setError(result.error || 'We couldn\'t send your request. Nothing you typed was lost — try again.');
    }

    setIsLoading(false);
  };

  const restoredNotice = restored && (
    <Notice tone="neutral" className="mt-4" data-testid="portal-ticket-draft-restored">
      We kept what you typed. Check it, then send your request.
    </Notice>
  );

  const showGrid = forms.length > 0 && !selectedForm && !showLegacy;

  return (
    <div className="max-w-2xl">
      <div className="mb-6">
        <a
          href={withBase('/tickets')}
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to tickets
        </a>
      </div>

      <div>
        {showGrid ? (
          <>
            <h2 className="font-display text-xl font-semibold text-foreground">New ticket</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Choose what you need help with, and we'll get started.
            </p>
            {/* Request types as a ruled list, like every other register in the
                portal. (State/testids still say "grid"/"card" from the earlier
                layout; the e2e selectors depend on them.) The last entry is the
                open door. */}
            <div className="mt-6 divide-y divide-border/70 border-y border-border/70">
              {forms.map((form) => (
                <button
                  key={form.id}
                  type="button"
                  onClick={() => selectForm(form)}
                  data-testid={`portal-ticket-form-card-${form.id}`}
                  className="ledger-row block w-full px-1 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="block text-sm font-semibold text-foreground">{form.name}</span>
                  {form.description && (
                    <span className="mt-0.5 block text-xs text-muted-foreground">{form.description}</span>
                  )}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setShowLegacy(true)}
                data-testid="portal-ticket-form-card-blank"
                className="ledger-row block w-full px-1 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="block text-sm font-semibold text-foreground">Something else</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  Describe your issue in your own words.
                </span>
              </button>
            </div>
          </>
        ) : selectedForm ? (
          <>
            {forms.length > 0 && (
              <button
                type="button"
                onClick={backToGrid}
                data-testid="portal-ticket-form-back"
                className="mb-4 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="h-4 w-4" />
                Back to options
              </button>
            )}
            <h2 className="font-display text-xl font-semibold text-foreground">{selectedForm.name}</h2>
            {selectedForm.description && (
              <p className="mt-1 text-sm text-muted-foreground">{selectedForm.description}</p>
            )}
            {restoredNotice}

            {/* method="post" is a pre-hydration safety net: if the island fails to
                hydrate, a native submit must never be a GET that puts what the
                customer typed in the URL / browser history / access logs (#2868).
                Once hydrated, onSubmit preventDefaults and fetch() takes over. */}
            <form
              method="post"
              onSubmit={(e) => {
                e.preventDefault();
                void submitForm();
              }}
              className="mt-6 space-y-6"
            >
              {error && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive-on-tint"
                >
                  <AlertCircle className="h-4 w-4" />
                  {error}
                </div>
              )}
              {formErrors.__form && (
                <p
                  role="alert"
                  className="text-sm text-destructive-on-tint"
                  data-testid="portal-ticket-form-error"
                >
                  {formErrors.__form}
                </p>
              )}

              <TicketFormFields
                fields={selectedForm.fields}
                values={formValues}
                errors={formErrors}
                onChange={(key, value) => setFormValues((v) => ({ ...v, [key]: value }))}
              />

              <div>
                <label htmlFor="form-description" className="block text-sm font-medium text-foreground">
                  Additional details <span className="text-muted-foreground">(optional)</span>
                </label>
                <textarea
                  id="form-description"
                  rows={4}
                  placeholder="Anything else we should know?"
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  data-testid="portal-ticket-form-description"
                  className={inputCls}
                />
              </div>

              <div>
                <label htmlFor="form-priority" className="block text-sm font-medium text-foreground">
                  Priority
                </label>
                <select
                  id="form-priority"
                  value={formPriority}
                  onChange={(e) => { setFormPriority(e.target.value as TicketPriority); setFormPriorityTouched(true); }}
                  data-testid="portal-ticket-form-priority"
                  aria-describedby="form-priority-help"
                  className={inputCls}
                >
                  {/* Labels describe the customer's situation, not an abstract
                      severity an office manager cannot calibrate. Values stay
                      low/normal/high/urgent — the API contract depends on them. */}
                  <option value="low">Low: I can still work</option>
                  <option value="normal">Normal: it slows me down</option>
                  <option value="high">High: someone cannot work</option>
                  <option value="urgent">Urgent: the whole office is down</option>
                </select>
                <p id="form-priority-help" className="mt-1 max-w-[60ch] text-xs text-muted-foreground">
                  This sets how quickly we respond. If your situation changes, say so
                  in the ticket and we will update it.
                </p>
              </div>

              <div className="flex justify-end gap-3">
                <a href={withBase('/tickets')} onClick={onCancel} className={BTN_SECONDARY}>
                  Cancel
                </a>
                <button
                  type="submit"
                  disabled={isLoading}
                  data-testid="portal-ticket-form-submit"
                  className={cn(BTN_PRIMARY)}
                >
                  {isLoading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Creating
                    </>
                  ) : (
                    'Submit ticket'
                  )}
                </button>
              </div>
            </form>
          </>
        ) : (
          <>
            {forms.length > 0 && (
              <button
                type="button"
                onClick={backToGrid}
                data-testid="portal-ticket-form-back"
                className="mb-4 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="h-4 w-4" />
                Back to options
              </button>
            )}
            <h2 className="font-display text-xl font-semibold text-foreground">New ticket</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Describe what you need — it goes straight to your IT team.
            </p>
            {restoredNotice}

            {/* method="post" is a pre-hydration safety net: if the island fails to
                hydrate, a native submit must never be a GET that puts what the
                customer typed in the URL / browser history / access logs (#2868).
                Once hydrated, react-hook-form's handleSubmit preventDefaults and
                fetch() takes over. */}
            <form method="post" onSubmit={handleSubmit(onSubmit)} className="mt-6 space-y-6">
              {error && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive-on-tint"
                >
                  <AlertCircle className="h-4 w-4" />
                  {error}
                </div>
              )}

              <div>
                <label htmlFor="subject" className="block text-sm font-medium text-foreground">
                  Title
                </label>
                <input
                  id="subject"
                  type="text"
                  placeholder="Brief summary of your issue"
                  aria-invalid={!!errors.subject}
                  aria-describedby={errors.subject ? 'subject-error' : undefined}
                  {...register('subject')}
                  className={cn(inputCls, errors.subject && 'border-destructive')}
                />
                {errors.subject && (
                  <p id="subject-error" role="alert" className="mt-1 text-sm text-destructive-on-tint">
                    {errors.subject.message}
                  </p>
                )}
              </div>

              <div>
                <label htmlFor="priority" className="block text-sm font-medium text-foreground">
                  Priority
                </label>
                {/* SSR renders the first option selected until hydration; the
                    explicit default keeps the pre-hydration HTML honest about
                    what will actually submit ('normal'). */}
                <select
                  id="priority"
                  aria-describedby="priority-help"
                  defaultValue="normal"
                  {...register('priority', { onChange: () => setLegacyPriorityTouched(true) })}
                  className={inputCls}
                >
                  {/* Labels describe the customer's situation, not an abstract
                      severity an office manager cannot calibrate. Values stay
                      low/normal/high/urgent — the API contract depends on them. */}
                  <option value="low">Low: I can still work</option>
                  <option value="normal">Normal: it slows me down</option>
                  <option value="high">High: someone cannot work</option>
                  <option value="urgent">Urgent: the whole office is down</option>
                </select>
                <p id="priority-help" className="mt-1 max-w-[60ch] text-xs text-muted-foreground">
                  This sets how quickly we respond. If your situation changes, say so
                  in the ticket and we will update it.
                </p>
              </div>

              <div>
                <label htmlFor="description" className="block text-sm font-medium text-foreground">
                  Description
                </label>
                <textarea
                  id="description"
                  rows={6}
                  placeholder="What's happening, and since when? Anything you've tried helps."
                  aria-invalid={!!errors.description}
                  aria-describedby={errors.description ? 'description-error' : undefined}
                  {...register('description')}
                  className={cn(inputCls, errors.description && 'border-destructive')}
                />
                {errors.description && (
                  <p id="description-error" role="alert" className="mt-1 text-sm text-destructive-on-tint">
                    {errors.description.message}
                  </p>
                )}
              </div>

              <div className="flex justify-end gap-3">
                <a href={withBase('/tickets')} onClick={onCancel} className={BTN_SECONDARY}>
                  Cancel
                </a>
                <button
                  type="submit"
                  disabled={isLoading}
                  className={cn(BTN_PRIMARY)}
                >
                  {isLoading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Creating
                    </>
                  ) : (
                    'Create ticket'
                  )}
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

export default NewTicketForm;
