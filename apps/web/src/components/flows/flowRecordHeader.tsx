import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { flowWebhookTriggerOf, type FlowDetailDto, type FlowStatus, type FlowSummaryDto, type FlowValidationResult } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { BreadcrumbItem } from '../layout/Breadcrumbs';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import type { ObjectAction } from '../shared/list/types';
import { recordAction, type RecordAction, type RecordHeaderSpec } from '../shared/record';
import { FlowRefusalBanner } from './FlowUsageMeter';

/** What the record shows: the flow, with the validation its own read returned. */
export type FlowRecord = FlowDetailDto & { validation: FlowValidationResult };

/** The 409 `flow_has_history` body: the conversion that blocks a delete, when one exists. */
export type DeleteHistory = { automationId: string | null };

export const FLOWS_HREF = '/flows';

export const hasWebhook = (flow: FlowDetailDto): boolean => flowWebhookTriggerOf(flow.definition) !== null && flow.webhook !== null;

const STATUS_ROLE: Record<FlowStatus, StatusPillRole> = { draft: 'neutral', enabled: 'success', paused: 'warning', disabled: 'neutral' };

export function flowBreadcrumbs(t: TFunction<'flows'>, flow: FlowRecord): BreadcrumbItem[] {
  return [{ label: t('flows:title'), href: FLOWS_HREF, linkLabel: t('flows:detail.back') }, { label: flow.name }];
}

export interface FlowHeaderOptions {
  /** The Flows list's actions: they say which grant and which status each one needs. */
  registry: ReadonlyArray<ObjectAction<FlowSummaryDto, unknown>>;
  canWrite: boolean;
  /** False on a partner-wide flow the viewer may not change: neither Edit nor Delete. */
  ownerAllowsChange: boolean;
  onEnable(): void;
  onRunNow(): void;
  onDisable(): void;
  onDelete(): void;
  /** The enable that just ran cleared the webhook secret (#10270). */
  secretInvalidated: boolean;
  onOpenWebhook(): void;
  /** Opens the chat the flow was created in; null when it is not the viewer's to open. */
  onOpenChat: (() => void) | null;
  deleteHistory: DeleteHistory | null;
}

/** What the flow record's header says and offers. */
export function flowHeader(t: TFunction<'flows'>, flow: FlowRecord, options: FlowHeaderOptions): RecordHeaderSpec<FlowRecord> {
  return {
    title: flow.name,
    testIds: { title: 'flow-name', breadcrumbLink: 'flow-back' },
    identity: [{ label: t('flows:flowRecord.slug'), value: flow.slug, mono: true, testId: 'flow-slug' }],
    status: { label: t(/* i18n-dynamic */ `flows:status.${flow.status}`), role: STATUS_ROLE[flow.status] },
    scope: { orgId: flow.orgId, partnerWide: flow.ownerScope === 'partner' },
    facts: flowFacts(t, flow, options.onOpenChat),
    banners: flowBanners(t, flow, options),
    aside:
      options.canWrite && options.ownerAllowsChange ? (
        // A link beside the primary action, for every status: it opens the editor and never disables the flow.
        <a
          className="inline-flex min-h-9 items-center rounded-md border bg-background px-4 py-2 text-sm font-medium hover:bg-muted"
          href={`/flows/${flow.id}/edit`}
          data-testid="flow-edit"
        >
          {t('flows:detail.edit')}
        </a>
      ) : null,
    actions: flowActions(t, options),
  };
}

/**
 * Enable, Disable and Delete draft are the list's actions, with what only the
 * record knows added. Their `run` is the record's: the list disables at once
 * and deletes through the bulk endpoint, while the record asks first and
 * explains on the page why a draft can no longer be deleted.
 */
function flowActions(t: TFunction<'flows'>, options: FlowHeaderOptions): RecordAction<FlowRecord>[] {
  const surfaces: Array<'record'> = ['record'];
  const listed = (id: string): ObjectAction<FlowRecord, unknown> => {
    const action = options.registry.find((a) => a.id === id);
    if (!action) throw new Error(`The Flows list has no action "${id}"`);
    return action;
  };
  return [
    recordAction(listed('enable'), {
      label: t('flows:actions.enable'),
      surfaces,
      primary: true,
      testId: 'flow-enable',
      confirm: 'none',
      // The server refuses enable while the flow shadows a Job: the Job's Switch
      // takes it live. A switched or reverted conversion enables normally.
      visibleFor: (f) => f.convertedFrom?.state !== 'shadow' && f.status !== 'enabled',
      run: async () => options.onEnable(),
    }),
    {
      id: 'run_now',
      label: t('flows:actions.runNow'),
      permission: 'automations:write',
      appliesTo: () => true,
      visibleFor: (f) => f.status === 'enabled' && (f.definition.version === 2 || f.definition.trigger.type === 'manual'),
      surfaces,
      primary: true,
      testId: 'flow-run-now',
      run: async () => options.onRunNow(),
    },
    recordAction(listed('disable'), {
      label: t('flows:actions.disable'),
      surfaces,
      testId: 'flow-disable',
      confirm: 'warning',
      confirmation: 'own',
      visibleFor: (f) => f.status === 'enabled' || f.status === 'paused',
      run: async () => options.onDisable(),
    }),
    recordAction(listed('delete_draft'), {
      label: t('flows:detail.delete'),
      surfaces,
      testId: 'flow-delete',
      confirmation: 'own',
      // Never published and never moved from a Job.
      visibleFor: (f) =>
        options.ownerAllowsChange && f.status === 'draft' && f.enabledPublicationSeq === null && f.convertedFrom === null,
      run: async () => options.onDelete(),
    }),
  ];
}

function flowFacts(t: TFunction<'flows'>, flow: FlowRecord, onOpenChat: (() => void) | null): ReactNode[] {
  // A moved flow's description ends with the generated "Moved from Job X"
  // line; the banner says it with a link, so drop the duplicate.
  const description = flow.convertedFrom
    ? flow.description?.replace(/(?:^|\n+)Moved from Job [^\n]*$/, '').trim() ?? null
    : flow.description;
  const createdInChat = t('flows:detail.createdInChat');
  const facts: ReactNode[] = [
    t('flows:detail.version', { version: flow.definitionVersion }),
    t('flows:step.tier', { tier: flow.effectiveTier }),
    formatDateTime(flow.updatedAt),
    ...(flow.aiSessionId
      ? [
          onOpenChat ? (
            <button type="button" className={ENTITY_LINK_CLASS} onClick={onOpenChat} data-testid="flow-open-chat">
              {createdInChat}
            </button>
          ) : (
            createdInChat
          ),
        ]
      : []),
  ];
  return [
    // Two elements: a width limit on the `basis-full` one would let the facts stand beside it.
    ...(description
      ? [
          <div className="basis-full">
            <p className="max-w-2xl whitespace-pre-line text-sm text-muted-foreground">{description}</p>
          </div>,
        ]
      : []),
    ...facts.map((fact) => <span className="text-xs text-muted-foreground">{fact}</span>),
  ];
}

const NOTICE =
  'flex flex-wrap items-center gap-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200';
const JOB_LINK = 'font-medium text-primary hover:underline';
const jobHref = (automationId: string): string => `/jobs#convert-${automationId}`;

function flowBanners(t: TFunction<'flows'>, flow: FlowRecord, options: FlowHeaderOptions): ReactNode[] {
  const { convertedFrom, lastAdmissionRefusal } = flow;
  const { secretInvalidated, onOpenWebhook, deleteHistory } = options;
  const banners = [
    convertedFrom && (
      <p className="text-sm text-muted-foreground" data-testid="flow-moved-from">
        {t('flows:detail.movedFromJob')}{' '}
        <a href={jobHref(convertedFrom.automationId)} className={JOB_LINK}>
          {convertedFrom.name}
        </a>
        {convertedFrom.state === 'reverted' && (
          <span className="ml-2 text-xs" data-testid="flow-moved-from-reverted">{t('flows:detail.movedFromJobReverted')}</span>
        )}
      </p>
    ),
    convertedFrom?.state === 'shadow' && (
      <p className="text-sm text-muted-foreground" data-testid="flow-shadowing-notice">
        {t('flows:detail.shadowingNotice', { name: convertedFrom.name })}{' '}
        <a href={jobHref(convertedFrom.automationId)} className={JOB_LINK}>
          {t('flows:detail.shadowingLink')}
        </a>
      </p>
    ),
    flow.status === 'paused' && flow.pausedReason && (
      <p className="text-sm text-amber-700 dark:text-amber-400" data-testid="flow-paused-reason">
        {t(/* i18n-dynamic */ `flows:status.pausedReason.${flow.pausedReason}`)}
      </p>
    ),
    lastAdmissionRefusal && <FlowRefusalBanner refusal={lastAdmissionRefusal} />,
    secretInvalidated && (
      <div role="status" className={NOTICE} data-testid="flow-webhook-secret-invalidated">
        <span>{t('flows:enable.webhookSecretInvalidated')}</span>
        {hasWebhook(flow) && (
          <button
            type="button"
            className="rounded border border-current px-2 py-0.5 text-xs"
            data-testid="flow-webhook-secret-invalidated-open"
            onClick={onOpenWebhook}
          >
            {t('flows:webhook.secret.create')}
          </button>
        )}
      </div>
    ),
    deleteHistory && (
      <div role="alert" className={NOTICE} data-testid="flow-delete-has-history">
        <span>{t('flows:detail.deleteHasHistory')}</span>
        {deleteHistory.automationId && (
          <a href={jobHref(deleteHistory.automationId)} className="font-medium underline" data-testid="flow-delete-has-history-link">
            {t('flows:detail.deleteHasHistoryLink')}
          </a>
        )}
      </div>
    ),
  ];
  // With its gaps: the header keys a banner by its place, so a notice is not drawn anew when one above it goes away.
  return banners.some(Boolean) ? banners : [];
}
