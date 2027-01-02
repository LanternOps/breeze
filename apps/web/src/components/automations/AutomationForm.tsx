import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { useForm, useFieldArray, useFormContext, Controller, FormProvider, type Resolver } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { getEventTypeOptions } from './eventTypeOptions';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  Plus,
  Trash2,
  GripVertical,
  Clock,
  Webhook,
  Zap,
  Hand,
  Copy,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  Filter
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { isMaskedSecret } from '@/lib/redactedSecret';
import type { TriggerType } from './AutomationList';
import { type DeploymentTargetConfig, isValidIanaTimezone, MONITOR_KINDS } from '@breeze/shared';
import TimezoneSelect from '../shared/TimezoneSelect';
import { DeviceTargetSelector } from '../filters/DeviceTargetSelector';
import { targetIsOrgBound } from '../filters/orgBoundFilter';
import { targetHasOrgPicks, useOwnerChangeQuestion } from '../filters/useOwnerChangeQuestion';
import { targetFilterError } from '../filters/targetFilterCompleteness';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import ActionsEditor, {
  type Script,
  type NotificationChannel,
  type SoftwareCatalogItem,
  type ActionsEditorProps,
} from './ActionsEditor';
import { readWorkflowSelection, writeWorkflowSelection } from './alertWorkflowFilter';
import { useChannelTypeLabel } from './channelTypeLabel';
import { describeCron } from './describeCron';
import { buildActionPayload } from './automationActionPayload';
import { useFormChanged } from './useFormChanged';
import { actionParameterProblems, withActionAnswers } from './actionParameters';

const ALERT_WORKFLOW_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;

type ScriptsT = TFunction<'scripts'>;

// Module scope (not inside `createAutomationSchema`) since `ActionsEditor`
// needs it too (#5289) and none of its fields validate through `t()` — only
// the array-level `.min(1, t(...))` in `createAutomationSchema` below does.
export const actionSchema = z.object({
  type: z.enum([
    'run_script',
    'send_notification',
    'create_alert',
    'execute_command',
    'deploy_software',
    // AI agents wave 3d / #5289 monitor responses: system-managed, carries no
    // config of its own (mirrors `automationActionSchema`'s `ai_triage` arm in
    // packages/shared). The control only offers it when the parent form sets
    // `allowAiTriage` on `ActionsEditor`.
    'ai_triage'
  ]),
  scriptId: z.string().optional(),
  // The answers to what the script asks for.
  parameters: z.record(z.string(), z.unknown()).optional(),
  // Absent means "use the script's own saved default" — the default MUST
  // stay absent so an existing automation that never set this is
  // byte-identical on save (#4888).
  //
  // `'elevated'` is accepted (though the control never offers it) so a
  // stored elevated override survives an unrelated edit instead of being
  // stripped by the schema on the way through — RunContextSelect renders it
  // as a disabled option.
  runAs: z.enum(['system', 'user', 'elevated']).optional(),
  // #5128 W4 — offline behaviour for run_script / execute_command.
  // Optional here so an action loaded from a pre-#5128 automation keeps a
  // byte-identical payload until the operator actually touches the control;
  // the API defaults an absent value to 'queue'.
  whenOffline: z.enum(['queue', 'skip']).optional(),
  notificationChannelId: z.string().optional(),
  alertSeverity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
  alertMessage: z.string().optional(),
  command: z.string().optional(),
  catalogId: z.string().optional(),
  // The action as the server stored it, with the fields no control shows. It
  // travels with its row; `buildActionPayload` sends those fields back.
  stored: z.record(z.string(), z.unknown()).optional()
});

const createAutomationSchema = (t: ScriptsT, webhookSecretStored: boolean) => {
  const conditionSchema = z.object({
    type: z.enum(['site', 'group', 'os', 'tag']),
    operator: z.enum(['is', 'is_not', 'contains', 'not_contains']),
    value: z.string().min(1, t('automationForm.validation.valueRequired'))
  });

  return z.object({
    name: z.string().min(1, t('automationForm.validation.nameRequired')),
    // Ownership axis (#2133, mirrors software/PolicyForm): 'partner' =
    // partner-wide / all-orgs automation. Only surfaced on create for
    // partner-scope users (showOwnerScope); the server derives the partner
    // from the caller's own token.
    ownerScope: z.enum(['organization', 'partner']).optional(),
    description: z.string().optional(),
    triggerType: z.enum(['schedule', 'event', 'webhook', 'manual']),
    cronExpression: z.string().optional(),
    // The zone of a stored schedule; absent when there is none.
    scheduleTimezone: z.string().optional(),
    eventType: z.string().optional(),
    // #6367 W05c2: free-form, mirrors `AutomationTrigger.filter` server-side.
    // Must NOT default to `{}` — an absent value has to stay absent so a
    // loaded automation with no filter round-trips byte-identically.
    eventFilter: z.record(z.string(), z.unknown()).optional(),
    webhookSecret: z.string().optional(),
    conditions: z.array(conditionSchema).optional(),
    targetConfig: z.custom<DeploymentTargetConfig>().optional(),
    actions: z.array(actionSchema).min(1, t('automationForm.validation.actionRequired')),
    onFailure: z.enum(['stop', 'continue', 'notify']),
    notifyOnFailureChannelId: z.string().optional(),
    // The stored failure channels after the first, listed below the choice.
    otherFailureChannelIds: z.array(z.string()).optional()
  }).superRefine((values, ctx) => {
    // `TimezoneSelect` words this one beside the zone; here it holds the save back.
    if (values.triggerType === 'schedule' && values.scheduleTimezone !== undefined && !isValidIanaTimezone(values.scheduleTimezone)) {
      ctx.addIssue({ code: 'custom', path: ['scheduleTimezone'], message: 'unknown time zone' });
    }
    // The server refuses a webhook job without a secret; an empty field keeps a stored one.
    // Asterisks alone mean "the stored one" to the server, so without a stored one they are none.
    const noSecret = !values.webhookSecret?.trim() || isMaskedSecret(values.webhookSecret);
    if (values.triggerType === 'webhook' && !webhookSecretStored && noSecret) {
      ctx.addIssue({ code: 'custom', path: ['webhookSecret'], message: t('automationForm.webhook.secretNeeded') });
    }
    // Only the listed channels are told, so without one "notify" tells nobody.
    if (values.onFailure === 'notify' && !values.notifyOnFailureChannelId && !values.otherFailureChannelIds?.length) {
      ctx.addIssue({ code: 'custom', path: ['notifyOnFailureChannelId'], message: t('automationForm.validation.failureChannelRequired') });
    }
  });
};

export type AutomationFormValues = z.infer<ReturnType<typeof createAutomationSchema>>;
export type ConditionFormValues = NonNullable<AutomationFormValues['conditions']>[number];
export type ActionFormValues = AutomationFormValues['actions'][number];

type Site = { id: string; name: string };
type Group = { id: string; name: string };

type AutomationFormProps = {
  onSubmit?: (values: AutomationFormValues) => void | Promise<void>;
  /** Where Cancel leads: the list as the person left it. */
  cancelHref?: string;
  /** Told whether the form differs from what it opened with. */
  onChangedChange?: (changed: boolean) => void;
  defaultValues?: Partial<AutomationFormValues>;
  webhookUrl?: string;
  /** Whether the job has a webhook secret already. Not given: a job that opens as a webhook job has one. */
  webhookSecretStored?: boolean;
  /** The time zone the schedule runs in, shown beside it. */
  scheduleTimezone?: string;
  submitLabel?: string;
  loading?: boolean;
  sites?: Site[];
  groups?: Group[];
  scripts?: Script[];
  notificationChannels?: NotificationChannel[];
  /** The channel list was read whole: a stored channel missing from it is unknown, not just unread. */
  channelsLoaded?: boolean;
  /**
   * The channels hold every one this job may name, so a stored one that they
   * lack does not exist any more. The server then refuses every save.
   */
  channelsComplete?: boolean;
  /** Shown under each channel choice: the channel list failed to load (with Retry) or is not complete. */
  channelsNotice?: ReactNode;
  /** The script and software lists: see `ActionsEditor`. */
  actionLists?: Pick<ActionsEditorProps, 'scriptsLoaded' | 'softwareLoaded' | 'storedScripts' | 'storedSoftware' | 'scriptsNotice' | 'softwareNotice'>;
  softwareCatalog?: SoftwareCatalogItem[];
  /** Show the ownership-scope selector (create-only, partner-scope users). */
  showOwnerScope?: boolean;
  /**
   * The org that owns this automation (the org-switcher org on create, the
   * stored org on edit). Scopes the group picker: an org-owned automation can
   * only target groups of its own org. Ignored for partner-wide automations.
   */
  ownerOrgId?: string;
  /**
   * The choice of the organization, shown while the job belongs to one (create
   * only). It makes its change through `askThenChange`, which asks first when
   * picked groups or sites would be dropped.
   */
  organizationField?: (askThenChange: (change: () => void) => void) => ReactNode;
  /** Told whether the job is for all organizations. */
  onPartnerOwnedChange?: (partnerOwned: boolean) => void;
  /** Told whether the device groups the target offers could not be read. */
  onTargetReadFailedChange?: (failed: boolean) => void;
  /** Another value reads the target's lists again. */
  targetReadKey?: number;
};

const getTriggerTypeOptions = (t: ScriptsT): { value: TriggerType; label: string; description: string; icon: typeof Clock }[] => [
  {
    value: 'schedule',
    label: t('automationForm.triggerTypes.schedule.label'),
    description: t('automationForm.triggerTypes.schedule.description'),
    icon: Clock
  },
  {
    value: 'event',
    label: t('automationForm.triggerTypes.event.label'),
    description: t('automationForm.triggerTypes.event.description'),
    icon: Zap
  },
  {
    value: 'webhook',
    label: t('automationForm.triggerTypes.webhook.label'),
    description: t('automationForm.triggerTypes.webhook.description'),
    icon: Webhook
  },
  {
    value: 'manual',
    label: t('automationForm.triggerTypes.manual.label'),
    description: t('automationForm.triggerTypes.manual.description'),
    icon: Hand
  }
];

/** The event types a Job (and a hand-built flow, flows completion W01e) can trigger on. */
// The flow and automation event catalogue lives in a leaf module so the flow triggers list can use it without this form's imports.
export { getEventTypeOptions };

const getConditionTypeOptions = (t: ScriptsT) => [
  { value: 'site', label: t('common:labels.site') },
  { value: 'group', label: t('automationForm.conditionTypes.group') },
  { value: 'os', label: t('automationForm.conditionTypes.operatingSystem') },
  { value: 'tag', label: t('automationForm.conditionTypes.tag') }
];

const getOperatorOptions = (t: ScriptsT) => [
  { value: 'is', label: t('automationForm.operators.is') },
  { value: 'is_not', label: t('automationForm.operators.isNot') },
  { value: 'contains', label: t('automationForm.operators.contains') },
  { value: 'not_contains', label: t('automationForm.operators.doesNotContain') }
];

const getOnFailureOptions = (t: ScriptsT) => [
  { value: 'stop', label: t('automationForm.failure.stop.label'), description: t('automationForm.failure.stop.description') },
  { value: 'continue', label: t('automationForm.failure.continue.label'), description: t('automationForm.failure.continue.description') },
  { value: 'notify', label: t('automationForm.failure.notify.label'), description: t('automationForm.failure.notify.description') }
];

/** A simple condition that names a site or a group: it means nothing for another owner. */
const isOrgBoundCondition = (condition: { type: string; value: string }): boolean =>
  (condition.type === 'site' || condition.type === 'group') && Boolean(condition.value);

/** 32 random bytes as hex. `getRandomValues` is there on a plain-HTTP page too. */
function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The secret of the webhook. `stored`: the job has one already, and an empty field keeps it. */
function WebhookSecretField({ stored }: { stored: boolean }) {
  const { t } = useTranslation('scripts');
  const { register, watch, setValue, setFocus, formState: { errors } } = useFormContext<AutomationFormValues>();
  // Without the blanks around it, as the server keeps it.
  const secret = (watch('webhookSecret') ?? '').trim();
  // What became of the last copy, with the secret it was of: for another one it says nothing.
  const [copy, setCopy] = useState<{ secret: string; done: boolean } | null>(null);
  const error = errors.webhookSecret?.message;

  const makeOne = () => {
    setValue('webhookSecret', randomSecret(), { shouldDirty: true, shouldValidate: true });
    setFocus('webhookSecret');
  };
  const copySecret = async () => {
    setCopy(null);
    try {
      await navigator.clipboard.writeText(secret);
      setCopy({ secret, done: true });
    } catch {
      // No clipboard on a plain-HTTP page, or not allowed: the field can be copied by hand.
      setCopy({ secret, done: false });
    }
  };
  const copyText = copy?.done ? t('common:states.copied') : t('automationForm.webhook.copyFailed');

  return (
    <div className="space-y-2 pt-1">
      <label htmlFor="webhook-secret" className="text-sm font-medium">
        {t('automationForm.fields.webhookSecret')}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id="webhook-secret"
          type="text"
          autoComplete="off"
          spellCheck={false}
          aria-required={!stored}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'webhook-secret-hint webhook-secret-error' : 'webhook-secret-hint'}
          className="h-10 min-w-0 flex-1 basis-64 rounded-md border bg-background px-3 text-sm font-mono focus:outline-hidden focus:ring-2 focus:ring-ring"
          {...register('webhookSecret')}
        />
        <button type="button" onClick={makeOne} className="h-10 rounded-md border px-3 text-sm font-medium hover:bg-muted">
          {t('automationForm.webhook.makeSecret')}
        </button>
        <button
          type="button"
          onClick={() => void copySecret()}
          disabled={!secret}
          className="flex h-10 w-10 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          title={t('automationForm.webhook.copySecret')}
          aria-label={t('automationForm.webhook.copySecret')}
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <p role="status" className={cn('text-xs', copy && !copy.done ? 'text-destructive' : 'text-muted-foreground')}>
        {copy && copy.secret === secret ? copyText : ''}
      </p>
      {error && <p id="webhook-secret-error" className="text-sm text-destructive">{error}</p>}
      <p id="webhook-secret-hint" className="text-xs text-muted-foreground">
        {stored ? t('automationForm.webhook.storedSecretHint') : t('automationForm.webhook.newSecretHint')}
      </p>
    </div>
  );
}

export default function AutomationForm({
  onSubmit,
  cancelHref = '/jobs',
  onChangedChange,
  defaultValues,
  webhookUrl,
  scheduleTimezone,
  submitLabel,
  loading,
  sites = [],
  groups = [],
  scripts = [],
  notificationChannels = [],
  channelsLoaded = false,
  channelsComplete = false,
  channelsNotice,
  actionLists,
  softwareCatalog = [],
  showOwnerScope = false,
  ownerOrgId,
  organizationField,
  onPartnerOwnedChange,
  onTargetReadFailedChange,
  targetReadKey,
  webhookSecretStored: secretStored
}: AutomationFormProps) {
  const { t } = useTranslation('scripts');
  const channelTypeLabel = useChannelTypeLabel();
  const [conditionsExpanded, setConditionsExpanded] = useState(true);
  const [conditionMode, setConditionMode] = useState<'simple' | 'advanced'>(
    defaultValues?.targetConfig ? 'advanced' : 'simple'
  );
  const [automationTargetConfig, setAutomationTargetConfig] = useState<DeploymentTargetConfig>(
    defaultValues?.targetConfig ?? { type: 'all' }
  );
  // The stored target the form opened with: its filter, left as it was, saves as it is (#14360).
  const [openedTargetConfig] = useState(defaultValues?.targetConfig ?? null);
  // Why Save refused the advanced target's filter; cleared once the target changes.
  const [targetFilterMessage, setTargetFilterMessage] = useState<string | null>(null);
  // Save sits several sections below the target: each refusal brings the
  // message into view and moves focus to it (as useSecondFactorStepUp reveals its prompt).
  const targetFilterMessageRef = useRef<HTMLDivElement>(null);
  const [targetFilterRefusals, setTargetFilterRefusals] = useState(0);
  useEffect(() => {
    if (targetFilterRefusals === 0) return;
    const el = targetFilterMessageRef.current;
    if (!el) return;
    scrollWithinNearest(el, { block: 'center' });
    el.focus({ preventScroll: true });
  }, [targetFilterRefusals]);
  const changeAutomationTargetConfig = (next: DeploymentTargetConfig) => {
    setAutomationTargetConfig(next);
    setTargetFilterMessage(null);
  };

  // The server never shows a stored secret again, so the field of a job that has one is empty.
  const [opensAsWebhook] = useState(defaultValues?.triggerType === 'webhook');
  const webhookSecretStored = secretStored ?? opensAsWebhook;
  const automationSchema = useMemo(() => createAutomationSchema(t, webhookSecretStored), [t, webhookSecretStored]);
  const triggerTypeOptions = useMemo(() => getTriggerTypeOptions(t), [t]);
  const eventTypeOptions = useMemo(() => getEventTypeOptions(t), [t]);
  const conditionTypeOptions = useMemo(() => getConditionTypeOptions(t), [t]);
  const operatorOptions = useMemo(() => getOperatorOptions(t), [t]);
  const onFailureOptions = useMemo(() => getOnFailureOptions(t), [t]);
  const resolvedSubmitLabel = submitLabel ?? t('automationForm.actions.saveAutomation');

  // The rows of Simple mode stay in the form while Advanced mode hides them, and
  // are not its target: an empty one must not hold the save back there.
  const resolver: Resolver<AutomationFormValues> = (values, context, options) =>
    zodResolver(automationSchema)(
      conditionMode === 'advanced' ? { ...values, conditions: values.conditions?.filter((c) => c.value) } : values,
      context,
      options,
    );
  const methods = useForm<AutomationFormValues>({
    resolver,
    defaultValues: {
      name: '',
      description: '',
      triggerType: 'manual',
      cronExpression: '0 9 * * *',
      eventType: 'device.offline',
      webhookSecret: '',
      conditions: [],
      actions: [{ type: 'run_script' }],
      onFailure: 'stop',
      ...defaultValues
    }
  });
  const {
    register,
    handleSubmit,
    control,
    watch,
    setValue,
    formState: { errors, isSubmitting }
  } = methods;

  const {
    fields: conditionFields,
    append: appendCondition,
    remove: removeCondition
  } = useFieldArray({
    control,
    name: 'conditions'
  });

  const watchOwnerScope = watch('ownerScope');
  const partnerWide = watchOwnerScope === 'partner';
  // Selected group ids the partner-group picker does not list (an organization
  // group stored on the target): reported by DeviceTargetSelector.
  const [unavailableGroupIds, setUnavailableGroupIds] = useState<string[]>([]);
  // A device id, or an organization group's id, belongs to exactly one org, so
  // the server rejects them on a partner-wide automation (INVALID_TARGET). The
  // picker offers the partner's own groups instead; block saving a stored or
  // leftover devices target, or a groups target naming a group not among them.
  const partnerIdTargetBlocked = partnerWide
    && conditionMode === 'advanced'
    && (automationTargetConfig.type === 'devices'
      || (automationTargetConfig.type === 'groups' && unavailableGroupIds.length > 0));

  // Groups, and a filter on a site, a group or an organization, belong to one
  // owner: a change of owner clears them. Never "all devices" by itself: Save
  // waits until the person chooses again.
  const clearOrgBoundTarget = () => {
    setUnavailableGroupIds([]);
    methods.getValues('conditions')?.forEach((condition, i) => {
      if (isOrgBoundCondition(condition)) setValue(`conditions.${i}.value`, '');
    });
    if (!targetIsOrgBound(automationTargetConfig)) return;
    const cleared: DeploymentTargetConfig = automationTargetConfig.type === 'filter'
      ? { type: 'filter', filter: { operator: 'AND', conditions: [] } }
      : { type: 'groups', groupIds: [] };
    setAutomationTargetConfig(cleared);
    setTargetFilterMessage(cleared.type === 'filter' ? targetFilterError(cleared, null) : null);
  };
  const ownerChange = useOwnerChangeQuestion();
  const askThenChange = (change: () => void) => ownerChange.guard(
    targetHasOrgPicks(automationTargetConfig) || Boolean(methods.getValues('conditions')?.some(isOrgBoundCondition)),
    change,
  );
  const ownerRadio = (scope: 'organization' | 'partner') => ({
    type: 'radio' as const,
    name: 'ownerScope',
    value: scope,
    checked: watchOwnerScope === scope,
    onChange: () => askThenChange(() => setValue('ownerScope', scope, { shouldDirty: true })),
  });
  const previousOwnerScope = useRef(watchOwnerScope);
  useEffect(() => {
    if (previousOwnerScope.current === watchOwnerScope) return;
    previousOwnerScope.current = watchOwnerScope;
    clearOrgBoundTarget();
  }, [watchOwnerScope]);
  useEffect(() => onPartnerOwnedChange?.(partnerWide), [partnerWide, onPartnerOwnedChange]);

  // A script, channel or software package that belongs to one organization is
  // taken out when the job gets another one. Who owns what is remembered from
  // the lists, because the new organization's lists no longer hold it.
  const rowOwner = useRef(new Map<string, string>());
  for (const row of [...scripts, ...notificationChannels, ...softwareCatalog]) if (row.orgId) rowOwner.current.set(row.id, row.orgId);
  const previousOwnerOrg = useRef(ownerOrgId);
  useEffect(() => {
    if (previousOwnerOrg.current === ownerOrgId) return;
    previousOwnerOrg.current = ownerOrgId;
    if (!ownerOrgId) return;
    clearOrgBoundTarget();
    const foreign = (id: string | undefined) => Boolean(id) && (rowOwner.current.get(id!) ?? ownerOrgId) !== ownerOrgId;
    const values = methods.getValues();
    values.actions.forEach((action, i) => {
      if (foreign(action.scriptId)) {
        setValue(`actions.${i}.scriptId`, '');
        setValue(`actions.${i}.parameters`, {});
      }
      if (foreign(action.notificationChannelId)) setValue(`actions.${i}.notificationChannelId`, '');
      if (foreign(action.catalogId)) setValue(`actions.${i}.catalogId`, '');
    });
    if (foreign(values.notifyOnFailureChannelId)) setValue('notifyOnFailureChannelId', '');
    if (values.otherFailureChannelIds?.some(foreign)) {
      setValue('otherFailureChannelIds', values.otherFailureChannelIds.filter((id) => !foreign(id)));
    }
  }, [ownerOrgId]);
  const watchTriggerType = watch('triggerType');
  const watchEventType = watch('eventType');
  const watchCronExpression = watch('cronExpression');
  const watchOnFailure = watch('onFailure');
  const watchFailureChannelId = watch('notifyOnFailureChannelId');
  const watchOtherChannelIds = watch('otherFailureChannelIds');
  // Until the whole list is read, a channel it does not hold is named by its id alone.
  const unlistedChannel = (id: string) =>
    (channelsLoaded ? t('automationForm.notInList', { name: id }) : id);
  const firstChannelUnlisted = Boolean(watchFailureChannelId)
    && !notificationChannels.some((channel) => channel.id === watchFailureChannelId);
  // A stored zone this browser does not know: it is asked for, not replaced.
  const [asksForTimezone] = useState(
    defaultValues?.scheduleTimezone !== undefined && !isValidIanaTimezone(defaultValues.scheduleTimezone)
  );
  // A channel that was deleted keeps the server from saving the job, so one
  // without a name is listed too and can be taken off.
  const otherFailureChannels = (watchOtherChannelIds ?? [])
    .filter((id) => id !== watchFailureChannelId)
    .map((id) => ({
      id,
      name: notificationChannels.find((channel) => channel.id === id)?.name
        ?? unlistedChannel(id),
    }));

  const removedChannel = (id: string | undefined) =>
    channelsComplete && Boolean(id) && !notificationChannels.some((channel) => channel.id === id);
  const firstChannelRemoved = removedChannel(watchFailureChannelId);
  // Set when Save found a script without a value it needs; the fields then say so until it is there.
  const [parametersChecked, setParametersChecked] = useState(false);
  const allScripts = [...scripts, ...(actionLists?.storedScripts ?? [])];
  const problemsOf = (actions: ActionFormValues[]) => actionParameterProblems(actions, allScripts, t);
  const parameterProblems = parametersChecked ? problemsOf(watch('actions')) : undefined;
  /** What the server would refuse, or what would make each run fail: the field that says so, or null. */
  const heldBy = (values: AutomationFormValues): string | null => {
    const action = values.actions.findIndex((a) => a.type === 'send_notification' && removedChannel(a.notificationChannelId));
    if (action >= 0) return `action-${action}-notification-channel`;
    const [incomplete] = problemsOf(values.actions).keys();
    if (incomplete !== undefined) {
      setParametersChecked(true);
      return `action-${incomplete}-script`;
    }
    if (values.onFailure !== 'notify') return null;
    if (removedChannel(values.notifyOnFailureChannelId)) return 'automation-failure-channel';
    const other = values.otherFailureChannelIds?.find(removedChannel);
    return other ? `failure-channel-remove-${other}` : null;
  };

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  // The fields are locked until the refused save is over, and a locked one takes no focus.
  const [heldField, setHeldField] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!heldField || isLoading) return;
    document.getElementById(heldField.id)?.focus();
    setHeldField(null);
  }, [heldField, isLoading]);
  // The server refuses a groups target with no group (either owner); say so
  // before saving rather than after.
  const emptyGroupsTargetBlocked = conditionMode === 'advanced'
    && automationTargetConfig.type === 'groups'
    && (automationTargetConfig.groupIds?.length ?? 0) === 0;
  const submitDisabled = isLoading || partnerIdTargetBlocked || emptyGroupsTargetBlocked;

  const cronDescription = useMemo(() => {
    if (!watchCronExpression) return '';
    if (watchCronExpression.trim().split(/\s+/).length !== 5) return t('automationForm.cron.invalid');
    return describeCron(watchCronExpression, t) ?? watchCronExpression;
  }, [t, watchCronExpression]);

  const target = conditionMode === 'advanced' ? automationTargetConfig : null;
  const [pickerReadFailed, setPickerReadFailed] = useState(false);
  const targetReadFailed = conditionMode === 'advanced' && pickerReadFailed;
  useEffect(() => onTargetReadFailedChange?.(targetReadFailed), [targetReadFailed, onTargetReadFailedChange]);
  // An action keeps the fields of the types it was before; only those of its own type are saved.
  const formValues = watch();
  // The same holds for the trigger: a type that was tried leaves its fields behind.
  const { cronExpression, scheduleTimezone: zone, eventType, eventFilter, webhookSecret, ...common } = formValues;
  const trigger = {
    schedule: { cronExpression, zone },
    event: { eventType, eventFilter },
    webhook: { webhookSecret },
    manual: {},
  }[formValues.triggerType];
  const content = { ...common, trigger, actions: formValues.actions?.map(buildActionPayload) };
  const changedProps = useFormChanged({ values: content, target }, onChangedChange);

  const copyWebhookUrl = () => {
    if (webhookUrl) {
      navigator.clipboard.writeText(webhookUrl);
    }
  };

  return (
    <FormProvider {...methods}>
    <form
      {...changedProps}
      onSubmit={handleSubmit(async values => {
        if (conditionMode === 'advanced') {
          const message = targetFilterError(automationTargetConfig, openedTargetConfig);
          setTargetFilterMessage(message);
          if (message) {
            setTargetFilterRefusals((n) => n + 1);
            return;
          }
        }
        const held = heldBy(values);
        if (held) {
          setHeldField({ id: held });
          return;
        }
        await onSubmit?.({
          ...values,
          actions: withActionAnswers(values.actions, allScripts),
          conditions: conditionMode === 'simple' ? (values.conditions ?? []) : values.conditions,
          targetConfig: conditionMode === 'advanced' ? automationTargetConfig : undefined
        });
      }, (invalid) => {
        // The zone picker is not a native field, so it is focused by hand.
        if (invalid.scheduleTimezone) document.getElementById('automation-timezone')?.focus();
        // A closed section would hide the message, and what is wrong.
        if (invalid.conditions) setConditionsExpanded(true);
      })}
      className="rounded-lg border bg-card p-6 shadow-xs"
    >
      {/* What is typed while a save is on the way would not be in it, and the page leaves after it. */}
      <fieldset disabled={isLoading} className="min-w-0 space-y-6">
      {/* Ownership scope — partner-scope creators only (#2133) */}
      {showOwnerScope && (
        <fieldset className="space-y-2 rounded-md border p-4" data-testid="automation-owner">
          <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
            {t('automationForm.scope.title')}
          </legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              {...ownerRadio('partner')}
              data-testid="automation-owner-partner"
            />
            {t('automationForm.scope.allOrganizations')}{' '}
            <span className="text-muted-foreground">{t('automationForm.scope.partnerWide')}</span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              {...ownerRadio('organization')}
              data-testid="automation-owner-org"
            />
            {organizationField ? t('flows:flowEditor.owner.oneOrganization') : t('automationForm.scope.organizationOnly')}
          </label>
          {!partnerWide && organizationField?.(askThenChange)}
        </fieldset>
      )}
      {!showOwnerScope && organizationField?.(askThenChange)}

      {/* Basic Information */}
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="automation-name" className="text-sm font-medium">
            {t('automationForm.fields.name')}
          </label>
          <input
            id="automation-name"
            placeholder={t('automationForm.placeholders.name')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('name')}
          />
          {errors.name && <p className="text-sm text-destructive">{errors.name.message}</p>}
        </div>

        <div className="space-y-2 md:col-span-2">
          <label htmlFor="automation-description" className="text-sm font-medium">
            {t('common:labels.description')}
          </label>
          <textarea
            id="automation-description"
            placeholder={t('automationForm.placeholders.description')}
            rows={2}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring resize-none"
            {...register('description')}
          />
        </div>
      </div>

      {/* Trigger Builder */}
      <div className="rounded-md border bg-muted/20 p-4">
        <h3 className="text-sm font-semibold mb-4">{t('automationForm.sections.trigger')}</h3>
        <div className="space-y-4">
          <Controller
            name="triggerType"
            control={control}
            render={({ field }) => (
              <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
                {triggerTypeOptions.map(opt => {
                  const Icon = opt.icon;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => field.onChange(opt.value)}
                      className={cn(
                        'flex flex-col items-start gap-2 rounded-lg border p-4 text-left transition',
                        field.value === opt.value
                          ? 'border-primary bg-primary/10'
                          : 'border-input bg-background hover:bg-muted'
                      )}
                    >
                      <Icon className="h-5 w-5 text-muted-foreground" />
                      <div>
                        <p className="text-sm font-medium">{opt.label}</p>
                        <p className="text-xs text-muted-foreground">{opt.description}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          />

          {/* Schedule Config */}
          {watchTriggerType === 'schedule' && (
            <div className="mt-4 space-y-3 rounded-md border bg-background p-4">
              <div className="space-y-2">
                <label htmlFor="cron-expression" className="text-sm font-medium">
                  {t('automationForm.fields.cronExpression')}
                </label>
                <input
                  id="cron-expression"
                  placeholder="0 9 * * *"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm font-mono focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('cronExpression')}
                />
                {cronDescription && (
                  <p className="text-sm text-muted-foreground">{cronDescription}</p>
                )}
                {asksForTimezone ? (
                  <Controller
                    name="scheduleTimezone"
                    control={control}
                    render={({ field }) => (
                      <div className="space-y-1">
                        <label htmlFor="automation-timezone" className="text-sm font-medium">{t('automationForm.fields.scheduleTimezone')}</label>
                        <TimezoneSelect
                          id="automation-timezone"
                          testId="automation-timezone-select"
                          label={t('automationForm.fields.scheduleTimezone')}
                          value={field.value ?? ''}
                          onChange={field.onChange}
                        />
                      </div>
                    )}
                  />
                ) : scheduleTimezone && (
                  <p className="text-sm text-muted-foreground" data-testid="automation-schedule-timezone">
                    {t('automationForm.cron.timezone', { timezone: scheduleTimezone })}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <span className="text-xs text-muted-foreground">{t('automationForm.cron.quickPresets')}</span>
                <button
                  type="button"
                  onClick={() => setValue('cronExpression', '*/15 * * * *')}
                  className="rounded border px-2 py-0.5 text-xs hover:bg-muted"
                >
                  {t('automationForm.cron.presets.everyFifteenMin')}
                </button>
                <button
                  type="button"
                  onClick={() => setValue('cronExpression', '0 * * * *')}
                  className="rounded border px-2 py-0.5 text-xs hover:bg-muted"
                >
                  {t('automationForm.cron.presets.everyHour')}
                </button>
                <button
                  type="button"
                  onClick={() => setValue('cronExpression', '0 9 * * *')}
                  className="rounded border px-2 py-0.5 text-xs hover:bg-muted"
                >
                  {t('automationForm.cron.presets.dailyNine')}
                </button>
                <button
                  type="button"
                  onClick={() => setValue('cronExpression', '0 9 * * 1-5')}
                  className="rounded border px-2 py-0.5 text-xs hover:bg-muted"
                >
                  {t('automationForm.cron.presets.weekdaysNine')}
                </button>
                <button
                  type="button"
                  onClick={() => setValue('cronExpression', '0 0 * * 0')}
                  className="rounded border px-2 py-0.5 text-xs hover:bg-muted"
                >
                  {t('automationForm.cron.presets.weeklySunday')}
                </button>
              </div>
            </div>
          )}

          {/* Event Config */}
          {watchTriggerType === 'event' && (
            <div className="mt-4 space-y-2 rounded-md border bg-background p-4">
              <label htmlFor="event-type" className="text-sm font-medium">
                {t('automationForm.fields.eventType')}
              </label>
              <select
                id="event-type"
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('eventType')}
              >
                {/* A stored event type the list does not offer stays selectable, so opening and saving cannot drop it. */}
                {watchEventType && !eventTypeOptions.some(opt => opt.value === watchEventType) && (
                  <option value={watchEventType}>{watchEventType}</option>
                )}
                {eventTypeOptions.map(opt => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Alert workflow filter (#6367 W05c2): typed severity/kind
              restriction for `alert.triggered` — shown whenever that event
              type is selected, independent of trigger type, matching the
              matcher's own `eventType`-only gating. */}
          {watch('eventType') === 'alert.triggered' && (
            <div className="mt-4 space-y-3 rounded-md border bg-background p-4" data-testid="workflow-filter">
              <p className="text-xs text-muted-foreground">{t('automationForm.alertWorkflow.hint')}</p>
              {(['severity', 'kind'] as const).map((dimension) => {
                const selected = readWorkflowSelection(
                  watch('eventFilter') as Record<string, unknown> | undefined,
                  dimension,
                );
                const options: readonly string[] = dimension === 'kind' ? MONITOR_KINDS : ALERT_WORKFLOW_SEVERITIES;
                return (
                  <fieldset key={dimension} className="rounded border p-3">
                    <legend className="px-1 text-xs font-medium text-muted-foreground">
                      {t(/* i18n-dynamic */ `automationForm.alertWorkflow.${dimension}`)}
                    </legend>
                    <div className="flex flex-wrap gap-3">
                      {options.map((value) => (
                        <label key={value} className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            data-testid={`workflow-${dimension}-${value}`}
                            checked={selected.includes(value)}
                            onChange={(event) => {
                              const values = event.target.checked
                                ? [...selected, value]
                                : selected.filter((v) => v !== value);
                              setValue(
                                'eventFilter',
                                writeWorkflowSelection(watch('eventFilter') as Record<string, unknown> | undefined, dimension, values),
                                { shouldDirty: true },
                              );
                            }}
                          />
                          {t(/* i18n-dynamic */ `monitoring:${dimension === 'kind' ? 'kinds' : 'severities'}.${value}`)}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                );
              })}
            </div>
          )}

          {/* Webhook Config */}
          {watchTriggerType === 'webhook' && (
            <div className="mt-4 space-y-2 rounded-md border bg-background p-4">
              <label className="text-sm font-medium">{t('automationForm.fields.webhookUrl')}</label>
              {webhookUrl ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={webhookUrl}
                    className="h-10 flex-1 rounded-md border bg-muted/50 px-3 text-sm font-mono"
                  />
                  <button
                    type="button"
                    onClick={copyWebhookUrl}
                    className="flex h-10 w-10 items-center justify-center rounded-md border hover:bg-muted"
                    title={t('automationForm.actions.copyUrl')}
                  >
                    <Copy className="h-4 w-4" />
                  </button>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t('automationForm.webhook.generatedAfterSaving')}
                </p>
              )}
              <WebhookSecretField stored={webhookSecretStored} />
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <HelpCircle className="h-3 w-3" />
                {t('automationForm.webhook.postHint')}
              </p>
            </div>
          )}

          {/* Manual - No additional config */}
          {watchTriggerType === 'manual' && (
            <div className="mt-4 rounded-md border bg-background p-4">
              <p className="text-sm text-muted-foreground">
                {t('automationForm.manual.hint')}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Device Targeting */}
      <div className="rounded-md border bg-muted/20 p-4">
        <button
          type="button"
          onClick={() => setConditionsExpanded(!conditionsExpanded)}
          className="flex w-full items-center justify-between"
        >
          <div>
            <h3 className="text-sm font-semibold">{t('automationForm.sections.deviceTargeting')}</h3>
            <p className="text-xs text-muted-foreground">{t('automationForm.sections.deviceTargetingDescription')}</p>
          </div>
          {conditionsExpanded ? (
            <ChevronUp className="h-5 w-5 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-5 w-5 text-muted-foreground" />
          )}
        </button>

        {conditionsExpanded && (
          <div className="mt-4 space-y-4">
            <div className="flex items-center gap-2 mb-3">
              <span className="text-xs font-medium text-muted-foreground">{t('automationForm.fields.mode')}</span>
              <div className="flex rounded-md border">
                <button
                  type="button"
                  onClick={() => { setConditionMode('simple'); setTargetFilterMessage(null); }}
                  className={cn(
                    'px-3 py-1 text-xs font-medium rounded-l-md transition',
                    conditionMode === 'simple' ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'
                  )}
                >
                  {t('automationForm.modes.simple')}
                </button>
                <button
                  type="button"
                  onClick={() => { setConditionMode('advanced'); setTargetFilterMessage(null); }}
                  className={cn(
                    'px-3 py-1 text-xs font-medium rounded-r-md transition',
                    conditionMode === 'advanced' ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'
                  )}
                >
                  <Filter className="h-3 w-3 inline mr-1" />
                  {t('automationForm.modes.advanced')}
                </button>
              </div>
            </div>

            {conditionMode === 'simple' ? (
              <div className="space-y-3">
                {conditionFields.map((field, index) => {
                  const valueError = errors.conditions?.[index]?.value?.message;
                  const valueErrorId = `automation-condition-${index}-value-error`;
                  return (
                  <div key={field.id} className="rounded-md border bg-background p-3">
                  <div className="flex items-center gap-2">
                    <GripVertical className="h-4 w-4 text-muted-foreground cursor-move" />
                    <select
                      className="h-9 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      {...register(`conditions.${index}.type`)}
                    >
                      {conditionTypeOptions.map(opt => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <select
                      className="h-9 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      {...register(`conditions.${index}.operator`)}
                    >
                      {operatorOptions.map(opt => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <input
                      placeholder={t('automationForm.placeholders.value')}
                      aria-label={t('automationForm.placeholders.value')}
                      aria-invalid={valueError ? true : undefined}
                      aria-describedby={valueError ? valueErrorId : undefined}
                      data-testid={`automation-condition-${index}-value`}
                      className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      {...register(`conditions.${index}.value`)}
                    />
                    <button
                      type="button"
                      onClick={() => removeCondition(index)}
                      className="flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted text-destructive"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                  {valueError && (
                    <p id={valueErrorId} role="alert" data-testid={valueErrorId} className="mt-2 text-sm text-destructive">{valueError}</p>
                  )}
                  </div>
                  );
                })}

                <button
                  type="button"
                  onClick={() => appendCondition({ type: 'site', operator: 'is', value: '' })}
                  className="inline-flex items-center gap-1 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground hover:bg-muted"
                >
                  <Plus className="h-4 w-4" />
                  {t('automationForm.actions.addCondition')}
                </button>
              </div>
            ) : (
              <>
                <DeviceTargetSelector
                  key={targetReadKey}
                  onReadFailedChange={setPickerReadFailed}
                  value={automationTargetConfig}
                  onChange={changeAutomationTargetConfig}
                  modes={['all', 'groups', 'filter']}
                  showPreview={true}
                  orgId={partnerWide ? undefined : ownerOrgId}
                  groupOwnerScope={partnerWide ? 'partner' : 'organization'}
                  onUnavailableGroupsChange={setUnavailableGroupIds}
                  executionTarget
                />
                {partnerIdTargetBlocked && (
                  <div
                    role="alert"
                    data-testid="automation-target-partner-blocked"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
                  >
                    {t('automationForm.partnerTargetBlocked')}
                  </div>
                )}
                {targetFilterMessage && (
                  <div
                    role="alert"
                    data-testid="automation-target-filter-incomplete"
                    ref={targetFilterMessageRef}
                    tabIndex={-1}
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {targetFilterMessage}
                  </div>
                )}
                {emptyGroupsTargetBlocked && (
                  <div
                    role="alert"
                    data-testid="automation-target-groups-empty"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
                  >
                    {t('automationForm.groupsTargetEmpty')}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Actions Builder (#5289: extracted into ActionsEditor, shared with the monitor editor's Respond/Escalate cards) */}
      <div className="space-y-4">
        <div>
          <h3 className="text-sm font-semibold">{t('automationForm.sections.actions')}</h3>
          <p className="text-xs text-muted-foreground">{t('automationForm.sections.actionsDescription')}</p>
        </div>
        <ActionsEditor
          name="actions"
          minItems={1}
          scripts={scripts}
          notificationChannels={notificationChannels}
          channelsLoaded={channelsLoaded}
          channelsNotice={channelsNotice}
          holdsRemovedChannels={channelsComplete}
          parameterProblems={parameterProblems}
          {...actionLists}
          softwareCatalog={softwareCatalog}
        />
      </div>

      {/* On Failure Behavior */}
      <div className="rounded-md border bg-muted/20 p-4">
        <h3 className="text-sm font-semibold">{t('automationForm.sections.onFailure')}</h3>
        <p className="mb-4 mt-1 text-xs text-muted-foreground" data-testid="automation-failed-step-meaning">
          {t('automationForm.failure.meaning')}
        </p>
        <Controller
          name="onFailure"
          control={control}
          render={({ field }) => (
            <div className="grid gap-3 sm:grid-cols-3">
              {onFailureOptions.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => field.onChange(opt.value)}
                  className={cn(
                    'flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition',
                    field.value === opt.value
                      ? 'border-primary bg-primary/10'
                      : 'border-input bg-background hover:bg-muted'
                  )}
                >
                  <p className="text-sm font-medium">{opt.label}</p>
                  <p className="text-xs text-muted-foreground">{opt.description}</p>
                </button>
              ))}
            </div>
          )}
        />

        {watchOnFailure === 'notify' && (
          <div className="mt-4 space-y-2">
            <label htmlFor="automation-failure-channel" className="text-sm font-medium">{t('automationForm.fields.failureNotificationChannel')}</label>
            <select
              id="automation-failure-channel"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              data-testid="automation-failure-channel"
              aria-invalid={Boolean(errors.notifyOnFailureChannelId) || firstChannelRemoved}
              aria-describedby={errors.notifyOnFailureChannelId || firstChannelRemoved ? 'automation-failure-channel-error' : undefined}
              {...register('notifyOnFailureChannelId')}
              // Controlled: the channels arrive after the stored choice does.
              value={watchFailureChannelId ?? ''}
            >
              <option value="">{t('automationForm.placeholders.selectChannel')}</option>
              {firstChannelUnlisted && (
                <option value={watchFailureChannelId}>
                  {unlistedChannel(watchFailureChannelId ?? '')}
                </option>
              )}
              {notificationChannels.map(channel => (
                <option key={channel.id} value={channel.id}>
                  {channel.name} ({channelTypeLabel(channel.type)})
                </option>
              ))}
            </select>
            {(errors.notifyOnFailureChannelId || firstChannelRemoved) && (
              <p id="automation-failure-channel-error" data-testid="automation-failure-channel-error" className="text-sm text-destructive">
                {firstChannelRemoved ? t('automationForm.channels.removedFailure') : errors.notifyOnFailureChannelId?.message}
              </p>
            )}
            {channelsNotice}
            {otherFailureChannels.length > 0 && (
              <div className="space-y-1 text-sm" data-testid="automation-other-failure-channels">
                <p className="text-xs text-muted-foreground">{t('automationForm.failure.notify.alsoNotified')}</p>
                <ul className="space-y-1">
                  {otherFailureChannels.map(({ id, name }) => (
                    <li key={id} className="flex items-center gap-2">
                      <span>{name}</span>
                      {removedChannel(id) && <span className="text-destructive">{t('automationForm.channels.removedOther')}</span>}
                      <button
                        type="button"
                        id={`failure-channel-remove-${id}`}
                        aria-label={t('automationForm.failure.notify.removeChannel', { name })}
                        onClick={() =>
                          setValue('otherFailureChannelIds', (watchOtherChannelIds ?? []).filter((other) => other !== id), { shouldDirty: true })
                        }
                        className="flex h-7 w-7 items-center justify-center rounded-md text-destructive hover:bg-muted"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Form Actions */}
      <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
        {/* A link, so that the page's unsaved-edits guard asks about it like about any other. */}
        <a
          href={cancelHref}
          onClick={(event) => claimSamePageHashClick(event)}
          className="flex h-11 w-full items-center justify-center rounded-md border bg-background text-sm font-medium text-foreground transition hover:bg-muted sm:w-auto sm:px-6"
        >
          {t('common:actions.cancel')}
        </a>
        <button
          type="submit"
          disabled={submitDisabled}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto sm:px-6"
        >
          {isLoading ? t('common:states.saving') : resolvedSubmitLabel}
        </button>
      </div>
      </fieldset>
    </form>
    {ownerChange.question}
    </FormProvider>
  );
}
