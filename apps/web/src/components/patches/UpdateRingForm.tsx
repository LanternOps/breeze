import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useForm, useFieldArray, Controller, type UseFormRegisterReturn } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Plus, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import RingAppRulesSection, { type RingAppRule } from './RingAppRulesSection';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Switch } from '../shared/Switch';
import ReadFailed from '../shared/ReadFailed';
import { loadErrorFromThrown, type LoadError } from '../shared/states';
import type { RingFeatureUpdates, RingHeldCount } from './UpdateRingList';
import { PATCH_SEVERITY_CHIP } from './patchChips';
import RingWithoutPolicyNote from './RingWithoutPolicyNote';

/** A Windows release token like 25H2. Mirrors the API's ringFeatureUpdatesSchema. */
const RELEASE_TOKEN = /^\d{2}H[12]$/i;

/** The form keeps the pin fields flat so switching modes never loses typed values. */
type FeatureUpdatesFormValue = {
  mode: RingFeatureUpdates['mode'];
  product: 'windows-11' | 'windows-10';
  targetVersion: string;
};

function featureUpdatesToForm(value: RingFeatureUpdates | undefined): FeatureUpdatesFormValue {
  if (value?.mode === 'pin') {
    return { mode: 'pin', product: value.product, targetVersion: value.targetVersion };
  }
  return { mode: value?.mode ?? 'block', product: 'windows-11', targetVersion: '' };
}

function featureUpdatesToApi(value: FeatureUpdatesFormValue): RingFeatureUpdates {
  if (value.mode === 'pin') {
    return { mode: 'pin', product: value.product, targetVersion: value.targetVersion.trim().toUpperCase() };
  }
  return { mode: value.mode };
}

/** `ringOrder`'s upper bound — shared by the schema and the new-ring default. */
const MAX_RING_ORDER = 100;

function makeRingSchema(t: TFunction<'patches'>) {
  const categoryRuleSchema = z.object({
    category: z.string().min(1, t('updateRingForm.validation.selectCategory')),
    autoApprove: z.boolean(),
    autoApproveSeverities: z.array(z.enum(['critical', 'important', 'moderate', 'low'])).optional(),
    autoApproveUnrated: z.boolean().optional(),
    deferralDaysOverride: z.coerce.number().int().min(0).max(365).nullable().optional(),
  });

  const ringAutoApproveFormSchema = z.object({
    enabled: z.boolean(),
    severities: z.array(z.enum(['critical', 'important', 'moderate', 'low'])),
    deferralDays: z.coerce.number().int().min(0).max(365),
    thirdPartyApps: z.boolean(),
    // Always a concrete number in the form (pre-filled from the ring hold);
    // null "inherit" is an API-writer concept, mirroring deferralDaysOverride.
    thirdPartyDeferralDays: z.coerce.number().int().min(0).max(365),
    // Opt-in: also auto-approve patches with no severity rating (#3758). Always
    // a concrete boolean in the form (unlike the API's optional-for-merge
    // shape) — the form always has an explicit checked/unchecked state.
    autoApproveUnrated: z.boolean(),
  }).superRefine((data, ctx) => {
    if (data.enabled && data.severities.length === 0 && !data.thirdPartyApps) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['severities'],
        message: t('updateRingForm.validation.selectSeverityOrThirdParty'),
      });
    }
  });

  return z.object({
    name: z.string().min(1, t('updateRingForm.validation.nameRequired')),
    description: z.string().optional(),
    ringOrder: z.coerce.number().int().min(0).max(MAX_RING_ORDER),
    // Fallback hold for category overrides that don't set their own. Kept in sync
    // with the default rule's hold on submit (see onSubmit transform below) so it
    // never surfaces as an orphaned "deferral" field in the UI.
    deferralDays: z.coerce.number().int().min(0).max(365),
    deadlineDays: z.coerce.number().int().min(0).max(365).nullable().optional(),
    gracePeriodHours: z.coerce.number().int().min(0).max(168),
    // Ring-owned approval gate (#1317): the default rule of the approval policy.
    autoApprove: ringAutoApproveFormSchema,
    categoryRules: z.array(categoryRuleSchema).optional(),
    // Outcome switches (#14129 §8.5): hold a version that keeps failing, and put the
    // previous version back when an update removes the app. Both default on.
    holdFailingVersions: z.boolean(),
    restorePreviousOnMissing: z.boolean(),
    // Per-app block / pin rules (#8187): the ring owns them now. The API
    // (ringAppRulesSchema) rejects duplicates by canonical key and surfaces
    // that as a save error; the editor itself dedupes on add.
    appRules: z
      .array(
        z.object({
          source: z.string().min(1),
          packageId: z.string().min(1),
          displayName: z.string().optional(),
          action: z.enum(['block', 'pin']),
          pinnedVersion: z.string().optional(),
        }),
      )
      .max(200)
      .superRefine((rules, ctx) => {
        if (rules.some((rule) => rule.action === 'pin' && !rule.pinnedVersion?.trim())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: t('ringAppRules.pinnedApplicationsNeedAVersion'),
          });
        }
      }),
    // Windows feature releases: block (default) | allow | pin to one release.
    // Flat in the form; onSubmit maps it to the API's discriminated shape.
    featureUpdates: z
      .object({
        mode: z.enum(['block', 'allow', 'pin']),
        product: z.enum(['windows-11', 'windows-10']),
        targetVersion: z.string(),
      })
      .superRefine((value, ctx) => {
        if (value.mode === 'pin' && !RELEASE_TOKEN.test(value.targetVersion.trim())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['targetVersion'],
            message: t('updateRingForm.featureUpdates.validation.release'),
          });
        }
      }),
  });
}

type RingSchema = ReturnType<typeof makeRingSchema>;
/** What onSubmit receives: the form values with featureUpdates in the API shape. */
export type UpdateRingFormValues = Omit<z.infer<RingSchema>, 'featureUpdates'> & { featureUpdates: RingFeatureUpdates };

/** Defaults arrive from the API, which may omit the third-party fields (older
 *  rings) or send `thirdPartyDeferralDays: null` meaning "inherit the ring
 *  hold". Both are normalized to concrete form values in `initialValues`. */
export type UpdateRingFormDefaults = Partial<Omit<UpdateRingFormValues, 'autoApprove' | 'appRules' | 'featureUpdates'>> & {
  appRules?: RingAppRule[];
  featureUpdates?: RingFeatureUpdates;
  autoApprove?: Partial<Omit<UpdateRingFormValues['autoApprove'], 'thirdPartyDeferralDays'>> & {
    thirdPartyDeferralDays?: number | null;
  };
};

type UpdateRingFormProps = {
  onSubmit?: (values: UpdateRingFormValues) => void | Promise<void>;
  onCancel?: () => void;
  defaultValues?: UpdateRingFormDefaults;
  submitLabel?: string;
  loading?: boolean;
  /** When editing, surfaces the blast radius of a change. */
  usage?: { deviceCount?: number; usedByPolicy?: boolean };
  /**
   * Rollout orders of the rings that already exist. A new ring (no
   * `defaultValues.ringOrder`) defaults to one past the highest (#9565).
   */
  existingRingOrders?: number[];
  /** Called with whether the form differs from its starting values (#12305). */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Counts the pending patches with no release date that these unsaved settings
   * would hold forever (#13079); null when the count is not known. Only for a
   * ring that exists: a new one has no devices yet.
   */
  previewHeld?: (values: UpdateRingFormValues) => Promise<RingHeldCount>;
};

const HELD_PREVIEW_DEBOUNCE_MS = 500;

/** What a submit sends: the parsed form values in the API's shape. */
function toRingValues(values: z.output<RingSchema>): UpdateRingFormValues {
  // The default rule's hold doubles as the ring's legacy fallback
  // `deferralDays` (the orphaned top-level field is gone from the UI). A
  // disabled default rule is "manual", so it must not persist a stale hold.
  const hold = values.autoApprove.enabled ? values.autoApprove.deferralDays : 0;
  return {
    ...values,
    deferralDays: hold,
    autoApprove: { ...values.autoApprove, deferralDays: hold },
    featureUpdates: featureUpdatesToApi(values.featureUpdates),
  };
}

/** The settings the held count depends on, or null when no rule holds a patch after its release. */
function heldPreviewSettings(values: UpdateRingFormValues): string | null {
  const holds =
    values.deferralDays > 0 ||
    (values.categoryRules ?? []).some((rule) => rule.autoApprove && (rule.deferralDaysOverride ?? 0) > 0);
  if (!holds) return null;
  const { deferralDays, autoApprove, categoryRules, appRules, featureUpdates } = values;
  return JSON.stringify({ deferralDays, autoApprove, categoryRules, appRules, featureUpdates });
}

/** max(existing order) + 1, clamped to the schema range; 0 with no rings. */
function nextRingOrder(existingRingOrders: readonly number[] | undefined): number {
  const orders = (existingRingOrders ?? []).filter((order) => Number.isFinite(order));
  if (orders.length === 0) return 0;
  return Math.min(Math.max(...orders) + 1, MAX_RING_ORDER);
}

type Severity = 'critical' | 'important' | 'moderate' | 'low';

// `value` must match the category strings the agent emits (see the agent's
// classifyWindowsUpdateCategory) so the approval evaluator's category rules
// actually match. Note 'definitions' is plural to match the agent; the
// evaluator also canonicalizes legacy singular 'definition' rules.
// 'third_party_app' is deliberately absent: third-party app updates are governed
// by the ring-level toggle below (the API rejects a category rule for them).
const categoryOptions = [
  { value: 'security', labelKey: 'updateRingForm.categories.security' },
  { value: 'feature', labelKey: 'updateRingForm.categories.feature' },
  { value: 'firmware', labelKey: 'updateRingForm.categories.firmware' },
  { value: 'driver', labelKey: 'updateRingForm.categories.driver' },
  { value: 'definitions', labelKey: 'updateRingForm.categories.definitions' },
];

const severityOptions: { value: Severity; labelKey: string; active: string }[] = [
  { value: 'critical', labelKey: 'updateRingForm.severities.critical', active: PATCH_SEVERITY_CHIP.critical },
  { value: 'important', labelKey: 'updateRingForm.severities.important', active: PATCH_SEVERITY_CHIP.important },
  { value: 'moderate', labelKey: 'updateRingForm.severities.moderate', active: PATCH_SEVERITY_CHIP.moderate },
  { value: 'low', labelKey: 'updateRingForm.severities.low', active: PATCH_SEVERITY_CHIP.low },
];

const inputClass =
  'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const labelClass = 'text-xs font-medium text-muted-foreground';

/** A switch styled toggle that is a real checkbox underneath (keeps `toBeChecked`
 *  semantics and reuses the app's primary-fill selected-state vocabulary). */
function ApproveToggle({
  checked,
  field,
  testId,
  t,
}: {
  checked: boolean;
  field: UseFormRegisterReturn;
  testId?: string;
  t: TFunction<'patches'>;
}) {
  return (
    <label className="inline-flex cursor-pointer select-none items-center gap-2 text-sm">
      <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
        <input
          type="checkbox"
          {...field}
          data-testid={testId}
          aria-label={t('updateRingForm.approveToggle.ariaLabel')}
          className="peer sr-only"
        />
        <span className="absolute inset-0 rounded-full bg-muted transition-colors peer-checked:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-1" />
        <span className="pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-white shadow-xs transition-transform peer-checked:translate-x-4" />
      </span>
      <span className={cn('font-medium', checked ? 'text-foreground' : 'text-muted-foreground')}>
        {checked ? t('updateRingForm.approveToggle.autoApprove') : t('updateRingForm.approveToggle.manual')}
      </span>
    </label>
  );
}

/** A plain labelled switch (ApproveToggle's label is fixed to Auto-approve / Manual). */
function OutcomeSwitch({
  label,
  description,
  checked,
  onToggle,
  testId,
}: {
  label: string;
  description: string;
  checked: boolean;
  onToggle: () => void;
  testId: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-md border bg-muted/30 p-4">
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
      </div>
      <Switch checked={checked} onToggle={onToggle} testId={testId} ariaLabel={label} />
    </div>
  );
}

function SeverityChips({
  selected,
  onToggle,
  testIdPrefix,
  labelledById,
  t,
}: {
  selected: Severity[];
  onToggle: (s: Severity) => void;
  testIdPrefix?: string;
  /** Id of the visible label so the button group has an accessible name. */
  labelledById?: string;
  t: TFunction<'patches'>;
}) {
  return (
    <div role="group" aria-labelledby={labelledById} className="flex flex-wrap gap-1.5">
      {severityOptions.map((sev) => {
        const active = selected.includes(sev.value);
        return (
          <button
            key={sev.value}
            type="button"
            aria-pressed={active}
            data-testid={testIdPrefix ? `${testIdPrefix}-${sev.value}` : undefined}
            onClick={() => onToggle(sev.value)}
            className={cn(
              'rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
              active
                ? sev.active
                : 'border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground'
            )}
          >
            {t(/* i18n-dynamic */ sev.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

function HoldField({ field, testId, t }: { field: UseFormRegisterReturn; testId?: string; t: TFunction<'patches'> }) {
  // Derive the input id from the (unique) field path so the label associates
  // correctly even though HoldField is rendered for the default rule and once
  // per category override.
  const id = `hold-${field.name}`;
  return (
    <div className="shrink-0">
      <label htmlFor={id} className={labelClass}>{t('updateRingForm.holdAfterRelease')}</label>
      <div className="mt-1.5 flex items-center gap-2">
        <input
          id={id}
          type="number"
          min={0}
          max={365}
          {...field}
          data-testid={testId}
          className="h-10 w-20 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <span className="text-xs text-muted-foreground">{t('updateRingForm.days')}</span>
      </div>
    </div>
  );
}

/** Asks before a closing ring editor throws away unsaved input (#12305). A
 *  warning, not destructive: nothing saved is removed. Render it beside the
 *  editor's Dialog, not inside it, so its Escape does not also reach the editor. */
export function DiscardRingChangesDialog(props: { open: boolean; onClose: () => void; onConfirm: () => void }) {
  const { t } = useTranslation('patches');
  return (
    <ConfirmDialog
      {...props}
      variant="warning"
      title={t('updateRingForm.discardChanges.title')}
      message={t('updateRingForm.discardChanges.message')}
      confirmLabel={t('updateRingForm.discardChanges.confirm')}
      confirmTestId="discard-ring-changes-confirm"
      dialogTestId="discard-ring-changes-dialog"
    />
  );
}

export default function UpdateRingForm({
  onSubmit,
  onCancel,
  defaultValues,
  submitLabel,
  loading,
  usage,
  existingRingOrders,
  onDirtyChange,
  previewHeld,
}: UpdateRingFormProps) {
  const { t } = useTranslation('patches');
  const ringSchema = useMemo(() => makeRingSchema(t), [t]);
  // Normalize incoming defaults: legacy category rules can carry a null
  // `deferralDaysOverride` (meaning "inherit the ring hold"). We resolve that to
  // the current inherited number up front so every override row shows a real
  // value instead of a blank field. Note: this pins a previously-inheriting
  // override to a concrete hold, so re-saving converts inherit -> explicit.
  const initialValues = useMemo<Partial<z.input<RingSchema>>>(() => {
    const merged = {
      name: '',
      description: '',
      ringOrder: nextRingOrder(existingRingOrders),
      deferralDays: 0,
      deadlineDays: null,
      gracePeriodHours: 4,
      autoApprove: { enabled: false, severities: [], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: 0, autoApproveUnrated: false },
      categoryRules: [],
      appRules: [],
      holdFailingVersions: true,
      restorePreviousOnMissing: true,
      featureUpdates: undefined as RingFeatureUpdates | undefined,
      ...defaultValues,
    } satisfies UpdateRingFormDefaults;
    const inheritedHold = merged.autoApprove?.deferralDays ?? merged.deferralDays ?? 0;
    // A ring saved before the third-party gate existed has no `thirdPartyApps`,
    // and a null third-party hold means "inherit" — resolve both to concrete
    // values so the controls are never blank/uncontrolled.
    const aa = merged.autoApprove ?? {};
    const mergedAutoApprove = {
      enabled: false,
      severities: [],
      deferralDays: inheritedHold,
      thirdPartyApps: false,
      autoApproveUnrated: false,
      ...aa,
      thirdPartyDeferralDays: aa.thirdPartyDeferralDays ?? inheritedHold,
    };
    return {
      ...merged,
      autoApprove: mergedAutoApprove,
      categoryRules: (merged.categoryRules ?? []).map((r) => ({
        ...r,
        autoApproveSeverities: r.autoApproveSeverities ?? [],
        autoApproveUnrated: r.autoApproveUnrated ?? false,
        deferralDaysOverride: r.deferralDaysOverride ?? inheritedHold,
      })),
      appRules: merged.appRules ?? [],
      // A ring read before the switches existed (or a partial default) is on, like a new ring.
      holdFailingVersions: merged.holdFailingVersions ?? true,
      restorePreviousOnMissing: merged.restorePreviousOnMissing ?? true,
      featureUpdates: featureUpdatesToForm(merged.featureUpdates),
    };
    // defaultValues is only read on mount by react-hook-form, so the empty
    // dependency array is intentional.
  }, []);

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    control,
    formState: { errors, isSubmitting, isDirty },
  } = useForm<z.input<RingSchema>, unknown, z.output<RingSchema>>({
    resolver: zodResolver(ringSchema),
    defaultValues: initialValues,
  });

  const { fields, append, remove } = useFieldArray({ control, name: 'categoryRules' });

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const watchCategoryRules = watch('categoryRules') ?? [];
  const usedCategories = watchCategoryRules.map((r) => r.category);
  const availableCategories = categoryOptions.filter((c) => !usedCategories.includes(c.value));

  const autoApprove = watch('autoApprove');
  const featureUpdatesMode = watch('featureUpdates.mode');
  const holdFailingVersions = watch('holdFailingVersions');
  const restorePreviousOnMissing = watch('restorePreviousOnMissing');
  const isLoading = loading ?? isSubmitting;

  // Asked with the unsaved settings, so the warning follows the hold as it is
  // typed. Invalid input shows no warning rather than the last valid answer.
  const formValues = previewHeld ? watch() : undefined;
  const parsedValues = previewHeld ? ringSchema.safeParse(formValues) : null;
  const previewValues = parsedValues?.success ? toRingValues(parsedValues.data) : null;
  const previewSettings = previewValues ? heldPreviewSettings(previewValues) : null;
  const latestPreview = useRef({ previewHeld, previewValues });
  latestPreview.current = { previewHeld, previewValues };
  const [heldPreview, setHeldPreview] = useState<RingHeldCount | null>(null);
  const [heldPreviewFailure, setHeldPreviewFailure] = useState<LoadError | null>(null);
  // One question for the settings on screen; a newer one, or other settings, drops the answer.
  const previewSeq = useRef(0);
  const askHeldPreview = useCallback(async () => {
    const { previewHeld: ask, previewValues: values } = latestPreview.current;
    if (!ask || !values) return;
    const seq = ++previewSeq.current;
    try {
      const held = await ask(values);
      if (seq !== previewSeq.current) return;
      setHeldPreview(held);
      setHeldPreviewFailure(null);
    } catch (err) {
      if (seq === previewSeq.current) setHeldPreviewFailure(loadErrorFromThrown(err));
    }
  }, []);
  useEffect(() => {
    setHeldPreview(null);
    setHeldPreviewFailure(null);
    if (previewSettings === null) return;
    const timer = setTimeout(() => void askHeldPreview(), HELD_PREVIEW_DEBOUNCE_MS);
    return () => { previewSeq.current += 1; clearTimeout(timer); };
  }, [previewSettings, askHeldPreview]);

  const toggleDefaultSeverity = (severity: Severity) => {
    const current = autoApprove?.severities ?? [];
    const next = current.includes(severity)
      ? current.filter((s) => s !== severity)
      : [...current, severity];
    setValue('autoApprove.severities', next, { shouldDirty: true });
  };

  const toggleOverrideSeverity = (ruleIndex: number, severity: Severity) => {
    const current = watchCategoryRules[ruleIndex]?.autoApproveSeverities ?? [];
    const next = current.includes(severity)
      ? current.filter((s) => s !== severity)
      : [...current, severity];
    setValue(`categoryRules.${ruleIndex}.autoApproveSeverities`, next, { shouldDirty: true });
  };

  const addOverride = () => {
    if (availableCategories.length === 0) return;
    append({
      category: availableCategories[0].value,
      autoApprove: true,
      autoApproveSeverities: autoApprove?.severities ?? [],
      autoApproveUnrated: autoApprove?.autoApproveUnrated ?? false,
      // Pre-fill from the default rule's hold so the override is explicit and
      // never blank — the old `—` placeholder read as broken.
      deferralDaysOverride: autoApprove?.deferralDays ?? 0,
    });
  };

  return (
    <form
      onSubmit={handleSubmit((values) => onSubmit?.(toRingValues(values)))}
      className="space-y-6"
    >
      {/* Zone A — Identity */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <label htmlFor="ring-name" className={labelClass}>{t('updateRingForm.fields.name')}</label>
          <input id="ring-name" {...register('name')} className={cn(inputClass, 'mt-1.5')} placeholder={t('updateRingForm.placeholders.name')} />
          {errors.name && <p className="mt-1 text-xs text-destructive">{errors.name.message}</p>}
        </div>
        <div>
          <label htmlFor="ring-order" className={labelClass}>{t('updateRingForm.fields.rolloutOrder')}</label>
          <input id="ring-order" type="number" min={0} max={MAX_RING_ORDER} {...register('ringOrder')} aria-describedby="ring-order-help" className={cn(inputClass, 'mt-1.5')} />
          <p id="ring-order-help" className="mt-1 text-xs text-muted-foreground">{t('updateRingForm.help.rolloutOrder')}</p>
        </div>
      </div>

      <div>
        <label htmlFor="ring-description" className={labelClass}>{t('updateRingForm.fields.description')}</label>
        <input
          id="ring-description"
          {...register('description')}
          className={cn(inputClass, 'mt-1.5')}
          placeholder={t('updateRingForm.placeholders.description')}
        />
      </div>

      {/* Zone A — Install enforcement */}
      <div>
        <h3 className="text-sm font-semibold">{t('updateRingForm.installEnforcement.title')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('updateRingForm.installEnforcement.description')}
        </p>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="ring-deadline-days" className={labelClass}>{t('updateRingForm.fields.deadlineDays')}</label>
            <input
              id="ring-deadline-days"
              type="number"
              min={0}
              max={365}
              {...register('deadlineDays', {
                setValueAs: (v) => (v === '' || v == null ? null : Number(v)),
              })}
              className={cn(inputClass, 'mt-1.5')}
              placeholder={t('updateRingForm.placeholders.noDeadline')}
              aria-describedby="ring-deadline-days-help"
            />
            <p id="ring-deadline-days-help" className="mt-1 text-xs text-muted-foreground">{t('updateRingForm.help.deadlineDays')}</p>
          </div>
          <div>
            <label htmlFor="ring-grace-period-hours" className={labelClass}>{t('updateRingForm.fields.rebootGraceHours')}</label>
            <input id="ring-grace-period-hours" type="number" min={0} max={168} {...register('gracePeriodHours')} aria-describedby="ring-grace-period-hours-help" className={cn(inputClass, 'mt-1.5')} />
            <p id="ring-grace-period-hours-help" className="mt-1 text-xs text-muted-foreground">{t('updateRingForm.help.rebootGraceHours')}</p>
          </div>
        </div>

        <div className="mt-4 space-y-3" data-testid="ring-outcome-switches">
          <OutcomeSwitch
            label={t('updateRingForm.outcomeSwitches.holdFailing.label')}
            description={t('updateRingForm.outcomeSwitches.holdFailing.description')}
            checked={!!holdFailingVersions}
            onToggle={() => setValue('holdFailingVersions', !holdFailingVersions, { shouldDirty: true })}
            testId="ring-hold-failing-versions"
          />
          <OutcomeSwitch
            label={t('updateRingForm.outcomeSwitches.restorePrevious.label')}
            description={t('updateRingForm.outcomeSwitches.restorePrevious.description')}
            checked={!!restorePreviousOnMissing}
            onToggle={() => setValue('restorePreviousOnMissing', !restorePreviousOnMissing, { shouldDirty: true })}
            testId="ring-restore-previous-on-missing"
          />
        </div>

        {/* Windows feature releases: block (default) | allow newest | pin to one release. */}
        <div className="mt-4 rounded-md border bg-muted/30 p-4" data-testid="ring-feature-updates-section">
          <label htmlFor="ring-feature-updates-mode" className={labelClass}>{t('updateRingForm.featureUpdates.title')}</label>
          <p className="mt-1 text-xs text-muted-foreground">{t('updateRingForm.featureUpdates.description')}</p>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="ring-feature-updates-windows-only">
            {t('updateRingForm.featureUpdates.windowsOnly')}
          </p>
          <select
            id="ring-feature-updates-mode"
            data-testid="ring-feature-updates-mode"
            {...register('featureUpdates.mode')}
            className={cn(inputClass, 'mt-2')}
          >
            <option value="block">{t('updateRingForm.featureUpdates.modeBlock')}</option>
            <option value="allow">{t('updateRingForm.featureUpdates.modeAllow')}</option>
            <option value="pin">{t('updateRingForm.featureUpdates.modePin')}</option>
          </select>
          {featureUpdatesMode === 'pin' && (
            <>
              <div className="mt-3 grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="ring-feature-updates-product" className={labelClass}>{t('updateRingForm.featureUpdates.productLabel')}</label>
                  <select
                    id="ring-feature-updates-product"
                    data-testid="ring-feature-updates-product"
                    {...register('featureUpdates.product')}
                    className={cn(inputClass, 'mt-1.5')}
                  >
                    <option value="windows-11">{t('updateRingForm.featureUpdates.productWindows11')}</option>
                    <option value="windows-10">{t('updateRingForm.featureUpdates.productWindows10')}</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="ring-feature-updates-version" className={labelClass}>{t('updateRingForm.featureUpdates.releaseLabel')}</label>
                  <input
                    id="ring-feature-updates-version"
                    data-testid="ring-feature-updates-version"
                    {...register('featureUpdates.targetVersion')}
                    className={cn(inputClass, 'mt-1.5')}
                    placeholder={t('updateRingForm.featureUpdates.releasePlaceholder')}
                  />
                  {errors.featureUpdates?.targetVersion && (
                    <p className="mt-1 text-xs text-destructive">{errors.featureUpdates.targetVersion.message}</p>
                  )}
                </div>
              </div>
              <p className="mt-2 text-xs text-muted-foreground">{t('updateRingForm.featureUpdates.pinNote')}</p>
            </>
          )}
        </div>
      </div>

      {/* Zone B — Approval policy */}
      <div>
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{t('updateRingForm.approvalPolicy.title')}</h3>
          <button
            type="button"
            onClick={addOverride}
            disabled={availableCategories.length === 0}
            className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium transition hover:bg-muted disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {t('updateRingForm.actions.addOverride')}
          </button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('updateRingForm.approvalPolicy.description')}
        </p>

        <div className="mt-3 space-y-2">
          {/* Default rule (= ring-level auto-approve) */}
          <div className="rounded-md border bg-muted/30 p-4" data-testid="ring-auto-approve-section">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{t('updateRingForm.approvalPolicy.allCategories')}</span>
                <span className="rounded-full border bg-background px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('updateRingForm.approvalPolicy.default')}
                </span>
              </div>
              <ApproveToggle
                checked={!!autoApprove?.enabled}
                field={register('autoApprove.enabled')}
                testId="ring-auto-approve-enabled"
                t={t}
              />
            </div>

            {autoApprove?.enabled ? (
              <div className="mt-4 flex flex-wrap items-end justify-between gap-4 border-t pt-4">
                <div>
                  <label id="ring-auto-approve-severities-label" className={labelClass}>{t('updateRingForm.fields.autoApproveSeverities')}</label>
                  <div className="mt-1.5">
                    <SeverityChips
                      selected={(autoApprove.severities ?? []) as Severity[]}
                      onToggle={toggleDefaultSeverity}
                      testIdPrefix="ring-auto-approve-severity"
                      labelledById="ring-auto-approve-severities-label"
                      t={t}
                    />
                  </div>
                  {errors.autoApprove?.severities && (
                    <p className="mt-1.5 text-xs text-destructive">{errors.autoApprove.severities.message}</p>
                  )}
                  <p
                    className="mt-1.5 max-w-md text-xs text-muted-foreground"
                    data-testid="ring-third-party-severity-note"
                  >
                    {t('updateRingForm.approvalPolicy.severityNote')}
                  </p>
                  <p
                    className="mt-1.5 max-w-md text-xs text-muted-foreground"
                    data-testid="ring-unrated-severity-note"
                  >
                    {t('updateRingForm.approvalPolicy.unratedSeverityNote')}
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <ApproveToggle
                      checked={!!autoApprove?.autoApproveUnrated}
                      field={register('autoApprove.autoApproveUnrated')}
                      testId="ring-auto-approve-unrated-toggle"
                      t={t}
                    />
                    <span className="text-xs text-muted-foreground">{t('updateRingForm.approvalPolicy.autoApproveUnratedLabel')}</span>
                  </div>
                </div>
                <HoldField field={register('autoApprove.deferralDays')} testId="ring-auto-approve-deferral" t={t} />

                <div className="mt-4 w-full border-t pt-4" data-testid="ring-third-party-section">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <span className="text-sm font-medium">{t('updateRingForm.thirdParty.title')}</span>
                      <p className="mt-0.5 max-w-md text-xs text-muted-foreground">
                        {t('updateRingForm.thirdParty.description')}
                      </p>
                    </div>
                    <ApproveToggle
                      checked={!!autoApprove?.thirdPartyApps}
                      field={register('autoApprove.thirdPartyApps')}
                      testId="ring-third-party-enabled"
                      t={t}
                    />
                  </div>
                  {autoApprove?.thirdPartyApps && (
                    <div className="mt-3">
                      <div className="flex flex-wrap items-end justify-between gap-4">
                        <p className="max-w-md text-xs text-muted-foreground" data-testid="ring-third-party-policy-note">
                          {t('updateRingForm.thirdParty.policyNote')}
                        </p>
                        <HoldField
                          field={register('autoApprove.thirdPartyDeferralDays')}
                          testId="ring-third-party-deferral"
                          t={t}
                        />
                      </div>
                      <p className="mt-1 text-right text-xs text-muted-foreground" data-testid="ring-third-party-hold-note">
                        {t('updateRingForm.thirdParty.holdNote')}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('updateRingForm.approvalPolicy.manualDefault')}
              </p>
            )}
          </div>

          {/* Category overrides */}
          {fields.map((field, index) => {
            const rule = watchCategoryRules[index];
            return (
              <div key={field.id} className="rounded-md border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <select
                    {...register(`categoryRules.${index}.category`)}
                    aria-label={t('updateRingForm.fields.category')}
                    className="h-10 w-48 shrink-0 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    {categoryOptions
                      .filter((c) => c.value === rule?.category || !usedCategories.includes(c.value))
                      .map((c) => (
                        <option key={c.value} value={c.value}>
                          {t(/* i18n-dynamic */ c.labelKey)}
                        </option>
                      ))}
                  </select>
                  <div className="flex items-center gap-3">
                    <ApproveToggle
                      checked={!!rule?.autoApprove}
                      field={register(`categoryRules.${index}.autoApprove`)}
                      t={t}
                    />
                    <button
                      type="button"
                      aria-label={t('updateRingForm.actions.removeOverride')}
                      onClick={() => remove(index)}
                      className="rounded-md p-1.5 text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {rule?.category === 'feature' && (
                  <p className="mt-2 text-xs text-muted-foreground" data-testid={`ring-category-${index}-windows-only`}>
                    {t('updateRingForm.featureUpdates.windowsOnly')}
                  </p>
                )}

                {rule?.autoApprove ? (
                  <div className="mt-4 flex flex-wrap items-end justify-between gap-4 border-t pt-4">
                    <div>
                      <label id={`override-${index}-severities-label`} className={labelClass}>{t('updateRingForm.fields.autoApproveSeverities')}</label>
                      <div className="mt-1.5">
                        <SeverityChips
                          selected={(rule.autoApproveSeverities ?? []) as Severity[]}
                          onToggle={(s) => toggleOverrideSeverity(index, s)}
                          labelledById={`override-${index}-severities-label`}
                          t={t}
                        />
                      </div>
                    </div>
                    <HoldField field={register(`categoryRules.${index}.deferralDaysOverride`)} t={t} />
                    <div className="mt-3 flex w-full items-center gap-2">
                      <ApproveToggle
                        checked={!!rule?.autoApproveUnrated}
                        field={register(`categoryRules.${index}.autoApproveUnrated`)}
                        testId={`ring-category-${index}-auto-approve-unrated-toggle`}
                        t={t}
                      />
                      <span className="text-xs text-muted-foreground">{t('updateRingForm.approvalPolicy.autoApproveUnratedLabel')}</span>
                    </div>
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t('updateRingForm.approvalPolicy.manualCategory')}
                  </p>
                )}
              </div>
            );
          })}

          {fields.length === 0 && (
            <p className="px-1 text-xs text-muted-foreground">
              {t('updateRingForm.approvalPolicy.noOverrides')}
            </p>
          )}
        </div>

        <div role="status">
          {heldPreview !== null && heldPreview.patchCount > 0 && (
            <div
              data-testid="ring-held-indefinitely-warning"
              className="mt-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
            >
              <p className="font-medium">
                {t('updateRingForm.heldIndefinitely.count', {
                  patches: heldPreview.patchCount,
                  devices: heldPreview.deviceCount,
                })}
              </p>
              <p className="mt-1">{t('updateRingForm.heldIndefinitely.explanation')}</p>
            </div>
          )}
        </div>
        {heldPreviewFailure && (
          <div className="mt-3">
            {heldPreviewFailure.retryable ? (
              <ReadFailed
                message={t('updateRingForm.heldIndefinitely.previewFailed')}
                onRetry={askHeldPreview}
                testId="ring-held-preview-failed"
                retryTestId="ring-held-preview-retry"
              />
            ) : (
              <p role="alert" className="text-xs text-muted-foreground" data-testid="ring-held-preview-denied">
                {t('updateRingForm.heldIndefinitely.previewFailed')}
                {heldPreviewFailure.kind === 'forbidden' && <> {t('common:shared.accessDenied.message')}</>}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Zone C — Application rules (#8187): per-app block / pin, owned by the ring. */}
      <Controller
        control={control}
        name="appRules"
        render={({ field }) => (
          <RingAppRulesSection
            rules={(field.value ?? []) as RingAppRule[]}
            onChange={(rules) => field.onChange(rules)}
          />
        )}
      />

      {usage?.usedByPolicy === false && (
        <RingWithoutPolicyNote className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2" />
      )}

      {/* Blast-radius note (edit only) */}
      {usage?.deviceCount != null && usage.deviceCount > 0 && (
        <p className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {t(
            /* i18n-dynamic */ usage.deviceCount === 1
              ? 'updateRingForm.usage.messageOne'
              : 'updateRingForm.usage.messageMany',
            { count: usage.deviceCount }
          )}
        </p>
      )}

      {/* Actions */}
      <div className="flex items-center justify-end gap-3 border-t pt-4">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            disabled={isLoading}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:opacity-50"
          >
            {t('updateRingForm.actions.cancel')}
          </button>
        )}
        <button
          type="submit"
          data-testid="ring-form-submit"
          disabled={isLoading}
          className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
        >
          {isLoading ? t('updateRingForm.actions.saving') : (submitLabel ?? t('updateRingForm.actions.saveRing'))}
        </button>
      </div>
    </form>
  );
}
