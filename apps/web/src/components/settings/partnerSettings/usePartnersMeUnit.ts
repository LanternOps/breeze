import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  PartnerSettings,
  SupportedLocale,
  DateFormat,
  TimeFormat,
  InheritableSecuritySettings,
  InheritableNotificationSettings,
  InheritableEventLogSettings,
  InheritableDefaultSettings,
  InheritableBrandingSettings,
  InheritableAiBudgetSettings,
  AiApprovalSettings,
  InheritableRemoteAccessSettings,
  PartnerNetworkProxySettings,
  IpAllowlistStatus,
  SendingDomainsCapabilityDto,
  SecurityLimitKey,
} from '@breeze/shared';
import { isValidMaintenanceWindow, isHttpUrl, SECURITY_LIMIT_KEYS, PORTAL_PRIMARY_COLOR_PATTERN, isPortalLogoUrl } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { HttpError } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { runAction, ActionError } from '@/lib/runAction';
import { isTrayIconErrorCode } from '@/lib/logoDataUrl';
import { i18n } from '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { normalizeLocale } from '@/lib/appearance';
import { fetchSendingDomains } from '@/lib/api/sendingDomains';
import { getPartnersMe, invalidatePartnersMe } from '@/lib/api/partnersMe';
import { PARTNER_SETTINGS_SAVED_EVENT } from '../../auth/MfaPolicyOffBanner';
import { currentIpCovered, invalidSecurityLimits, SECURITY_LIMIT_FIELD_IDS } from '../PartnerSecurityTab';
import { parseThresholds } from '../AiBudgetThresholdsInput';
import type { PinnableVersions } from '../AgentVersionPinSelectors';
import type { TopologyFeatureFlags } from '../PartnerModulesCard';
import type { ServiceManagementMode } from '@/stores/orgStore';
import { stableStringify } from './partnerSettingsDraftStore';
import {
  AI_LIMIT_FIELD_IDS, invalidAiLimits, invalidProviderFields, isEnrollmentDeviceCountValid, providerFieldId,
} from './partnerFieldLimits';
import { UNIT_TABS, type PartnersMeTab, type SaveOutcome, type SaveUnit, type TabValidity } from './saveUnits';
import { tabFromHash, type TabKey } from './tabRegistry';
import { useHashState } from '@/lib/useHashState';
import { useFeaturesStore } from '@/stores/featuresStore';

export type Partner = {
  id: string;
  name: string;
  slug: string;
  type: string;
  plan: string;
  // First-class partner timezone column (#1318); the canonical tz default.
  timezone?: string;
  // Plain-text signature appended to outbound customer emails (quote sends).
  emailSignature?: string | null;
  // `topologyFeatureFlags` is not on the shared PartnerSettings type yet; the
  // card owns its shape, so the intersection stays local to this page.
  settings: PartnerSettings & { topologyFeatureFlags?: TopologyFeatureFlags };
  // #5075 W04: which service-desk/billing module this partner runs. Undefined
  // before the fetch resolves and on an API too old to send it.
  serviceManagementMode?: ServiceManagementMode;
  createdAt: string;
};

/** The editable form state of the ten tabs saved by `PATCH /orgs/partners/me`. */
export type PartnersMeState = {
  companyName: string;
  emailSignature: string;
  contact: NonNullable<PartnerSettings['contact']>;
  address: NonNullable<PartnerSettings['address']>;
  timezone: string;
  /** `undefined` is "not set" for these three. */
  dateFormat: DateFormat | undefined;
  timeFormat: TimeFormat | undefined;
  language: SupportedLocale | undefined;
  security: InheritableSecuritySettings;
  notifications: InheritableNotificationSettings;
  eventLogs: InheritableEventLogSettings;
  defaults: InheritableDefaultSettings;
  branding: InheritableBrandingSettings;
  aiBudgets: InheritableAiBudgetSettings;
  /**
   * The AI Budgets alert-threshold box as typed. `null` until the user edits
   * it. Unparseable text never reaches `aiBudgets`, so it lives here, above the
   * panel, and survives a tab switch (spec §3.3).
   */
  aiBudgetsThresholdsRaw: string | null;
  aiApprovals: AiApprovalSettings;
  remoteAccess: InheritableRemoteAccessSettings;
  networkProxy: PartnerNetworkProxySettings;
};


export const PARTNERS_ME_FIELD_IDS = {
  companyName: 'company-name',
  website: 'contact-website',
  maintenanceWindow: 'partner-defaults-maintenance-window',
  enrollmentDeviceCount: 'partner-enrollment-device-count',
  aiBudgetThresholds: 'partner-ai-budget-thresholds',
  brandingPrimaryColor: 'partner-branding-primary-color',
  brandingSecondaryColor: 'partner-branding-secondary-color',
  brandingLogoUrl: 'logo-url-input',
} as const;

export function stateFromPartner(data: Partner): PartnersMeState {
  const settings = data.settings || ({} as Partner['settings']);
  // Keep only a real boolean: anything else is "never chose" (platform default).
  const dedicated = settings.networkProxy?.dedicatedTunnelOrigin;
  return {
    companyName: data.name || '',
    emailSignature: data.emailSignature || '',
    contact: {
      name: settings.contact?.name || '',
      email: settings.contact?.email || '',
      phone: settings.contact?.phone || '',
      website: settings.contact?.website || '',
      supportPhone: settings.contact?.supportPhone,
      supportEmail: settings.contact?.supportEmail,
    },
    address: settings.address || {},
    // Prefer the legacy JSONB key the UI has always written, then the
    // first-class `partners.timezone` column (#1318), then UTC.
    timezone: settings.timezone || data.timezone || 'UTC',
    dateFormat: settings.dateFormat || undefined,
    timeFormat: settings.timeFormat || undefined,
    language: normalizeLocale(settings.language) ?? undefined,
    security: settings.security || {},
    notifications: settings.notifications || {},
    eventLogs: settings.eventLogs || {},
    defaults: settings.defaults || {},
    branding: settings.branding || {},
    aiBudgets: settings.aiBudgets || {},
    aiBudgetsThresholdsRaw: null,
    aiApprovals: settings.aiApprovals || {},
    remoteAccess: settings.remoteAccessProviders || {},
    networkProxy: typeof dedicated === 'boolean' ? { dedicatedTunnelOrigin: dedicated } : {},
  };
}

/** The contact block as the API stores it: trimmed, a blank field left out. */
function contactPayload(contact: PartnersMeState['contact']) {
  return {
    name: contact.name || undefined,
    email: contact.email || undefined,
    phone: contact.phone || undefined,
    // Trimmed to match the validity check, so a whitespace-only entry never
    // passes the client and then fails server-side.
    website: contact.website?.trim() || undefined,
    // The API keeps these two when they are left out; '' clears one.
    supportPhone: contact.supportPhone?.trim(),
    supportEmail: contact.supportEmail?.trim(),
  };
}

function addressPayload(address: PartnersMeState['address']) {
  return {
    street1: address.street1 || undefined,
    street2: address.street2 || undefined,
    city: address.city || undefined,
    region: address.region || undefined,
    postalCode: address.postalCode || undefined,
    country: address.country || undefined,
  };
}

/** What the company tab holds, in the form the API stores it; a blank field equals one never filled. */
function companyValues(state: PartnersMeState) {
  const contact = contactPayload(state.contact);
  return {
    name: state.companyName.trim(),
    emailSignature: state.emailSignature.trim() ? state.emailSignature : null,
    contact: { ...contact, supportPhone: contact.supportPhone || undefined, supportEmail: contact.supportEmail || undefined },
    address: addressPayload(state.address),
  };
}

const same = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);

/**
 * Security fields that differ, one by one. An empty allowlist is "not set", and
 * so is a step-up checkbox that was ticked and unticked again.
 */
function securityChanges(state: InheritableSecuritySettings, baseline: InheritableSecuritySettings) {
  const values = (security: InheritableSecuritySettings): Record<string, unknown> =>
    ({ ...security, ipAllowlist: security.ipAllowlist?.length ? security.ipAllowlist : undefined });
  const next = values(state);
  const was = values(baseline);
  return Object.fromEntries(
    [...new Set([...Object.keys(was), ...Object.keys(next)])]
      .filter(key => !same(next[key], was[key]) && !(key === 'allowIdpStepUp' && !next[key] && !was[key]))
      .map(key => [key, next[key] ?? null]),
  );
}

/**
 * The PATCH body: only what differs from the loaded settings, so a save leaves
 * alone what another administrator stored meanwhile. The API merges `security`
 * by field and replaces every other settings block as a whole, so a changed
 * block goes out complete (a field left out of it is removed). `null` removes
 * a security field or a regional setting.
 */
export function buildPartnersMePayload(state: PartnersMeState, baseline: PartnersMeState): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  if (state.timezone !== baseline.timezone) settings.timezone = state.timezone;
  for (const key of ['dateFormat', 'timeFormat', 'language'] as const) {
    if (state[key] !== baseline[key]) settings[key] = state[key] ?? null;
  }

  const company = companyValues(state);
  const savedCompany = companyValues(baseline);
  if (!same(company.contact, savedCompany.contact)) settings.contact = contactPayload(state.contact);
  if (!same(company.address, savedCompany.address)) settings.address = company.address;

  const security = securityChanges(state.security, baseline.security);
  if (Object.keys(security).length > 0) settings.security = security;

  for (const key of ['notifications', 'eventLogs', 'defaults', 'branding', 'aiBudgets', 'aiApprovals', 'networkProxy'] as const) {
    if (!same(state[key], baseline[key])) settings[key] = state[key];
  }
  if (!same(state.remoteAccess, baseline.remoteAccess)) settings.remoteAccessProviders = state.remoteAccess;

  const payload: Record<string, unknown> = Object.keys(settings).length > 0 ? { settings } : {};
  if (company.name && company.name !== savedCompany.name) payload.name = company.name;
  // Top-level partner column (not settings JSONB): null clears it.
  if (company.emailSignature !== savedCompany.emailSignature) payload.emailSignature = company.emailSignature;
  return payload;
}

/**
 * Security limits the API rejected on the last save, each with the value that
 * was sent. A verdict holds only while the field still has that value.
 */
export type SecurityServerErrors = Partial<Record<SecurityLimitKey, { message: string; sent: unknown }>>;

type ValidationDetails = { formErrors?: unknown; fieldErrors?: unknown };

function validationDetails(body: unknown): ValidationDetails | null {
  if (!body || typeof body !== 'object') return null;
  const details = (body as { details?: unknown }).details;
  return details && typeof details === 'object' && !Array.isArray(details) ? (details as ValidationDetails) : null;
}

/** Field error path of a security limit in the API's validation 400 (apps/api/src/lib/validation.ts). */
const securityLimitPath = (key: SecurityLimitKey) => `settings.security.${key}`;

/**
 * Reads the security limits out of a `PATCH /orgs/partners/me` validation 400
 * (`details.fieldErrors`), so the form can put the server's message on the
 * field instead of only in a toast (#10081).
 */
export function securityServerErrorsFrom(body: unknown, sent: InheritableSecuritySettings): SecurityServerErrors {
  const fieldErrors = validationDetails(body)?.fieldErrors;
  if (!fieldErrors || typeof fieldErrors !== 'object' || Array.isArray(fieldErrors)) return {};
  const out: SecurityServerErrors = {};
  for (const key of SECURITY_LIMIT_KEYS) {
    const messages = (fieldErrors as Record<string, unknown>)[securityLimitPath(key)];
    const message = Array.isArray(messages) ? messages.find((m): m is string => typeof m === 'string' && m.length > 0) : undefined;
    if (message) out[key] = { message, sent: sent[key] };
  }
  return out;
}

/**
 * True when every problem in a validation 400 is a security limit that the
 * form will show on its field: the path is mapped and the field still holds
 * the value that was sent (an edit made during the request drops the
 * server's verdict). Only then does the toast drop the details: a problem
 * with no field to show it on must still reach the user.
 */
export function allValidationErrorsShownOnFields(
  body: unknown,
  sent: InheritableSecuritySettings,
  current: InheritableSecuritySettings,
): boolean {
  const details = validationDetails(body);
  if (!details) return false;
  const { formErrors, fieldErrors } = details;
  if (Array.isArray(formErrors) && formErrors.length > 0) return false;
  if (!fieldErrors || typeof fieldErrors !== 'object' || Array.isArray(fieldErrors)) return false;
  const paths = Object.keys(fieldErrors);
  const mapped = new Set(SECURITY_LIMIT_KEYS.map(securityLimitPath));
  if (paths.length === 0 || !paths.every(path => mapped.has(path))) return false;
  const rejected = securityServerErrorsFrom(body, sent);
  const shown = activeSecurityServerErrors(current, rejected);
  return Object.keys(rejected).length === paths.length && Object.keys(shown).length === paths.length;
}

/** The server messages still standing: the field holds the value that was rejected. */
export function activeSecurityServerErrors(
  security: InheritableSecuritySettings,
  errors: SecurityServerErrors,
): Partial<Record<SecurityLimitKey, string>> {
  const out: Partial<Record<SecurityLimitKey, string>> = {};
  for (const key of SECURITY_LIMIT_KEYS) {
    const e = errors[key];
    if (e && security[key] === e.sent) out[key] = e.message;
  }
  return out;
}

function tabValidity(invalidFieldIds: string[]): TabValidity {
  return { isValid: invalidFieldIds.length === 0, invalidCount: invalidFieldIds.length, firstInvalidFieldId: invalidFieldIds[0] ?? null };
}

/**
 * Field checks that used to run only inside `handleSave` now run on every edit
 * (spec §3.5); each field also shows its own inline error.
 */
export function partnersMeValidity(
  state: PartnersMeState,
  serverErrors: SecurityServerErrors = {},
  baseline?: PartnersMeState | null,
): Partial<Record<TabKey, TabValidity>> {
  const website = state.contact.website?.trim() || '';
  const mw = state.defaults.maintenanceWindow;
  const raw = state.aiBudgetsThresholdsRaw;
  const rejected = activeSecurityServerErrors(state.security, serverErrors);
  const invalidLimits = new Set([...invalidSecurityLimits(state.security), ...(Object.keys(rejected) as SecurityLimitKey[])]);
  // #11823: same rules as the API, applied only to a value the user changed; a legacy
  // stored value must not block saving an unrelated tab (the API likewise accepts it).
  const b = state.branding;
  const was = baseline?.branding ?? {};
  const bad = (v: string | undefined, prev: string | undefined, ok: (x: string) => boolean) => !!v && v !== prev && !ok(v);
  const isHex = (x: string) => PORTAL_PRIMARY_COLOR_PATTERN.test(x);
  const brandingInvalid = [
    ...(bad(b.primaryColor, was.primaryColor, isHex) ? [PARTNERS_ME_FIELD_IDS.brandingPrimaryColor] : []),
    ...(bad(b.secondaryColor, was.secondaryColor, isHex) ? [PARTNERS_ME_FIELD_IDS.brandingSecondaryColor] : []),
    ...(bad(b.logoUrl, was.logoUrl, isPortalLogoUrl) ? [PARTNERS_ME_FIELD_IDS.brandingLogoUrl] : []),
  ];
  // A changed block goes out complete and the API checks all of it, so all of
  // it is checked here. An unchanged one is not sent: a wrong stored value must
  // not stop the save of another tab.
  const changed = (key: 'defaults' | 'aiBudgets' | 'remoteAccess') => !baseline || !same(state[key], baseline[key]);
  return {
    branding: tabValidity(brandingInvalid),
    company: tabValidity([
      // Required. The save cannot carry an empty name (the old one would stay),
      // so it is refused here. A partner stored without one can still save the rest.
      ...(state.companyName.trim() === '' && baseline?.companyName.trim() !== '' ? [PARTNERS_ME_FIELD_IDS.companyName] : []),
      ...(website !== '' && !isHttpUrl(website) ? [PARTNERS_ME_FIELD_IDS.website] : []),
    ]),
    defaults: tabValidity([
      ...(typeof mw === 'string' && mw.trim() !== '' && !isValidMaintenanceWindow(mw) ? [PARTNERS_ME_FIELD_IDS.maintenanceWindow] : []),
      ...(changed('defaults') && !isEnrollmentDeviceCountValid(state.defaults.defaultEnrollmentDeviceCount) ? [PARTNERS_ME_FIELD_IDS.enrollmentDeviceCount] : []),
    ]),
    remoteAccess: tabValidity(changed('remoteAccess')
      ? (state.remoteAccess.providers ?? []).flatMap(p => invalidProviderFields(p, baseline?.remoteAccess.providers?.find(was => was.id === p.id)).map(field => providerFieldId(p.id, field)))
      : []),
    // The box always renders (#9666: the caps no longer hide behind the AI switch).
    aiBudgets: tabValidity([
      ...(changed('aiBudgets') ? invalidAiLimits(state.aiBudgets).map(key => AI_LIMIT_FIELD_IDS[key]) : []),
      ...(raw !== null && !parseThresholds(raw).ok ? [PARTNERS_ME_FIELD_IDS.aiBudgetThresholds] : []),
    ]),
    // Bounds shared with the API (#10081); in form order so the status link opens the first one.
    security: tabValidity(SECURITY_LIMIT_KEYS.filter(key => invalidLimits.has(key)).map(key => SECURITY_LIMIT_FIELD_IDS[key])),
  };
}

/** One serialised snapshot per tab; a tab is dirty when its snapshot differs from the baseline's. */
export function tabSnapshots(state: PartnersMeState): Record<PartnersMeTab, string> {
  const raw = state.aiBudgetsThresholdsRaw;
  // Unparseable threshold text is an edit even though `aiBudgets` is unchanged.
  const thresholdsDraft = raw !== null && !parseThresholds(raw).ok ? raw : undefined;
  // Approval mode is stored in `aiBudgets` but edited on the AI Approvals tab,
  // so it counts toward that tab's dirty state, not AI Budgets'.
  const { approvalMode, ...budgets } = state.aiBudgets;
  return {
    company: stableStringify(companyValues(state)),
    regional: stableStringify([state.timezone, state.dateFormat, state.timeFormat, state.language]),
    security: stableStringify(securityChanges(state.security, {})),
    notifications: stableStringify(state.notifications),
    eventLogs: stableStringify(state.eventLogs),
    defaults: stableStringify(state.defaults),
    branding: stableStringify(state.branding),
    aiBudgets: stableStringify({ b: budgets, t: thresholdsDraft }),
    aiApprovals: stableStringify({ a: state.aiApprovals, m: approvalMode }),
    remoteAccess: stableStringify({ r: state.remoteAccess, p: state.networkProxy }),
  };
}

export async function runPartnerSave(
  payload: Record<string, unknown>,
  deps: {
    onUnauthorized: () => void;
    /** The header Save shows one aggregate toast for every unit, so it omits the per-request one. */
    silentSuccess?: boolean;
    /** True when the form shows every problem of this validation 400 on its field (plain toast then). */
    shownOnFields?: (body: unknown) => boolean;
  }
): Promise<Partner> {
  return runAction<Partner>({
    request: () => fetchWithAuth('/orgs/partners/me', { method: 'PATCH', body: JSON.stringify(payload) }),
    successMessage: deps.silentSuccess ? undefined : i18n.t('settings:partnerSettingsPage.saved'),
    errorFallback: i18n.t('settings:partnerSettingsPage.saveFailed'),
    // A 400 whose every problem is shown on its field gets a plain toast; the
    // field and the status line say what to fix (#10081).
    // A refused tray icon (#13240) names its reason.
    friendly: (code, _message, body) => {
      if (isTrayIconErrorCode(code)) return i18n.t(/* i18n-dynamic */ `settings:partnerBranding.trayIconErrors.${code}`);
      return deps.shownOnFields?.(body) ? i18n.t('settings:partnerSettingsPage.fieldRejected') : undefined;
    },
    onUnauthorized: deps.onUnauthorized,
  });
}

/** Why saving may lock the user out: their address is not on the list, or it could not be checked. */
export type IpLockoutRisk = 'notCovered' | 'unknown';

/**
 * The allowlist lockout guard. Returns what to ask before the save, or null.
 *  - status known and current IP not covered → precise warning
 *  - status unavailable (fetch failed) → generic warning: coverage cannot be
 *    verified and the check must not be skipped silently
 */
function ipLockoutRisk(state: PartnersMeState, ipStatus: IpAllowlistStatus | null, ipStatusUnavailable: boolean): IpLockoutRisk | null {
  const nextList = state.security.ipAllowlist ?? [];
  if (nextList.length === 0) return null;
  if (ipStatus && !currentIpCovered(ipStatus.currentIp, nextList)) return 'notCovered';
  return ipStatusUnavailable ? 'unknown' : null;
}

const toLogin = () => { void navigateTo('/login', { replace: true }); };

/**
 * The Sender Addresses capability, or null when the tab should stay hidden.
 * /config reports whether this instance has an EMAIL_DOMAINS_PROVIDER (off by
 * default everywhere); the list is read only when it does, because without one
 * every sending-domains route answers 404 (#9949). When /config itself could
 * not be read, the list read decides instead, so a transient failure does not
 * hide a configured feature for the session. A 404 from the list still reads
 * as "hidden" rather than an error.
 */
async function probeSendingDomains(): Promise<SendingDomainsCapabilityDto | null> {
  await useFeaturesStore.getState().load();
  const { configOk, features } = useFeaturesStore.getState();
  if (configOk && !features.sendingDomains) return null;
  const result = await fetchSendingDomains();
  return result.supported ? (result.data.capability ?? null) : null;
}

/**
 * The partners/me persistence unit: the partner record, the form state of its
 * ten tabs, the baseline those tabs are compared against, and the side reads
 * the tabs need. Lives in the page shell so panels can unmount freely.
 */
export function usePartnersMeUnit() {
  const [partner, setPartner] = useState<Partner | null>(null);
  const [state, setState] = useState<PartnersMeState | null>(null);
  const [baseline, setBaseline] = useState<PartnersMeState | null>(null);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, i18n.t('settings:partnerSettingsPage.fetchFailed'));
  const [serverErrors, setServerErrors] = useState<SecurityServerErrors>({});
  // Keeps the current object when there is nothing to clear, so React bails out
  // of the update: `load` can run on every render of the page's effect, and a
  // fresh `{}` each time would re-render forever.
  const clearServerErrors = useCallback(() => setServerErrors(prev => (Object.keys(prev).length === 0 ? prev : {})), []);

  const [ipStatus, setIpStatus] = useState<IpAllowlistStatus | null>(null);
  const [ipStatusUnavailable, setIpStatusUnavailable] = useState(false);
  const [pinnableVersions, setPinnableVersions] = useState<PinnableVersions | null>(null);
  // The load whose settings are shown, for what a tab reads when it is opened.
  const [loadedGeneration, setLoadedGeneration] = useState(0);
  const [sendingDomainsCapability, setSendingDomainsCapability] = useState<SendingDomainsCapabilityDto | null>(null);
  const [sendingDomainsChecked, setSendingDomainsChecked] = useState(false);

  // Asked by `save`, answered in the page's dialog.
  const [ipQuestion, setIpQuestion] = useState<{ risk: IpLockoutRisk; answer: (confirmed: boolean) => void } | null>(null);

  // Bumped by every load. A response (load or save) from an older generation,
  // i.e. one that started before a partner switch, is dropped.
  const generation = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const ipRef = useRef({ ipStatus, ipStatusUnavailable });
  ipRef.current = { ipStatus, ipStatusUnavailable };

  const load = useCallback(async () => {
    const gen = ++generation.current;
    const isCurrent = () => generation.current === gen;
    // The first load shares the layout islands' concurrent read; a reload (partner
    // switch, retry) must never reuse a read that started before it.
    // It also drops the previous answer, so a failed reload after a partner
    // switch shows the error and Retry rather than the other partner's settings.
    if (gen > 1) {
      invalidatePartnersMe();
      setPartner(null);
      setState(null);
      setBaseline(null);
      setPinnableVersions(null);
      clearServerErrors();
    }
    try {
      setLoading(true);
      setError(undefined);
      const read = await getPartnersMe();
      if (!isCurrent()) return;
      if (!read.ok) {
        if (read.status === 401) { toLogin(); return; }
        throw new HttpError(read.status);
      }
      if (!read.data) throw new TypeError('the answer held no partner');
      const data = read.data as Partner;
      const next = stateFromPartner(data);
      setPartner(data);
      setState(next);
      setBaseline(next);
      setLoadedGeneration(gen);

      // Best-effort: IP allowlist status for the editor (non-blocking). On
      // failure flag it, so the editor warns rather than silently hiding the
      // inactive banner and the lockout confirmation.
      fetchWithAuth('/orgs/partners/me/ip-allowlist/status')
        .then(r => (r.ok ? r.json() : Promise.reject(new Error('status fetch failed'))))
        .then((s: IpAllowlistStatus) => { if (isCurrent()) { setIpStatus(s); setIpStatusUnavailable(false); } })
        .catch(() => { if (isCurrent()) { setIpStatus(null); setIpStatusUnavailable(true); } });

      // Best-effort: decides whether the Sender Addresses tab appears at all.
      probeSendingDomains()
        .then(capability => { if (isCurrent()) setSendingDomainsCapability(capability); })
        .catch(err => {
          // A 404 already resolved as "hidden"; anything here is a real failure
          // of a configured feature, so leave a trace before hiding the tab.
          console.error('[partner-settings] sending-domains probe failed:', err instanceof Error ? err.message : err);
          if (isCurrent()) setSendingDomainsCapability(null);
        })
        .finally(() => { if (isCurrent()) setSendingDomainsChecked(true); });
    } catch (err) {
      if (!isCurrent()) return;
      setError(err);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [clearServerErrors]);

  // Best-effort: registered versions for the pin selectors (#2124), which stand on
  // Defaults alone: read once for each load, when that tab is opened. After a
  // failure the dropdowns offer "Latest promoted" and the saved pin, and the next
  // time the tab is opened asks again.
  const tabShown = useRef<TabKey | null>(null);
  const [defaultsOpen] = useHashState(false, hash => {
    // An address that names no tab leaves the page on the one it shows.
    tabShown.current = tabFromHash(hash) ?? tabShown.current;
    return tabShown.current === 'defaults';
  });
  const versionsAskedFor = useRef(0);
  const [versionsAnsweredFor, setVersionsAnsweredFor] = useState(0);
  useEffect(() => {
    if (!defaultsOpen || loadedGeneration === 0 || versionsAskedFor.current === loadedGeneration) return;
    versionsAskedFor.current = loadedGeneration;
    const isCurrent = () => generation.current === loadedGeneration;
    fetchWithAuth('/agent-versions/pinnable')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('pinnable fetch failed'))))
      .then((p: PinnableVersions) => {
        if (!isCurrent()) return;
        setPinnableVersions(p);
        setVersionsAnsweredFor(loadedGeneration);
      })
      .catch(() => { if (isCurrent()) versionsAskedFor.current = 0; });
  }, [defaultsOpen, loadedGeneration]);

  // Until the answer is there a saved pin stands for itself: only an answer can call it unregistered.
  const savedPins = baseline?.defaults.agentVersionPins;
  const offeredVersions = useMemo<PinnableVersions | null>(() => {
    if (versionsAnsweredFor === loadedGeneration) return pinnableVersions;
    const own = (pin: string | undefined) => ({ versions: pin && pin !== 'latest' ? [pin] : [], promoted: [] });
    return { components: { agent: own(savedPins?.agent), watchdog: own(savedPins?.watchdog) } };
  }, [versionsAnsweredFor, loadedGeneration, pinnableVersions, savedPins]);

  /** Ends the loading state for a confirmed non-partner user (nothing to load). */
  const markNoPartner = useCallback(() => setLoading(false), []);

  const update = useCallback(<K extends keyof PartnersMeState>(key: K, value: PartnersMeState[K]) => {
    setState(prev => (prev ? { ...prev, [key]: value } : prev));
  }, []);

  // The parsed ladder reaches `aiBudgets` through the tab's own onChange.
  const setThresholdsRaw = useCallback((raw: string) => update('aiBudgetsThresholdsRaw', raw), [update]);

  /** An autosave control (the ML card) saved its own slice of the partner record; draft and baseline are untouched. */
  const patchPartnerSettings = useCallback((patch: Partial<Partner['settings']>) => {
    setPartner(p => (p ? { ...p, settings: { ...p.settings, ...patch } } : p));
  }, []);

  const dirtyTabs = useMemo(() => {
    const dirty: Partial<Record<TabKey, boolean>> = {};
    if (!state || !baseline) return dirty;
    const now = tabSnapshots(state);
    const base = tabSnapshots(baseline);
    for (const key of Object.keys(now) as PartnersMeTab[]) dirty[key] = now[key] !== base[key];
    return dirty;
  }, [state, baseline]);

  const validity = useMemo(() => (state ? partnersMeValidity(state, serverErrors, baseline) : {}), [state, serverErrors, baseline]);
  const securityServerErrors = useMemo(
    () => (state ? activeSecurityServerErrors(state.security, serverErrors) : {}),
    [state, serverErrors],
  );

  const dirtyRef = useRef(dirtyTabs);
  dirtyRef.current = dirtyTabs;
  const validityRef = useRef(validity);
  validityRef.current = validity;

  const save = useCallback(async (): Promise<SaveOutcome> => {
    const sent = stateRef.current;
    const saved = baselineRef.current;
    if (!sent || !saved) return { status: 'failed' };
    const gen = generation.current;
    const risk = ipLockoutRisk(sent, ipRef.current.ipStatus, ipRef.current.ipStatusUnavailable);
    if (risk) {
      const confirmed = await new Promise<boolean>(resolve => setIpQuestion({ risk, answer: resolve }));
      setIpQuestion(null);
      if (!confirmed || generation.current !== gen) return { status: 'cancelled' };
    }
    setError(undefined);
    try {
      const updated = await runPartnerSave(buildPartnersMePayload(sent, saved), {
        onUnauthorized: toLogin,
        silentSuccess: true,
        shownOnFields: body => allValidationErrorsShownOnFields(body, sent.security, (stateRef.current ?? sent).security),
      });
      if (generation.current !== gen) return { status: 'cancelled' };
      setPartner(updated);
      // Lets layout islands that read partner settings (MfaPolicyOffBanner)
      // re-check without a page navigation, against a fresh read.
      invalidatePartnersMe();
      window.dispatchEvent(new Event(PARTNER_SETTINGS_SAVED_EVENT));
      // Re-baseline to what was sent: an edit made during the request stays dirty.
      setBaseline(sent);
      clearServerErrors();
      return { status: 'saved', savedAt: Date.now() };
    } catch (err) {
      if (generation.current !== gen) return { status: 'cancelled' };
      if (err instanceof ActionError && err.status === 401) return { status: 'failed' };
      // A rejected security limit goes on its field and makes the unit invalid,
      // so the status line points at that field rather than at every tab of the unit.
      if (err instanceof ActionError && err.status === 400) setServerErrors(securityServerErrorsFrom(err.body, sent.security));
      // An ActionError was already toasted by runAction; anything else is shown on the page.
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : i18n.t('settings:partnerSettingsPage.saveFailed'));
      }
      return { status: 'failed' };
    }
  }, [clearServerErrors]);

  const unit: SaveUnit = useMemo(() => ({
    id: 'partnersMe',
    tabs: UNIT_TABS.partnersMe,
    isDirty: () => Object.values(dirtyRef.current).some(Boolean),
    validity: () => validityRef.current,
    save,
  }), [save]);

  return {
    partner,
    state,
    /** The saved form state the draft is compared against. */
    baseline,
    update,
    setThresholdsRaw,
    patchPartnerSettings,
    loading,
    error,
    load,
    markNoPartner,
    dirtyTabs,
    validity,
    /** Server messages for security limits rejected on the last save (see SecurityServerErrors). */
    securityServerErrors,
    unit,
    ipStatus,
    ipStatusUnavailable,
    ipQuestion,
    pinnableVersions: offeredVersions,
    sendingDomainsCapability,
    sendingDomainsChecked,
  };
}
