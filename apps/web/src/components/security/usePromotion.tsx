import { useEffect, useRef, useState, type JSX } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { promoteToIncident, type CreateIncidentInput } from '../../lib/incidents';
import { usePermissions } from '../../lib/permissions';
import { ActionError, handleActionError } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';

const DIALOG = '[role="dialog"]';

export interface PromotionRequest {
  /** The row's id in its list. */
  id: string;
  threat: string | null | undefined;
  device: string | null | undefined;
  /** A function is called once the person has confirmed, for what is read only then. */
  input: CreateIncidentInput | (() => Promise<CreateIncidentInput>);
  /** After the incident was created, or refused because there is one already: then without an id. */
  onDone?: (incidentId: string | null) => void;
}

/** What this page knows of a finding's incident; null for nothing. */
export type PromotionState = { state: 'sending' } | { state: 'created'; incidentId: string } | { state: 'exists' } | null;

export interface PromotionActionProps {
  /** Built for the name of the control, and again when the button is pressed. */
  request: () => PromotionRequest;
  id: string;
  /** The incident the server already links to this finding. */
  incidentId?: string | null;
}

/**
 * "Promote to incident" of the EDR lists. It asks first, and then the row links
 * to the incident. `prefix` starts the test ids: `<prefix>-promote-<id>`,
 * `<prefix>-promoted-<id>`, `<prefix>-already-promoted-<id>`.
 */
export function usePromotion(prefix: string): {
  renderAction: (props: PromotionActionProps) => JSX.Element | null;
  /** Opens the question, for a place that draws its own control: a menu entry. */
  ask: (request: PromotionRequest) => void;
  stateOf: (id: string) => PromotionState;
  dialog: JSX.Element | null;
} {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  // What POST /incidents asks for.
  const canPromote = can('alerts', 'write');
  const [question, setQuestion] = useState<PromotionRequest | null>(null);
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const [created, setCreated] = useState<ReadonlyMap<string, string>>(new Map());
  // The server says that there is an incident, not which one.
  const [conflicts, setConflicts] = useState<ReadonlySet<string>>(new Set());
  // The finding whose button had the focus when its incident was there: what replaces the button takes it.
  // A row and the drawer over it both draw the finding, so the place counts too: its dialog, or null for none.
  const handOver = useRef<{ id: string; dialog: Element | null } | null>(null);
  const takeOver = (id: string) => (element: HTMLElement | null) => {
    const from = handOver.current;
    if (element && from?.id === id && element.closest(DIALOG) === from.dialog && document.activeElement === document.body) element.focus();
  };
  useEffect(() => {
    handOver.current = null;
  }, [created, conflicts]);
  const buttonGoes = (id: string) => {
    const button = document.activeElement;
    if (button?.getAttribute('data-testid') === `${prefix}-promote-${id}`) handOver.current = { id, dialog: button.closest(DIALOG) };
  };

  const promote = async ({ id, input, onDone }: PromotionRequest) => {
    setSending((ids) => new Set(ids).add(id));
    let incidentId: string | null | undefined;
    try {
      const incident = await promoteToIncident(typeof input === 'function' ? await input() : input, {
        errorFallback: t('securityOtherEdr.promoteFailed'),
        suppressErrorToast: (status) => status === 409,
      });
      buttonGoes(id);
      setCreated((ids) => new Map(ids).set(id, incident.id));
      showToast({
        type: 'success',
        message: t('securityPromotion.created'),
        action: { label: t('securityPromotion.open'), onClick: () => void navigateTo(`/incidents/${incident.id}`) },
      });
      incidentId = incident.id;
    } catch (err) {
      if (err instanceof ActionError && err.status === 409) {
        buttonGoes(id);
        setConflicts((ids) => new Set(ids).add(id));
        incidentId = null;
      } else handleActionError(err, t('securityOtherEdr.promoteFailed'));
    } finally {
      setSending((ids) => new Set([...ids].filter((other) => other !== id)));
    }
    if (incidentId !== undefined) onDone?.(incidentId);
  };

  const stateOf = (id: string): PromotionState => {
    const incidentId = created.get(id);
    if (incidentId) return { state: 'created', incidentId };
    if (conflicts.has(id)) return { state: 'exists' };
    return sending.has(id) ? { state: 'sending' } : null;
  };

  const ask = (request: PromotionRequest) => {
    if (canPromote && stateOf(request.id) === null) setQuestion(request);
  };

  const targetOf = ({ threat, device }: PromotionRequest) =>
    t('threatActionDialog.target', {
      threat: threat || t('threatActionDialog.unknownThreat'),
      device: device || t('threatActionDialog.unknownDevice'),
    });

  const renderAction = ({ request, id, incidentId }: PromotionActionProps) => {
    const incident = incidentId ?? created.get(id);
    if (incident) {
      return (
        <a
          ref={takeOver(id)}
          href={`/incidents/${incident}`}
          data-testid={`${prefix}-promoted-${id}`}
          onClick={(event) => event.stopPropagation()}
          aria-label={t('securityPromotion.openNamed', { target: targetOf(request()) })}
          className="text-xs font-medium text-primary hover:underline"
        >
          {t('securityPromotion.open')}
        </a>
      );
    }
    if (conflicts.has(id)) {
      return (
        <span ref={takeOver(id)} tabIndex={-1} data-testid={`${prefix}-already-promoted-${id}`} className="text-xs text-muted-foreground">
          {t('securityOtherEdr.alreadyPromoted')}
        </span>
      );
    }
    if (!canPromote) return null;
    const busy = sending.has(id);
    return (
      <button
        type="button"
        data-testid={`${prefix}-promote-${id}`}
        onClick={(event) => {
          event.stopPropagation();
          if (!busy) setQuestion(request());
        }}
        // Not `disabled`: the question returns the focus here.
        aria-disabled={busy}
        aria-label={t('securityPromotion.promoteNamed', { target: targetOf(request()) })}
        className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
      >
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        {t('securityOtherEdr.promoteToIncident')}
      </button>
    );
  };

  const dialog = question && (
    <ConfirmDialog
      open
      variant="warning"
      onClose={() => setQuestion(null)}
      onConfirm={() => {
        setQuestion(null);
        void promote(question);
      }}
      title={t('securityPromotion.title')}
      message={t('securityPromotion.message')}
      confirmLabel={t('securityPromotion.confirm')}
      confirmTestId="promotion-confirm"
      dialogTestId="promotion-dialog"
    >
      <p className="wrap-break-word text-sm">
        {targetOf(question)}
      </p>
    </ConfirmDialog>
  );

  return { renderAction, ask, stateOf, dialog };
}
