import DeliveryPreview from '../alerts/delivery/DeliveryPreview';
import { useDeliveryResource } from '../alerts/delivery/useDeliveryResource';
import type { EscalationPolicy } from '../alerts/delivery/deliveryActions';
import { useJwtClaims } from '../../lib/authScope';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHashState } from '@/lib/useHashState';
import { useForm, FormProvider, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useTranslation } from 'react-i18next';
import { Trash2 } from 'lucide-react';
import {
  monitorKindSchema,
  monitorSeveritySchema,
  monitorDeliveryModeSchema,
  monitorConditionSchemas,
  monitorResponsesSchema,
  alertCooldownMinutesSchema,
  rearmModeSchema,
  rearmDelayMinutesSchema,
  isKindShapedRecoveryCondition,
  isLegacyRecoveryCondition,
  isValidRearmPair,
  REARM_PAIR_MESSAGE,
  MONITOR_KINDS,
  type MonitorKind,
  type MonitorDeliveryMode,
  type RearmMode,
} from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { extractApiError } from '@/lib/apiError';
import { asList } from '@/lib/asList';
import { runAction, handleActionError, ActionError } from '@/lib/runAction';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useHydrated } from '@/hooks/useHydrated';
import { BuiltInBadge } from './BuiltInBadge';
import { ScopeBadge } from '../shared/ScopeBadge';
import AccessDenied from '../shared/AccessDenied';
import ActionsEditor, {
  UnlistedOption,
  type Script,
  type NotificationChannel,
  type SoftwareCatalogItem,
} from '../automations/ActionsEditor';
import { actionParameterProblems, withActionAnswers } from '../automations/actionParameters';
import MonitorConditionFields from './MonitorConditionFields';
import NetworkCheckAssetBinding, { bindNetworkAsset, type NetworkAsset } from './NetworkCheckAssetBinding';
import { RestartResponseFields } from './MonitorAuthoringFields';
import DeployMonitorDialog from './DeployMonitorDialog';
import MonitorDevicesLink from './MonitorDevicesLink';
import MonitorActivityTab from './MonitorActivityTab';
import MonitorLifecycleFields from './MonitorLifecycleFields';
import { defaultConditionFor, NEW_MONITOR_AUTO_RESOLVE } from './monitorKindFields';
import { useListLoad, type ListLoadResult } from './useListLoad';
import ListLoadNotice from './ListLoadNotice';
import { ListFetchError } from '@/lib/fetchAllPages';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { borrow, StateRegion } from '../shared/states/StateRegion';
import { LoadingState } from '../shared/states/LoadingState';
import { ErrorState } from '../shared/states/ErrorState';
import { fetchAllScripts } from '@/lib/scriptsFetch';
import { fetchAllSoftware } from '@/lib/softwareFetch';
import { OverflowTabs } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import Breadcrumbs from '../layout/Breadcrumbs';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import { i18n } from '../../lib/i18n';
import { formatNumber } from '../../lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '@/lib/permissions';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import { Switch } from '../shared/Switch';
import { asksBeforeDisable, DisableMonitorsQuestion, type AskedMonitor } from './monitorListActions';
import { claimSamePageHashClick } from '../../lib/samePageHashClick';
import { useSwitchFocus } from './useSwitchFocus';
import { MONITORS_LIST, monitorsListAddress } from './monitorsListAddress';
import { usePageItemName } from '../layout/usePageItemName';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

type KindMeta = {
  kind: MonitorKind;
  overridableKeys: string[];
  defaultSeverity: string;
  agentDelivered: boolean;
};

type AiAgent = { id: string; name: string };
type Attachment = {
  id: string;
  configPolicyId: string;
  policyName: string;
  enabled: boolean;
  overrides: Record<string, unknown> | null;
};

export interface MonitorFormValues {
  name: string;
  description?: string;
  kind: MonitorKind;
  enabled: boolean;
  condition: Record<string, unknown>;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  // Lifecycle overrides: null = inherit the org/partner default.
  cooldownMinutes: number | null;
  autoResolve: boolean | null;
  rearmMode: RearmMode | null;
  rearmDelayMinutes: number | null;
  // The recovery condition in this kind's shape, used only while `clearsWhenEnabled`.
  // A flag rather than setting `clearsWhen` to null: once it has a stored value,
  // react-hook-form 7.90 throws in getDirtyFields on `setValue(path, null, { shouldDirty })`.
  clearsWhenEnabled: boolean;
  clearsWhen: Record<string, unknown> | null;
  // A stored recovery condition this form can't edit (a raw API blob). Form-only:
  // it is never sent, so leaving the key out of the PATCH keeps it as stored.
  // `unknown` because it is opaque here: its shape must never be able to block Save.
  rawRecoveryCondition: unknown;
  responses: Array<Record<string, unknown>>;
  deliveryMode: MonitorDeliveryMode;
  deliveryChannelIds: string[];
  escalationPolicyId?: string | null;
  recurrenceThreshold?: number | null;
  // Form-only: the API stores hours. Kept as days here because a technician
  // thinks in days, not hours, when setting an escalation window.
  recurrenceWindowDays?: number | null;
  recurrenceActions: Array<Record<string, unknown>>;
  pauseResponsesOnEscalation: boolean;
  aiAgentId?: string | null;
  // Form-only: '' = the connection's default board. Sent on the wire as a number | null,
  // and only when the board select is shown (see onSubmit).
  psaBoardId?: string;
  ownerScope?: 'organization' | 'partner';
}

// A LOCAL form schema, deliberately not the shared `createMonitorDefinitionSchema`
// / `updateMonitorDefinitionSchema` (#5289) — same reasoning as AutomationForm's
// own local `actionSchema`/`createAutomationSchema`: the form's field shape
// (e.g. `recurrenceWindowDays`, converted to the wire's `recurrenceWindowHours`
// only in `onSubmit`) doesn't match the wire payload one-for-one, so validating
// raw form values against the wire schema's cross-field `.refine()`s (which
// check `recurrenceWindowHours`, a field this form never registers) would
// reject every submission that sets a recurrence threshold. The server still
// runs the full shared schema on the built payload and is the source of truth
// for the business rules (delivery channels required, ai_triage needs an
// agent, recurrence threshold/window set together); this schema catches shape
// errors early, plus the per-kind rules in the superRefine below.
// Marks the specific "restart service needs a name" zod issue so the error
// rendering (below) can show it instead of the generic invalidResponses copy.
const RESTART_SERVICE_NAME_ISSUE = 'restartServiceRequiresName';

const monitorFormSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    kind: monitorKindSchema,
    enabled: z.boolean(),
    condition: z.record(z.string(), z.unknown()),
    severity: monitorSeveritySchema,
    cooldownMinutes: alertCooldownMinutesSchema.nullable(),
    autoResolve: z.boolean().nullable(),
    rearmMode: rearmModeSchema.nullable(),
    rearmDelayMinutes: rearmDelayMinutesSchema.nullable(),
    clearsWhenEnabled: z.boolean(),
    clearsWhen: z.record(z.string(), z.unknown()).nullable(),
    rawRecoveryCondition: z.unknown(),
    responses: z.array(z.record(z.string(), z.unknown())),
    deliveryMode: monitorDeliveryModeSchema,
    deliveryChannelIds: z.array(z.string()),
    escalationPolicyId: z.string().nullable().optional(),
    recurrenceThreshold: z.number().int().min(2).max(100).nullable().optional(),
    recurrenceWindowDays: z.number().int().min(1).max(365).nullable().optional(),
    recurrenceActions: z.array(z.record(z.string(), z.unknown())),
    pauseResponsesOnEscalation: z.boolean(),
    aiAgentId: z.string().nullable().optional(),
    psaBoardId: z.string().optional(),
    ownerScope: z.enum(['organization', 'partner']).optional(),
  })
  // Shape-only above; these two rules pull in the REAL shared per-kind
  // condition schema and the shared responses schema (composite children,
  // restart-service bounds) so a bad composite child or an out-of-range
  // restart limit surfaces on the field, not only after the server 400s.
  .superRefine((value, ctx) => {
    const condition = monitorConditionSchemas[value.kind].safeParse(value.condition);
    if (!condition.success) ctx.addIssue({ code: 'custom', path: ['condition'], message: 'Invalid condition' });
    const responses = monitorResponsesSchema.safeParse(value.responses);
    if (!responses.success) ctx.addIssue({ code: 'custom', path: ['responses'], message: 'Invalid responses' });
    if (!isValidRearmPair(value)) ctx.addIssue({ code: 'custom', path: ['rearmDelayMinutes'], message: REARM_PAIR_MESSAGE });
    if (value.clearsWhenEnabled && !isKindShapedRecoveryCondition(value.kind, value.clearsWhen)) {
      ctx.addIssue({ code: 'custom', path: ['clearsWhen'], message: 'Invalid recovery condition' });
    }
    // D1: a `restart_service` response carries no service name of its own — it
    // compiles to `auto_restart: true` on the delivered watch, which only ever
    // targets the service named on the monitor's own `service`-kind condition
    // (see automationActions.ts). Without this check the editor happily saves a
    // restart response on a monitor with no service name at all (any non-service
    // kind, or a service monitor whose name is still blank mid-edit), and at
    // runtime automationRuntime.executeCommandAction reports it "succeeded" while
    // doing nothing (~L1615). Block Save instead of shipping an inert action.
    const hasRestartServiceResponse = value.responses.some(
      (response) => (response as { kind?: unknown }).kind === 'restart_service',
    );
    const conditionServiceName = (value.condition as { serviceName?: unknown })?.serviceName;
    const hasServiceName =
      typeof conditionServiceName === 'string' && conditionServiceName.trim().length > 0;
    if (hasRestartServiceResponse && !hasServiceName) {
      // Sentinel picked up by the error rendering below (sweep F2) so the
      // specific reason reaches the user instead of the generic fallback.
      ctx.addIssue({ code: 'custom', path: ['responses'], message: RESTART_SERVICE_NAME_ISSUE });
    }
  });

const DEFAULT_VALUES: MonitorFormValues = {
  name: '',
  description: '',
  kind: 'cpu',
  enabled: true,
  condition: defaultConditionFor('cpu'),
  severity: 'high',
  cooldownMinutes: null,
  autoResolve: null,
  rearmMode: null,
  rearmDelayMinutes: null,
  clearsWhenEnabled: false,
  clearsWhen: null,
  rawRecoveryCondition: null,
  responses: [],
  deliveryMode: 'inherit',
  deliveryChannelIds: [],
  escalationPolicyId: null,
  recurrenceThreshold: null,
  recurrenceWindowDays: null,
  recurrenceActions: [],
  pauseResponsesOnEscalation: true,
  aiAgentId: null,
};

async function loadScripts(): Promise<ListLoadResult<Script>> {
  let truncated = false;
  const { data } = await fetchAllScripts<Script>({ onTruncated: () => { truncated = true; } });
  return { data, truncated };
}
const loadSoftware = () => fetchAllSoftware<SoftwareCatalogItem>();
/** `GET /ai/agents` is not paged: one answer holds every agent. */
async function loadAiAgents(): Promise<ListLoadResult<AiAgent>> {
  const response = await fetchWithAuth('/ai/agents');
  if (!response.ok) throw new ListFetchError(response.status, `AI agents read failed (status ${response.status})`);
  const body = await response.json();
  if (!Array.isArray(body?.data)) throw new Error('AI agents response has no list');
  return { data: body.data, truncated: false };
}

async function loadTestDevices(): Promise<ListLoadResult<{ id: string; name: string }>> {
  const response = await fetchWithAuth('/devices');
  if (!response.ok) throw new ListFetchError(response.status, `Devices read failed (status ${response.status})`);
  const data = asList(await response.json(), 'devices').map((d: { id: string; hostname?: string; displayName?: string }) => ({
    id: d.id,
    name: d.displayName || d.hostname || d.id,
  }));
  return { data, truncated: false };
}

export interface MonitorEditorProps {
  monitorId?: string;
}

type EditorTab = 'settings' | 'activity';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EDITOR_TABS = ['settings', 'activity'] as const;
const hashSegments = (hash: string): string[] => hash.replace(/^#/, '').split('&').filter(Boolean);
/** `#<tab>&key=value…`, or the keys alone with the tab among them. */
function editorHashParams(hash: string): URLSearchParams {
  const [first = '', ...rest] = hashSegments(hash);
  const tab = first.split('/')[0]!;
  if (first.includes('=') || !(EDITOR_TABS as readonly string[]).includes(tab)) return new URLSearchParams(hashSegments(hash).join('&'));
  return new URLSearchParams([`tab=${tab}`, ...rest].join('&'));
}
export function tabFromHash(hash: string): EditorTab | undefined {
  const params = editorHashParams(hash);
  const tab = params.get('tab');
  if (tab === 'settings' || tab === 'activity') return tab;
  return params.has('policy') ? 'settings' : undefined;
}
/** The other keys stay as they are written: what a new monitor starts from, and the filter of the device list. */
export function editorHashForTab(hash: string, tab: EditorTab): string {
  const params = editorHashParams(hash);
  const kept = hashSegments(hash).filter((segment) => segment.includes('=') && !segment.startsWith('tab='));
  const isPrefill = ['policy', 'kind', 'assetId', 'checkType', 'target', 'serviceName', 'processName'].some((key) => params.has(key));
  return `#${(isPrefill ? [...kept, `tab=${tab}`] : [tab, ...kept]).join('&')}`;
}
/** The Activity tab with every device of the monitor: without the filter of an earlier look at the list. */
export const editorHashForAllDevices = (hash: string): string =>
  editorHashForTab(`#${hashSegments(hash).filter((segment) => !/^devices(-list)?\./.test(segment)).join('&')}`, 'activity');
export async function attachAfterCreate(
  monitorId: string,
  hash: string,
  fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetchWithAuth,
): Promise<string> {
  const policyId = editorHashParams(hash).get('policy');
  if (!policyId || !UUID_RE.test(policyId)) return `/alerts/monitors/${monitorId}`;
  const attachFailure = `${i18n.t('monitoring:editor.saved')}. ${i18n.t('monitoring:deploy.errors.attach')}`;
  await runAction({
    request: () => fetcher(`/monitor-definitions/${monitorId}/attachments`, {
      method: 'POST', body: JSON.stringify({ configPolicyId: policyId }),
    }),
    errorFallback: attachFailure,
    friendly: () => attachFailure,
    successMessage: i18n.t('monitoring:editor.attachedToPolicy'),
    onUnauthorized: UNAUTHORIZED,
  });
  return `/configuration-policies/${policyId}#monitors`;
}

export default function MonitorEditor({ monitorId }: MonitorEditorProps) {
  const { t } = useTranslation(['monitoring', 'common']);
  const { t: tScripts } = useTranslation('scripts');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const isNew = !monitorId;
  const jwt = useJwtClaims();
  const currentPartnerId = jwt.status === 'resolved' ? jwt.claims.partnerId : null;
  const createdEditorUrl = useRef<string | undefined>(undefined);
  // True while a NEW monitor's auto-resolve is On only because its kind defaults it on
  // (NEW_MONITOR_AUTO_RESOLVE), so switching to another kind can hand it back to inherit.
  const autoResolveFromKindDefault = useRef(false);
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  // `isPartnerScope` decodes the access token, which the server never has, so
  // the owner-scope block would otherwise appear only on the client and make
  // the hydration pass structurally disagree with the SSR markup (#6391).
  // Markup only — the submit path keeps reading `isPartnerScope` directly.
  const hydrated = useHydrated();
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const allOrgs = useOrgStore((s) => s.allOrgs);
  const organizations = useOrgStore((s) => s.organizations);

  const [loading, setLoading] = useState(!isNew);
  // The form of an existing monitor exists only once the monitor was read:
  // before that it would hold defaults, and Save would write them (#14908).
  const [hasRead, setHasRead] = useState(isNew);
  const [loadFailure, setLoadFailure] = useState<'failed' | 'notFound' | 'noAccess' | null>(null);
  const [saving, setSaving] = useState(false);
  const saveRunning = useRef(false);
  const saveRef = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [detaching, setDetaching] = useState<Attachment | null>(null);
  const [detachRunning, setDetachRunning] = useState(false);
  const [deployOpen, setDeployOpen] = useState(false);
  const [testOpen, setTestOpen] = useState(false);
  const testDevices = useListLoad(loadTestDevices, testOpen);
  const [testDeviceId, setTestDeviceId] = useState('');
  const [testSubmitting, setTestSubmitting] = useState(false);
  const [testResult, setTestResult] = useState<
    { status: 'result'; triggered: boolean; deviceName: string } | { status: 'error'; message: string } | null
  >(null);

  const [kindsMeta, setKindsMeta] = useState<KindMeta[]>([]);
  const scripts = useListLoad(loadScripts);
  const softwareCatalog = useListLoad(loadSoftware);
  const aiAgents = useListLoad(loadAiAgents);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachmentsFailed, setAttachmentsFailed] = useState(false);
  const [readingAttachments, setReadingAttachments] = useState(false);
  // Changes after an attach, so the affected devices are read again.
  const [attachmentsVersion, setAttachmentsVersion] = useState(0);
  const [builtinKey, setBuiltinKey] = useState<string | null>(null);
  const [loadedName, setLoadedName] = useState<string | undefined>();
  // Null for a partner-wide monitor — DeployMonitorDialog falls back to the
  // currently selected org from the org store in that case.
  const [monitorOrgId, setMonitorOrgId] = useState<string | null>(null);
  const [prefillOrgId, setPrefillOrgId] = useState<string | null>(null);
  const [assetPrefillError, setAssetPrefillError] = useState(false);
  const [assetPrefillAttempt, setAssetPrefillAttempt] = useState(0);
  const [monitorPartnerId, setMonitorPartnerId] = useState<string | null>(null);

  const [hashTab, setHashTab] = useHashState<EditorTab>('settings', tabFromHash);
  // The Activity tab needs a saved monitor id (#5290); an unsaved monitor
  // simply never shows it, so a stale `#activity` hash (e.g. a bookmark from
  // an old monitor that was deleted and re-created as `isNew`) falls back to
  // Settings rather than rendering a blank tab — same posture as
  // DeviceDetails' `#linked-profiles` fallback.
  const activeTab: EditorTab = isNew ? 'settings' : hashTab;

  const methods = useForm<MonitorFormValues>({
    resolver: zodResolver(monitorFormSchema),
    defaultValues: { ...DEFAULT_VALUES, ownerScope: defaultOwnerScope },
  });
  const {
    register,
    handleSubmit,
    control,
    watch,
    setValue,
    getValues,
    reset,
    formState: { errors, isSubmitting, isDirty, dirtyFields },
  } = methods;

  // What a new monitor opens with. Values filled in from the address or the asset join it,
  // so only what the person changes counts as unsaved; what was changed already stays changed.
  const startValues = useRef<MonitorFormValues>({ ...DEFAULT_VALUES, ownerScope: defaultOwnerScope });
  const startWith = useCallback((prefill: Partial<MonitorFormValues>, shown = prefill) => {
    const current = getValues();
    startValues.current = { ...startValues.current, ...prefill };
    reset(startValues.current);
    reset({ ...current, ...shown }, { keepDefaultValues: true });
  }, [getValues, reset]);

  // A finished save or delete leaves the page: through an effect, so the guard has let go first.
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  useUnsavedGuard(isDirty && leaveTo === null, t('scripts:scriptForm.unsavedConfirm'));
  useEffect(() => {
    if (leaveTo !== null) void navigateTo(leaveTo);
  }, [leaveTo]);
  const { can } = usePermissions();
  const canWrite = can('alerts', 'write');

  // The list the person came from, with its view, filter and page.
  const userId = useAuthStore((s) => s.user?.id);
  const [listAddress, setListAddress] = useState(MONITORS_LIST);
  useEffect(() => setListAddress(monitorsListAddress(userId, currentOrgId)), [userId, currentOrgId]);

  // On or off is not a field of the form: the switch writes it at once, and Save leaves it alone.
  const [enabled, setEnabled] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [askedOff, setAskedOff] = useState<AskedMonitor | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  // The region that held the focus after Retry goes when the form comes.
  const retriedRead = useRef(false);
  useEffect(() => {
    if (!hasRead || !retriedRead.current) return;
    retriedRead.current = false;
    const heading = pageRef.current?.querySelector('h1');
    if (!heading || document.activeElement !== document.body) return;
    borrow(heading, { tabindex: '-1' });
    heading.focus();
  }, [hasRead]);
  const holdSwitchFocus = useSwitchFocus(pageRef, 'monitor-editor', [enabled, null, switching]);

  const watchKind = watch('kind');
  const watchSeverity = watch('severity');
  const watchAiAgentId = watch('aiAgentId');
  const watchDeliveryMode = watch('deliveryMode');
  const watchOwnerScope = watch('ownerScope');
  const watchEscalationPolicyId = watch('escalationPolicyId');
  const watchPsaBoardId = watch('psaBoardId');
  // Alert -> PSA ticket board override. Changing it needs partner-wide config
  // rights (the API 403s a change otherwise), so the select only exists for
  // those callers AND when the partner has an external PSA bound. Any lookup
  // failure leaves `psaBoards` null and the select hidden.
  const canManagePartnerWide = useAuthStore(s => s.user?.canManagePartnerWide ?? true);
  // Whether the caller is a partner, and which organization is selected, is known
  // only after the form was made (#15365): the default follows it until the
  // person, or the asset the monitor is made for, chose the owner.
  const ownerFromAsset = useRef(false);
  const startOwner = canManagePartnerWide ? defaultOwnerScope : 'organization';
  const ownerChosen = dirtyFields.ownerScope === true;
  useEffect(() => {
    if (!isNew || ownerFromAsset.current || ownerChosen || startValues.current.ownerScope === startOwner) return;
    startWith({ ownerScope: startOwner });
  }, [isNew, ownerChosen, startOwner, startWith]);
  // In the All organizations view there is no organization for "this one" to mean.
  const ownerOrgField = register('ownerScope');
  const ownerOrgRef = useRef<HTMLInputElement | null>(null);
  const noOwnerOrg = isNew && isPartnerScope && watchOwnerScope === 'organization'
    && allOrgs === true && !currentOrgId && !prefillOrgId;
  const [psaBoards, setPsaBoards] = useState<Array<{ id: number; name: string }> | null>(null);
  const [psaLookupSettled, setPsaLookupSettled] = useState(false);
  const [psaBoardsUnavailable, setPsaBoardsUnavailable] = useState(false);
  const [loadedPsaBoardId, setLoadedPsaBoardId] = useState<number | null>(null);
  const showPsaBoardSelect = psaBoards !== null;
  useEffect(() => {
    if (!isPartnerScope || !canManagePartnerWide) {
      setPsaBoards(null);
      setPsaBoardsUnavailable(false);
      return;
    }
    let cancelled = false;
    let bound = false;
    let failedStatus: number | string | null = null;
    setPsaBoardsUnavailable(false);
    (async () => {
      try {
        const meRes = await fetchWithAuth('/orgs/partners/me');
        if (!meRes?.ok) return;
        const meBody = await meRes.json().catch(() => null);
        const partner = (meBody?.data ?? meBody) as
          { serviceManagementMode?: unknown; serviceManagementPsaConnectionId?: unknown } | null;
        const connectionId = partner?.serviceManagementPsaConnectionId;
        if (partner?.serviceManagementMode !== 'external' || typeof connectionId !== 'string' || !connectionId) return;
        // From here the partner IS bound: a failure means "unavailable", not "absent".
        bound = true;
        const optRes = await fetchWithAuth(`/psa/connections/${connectionId}/alert-ticketing/options`);
        if (!optRes?.ok) {
          failedStatus = optRes?.status ?? 'no response';
          return;
        }
        const optBody = await optRes.json().catch(() => null);
        const boards = optBody?.data?.boards?.options;
        if (!cancelled && Array.isArray(boards)) {
          setPsaBoards(boards.filter((b: { id?: unknown; name?: unknown }) => typeof b?.id === 'number' && typeof b?.name === 'string'));
        } else {
          failedStatus = 'malformed response';
        }
      } catch {
        // Optional control: hide the select; surface a hint only when bound.
        failedStatus = 'request failed';
      } finally {
        if (!cancelled && bound && failedStatus !== null) {
          console.warn('Could not load PSA boards for the monitor board override (status: %s)', String(failedStatus));
          setPsaBoardsUnavailable(true);
        }
        if (!cancelled) setPsaLookupSettled(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isPartnerScope, canManagePartnerWide]);
  // No input while a save runs, nor on the way to the list after it: what was typed then would be lost.
  const held = saving || (!isNew && leaveTo !== null);
  const isLoading = saving || isSubmitting;
  const isPartnerOwned = isNew ? watchOwnerScope === 'partner' : monitorPartnerId !== null;
  const ownerOrgId = isNew ? prefillOrgId ?? currentOrgId : monitorOrgId;
  const deliveryChoiceOrgId = ownerOrgId ?? currentOrgId;
  const deliveryChoiceSuffix = deliveryChoiceOrgId ? `&orgId=${encodeURIComponent(deliveryChoiceOrgId)}` : '';
  const channelRail = useDeliveryResource<NotificationChannel>(`/alerts/delivery/rails?rail=channels${deliveryChoiceSuffix}`);
  const escalationRail = useDeliveryResource<EscalationPolicy>(`/alerts/delivery/rails?rail=escalation${deliveryChoiceSuffix}`);
  const notificationChannels = useMemo(() => [...new Map([
    ...channelRail.data.map(({ id, name, type }) => ({ id, name, type })),
    ...channelRail.inherited,
  ].map(channel => [channel.id, channel] as const)).values()], [channelRail.data, channelRail.inherited]);
  const escalationPolicies = escalationRail.data;

  const compatibleEscalationPolicies = useMemo(() => escalationPolicies.filter(policy => {
    if (policy.inherited === true) {
      return !isPartnerOwned || isNew || monitorPartnerId === currentPartnerId;
    }
    if (policy.orgId === null && policy.partnerId !== null) {
      return !isPartnerOwned || isNew || policy.partnerId === monitorPartnerId;
    }
    return !isPartnerOwned && policy.orgId === ownerOrgId;
  }), [escalationPolicies, isPartnerOwned, isNew, monitorPartnerId, currentPartnerId, ownerOrgId]);

  useEffect(() => {
    // Changing create ownership must not submit a now-hidden org policy.
    if (isNew && watchEscalationPolicyId
      && escalationPolicies.some((policy) => policy.id === watchEscalationPolicyId)
      && !compatibleEscalationPolicies.some((policy) => policy.id === watchEscalationPolicyId)) {
      setValue('escalationPolicyId', null, { shouldDirty: true });
    }
  }, [isNew, watchEscalationPolicyId, escalationPolicies, compatibleEscalationPolicies, setValue]);

  const fetchKinds = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/monitor-definitions/kinds');
      if (response.ok) {
        const data = await response.json();
        setKindsMeta(Array.isArray(data?.data) ? data.data : []);
      }
    } catch {
      // Silently fail — kind metadata only powers hints, not validation.
    }
  }, []);

  const fetchMonitor = useCallback(async () => {
    if (isNew || !monitorId) return;
    try {
      setLoading(true);
      setError(undefined);
      setLoadFailure(null);
      const response = await fetchWithAuth(`/monitor-definitions/${monitorId}`);
      if (!response.ok) {
        setLoadFailure(response.status === 404 ? 'notFound' : response.status === 403 ? 'noAccess' : 'failed');
        return;
      }
      const data = await response.json();
      const monitor = data?.data ?? data;
      // A 200 without a monitor is not a read; `reset` would fill in defaults.
      if (typeof monitor?.kind !== 'string') throw new Error('monitor response has no monitor');
      setAttachments(Array.isArray(monitor.attachments) ? monitor.attachments : []);
      setAttachmentsFailed(false);
      setBuiltinKey(typeof monitor.builtinKey === 'string' ? monitor.builtinKey : null);
      setMonitorOrgId(typeof monitor.orgId === 'string' ? monitor.orgId : null);
      setMonitorPartnerId(typeof monitor.partnerId === 'string' ? monitor.partnerId : null);
      setLoadedName(typeof monitor.name === 'string' ? monitor.name : undefined);
      setLoadedPsaBoardId(typeof monitor.psaBoardId === 'number' ? monitor.psaBoardId : null);
      setEnabled(monitor.enabled ?? true);
      setHasRead(true);
      const storedRecovery = monitor.autoResolveConditions ?? null;
      const recoveryIsKindShaped = isKindShapedRecoveryCondition(monitor.kind, storedRecovery);
      reset({
        name: monitor.name ?? '',
        description: monitor.description ?? '',
        kind: monitor.kind,
        enabled: monitor.enabled ?? true,
        condition: monitor.condition ?? defaultConditionFor(monitor.kind),
        severity: monitor.severity ?? 'high',
        cooldownMinutes: monitor.cooldownMinutes ?? null,
        autoResolve: monitor.autoResolve ?? null,
        rearmMode: monitor.rearmMode ?? null,
        // The delay only exists with after_delay. A stray one would fail the pair rule on a
        // field that isn't rendered, and Save would do nothing with no visible reason.
        rearmDelayMinutes: monitor.rearmMode === 'after_delay' ? (monitor.rearmDelayMinutes ?? null) : null,
        clearsWhenEnabled: recoveryIsKindShaped,
        clearsWhen: recoveryIsKindShaped ? storedRecovery : null,
        rawRecoveryCondition: recoveryIsKindShaped ? null : storedRecovery,
        responses: monitor.responses ?? [],
        deliveryMode: monitor.deliveryMode ?? 'inherit',
        deliveryChannelIds: monitor.deliveryChannelIds ?? [],
        escalationPolicyId: monitor.escalationPolicyId ?? null,
        recurrenceThreshold: monitor.recurrenceThreshold ?? null,
        recurrenceWindowDays:
          typeof monitor.recurrenceWindowHours === 'number' ? Math.round(monitor.recurrenceWindowHours / 24) : null,
        recurrenceActions: monitor.recurrenceActions ?? [],
        pauseResponsesOnEscalation: monitor.pauseResponsesOnEscalation ?? true,
        aiAgentId: monitor.aiAgentId ?? null,
        psaBoardId: typeof monitor.psaBoardId === 'number' ? String(monitor.psaBoardId) : '',
      });
    } catch (err) {
      console.error('[monitor-editor] could not read the monitor', err);
      setLoadFailure('failed');
    } finally {
      setLoading(false);
    }
  }, [isNew, monitorId, reset]);

  /** After an attach: the form, with its unsaved changes, is not touched (#14905). */
  const fetchAttachments = useCallback(async () => {
    setReadingAttachments(true);
    try {
      const response = await fetchWithAuth(`/monitor-definitions/${monitorId}`);
      if (!response.ok) throw new Error(`attachments read failed (status ${response.status})`);
      const monitor = (await response.json())?.data;
      if (!Array.isArray(monitor?.attachments)) throw new Error('monitor response has no attachments');
      setAttachments(monitor.attachments);
      setAttachmentsFailed(false);
    } catch (err) {
      console.error('[monitor-editor] could not read the attachments', err);
      setAttachmentsFailed(true);
    } finally {
      setReadingAttachments(false);
    }
  }, [monitorId]);

  useEffect(() => {
    void fetchKinds();
    void fetchMonitor();
  }, [fetchKinds, fetchMonitor]);

  const handleKindChange = (kind: MonitorKind) => {
    setValue('kind', kind, { shouldDirty: true });
    setValue('condition', defaultConditionFor(kind), { shouldDirty: true });
    // An authored recovery condition belongs to the old kind and would fail validation on the new one.
    setValue('clearsWhenEnabled', false, { shouldDirty: true });
    if (!isNew) return;
    if (NEW_MONITOR_AUTO_RESOLVE[kind]) {
      if (getValues('autoResolve') === null) {
        setValue('autoResolve', true, { shouldDirty: true });
        autoResolveFromKindDefault.current = true;
      }
    } else if (autoResolveFromKindDefault.current) {
      autoResolveFromKindDefault.current = false;
      if (getValues('autoResolve') === true) setValue('autoResolve', null, { shouldDirty: true });
    }
  };

  useEffect(() => {
    if (!isNew) return;
    const params = editorHashParams(window.location.hash);
    const kind = params.get('kind');
    if (!kind || !(MONITOR_KINDS as readonly string[]).includes(kind)) return;
    const prefill: Partial<MonitorFormValues> = { kind: kind as MonitorKind };
    if (NEW_MONITOR_AUTO_RESOLVE[kind as MonitorKind] && getValues('autoResolve') === null) {
      prefill.autoResolve = true;
      autoResolveFromKindDefault.current = true;
    }
    const condition = defaultConditionFor(kind as MonitorKind);
    const checkType = params.get('checkType');
    if (kind === 'network_check') {
      if (['icmp_ping', 'tcp_port', 'http_check', 'dns_check'].includes(checkType ?? '')) condition.checkType = checkType;
      if (params.get('target')) condition.target = params.get('target');
    }
    // "Monitor this" handoff from Remote Tools (#10927): prefill the watched name.
    const watchedName = kind === 'service' ? params.get('serviceName')
      : kind === 'process' ? params.get('processName') : null;
    if (watchedName) {
      condition[kind === 'service' ? 'serviceName' : 'processName'] = watchedName;
      if (!getValues('name')) {
        prefill.name = `${kind === 'service' ? stableT('monitoring:kinds.service') : stableT('monitoring:kinds.process')} ${watchedName}`;
      }
    }
    startWith({ ...prefill, condition });
  }, [isNew, startWith, getValues, stableT]);

  useEffect(() => {
    if (!isNew) return;
    const params = editorHashParams(window.location.hash);
    const assetId = params.get('assetId');
    if (params.get('kind') !== 'network_check' || !assetId
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(assetId)) return;
    let cancelled = false;
    setAssetPrefillError(false);
    ownerFromAsset.current = true;
    startWith({ ownerScope: 'organization' });
    const initialCondition = getValues('condition');
    const initialBinding = [initialCondition.checkType, initialCondition.target, initialCondition.assetId];
    void (async () => {
      try {
        const res = await fetchWithAuth(`/discovery/assets/${encodeURIComponent(assetId)}`, { skipOrgIdInjection: true });
        if (!res.ok) throw new Error('asset_read_failed');
        const body = await res.json();
        const asset = body.data as NetworkAsset & { orgId: string };
        if (!asset || asset.id !== assetId || !asset.orgId) throw new Error('asset_response_invalid');
        if (cancelled || getValues('kind') !== 'network_check' || getValues('ownerScope') !== 'organization'
          || ['checkType', 'target', 'assetId'].some((key, index) => getValues('condition')[key] !== initialBinding[index])) return;
        setPrefillOrgId(asset.orgId);
        // A new asset handoff without a target should use the asset, not the
        // condition's sample target. The guard above preserves any user edits.
        const bind = (condition: Record<string, unknown>) =>
          bindNetworkAsset({ ...condition, target: params.get('target') ?? '' }, asset);
        const bound = bind(getValues('condition'));
        const prefill: Partial<MonitorFormValues> = { condition: bind(startValues.current.condition) };
        if (!getValues('name')) {
          const label = asset.label ?? asset.hostname ?? asset.ipAddress ?? asset.id;
          prefill.name = bound.checkType === 'icmp_ping'
            ? stableT('monitoring:editor.networkCheckAsset.pingName', { label })
            : `${stableT('monitoring:kinds.network_check')} ${label}`;
        }
        // Another part of the condition may have been changed while the asset was read.
        startWith(prefill, { ...prefill, condition: bound });
      } catch {
        if (!cancelled) setAssetPrefillError(true);
      }
    })();
    return () => { cancelled = true; };
  }, [isNew, assetPrefillAttempt, getValues, startWith, stableT]);

  useEffect(() => {
    if (!isPartnerOwned || watchKind !== 'network_check') return;
    const condition = getValues('condition');
    if (condition.assetId) setValue('condition', bindNetworkAsset(condition, null), { shouldDirty: true });
  }, [isPartnerOwned, watchKind, getValues, setValue]);

  const switchTab = (tab: EditorTab) => {
    window.location.hash = editorHashForTab(window.location.hash, tab);
    setHashTab(tab);
  };

  const openAllDevices = () => {
    window.location.hash = editorHashForAllDevices(window.location.hash);
    setHashTab('activity');
  };

  const onSubmit = async (values: MonitorFormValues) => {
    // The switch writes the same record: Save waits for it, as it waits for Save.
    // A ref: the second of two quick presses runs before a render.
    if (switching || saveRunning.current || (!isNew && leaveTo !== null)) return;
    // Navigation can lag behind a successful create; never POST a second monitor.
    if (createdEditorUrl.current) {
      void navigateTo(createdEditorUrl.current);
      return;
    }
    // Said beside the choice already: the server would only answer in its own words.
    if (noOwnerOrg) {
      ownerOrgRef.current?.focus();
      return;
    }
    saveRunning.current = true;
    // The fields are locked now; the focus of Enter in one of them would be lost.
    if (document.activeElement?.closest('form') === saveRef.current?.form) saveRef.current?.focus();
    setSaving(true);
    setError(undefined);
    try {
      const payload: Record<string, unknown> = {
        name: values.name,
        description: values.description || undefined,
        kind: values.kind,
        ...(isNew ? { enabled: values.enabled } : {}),
        condition: values.condition,
        severity: values.severity,
        cooldownMinutes: values.cooldownMinutes,
        autoResolve: values.autoResolve,
        rearmMode: values.rearmMode,
        rearmDelayMinutes: values.rearmMode === 'after_delay' ? values.rearmDelayMinutes : null,
        responses: withActionAnswers(values.responses, scripts.data),
        deliveryMode: values.deliveryMode,
        deliveryChannelIds: values.deliveryMode === 'channels' ? values.deliveryChannelIds : [],
        escalationPolicyId: values.escalationPolicyId || null,
        recurrenceThreshold: values.recurrenceThreshold || null,
        recurrenceWindowHours:
          values.recurrenceThreshold && values.recurrenceWindowDays ? values.recurrenceWindowDays * 24 : null,
        recurrenceActions: withActionAnswers(values.recurrenceActions, scripts.data),
        pauseResponsesOnEscalation: values.pauseResponsesOnEscalation,
        aiAgentId: values.aiAgentId || null,
      };
      // Omitted on PATCH = keep the stored raw condition. Replace turns authoring on, which wins.
      // On a kind change, the API re-checks a stored value, and one the engine could never
      // evaluate has no value worth keeping: the section is hidden on most kinds, so a refusal
      // would leave the user with no way to fix it.
      const kindChanged = values.kind !== methods.formState.defaultValues?.kind;
      if (values.clearsWhenEnabled) {
        payload.autoResolveConditions = values.clearsWhen;
      } else if (values.rawRecoveryCondition === null || (kindChanged && !isLegacyRecoveryCondition(values.rawRecoveryCondition))) {
        payload.autoResolveConditions = null;
      }
      // Omit the key entirely unless the select was shown: a caller who cannot manage
      // partner-wide config must never send (or null out) the board override.
      if (showPsaBoardSelect) {
        const boardNumber = values.psaBoardId ? Number(values.psaBoardId) : NaN;
        payload.psaBoardId = Number.isInteger(boardNumber) && boardNumber > 0 ? boardNumber : null;
      }
      if (isNew && isPartnerScope && values.ownerScope) {
        payload.ownerScope = values.ownerScope;
      }

      if (isNew && !isPartnerOwned && prefillOrgId) payload.orgId = prefillOrgId;

      const url = isNew ? '/monitor-definitions' : `/monitor-definitions/${monitorId}`;
      const method = isNew ? 'POST' : 'PATCH';
      const data = await runAction<{ data?: { id?: string } }>({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(payload) }),
        errorFallback: t('monitoring:editor.errors.save'),
        successMessage: t('monitoring:editor.saved'),
        friendly: (_code, message) => message.replace(/^INVALID_MONITOR:\s*/, ''),
        onUnauthorized: UNAUTHORIZED,
      });
      const savedId = data?.data?.id ?? monitorId;
      if (isNew && savedId) {
        const hash = window.location.hash;
        createdEditorUrl.current = `/alerts/monitors/${savedId}${hash}`;
        try {
          setLeaveTo(await attachAfterCreate(savedId, hash));
        } catch (err) {
          if (err instanceof ActionError && err.status === 401) return;
          handleActionError(err, `${t('monitoring:editor.saved')}. ${t('monitoring:deploy.errors.attach')}`);
          setLeaveTo(createdEditorUrl.current);
        }
      } else {
        // What was submitted is stored now, so "unsaved" means edits after this.
        reset(values);
        setLeaveTo(listAddress);
      }
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('monitoring:editor.errors.save'));
      setError(err instanceof Error ? err.message : t('monitoring:editor.errors.save'));
    } finally {
      saveRunning.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!monitorId) return;
    setDeleting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/monitor-definitions/${monitorId}`, { method: 'DELETE' }),
        errorFallback: t('monitoring:editor.errors.delete'),
        successMessage: t('monitoring:editor.deleted'),
        onUnauthorized: UNAUTHORIZED,
      });
      setLeaveTo(listAddress);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('monitoring:editor.errors.delete'));
      setError(err instanceof Error ? err.message : t('monitoring:editor.errors.delete'));
    } finally {
      setDeleting(false);
      setConfirmingDelete(false);
    }
  };

  const handleSwitch = async (next: boolean) => {
    const name = loadedName ?? '';
    setSwitching(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/monitor-definitions/${monitorId}`, { method: 'PATCH', body: JSON.stringify({ enabled: next }) }),
        errorFallback: t('monitoring:list.errors.toggle'),
        successMessage: next ? t('monitoring:list.switchedOn', { name }) : t('monitoring:list.switchedOff', { name }),
        onUnauthorized: UNAUTHORIZED,
      });
      setEnabled(next);
    } catch (err) {
      handleActionError(err, t('monitoring:list.errors.toggle'));
    } finally {
      setSwitching(false);
      setAskedOff(null);
    }
  };
  const pressSwitch = () => {
    holdSwitchFocus(monitorId!);
    const monitor = { name: loadedName ?? '', attachmentCount: attachmentsFailed || readingAttachments ? null : attachments.length };
    if (enabled && asksBeforeDisable(monitor)) setAskedOff(monitor);
    else void handleSwitch(!enabled);
  };

  const handleDetach = async (attachmentId: string) => {
    if (!monitorId) return;
    setDetachRunning(true);
    setError(undefined);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/monitor-definitions/${monitorId}/attachments/${attachmentId}`, {
            method: 'DELETE',
          }),
        errorFallback: t('monitoring:deploy.errors.detach'),
        successMessage: t('monitoring:editor.detached'),
        onUnauthorized: UNAUTHORIZED,
      });
      setAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
      // The list of devices below is of what is left.
      setAttachmentsVersion((version) => version + 1);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('monitoring:deploy.errors.detach'));
      setError(err instanceof Error ? err.message : t('monitoring:deploy.errors.detach'));
    } finally {
      setDetachRunning(false);
      setDetaching(null);
    }
  };

  const handleOpenTest = () => {
    // The test stands on Settings.
    if (activeTab !== 'settings') switchTab('settings');
    setTestOpen(true);
    setTestResult(null);
  };

  const handleRunTest = async () => {
    if (!monitorId || !testDeviceId) return;
    setTestSubmitting(true);
    setTestResult(null);
    try {
      // runaction-exempt: the test result panel below IS the outcome surface —
      // both the failure and the triggered/not-triggered verdict render inline,
      // and a toast would report "done" for a test whose whole payload is the
      // answer.
      const response = await fetchWithAuth(`/monitor-definitions/${monitorId}/test`, {
        method: 'POST',
        body: JSON.stringify({ deviceId: testDeviceId }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(extractApiError(data, t('monitoring:editor.errors.test')));
      }
      const data = await response.json();
      const deviceName = testDevices.data.find((d) => d.id === testDeviceId)?.name ?? testDeviceId;
      setTestResult({ status: 'result', triggered: !!data?.data?.triggered, deviceName });
    } catch (err) {
      setTestResult({ status: 'error', message: err instanceof Error ? err.message : t('monitoring:editor.errors.test') });
    } finally {
      setTestSubmitting(false);
    }
  };

  usePageItemName(loadedName);

  const scriptsNotice = (
    <ListLoadNotice list={scripts} failedText={t('monitoring:editor.pickers.scriptsFailed')} testId="monitor-editor-scripts" />
  );
  const softwareNotice = (
    <ListLoadNotice list={softwareCatalog} failedText={t('monitoring:editor.pickers.softwareFailed')} testId="monitor-editor-software" />
  );

  const channelsLoaded = channelRail.status === 'success';
  const unknownChannel = (id: string) => (channelsLoaded ? t('scripts:automationForm.notInList', { name: id }) : id);
  const channelsNotice = (
    <ListLoadNotice
      list={{ ...channelRail, truncated: false }}
      failedText={t('scripts:automationForm.channels.loadFailed')}
      testId="monitor-editor-action-channels"
    />
  );
  // A stored policy that is not offered: by its name when it was read, else as unknown.
  const storedPolicyName = escalationPolicies.find((policy) => policy.id === watchEscalationPolicyId)?.name
    ?? (escalationRail.status === 'success' && watchEscalationPolicyId
      ? t('monitoring:editor.pickers.unknownPolicy', { id: watchEscalationPolicyId })
      : undefined);

  if (!hasRead) {
    return (
      <div className="space-y-6">
        <Breadcrumbs
          items={[
            { label: t('monitoring:editor.breadcrumb.monitors'), href: listAddress },
            { label: t('monitoring:editor.titleEdit') },
          ]}
        />
        <StateRegion label={t('monitoring:editor.titleEdit')}>
        {loading ? (
          <LoadingState layout="record" label={t('monitoring:editor.titleEdit')} testId="monitor-editor-loading" />
        ) : loadFailure === 'noAccess' ? (
          <AccessDenied testId="monitor-editor-no-access" message={t('monitoring:editor.load.noAccess')} />
        ) : loadFailure === 'notFound' ? (
          <ErrorState title={t('monitoring:editor.load.notFound')} testId="monitor-editor-not-found" />
        ) : (
          <ErrorState
            title={t('monitoring:editor.errors.load')}
            onRetry={() => { retriedRead.current = true; void fetchMonitor(); }}
            testId="monitor-editor-load-failed"
            retryTestId="monitor-editor-load-retry"
          />
        )}
        </StateRegion>
      </div>
    );
  }

  return (
    <FormProvider {...methods}>
      <div ref={pageRef} className="space-y-6" data-testid="monitor-editor">
        <Breadcrumbs
          items={[
            { label: t('monitoring:editor.breadcrumb.monitors'), href: listAddress },
            { label: isNew ? t('monitoring:editor.breadcrumb.new') : watch('name') || t('monitoring:editor.titleEdit') },
          ]}
        />
        <PageHeader
          title={isNew ? t('monitoring:editor.titleNew') : loadedName || t('monitoring:editor.titleEdit')}
          badge={<>
            {!isNew && <ScopeBadge orgId={monitorOrgId} partnerId={monitorPartnerId} isSystem={false} orgName={organizations?.find((org) => org.id === monitorOrgId)?.name} />}
            {builtinKey && <BuiltInBadge label={t('monitoring:list.builtIn')} hint={t('monitoring:list.builtInHint')} />}
          </>}
          actions={!isNew && (
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <span data-testid="monitor-editor-enabled-state" className="text-sm font-medium">
                  {enabled ? t('common:states.enabled') : t('common:states.disabled')}
                </span>
                <Switch
                  checked={enabled}
                  onToggle={pressSwitch}
                  testId={`monitor-editor-enabled-${monitorId}`}
                  ariaLabel={t('monitoring:list.toggleEnabled', { name: loadedName ?? '' })}
                  disabled={switching || saving || !canWrite || (monitorPartnerId !== null && !canManagePartnerWide)}
                  title={!canWrite
                    ? t('monitoring:list.readOnly')
                    : monitorPartnerId !== null && !canManagePartnerWide ? t('monitoring:lifecycleDefaults.readOnly') : undefined}
                />
              </div>
              <button
                type="button"
                data-testid="monitor-editor-test-open"
                onClick={handleOpenTest}
                className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
              >
                {t('monitoring:editor.actions.test')}
              </button>
            </div>
          )}
        />

        {!isNew && (
          <OverflowTabs
            tabs={(['settings', 'activity'] as const).map((tab) => ({ id: tab, label: t(/* i18n-dynamic */ `monitoring:editor.tabs.${tab}`), icon: null }))}
            activeTab={activeTab}
            onTabChange={(id) => switchTab(id as EditorTab)}
            ariaLabel={t('monitoring:editor.titleEdit')}
            testIdPrefix="monitor-editor-tab-"
            alwaysScroll
          />
        )}

        {activeTab === 'activity' && !isNew && monitorId ? (
          <MonitorActivityTab monitorId={monitorId} orgId={monitorOrgId} recurrenceThreshold={watch('recurrenceThreshold')} />
        ) : null}

        {activeTab === 'settings' && (
        <>
        {!isNew && testOpen && (
          <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="monitor-editor-test-panel">
            <div className="flex flex-wrap items-end gap-3">
              <StateRegion label={t('monitoring:editor.testDialog.selectDevice')} className="flex-1 space-y-1">
                <label className="text-xs font-medium text-muted-foreground" htmlFor="monitor-editor-test-device">
                  {t('monitoring:editor.testDialog.selectDevice')}
                </label>
                <select
                  id="monitor-editor-test-device"
                  data-testid="monitor-editor-test-device"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  value={testDeviceId}
                  onChange={(e) => {
                    setTestResult(null);
                    setTestDeviceId(e.target.value);
                  }}
                >
                  <option value="">—</option>
                  {testDevices.data.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.name}
                    </option>
                  ))}
                </select>
                <ListLoadNotice list={testDevices} failedText={t('monitoring:editor.pickers.testDevicesFailed')} testId="monitor-editor-test-devices" />
              </StateRegion>
              <button
                type="button"
                data-testid="monitor-editor-test-run"
                disabled={!testDeviceId || isDirty}
                aria-disabled={testSubmitting || undefined}
                onClick={testSubmitting ? undefined : () => void handleRunTest()}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                {t('monitoring:editor.testDialog.run')}
              </button>
              <button
                type="button"
                onClick={() => setTestOpen(false)}
                className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted"
              >
                {t('common:actions.close')}
              </button>
            </div>
            {isDirty && (
              // The test route evaluates the SAVED definition, not the form (#9625).
              <p data-testid="monitor-editor-test-dirty-hint" className="mt-2 text-xs text-muted-foreground">
                {t('monitoring:editor.testDialog.saveToTest')}
              </p>
            )}
            <div role="status" data-testid="monitor-editor-test-live">
            {testResult && (
              <p
                data-testid="monitor-editor-test-result"
                className={`mt-3 text-sm ${testResult.status === 'error' ? 'text-destructive' : testResult.triggered ? 'text-emerald-700' : 'text-muted-foreground'}`}
              >
                {testResult.status === 'error'
                  ? testResult.message
                  : t(
                      /* i18n-dynamic */ testResult.triggered
                        ? 'monitoring:editor.testResult.triggered'
                        : 'monitoring:editor.testResult.notTriggered',
                      { device: testResult.deviceName },
                    )}
              </p>
            )}
            </div>
          </div>
        )}

        {error && (
          <div data-testid="monitor-editor-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit(onSubmit)} className="rounded-lg border bg-card p-6 shadow-xs">
          <fieldset disabled={held} className="min-w-0 space-y-6">
          {isNew && hydrated && isPartnerScope && (
            <fieldset className="space-y-2 rounded-md border p-4" data-testid="monitor-editor-owner-scope">
              <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                {t('monitoring:editor.ownerScope.legend')}
              </legend>
              <label className="flex items-center gap-2 text-sm">
                <input data-testid="monitor-editor-owner-partner" type="radio" value="partner" {...register('ownerScope')} />
                {t('monitoring:editor.ownerScope.partner')}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  data-testid="monitor-editor-owner-org"
                  type="radio"
                  value="organization"
                  aria-describedby={noOwnerOrg ? 'monitor-editor-owner-problem' : undefined}
                  {...ownerOrgField}
                  ref={(el) => { ownerOrgField.ref(el); ownerOrgRef.current = el; }}
                />
                {t('monitoring:editor.ownerScope.organization')}
              </label>
              {noOwnerOrg && (
                <p id="monitor-editor-owner-problem" data-testid="monitor-editor-owner-problem" role="alert" className="text-sm text-destructive">
                  {t('monitoring:deploy.noOrgSelected')}
                </p>
              )}
            </fieldset>
          )}

          <section className="space-y-3">
            <h2 className="text-sm font-semibold">{t('monitoring:editor.sections.watch')}</h2>
            <div className="space-y-2">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="monitor-editor-name">
                {t('monitoring:editor.fields.name')}
              </label>
              <input
                id="monitor-editor-name"
                data-testid="monitor-editor-name"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('name')}
              />
              {errors.name && <p className="text-sm text-destructive">{String(errors.name.message)}</p>}
            </div>
            <div className="space-y-2">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="monitor-editor-description">
                {t('monitoring:editor.fields.description')}
              </label>
              <textarea
                id="monitor-editor-description"
                data-testid="monitor-editor-description"
                className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('description')}
              />
            </div>
            <div className="space-y-2">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="monitor-editor-kind">
                {t('monitoring:editor.fields.kind')}
              </label>
              <select
                id="monitor-editor-kind"
                data-testid="monitor-editor-kind"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                value={watchKind}
                onChange={(e) => handleKindChange(e.target.value as MonitorKind)}
                disabled={!isNew}
                aria-describedby={isNew ? undefined : 'monitor-editor-kind-fixed'}
              >
                {MONITOR_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {t(/* i18n-dynamic */ `monitoring:kinds.${kind}`)}
                  </option>
                ))}
              </select>
              {!isNew && <p id="monitor-editor-kind-fixed" className="text-xs text-muted-foreground">{t('monitoring:editor.kindFixed')}</p>}
            </div>
            <MonitorConditionFields kind={watchKind} name="condition" />
            {watchKind === 'network_check' && <>
              <NetworkCheckAssetBinding
                orgId={isPartnerOwned ? null : ownerOrgId}
                assetId={(watch('condition').assetId as string | undefined) ?? null}
                onSelect={asset => setValue('condition', bindNetworkAsset(getValues('condition'), asset), { shouldDirty: true })}
              />
              {assetPrefillError && <p role="alert" className="text-sm text-destructive">
                {t('monitoring:editor.networkCheckAsset.failed')}{' '}
                <button type="button" className="underline" onClick={() => setAssetPrefillAttempt(value => value + 1)}>{t('common:actions.retry')}</button>
              </p>}
            </>}
            {errors.condition && (
              <p role="alert" data-testid="monitor-editor-condition-error" className="text-sm text-destructive">
                {t('monitoring:editor.errors.invalidCondition')}
              </p>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-semibold">{t('monitoring:editor.sections.lifecycle')}</h2>
            <div className="space-y-2 sm:w-1/2 sm:pr-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="monitor-editor-severity">
                {t('monitoring:editor.fields.severity')}
              </label>
              <select
                id="monitor-editor-severity"
                data-testid="monitor-editor-severity"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('severity')}
              >
                {['critical', 'high', 'medium', 'low', 'info'].map((sev) => (
                  <option key={sev} value={sev}>
                    {t(/* i18n-dynamic */ `monitoring:severities.${sev}`)}
                  </option>
                ))}
              </select>
            </div>
            <MonitorLifecycleFields
              orgId={isPartnerOwned ? null : ownerOrgId}
              ready={!loading}
              showPartnerWideHint={hydrated && isPartnerOwned}
            />
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-semibold">{t('monitoring:editor.sections.respond')}</h2>
            <div className="space-y-2">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="monitor-editor-ai-agent">
                {t('monitoring:editor.fields.aiAgent')}
              </label>
              <select
                id="monitor-editor-ai-agent"
                data-testid="monitor-editor-ai-agent"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('aiAgentId')}
                value={watchAiAgentId ?? ''}
              >
                <option value="">—</option>
                {watchAiAgentId && !aiAgents.data.some((agent) => agent.id === watchAiAgentId) && (
                  <option value={watchAiAgentId}>{watchAiAgentId}</option>
                )}
                {aiAgents.data.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
              <ListLoadNotice
                list={aiAgents}
                failedText={t('monitoring:editor.pickers.aiAgentsFailed')}
                testId="monitor-editor-ai-agents"
              />
            </div>
            <p className="text-xs text-muted-foreground">{t('monitoring:editor.responsesHint')}</p>
            <ActionsEditor
              name="responses"
              parameterProblems={actionParameterProblems(watch('responses') ?? [], scripts.data, tScripts)}
              compact
              allowAiTriage={!!watchAiAgentId}
              scripts={scripts.data}
              notificationChannels={notificationChannels}
              channelsLoaded={channelsLoaded}
              channelsNotice={channelsNotice}
              softwareCatalog={softwareCatalog.data}
              scriptsNotice={scriptsNotice}
              softwareNotice={softwareNotice}
            />
            <RestartResponseFields />
            {errors.responses && (
              <p role="alert" data-testid="monitor-editor-responses-error" className="text-sm text-destructive">
                {(errors.responses.root?.message ?? errors.responses.message) === RESTART_SERVICE_NAME_ISSUE
                  ? t('monitoring:editor.errors.restartServiceRequiresName')
                  : t('monitoring:editor.errors.invalidResponses')}
              </p>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-semibold">{t('monitoring:editor.sections.notify')}</h2>
            <Controller
              name="deliveryMode"
              control={control}
              render={({ field }) => (
                <div className="grid gap-2 sm:grid-cols-3">
                  {(['inherit', 'channels', 'none'] as const).map((mode) => (
                    <label key={mode} className="flex items-center gap-2 text-sm">
                      <input
                        type="radio"
                        value={mode}
                        checked={field.value === mode}
                        onChange={() => field.onChange(mode)}
                        data-testid={`monitor-editor-delivery-${mode}`}
                      />
                      {t(/* i18n-dynamic */ `monitoring:editor.deliveryModes.${mode}`)}
                    </label>
                  ))}
                </div>
              )}
            />
            {[channelRail, escalationRail].map((rail, index) => (
              <StateRegion key={index} label={t('alerts:deliveryPage.title')}>
                {rail.status === 'loading' ? (
                  <p role="status" data-state-loading="">{t('alerts:deliveryPage.loading')}</p>
                ) : rail.error && !(index === 1 && rail.error.kind === 'forbidden' && channelRail.error?.kind === 'forbidden') ? (
                  // Both lists refused is one refusal, said once.
                  <LoadErrorState
                    error={rail.error}
                    onRetry={rail.reload}
                    title={t('alerts:deliveryPage.loadFailed')}
                    size="sm"
                    testId={`monitor-editor-delivery-rail-${index}`}
                  />
                ) : null}
              </StateRegion>
            ))}

            {watchDeliveryMode === 'channels' && (
              <Controller
                name="deliveryChannelIds"
                control={control}
                render={({ field }) => (
                  // Checkboxes, as in the delivery drawers: a plain click in a multiple
                  // select would drop every other choice, also one the list lacks.
                  <fieldset
                    data-testid="monitor-editor-channels"
                    disabled={!channelsLoaded}
                    className="max-h-64 space-y-1 overflow-y-auto rounded-md border bg-background px-3 py-2 disabled:opacity-60"
                  >
                    <legend className="px-1 text-xs font-medium text-muted-foreground">{t('monitoring:editor.fields.channels')}</legend>
                    {[
                      ...field.value
                        .filter((id) => !notificationChannels.some((channel) => channel.id === id))
                        .map((id) => ({ id, label: unknownChannel(id) })),
                      ...notificationChannels.map((channel) => ({ id: channel.id, label: `${channel.name} (${channel.type})` })),
                    ].map(({ id, label }) => (
                      <label key={id} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          data-testid={`monitor-editor-channel-${id}`}
                          checked={field.value.includes(id)}
                          onChange={(event) => field.onChange(event.target.checked
                            ? [...field.value, id]
                            : field.value.filter((chosen) => chosen !== id))}
                          onBlur={field.onBlur}
                          className="h-4 w-4 shrink-0 rounded border-muted"
                        />
                        <span className="min-w-0 break-words">{label}</span>
                      </label>
                    ))}
                    {channelsLoaded && notificationChannels.length === 0 && (
                      <p className="text-xs text-muted-foreground">{t('alerts:notificationChannelsPage.noChannelsConfiguredYet')}</p>
                    )}
                  </fieldset>
                )}
              />
            )}
            {watchDeliveryMode === 'inherit' && <p className="text-xs text-muted-foreground">{t('monitoring:editor.deliveryPreview.draft')}</p>}
            {watchDeliveryMode === 'inherit' && (
              <DeliveryPreview
                orgId={monitorOrgId ?? currentOrgId}
                severity={watchSeverity}
                kind={watchKind}
                channels={notificationChannels}
                escalationOverride={compatibleEscalationPolicies.find(p => p.id === watchEscalationPolicyId) ?? null}
              />
            )}
            {watchDeliveryMode !== 'none' && (
              <div className="space-y-2">
                <label htmlFor="monitor-editor-escalation-policy" className="text-xs font-medium text-muted-foreground">
                  {t('monitoring:editor.fields.escalationPolicy')}
                </label>
                <Controller
                  name="escalationPolicyId"
                  control={control}
                  render={({ field }) => (
                    <select {...field} id="monitor-editor-escalation-policy" data-testid="monitor-editor-escalation-policy"
                      className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      value={field.value ?? ''} disabled={escalationRail.status !== 'success'}>
                      <option value="">{t('monitoring:editor.deliveryModes.inherit')}</option>
                      <UnlistedOption value={field.value} items={compatibleEscalationPolicies} label={storedPolicyName} />
                      {compatibleEscalationPolicies.map(policy => <option key={policy.id} value={policy.id}>{policy.name}</option>)}
                    </select>
                  )}
                />
              </div>
            )}
            {showPsaBoardSelect && (
              <div className="space-y-2">
                <label htmlFor="monitor-editor-psa-board" className="text-xs font-medium text-muted-foreground">
                  {t('monitoring:editor.fields.psaBoard')}
                </label>
                <select id="monitor-editor-psa-board" data-testid="monitor-editor-psa-board"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" {...register('psaBoardId')}
                  value={watchPsaBoardId ?? ''}>
                  <option value="">{t('monitoring:editor.psaBoardDefault')}</option>
                  {watchPsaBoardId && !psaBoards?.some(b => String(b.id) === watchPsaBoardId) && (
                    <option value={watchPsaBoardId}>{`#${watchPsaBoardId}`}</option>
                  )}
                  {psaBoards?.map(b => <option key={b.id} value={String(b.id)}>{b.name}</option>)}
                </select>
                <p className="text-xs text-muted-foreground">{t('monitoring:editor.psaBoardHelp')}</p>
              </div>
            )}
            {!showPsaBoardSelect && psaBoardsUnavailable && (
              <p className="text-xs text-muted-foreground" data-testid="monitor-editor-psa-board-unavailable">
                {t('monitoring:editor.psaBoardUnavailable')}
              </p>
            )}
            {!showPsaBoardSelect && loadedPsaBoardId !== null && (!isPartnerScope || !canManagePartnerWide || psaLookupSettled) && (
              <p className="text-xs text-muted-foreground" data-testid="monitor-editor-psa-board-readonly">
                {t('monitoring:editor.psaBoardReadOnly', { id: loadedPsaBoardId })}
              </p>
            )}
            <a href="/alerts/delivery" data-testid="monitor-editor-delivery-home" className="text-sm text-primary underline">
              {t('monitoring:editor.deliveryPreview.manage')}
            </a>
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-semibold">{t('monitoring:editor.sections.escalate')}</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground" htmlFor="monitor-editor-recurrence-threshold">
                  {t('monitoring:editor.fields.recurrenceThreshold')}
                </label>
                <input
                  id="monitor-editor-recurrence-threshold"
                  data-testid="monitor-editor-recurrence-threshold"
                  type="number"
                  min={2}
                  max={100}
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('recurrenceThreshold', {
                    // `valueAsNumber` turns an emptied field into NaN, which
                    // this field's `.nullable().optional()` schema rejects —
                    // blocking the save an operator uses to turn escalation
                    // back OFF, with no field-level message pointing at why.
                    // react-hook-form also runs `setValueAs` over the
                    // registered DEFAULT value (not only live DOM events), so
                    // this must tolerate `null`/`undefined` too — `Number(null)`
                    // is 0, which silently passed `.min(2)` as a false "too
                    // small" error instead of staying null.
                    setValueAs: (v: string | number | null) => (v === '' || v == null ? null : Number(v)),
                  })}
                />
                {errors.recurrenceThreshold && (
                  <p className="text-xs text-destructive">{String(errors.recurrenceThreshold.message)}</p>
                )}
              </div>
              <div className="space-y-2">
                <label
                  className="text-xs font-medium text-muted-foreground"
                  htmlFor="monitor-editor-recurrence-window-days"
                >
                  {t('monitoring:editor.fields.recurrenceWindowDays')}
                </label>
                <input
                  id="monitor-editor-recurrence-window-days"
                  data-testid="monitor-editor-recurrence-window-days"
                  type="number"
                  min={1}
                  max={365}
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('recurrenceWindowDays', {
                    setValueAs: (v: string | number | null) => (v === '' || v == null ? null : Number(v)),
                  })}
                />
                {errors.recurrenceWindowDays && (
                  <p className="text-xs text-destructive">{String(errors.recurrenceWindowDays.message)}</p>
                )}
              </div>
            </div>

            <ActionsEditor
              name="recurrenceActions"
              parameterProblems={actionParameterProblems(watch('recurrenceActions') ?? [], scripts.data, tScripts)}
              compact
              allowAiTriage={!!watchAiAgentId}
              scripts={scripts.data}
              notificationChannels={notificationChannels}
              channelsLoaded={channelsLoaded}
              channelsNotice={channelsNotice}
              softwareCatalog={softwareCatalog.data}
              scriptsNotice={scriptsNotice}
              softwareNotice={softwareNotice}
            />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" data-testid="monitor-editor-pause-responses" {...register('pauseResponsesOnEscalation')} />
              {t('monitoring:editor.fields.pauseResponses')}
            </label>
            <p className="text-xs text-muted-foreground">{t('monitoring:editor.recurrenceHint')}</p>
          </section>

          {!isNew && (
            <section className="space-y-3" data-testid="monitor-editor-deployed-card">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">{t('monitoring:editor.sections.deployed')}</h2>
                {canWrite && <button
                  type="button"
                  data-testid="monitor-editor-deploy"
                  onClick={() => setDeployOpen(true)}
                  className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
                >
                  {t('monitoring:deploy.attachToPolicy')}
                </button>}
              </div>
              {attachmentsFailed && (
                <p role="alert" className="text-sm text-destructive">
                  {t('monitoring:editor.errors.attachments')}{' '}
                  <button
                    type="button"
                    data-testid="monitor-editor-attachments-retry"
                    onClick={() => void fetchAttachments()}
                    className="font-medium underline"
                  >
                    {t('common:actions.retry')}
                  </button>
                </p>
              )}
              {attachments.length === 0 ? !attachmentsFailed && (
                <p className="text-sm text-muted-foreground">{t('monitoring:editor.noAttachments')}</p>
              ) : (
                <ul className="space-y-2">
                  {attachments.map((attachment) => (
                    <li
                      key={attachment.id}
                      data-testid={`monitor-editor-attachment-${attachment.id}`}
                      className="flex items-center justify-between rounded-md border bg-background px-4 py-2 text-sm"
                    >
                      <a href={`/configuration-policies/${attachment.configPolicyId}`} className="text-primary hover:underline">
                        {attachment.policyName}
                      </a>
                      {canWrite && <button
                        type="button"
                        data-testid={`monitor-editor-detach-${attachment.id}`}
                        onClick={() => setDetaching(attachment)}
                        aria-label={t('monitoring:deploy.detachFrom', { policy: attachment.policyName })}
                        className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-destructive"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>}
                    </li>
                  ))}
                </ul>
              )}
              <MonitorDevicesLink key={attachmentsVersion} monitorId={monitorId!} onOpen={openAllDevices} />
            </section>
          )}

          </fieldset>
          {/* Outside the locked fields: Save keeps the focus. */}
          <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-between">
            {!isNew && canWrite ? (
              <button
                type="button"
                disabled={held}
                data-testid="monitor-editor-delete"
                onClick={() => setConfirmingDelete(true)}
                className="h-11 rounded-md border border-destructive/40 px-6 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {t('monitoring:editor.actions.delete')}
              </button>
            ) : (
              <span />
            )}
            <div className="flex flex-col-reverse gap-3 sm:flex-row">
            <a
              href={listAddress}
              onClick={(event) => claimSamePageHashClick(event)}
              data-testid="monitor-editor-cancel"
              className="flex h-11 items-center justify-center rounded-md border px-6 text-sm font-medium hover:bg-muted"
            >
              {t('common:actions.cancel')}
            </a>
            <button
              ref={saveRef}
              type="submit"
              data-testid="monitor-editor-save"
              disabled={switching || !canWrite}
              aria-disabled={isLoading || held || undefined}
              title={canWrite ? undefined : t('monitoring:list.readOnly')}
              className="flex h-11 items-center justify-center rounded-md bg-primary px-6 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isLoading ? t('monitoring:editor.actions.saving') : t('monitoring:editor.actions.save')}
            </button>
            </div>
          </div>
        </form>
        </>
        )}

        {!isNew && monitorId && (
          <DeployMonitorDialog
            monitorId={monitorId}
            orgId={monitorOrgId}
            open={deployOpen}
            onClose={() => setDeployOpen(false)}
            onDeployed={() => {
              setDeployOpen(false);
              setAttachmentsVersion((version) => version + 1);
              void fetchAttachments();
            }}
          />
        )}

        <ConfirmDialog
          open={detaching !== null}
          onClose={() => setDetaching(null)}
          onConfirm={() => detaching && void handleDetach(detaching.id)}
          title={t('monitoring:deploy.detachConfirm', { policy: detaching?.policyName ?? '' })}
          message={t('monitoring:deploy.detachMessage', { name: loadedName ?? '', policy: detaching?.policyName ?? '' })}
          confirmLabel={t('monitoring:deploy.detach')}
          isLoading={detachRunning}
          dialogTestId="monitor-editor-detach-dialog"
          confirmTestId="monitor-editor-detach-confirm"
        />

        <DisableMonitorsQuestion
          monitors={askedOff && [askedOff]}
          onClose={() => setAskedOff(null)}
          onConfirm={() => void handleSwitch(false)}
          isLoading={switching}
          testId="monitor-editor"
        />

        <ConfirmDialog
          open={confirmingDelete}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void handleDelete()}
          title={t('monitoring:editor.actions.delete')}
          message={
            <>
              {t('monitoring:list.deleteConfirm', { name: watch('name') })}
              {attachments.length > 0 && (
                <> {t('monitoring:list.attachedOne', { count: attachments.length, formatted: formatNumber(attachments.length) })}</>
              )}
            </>
          }
          confirmLabel={t('monitoring:editor.actions.delete')}
          isLoading={deleting}
          confirmTestId="monitor-editor-delete-confirm"
        />
      </div>
    </FormProvider>
  );
}
