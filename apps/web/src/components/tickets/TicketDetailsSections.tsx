import { useId, useRef, useState, type ReactNode } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { formatDate, formatDateTime } from '@/lib/dateTimeFormat';
import { formatMinutes } from '../../lib/timeFormat';
import TicketTimeBilling, { type BillingReadState } from './TicketTimeBilling';
import TicketApprovalRail from './TicketApprovalRail';
import TicketPartsCard from './TicketPartsCard';
import TicketLinksCard from './TicketLinksCard';
import TicketTypeChip from './TicketTypeChip';
import TicketTagEditor from './TicketTagEditor';
import TicketInvoiceAction from './TicketInvoiceAction';
import TicketInvoiceLinks from './TicketInvoiceLinks';
import { usePermissions } from '../../lib/permissions';
import ReadFailedLine from '../shared/ReadFailedLine';
import { MissingValue } from '../shared/states/MissingValue';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { TICKET_TYPE_ORDER, isTicketType, ticketTypeLabelKey, type TicketType } from './ticketType';
import { ticketSourceLabel } from './ticketSourceLabel';
import type { TicketDetail } from './ticketConfig';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';

interface SectionProps {
  id: string;
  title: string;
  /** The one fact worth reading without opening the section. */
  fact?: string | null;
  hidden?: boolean;
  children: ReactNode;
}

/** Closed by default; the summary line carries its key fact. Native
 *  <details> keeps the content mounted, so its loads and counts still run. */
function DetailsSection({ id, title, fact, hidden, children }: SectionProps) {
  return (
    <details className="group border-t" data-testid={`ticket-details-${id}`} hidden={hidden}>
      <summary
        className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 py-2 text-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
        data-testid={`ticket-details-${id}-summary`}
      >
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
        <span className="font-medium">{title}</span>
        {fact && <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground">{fact}</span>}
      </summary>
      <div className="pb-3 pl-5">{children}</div>
    </details>
  );
}

interface Props {
  ticket: TicketDetail;
  merged: boolean;
  canEdit: boolean;
  /** Without tickets:write the fields are text. */
  canWrite: boolean;
  categories: Array<{ id: string; name: string }>;
  /** Given when the categories could not be read: the row then says so, with a Retry. */
  onReadCategoriesAgain?: () => unknown;
  currencyCode?: string;
  onTypeChange: (ticketType: TicketType) => void;
  onCategoryChange: (categoryId: string | null) => void;
  /** A promise, where there is one, ends when the save is answered, also when it was refused. */
  onFieldSave: (patch: Record<string, unknown>) => void | Promise<void>;
}

const FIELD = 'rounded-md border bg-background px-2 py-1 text-xs';

/** A day that was sent: its save is under way, or it ended without it (refused, or no answer came). */
interface SentDay { day: string; waiting: boolean }

/**
 * While a year is typed, each of its digits makes a whole date (0002-06-15), so
 * nothing is saved until the field is left or Enter is pressed. Escape takes the
 * saved date back. Read from the field and not from state: only the field knows
 * that a date is half typed (`badInput`), which its value shows as no date.
 * A date that is not saved yet is unsaved work: reload, Back and closing ask, also
 * while its save is under way; a step to another ticket asks only for one that is not on its way.
 * One that could not be saved stays, with Retry.
 */
function DueDateField({ saved, disabled, onSave }: { saved: string; disabled: boolean; onSave: (day: string | null) => void | Promise<void> }) {
  const { t } = useTranslation('tickets');
  const errorId = useId();
  /** null: nothing typed since the last save. */
  const [typed, setTyped] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [sent, setSent] = useState<SentDay | null>(null);
  // The save went through: from here on the ticket says which day it is.
  if (sent && !sent.waiting && sent.day === saved) setSent(null);
  const failed = sent !== null && !sent.waiting && sent.day !== saved;
  const current = sent?.day ?? saved;
  const input = useRef<HTMLInputElement>(null);
  useUnsavedGuard(() => {
    const field = input.current;
    return !!field && !field.disabled && (field.validity.badInput || field.value !== saved);
  }, t('settings:partnerSettingsPage.unsavedConfirm'),
  // Its save is not lost with the field: when it is refused, the message names the ticket.
  () => wanted.current !== null && wanted.current.day === input.current?.value && !input.current.validity.badInput);

  /** The newest day to send, null while no save is under way. With the save it was picked with:
   *  this field can be gone by then, and the page shows another ticket. */
  const wanted = useRef<{ day: string; onSave: typeof onSave } | null>(null);
  // One save at a time: the next day goes out after the answer to the one before, so a
  // slow answer to an older day is never the last word, neither here nor on the server.
  const sendWanted = (next: { day: string; onSave: typeof onSave }) => {
    void Promise.resolve(next.onSave(next.day || null)).finally(() => {
      if (wanted.current && wanted.current.day !== next.day) { sendWanted(wanted.current); return; }
      wanted.current = null;
      setSent({ day: next.day, waiting: false });
    });
  };
  const send = (day: string) => {
    const underWay = wanted.current !== null;
    wanted.current = { day, onSave };
    setSent({ day, waiting: true });
    if (!underWay) sendWanted(wanted.current);
  };

  const save = (field: HTMLInputElement, again = false) => {
    const day = field.value;
    const year = Number(day.split('-')[0]);
    if (field.validity.badInput || (day !== '' && day !== current && (year < 2000 || year > 9999))) {
      setRefused(true);
      return;
    }
    setTyped(null);
    setRefused(false);
    // The day that failed goes out again when it is picked again or with Enter, not by passing through the field.
    if (day !== current || (failed && (again || typed !== null))) send(day);
  };

  return (
    <>
      <input
        ref={input}
        type="date"
        data-testid="ticket-workbench-due"
        aria-label={t('ticketWorkbench.dueDate')}
        aria-invalid={refused || undefined}
        aria-describedby={refused || failed ? errorId : undefined}
        // Without it the year takes six digits.
        max="9999-12-31"
        value={typed ?? current}
        onChange={(e) => { setTyped(e.target.value); setRefused(false); }}
        onBlur={(e) => save(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save(e.currentTarget, true);
          if (e.key !== 'Escape') return;
          const field = e.currentTarget;
          if (typed === null && !refused && !failed && !field.validity.badInput) return;
          // This Escape is used up: the page would leave the field, and the next one the ticket.
          e.preventDefault();
          // By hand: to React a half-typed date and no date are the same value.
          field.value = failed ? saved : current;
          if (failed) setSent(null);
          setTyped(null);
          setRefused(false);
        }}
        disabled={disabled}
        className={FIELD}
      />
      {failed && !disabled && (
        <button
          type="button"
          // It goes with its press: the focus stays at the date.
          onClick={() => { input.current?.focus(); setTyped(null); setRefused(false); send(sent.day); }}
          aria-describedby={errorId}
          className="ml-2 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted pointer-coarse:min-h-11"
          data-testid="ticket-workbench-due-retry"
        >
          {t('common:actions.retry')}
        </button>
      )}
      <p id={errorId} role="alert" className="text-xs text-destructive-ink" data-testid="ticket-workbench-due-error">
        {refused ? t('ticketWorkbench.dueDateRefused') : failed && t('ticketWorkbench.dueDateNotSaved')}
      </p>
    </>
  );
}

/**
 * The ticket's record, one click away: properties, time and billing (with
 * Create invoice), parts, approvals and related tickets.
 */
export default function TicketDetailsSections({ ticket, merged, canEdit, canWrite, categories, onReadCategoriesAgain, currencyCode, onTypeChange, onCategoryChange, onFieldSave }: Props) {
  const { t } = useTranslation('tickets');
  // Time & billing and parts are partner-only on the API: their sections are
  // hidden outright for an organization-scope token (#13578).
  const orgScope = useIsOrganizationScope();
  const { can } = usePermissions();
  const canInvoice = can('invoices', 'write');
  const [loggedMinutes, setLoggedMinutes] = useState<number | null>(null);
  // Held with its ticket: a state reported for the earlier ticket counts as loading.
  const [billingRead, setBillingRead] = useState<{ ticketId: string; state: BillingReadState } | null>(null);
  const [partCount, setPartCount] = useState<number | null>(null);
  const [linkCount, setLinkCount] = useState<number | null>(null);
  const [approvals, setApprovals] = useState<{ available: boolean; pending: number }>({ available: true, pending: 0 });

  const type = ticket.ticketType ?? 'incident';
  // The row stays after a Retry that found no category, with the keyboard focus in it.
  const categoriesFailed = useRef(false);
  if (onReadCategoriesAgain) categoriesFailed.current = true;
  const categoryName = ticket.categoryId ? categories.find((c) => c.id === ticket.categoryId)?.name ?? null : null;
  const propertiesFact = [t(/* i18n-dynamic */ ticketTypeLabelKey(type)), categoryName].filter(Boolean).join(' · ');

  return (
    <div data-testid="ticket-details">
      <DetailsSection id="properties" title={t('ticketFocus.details.properties')} fact={propertiesFact}>
        <dl className="space-y-2.5 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">{t('ticketWorkbench.typeLabel')}</dt>
            <dd className="mt-0.5">
              {canEdit ? (
                <select
                  value={type}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (!isTicketType(next) || next === type) return;
                    onTypeChange(next);
                  }}
                  className={`${FIELD} font-medium text-foreground`}
                  data-testid="ticket-workbench-type"
                  aria-label={t('ticketWorkbench.typeLabel')}
                >
                  {TICKET_TYPE_ORDER.map((option) => (
                    <option key={option} value={option}>{t(/* i18n-dynamic */ ticketTypeLabelKey(option))}</option>
                  ))}
                </select>
              ) : (
                <TicketTypeChip type={ticket.ticketType} testId="ticket-workbench-type-chip" />
              )}
            </dd>
          </div>
          {(categories.length > 0 || categoriesFailed.current) && (
            <div>
              <dt className="text-xs text-muted-foreground">{t('ticketWorkbench.categoryLabel')}</dt>
              <dd className="mt-0.5">
                {canWrite && categories.length > 0 ? <select
                  value={ticket.categoryId ?? ''}
                  onChange={(e) => {
                    const categoryId = e.target.value || null;
                    if (categoryId === (ticket.categoryId ?? null)) return;
                    onCategoryChange(categoryId);
                  }}
                  className={`${FIELD} max-w-full text-foreground`}
                  disabled={merged}
                  data-testid="ticket-workbench-category"
                  aria-label={t('ticketWorkbench.categoryLabel')}
                >
                  <option value="">{t('ticketWorkbench.noCategory')}</option>
                  {ticket.categoryId && !categories.some((category) => category.id === ticket.categoryId) && (
                    <option value={ticket.categoryId}>{t('ticketWorkbench.currentCategory')}</option>
                  )}
                  {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
                </select> : (
                  <span data-testid="ticket-workbench-category-value">
                    {ticket.categoryId ? categoryName ?? t('ticketWorkbench.currentCategory') : t('ticketWorkbench.noCategory')}
                  </span>
                )}
                <ReadFailedLine
                  label={t('ticketWorkbench.categoryLabel')}
                  message={canEdit ? t('ticketWorkbench.categoriesNotRead') : t('ticketWorkbench.categoryNameNotRead')}
                  onReadAgain={categories.length > 0 ? undefined : onReadCategoriesAgain}
                  testId="ticket-workbench-categories-failed"
                />
              </dd>
            </div>
          )}
          <div>
            <dt className="text-xs text-muted-foreground">{t('ticketWorkbench.tags.label')}</dt>
            <dd className="mt-0.5">
              {!canWrite && !ticket.tags?.length ? <MissingValue reason="none" /> : <TicketTagEditor
                data-testid="ticket-workbench-tags"
                value={ticket.tags ?? []}
                max={20}
                disabled={!canEdit}
                onChange={(tags) => onFieldSave({ tags })}
              />}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('ticketWorkbench.dueDate')}</dt>
            <dd className="mt-0.5">
              {canWrite ? <DueDateField
                key={ticket.id}
                saved={ticket.dueDate?.slice(0, 10) ?? ''}
                onSave={(day) => onFieldSave({ dueDate: day && new Date(day).toISOString() })}
                disabled={merged}
              /> : (
                <span data-testid="ticket-workbench-due-value">
                  {/* A due date is a day, stored as midnight UTC: the same day in every time zone. */}
                  {ticket.dueDate ? formatDate(ticket.dueDate, { timeZone: 'UTC' }) : <MissingValue reason="none" />}
                </span>
              )}
            </dd>
          </div>
          <div className="flex gap-6">
            <div>
              <dt className="text-xs text-muted-foreground">{t('ticketWorkbench.source')}</dt>
              <dd>{ticketSourceLabel(ticket.source, t)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('common:labels.createdAt')}</dt>
              <dd>{formatDateTime(ticket.createdAt)}</dd>
            </div>
          </div>
        </dl>
      </DetailsSection>

      <DetailsSection
        id="billing"
        title={t('ticketTimeBilling.title')}
        fact={loggedMinutes === null ? null : t('ticketFocus.details.logged', { time: formatMinutes(loggedMinutes) })}
        hidden={orgScope}
      >
        <TicketTimeBilling ticketId={ticket.id} readOnly={merged} embedded onTotalMinutesChange={setLoggedMinutes} onBillingReadChange={(ticketId, state) => setBillingRead({ ticketId, state })} />
        {!merged && canInvoice && (
          <div className="mt-3">
            {/* Keyed: its left-out amounts belong to one ticket. */}
            <TicketInvoiceAction key={ticket.id} ticketId={ticket.id} billingRead={billingRead?.ticketId === ticket.id ? billingRead.state : 'loading'} />
          </div>
        )}
        {/* "Create invoice" lists them itself. It asks for its own permission; its route refuses an organization. */}
        {!orgScope && (merged || !canInvoice) && <TicketInvoiceLinks key={ticket.id} ticketId={ticket.id} />}
      </DetailsSection>

      <DetailsSection
        id="parts"
        title={t('ticketPartsCard.title')}
        fact={partCount === null ? null : t('ticketFocus.details.partCount', { count: partCount })}
        hidden={orgScope}
      >
        <TicketPartsCard ticketId={ticket.id} orgId={ticket.orgId} currencyCode={currencyCode} readOnly={merged} canWrite={canWrite} embedded onCountChange={setPartCount} />
      </DetailsSection>

      <DetailsSection
        id="approvals"
        title={t('ticketFocus.details.approvals')}
        fact={approvals.pending > 0 ? t('ticketFocus.details.pendingApprovals', { count: approvals.pending }) : null}
        hidden={!approvals.available}
      >
        <div className="space-y-3">
          <TicketApprovalRail ticketId={ticket.id} readOnly={merged} onAvailabilityChange={setApprovals} />
        </div>
      </DetailsSection>

      <DetailsSection
        id="related"
        title={t('ticketLinks.title')}
        fact={linkCount === null ? null : t('ticketFocus.details.linkCount', { count: linkCount })}
      >
        <TicketLinksCard key={ticket.id} ticketId={ticket.id} orgId={ticket.orgId} ticketType={ticket.ticketType} canWrite={canEdit} embedded onCountChange={setLinkCount} />
      </DetailsSection>
    </div>
  );
}
