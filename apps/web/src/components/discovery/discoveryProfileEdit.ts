import type { TFunction } from 'i18next';
import {
  defaultAlertSettings,
  type DiscoveryProfileFormValues,
  type DiscoverySchedule,
  type ProfileAlertSettings,
  type SnmpSettings,
  type StoredProfileFacts,
} from './DiscoveryProfileForm';

export type ApiDiscoverySchedule = {
  type: 'manual' | 'cron' | 'interval';
  cron?: string;
  intervalMinutes?: number;
  timezone?: string;
};

/** A profile as the API sends it. Its secrets arrive as a mask, one per stored secret. */
export type ApiDiscoveryProfile = {
  id: string;
  name: string;
  siteId: string;
  description?: string | null;
  enabled?: boolean;
  subnets: string[];
  excludeIps?: string[] | null;
  methods: string[];
  portRanges?: unknown;
  schedule?: ApiDiscoverySchedule | null;
  snmpCommunities?: string[] | null;
  snmpCredentials?: unknown;
  deepScan?: boolean;
  identifyOS?: boolean;
  resolveHostnames?: boolean;
  timeout?: number | null;
  concurrency?: number | null;
  alertSettings?: ProfileAlertSettings | null;
  /** #7969: pinned scan agent (devices.id); null = automatic selection. */
  pinnedDeviceId?: string | null;
  networkId?: string | null;
  lastRunAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

/** The highest value of the form's minutes field. */
export const MAX_INTERVAL_MINUTES = 10080;
export const HOURLY_INTERVALS = [1, 2, 3, 4, 6, 8, 12, 24];
export const FORM_METHODS = ['ping', 'arp', 'snmp', 'port_scan'];

const fallbackSchedule: DiscoverySchedule = {
  cadence: 'daily',
  intervalHours: 1,
  intervalMinutes: 60,
  time: '02:00',
  dayOfWeek: 'Monday',
  dayOfMonth: '1',
  timezone: 'UTC',
};

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function wholeNumber(field: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(field)) return null;
  const value = Number(field);
  return value >= min && value <= max ? value : null;
}

function dayName(field: string): string | null {
  const index = wholeNumber(field, 0, 7);
  if (index !== null) return DAYS[index % 7]!;
  return DAYS.find((day) => day.slice(0, 3).toUpperCase() === field.toUpperCase()) ?? null;
}

type SimpleCron =
  | { cadence: 'daily'; time: string }
  | { cadence: 'weekly'; time: string; dayOfWeek: string }
  | { cadence: 'monthly'; time: string; dayOfMonth: string };

/** A cron expression that means exactly one of the form's cadences; null for any other. */
export function parseSimpleCron(cron: string | undefined): SimpleCron | null {
  const parts = (cron ?? '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = wholeNumber(parts[0]!, 0, 59);
  const hour = wholeNumber(parts[1]!, 0, 23);
  if (minute === null || hour === null || parts[3] !== '*') return null;
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const anyDayOfMonth = parts[2] === '*' || parts[2] === '?';
  const anyDayOfWeek = parts[4] === '*' || parts[4] === '?';

  if (anyDayOfMonth && anyDayOfWeek) return { cadence: 'daily', time };
  if (anyDayOfMonth) {
    const dayOfWeek = dayName(parts[4]!);
    return dayOfWeek ? { cadence: 'weekly', time, dayOfWeek } : null;
  }
  // The form offers the days that every month has.
  const dayOfMonth = anyDayOfWeek ? wholeNumber(parts[2]!, 1, 28) : null;
  return dayOfMonth === null ? null : { cadence: 'monthly', time, dayOfMonth: String(dayOfMonth) };
}

/** `stored` when the form has no fields that say the same. */
export function scheduleToForm(schedule: ApiDiscoverySchedule | null | undefined): DiscoverySchedule {
  if (!schedule || schedule.type === 'manual') return { ...fallbackSchedule, cadence: 'manual' };
  if (schedule.type === 'cron') {
    const parsed = parseSimpleCron(schedule.cron);
    return {
      ...fallbackSchedule,
      ...(parsed ?? { cadence: 'stored' as const }),
      timezone: schedule.timezone?.trim() || fallbackSchedule.timezone,
    };
  }
  const minutes = schedule.type === 'interval' ? schedule.intervalMinutes ?? 0 : 0;
  if (minutes < 1 || minutes > MAX_INTERVAL_MINUTES) return { ...fallbackSchedule, cadence: 'stored' };
  return HOURLY_INTERVALS.includes(minutes / 60)
    ? { ...fallbackSchedule, cadence: 'hourly', intervalMinutes: minutes, intervalHours: minutes / 60 }
    : { ...fallbackSchedule, cadence: 'interval', intervalMinutes: minutes };
}

/** Null for `stored`: there is nothing to send. */
export function formScheduleToApi(schedule: DiscoverySchedule): ApiDiscoverySchedule | null {
  if (schedule.cadence === 'stored') return null;
  if (schedule.cadence === 'manual') return { type: 'manual' };
  if (schedule.cadence === 'interval') {
    return { type: 'interval', intervalMinutes: Math.max(1, schedule.intervalMinutes ?? 30) };
  }
  if (schedule.cadence === 'hourly') {
    return { type: 'interval', intervalMinutes: Math.max(1, schedule.intervalHours ?? 1) * 60 };
  }

  const [hour, minute] = schedule.time.split(':');
  const at = `${(minute ?? '00').padStart(2, '0')} ${(hour ?? '00').padStart(2, '0')}`;
  let cron = `${at} * * *`;
  if (schedule.cadence === 'weekly') {
    const dayIndex = DAYS.findIndex((day) => day === schedule.dayOfWeek);
    cron = `${at} * * ${dayIndex >= 0 ? dayIndex : 1}`;
  }
  if (schedule.cadence === 'monthly') {
    const parsedDay = Number(schedule.dayOfMonth ?? '1');
    const safeDay = Number.isFinite(parsedDay) ? Math.min(28, Math.max(1, Math.trunc(parsedDay))) : 1;
    cron = `${at} ${safeDay} * *`;
  }
  return { type: 'cron', cron, timezone: schedule.timezone || 'UTC' };
}

type Login = Record<string, unknown>;

/** The one login the form can show. Null when there is none, or when the profile holds a list of them. */
function singleLogin(credentials: unknown): Login | null {
  return credentials && typeof credentials === 'object' && !Array.isArray(credentials) ? (credentials as Login) : null;
}

// The agent reads both names of these.
const ALIASES = {
  authPassphrase: 'authPassword',
  privacyPassphrase: 'privPassword',
  privacyProtocol: 'privProtocol',
} as const;

const V3_FIELDS = ['username', 'authProtocol', 'authPassphrase', 'privacyProtocol', 'privacyPassphrase', ...Object.values(ALIASES)];
const LOGIN_FIELDS = ['version', 'port', 'timeout', 'retries'];

const read = (login: Login | null, field: string): unknown =>
  login?.[field] || login?.[(ALIASES as Record<string, string>)[field] ?? field];
const text = (value: unknown, fallback: string) => (typeof value === 'string' && value ? value : fallback);
const number = (value: unknown, fallback: number) => (typeof value === 'number' ? value : fallback);

/** What an edit starts from. A secret that is stored is null: kept, and never shown. */
export function profileToForm(profile: ApiDiscoveryProfile): DiscoveryProfileFormValues {
  const login = singleLogin(profile.snmpCredentials);
  const snmp: SnmpSettings = {
    version: text(login?.version, 'v2c'),
    community: profile.snmpCommunities?.length ? null : '',
    port: number(login?.port, 161),
    timeout: number(login?.timeout, 2000),
    retries: number(login?.retries, 1),
    username: text(login?.username, ''),
    authProtocol: text(login?.authProtocol, 'sha'),
    authPassphrase: read(login, 'authPassphrase') ? null : '',
    privacyProtocol: text(read(login, 'privacyProtocol'), 'aes'),
    privacyPassphrase: read(login, 'privacyPassphrase') ? null : '',
  };
  return {
    name: profile.name,
    siteId: profile.siteId ?? '',
    subnets: profile.subnets ?? [],
    methods: profile.methods ?? [],
    schedule: scheduleToForm(profile.schedule),
    snmp,
    alertSettings: profile.alertSettings ?? defaultAlertSettings,
    pinnedDeviceId: profile.pinnedDeviceId ?? '',
  };
}

const SECRET_MASK = /^\*{3,}$/;

function holdsMask(value: unknown): boolean {
  if (typeof value === 'string') return SECRET_MASK.test(value.trim());
  return Boolean(value) && typeof value === 'object' && Object.values(value as object).some(holdsMask);
}

/** What the profile holds that the form has no field for, by name, and how many secrets it keeps. */
export function storedProfileFacts(profile: ApiDiscoveryProfile, t: TFunction): StoredProfileFacts {
  const schedule = profile.schedule;
  const login = singleLogin(profile.snmpCredentials);
  const severalLogins = Array.isArray(profile.snmpCredentials) && profile.snmpCredentials.length > 0;
  const shownFields = login?.version === 'v3' ? [...LOGIN_FIELDS, ...V3_FIELDS] : LOGIN_FIELDS;
  const otherLoginFields = Object.keys(login ?? {}).filter((field) => !shownFields.includes(field));
  const otherMethods = (profile.methods ?? []).filter((method) => !FORM_METHODS.includes(method));

  const kept: string[] = [];
  if (profile.enabled === false) kept.push(t('discovery:discoveryProfileForm.kept.paused'));
  if (profile.description) kept.push(t('discovery:discoveryProfileForm.kept.description'));
  if (otherMethods.length > 0) kept.push(t('discovery:discoveryProfileForm.kept.methods', { methods: otherMethods.join(', ') }));
  if (profile.excludeIps?.length) kept.push(t('discovery:discoveryProfileForm.kept.excludeIps', { addresses: profile.excludeIps.join(', ') }));
  if (profile.portRanges) kept.push(t('discovery:discoveryProfileForm.kept.portRanges'));
  if (profile.networkId) kept.push(t('discovery:discoveryProfileForm.kept.network'));
  if (profile.deepScan) kept.push(t('discovery:discoveryProfileForm.kept.deepScan'));
  if (profile.identifyOS) kept.push(t('discovery:discoveryProfileForm.kept.identifyOs'));
  if (profile.resolveHostnames) kept.push(t('discovery:discoveryProfileForm.kept.resolveHostnames'));
  if (profile.timeout) kept.push(t('discovery:discoveryProfileForm.kept.timeout'));
  if (profile.concurrency) kept.push(t('discovery:discoveryProfileForm.kept.concurrency'));
  if (severalLogins) kept.push(t('discovery:discoveryProfileForm.kept.severalLogins'));
  if (otherLoginFields.length > 0) kept.push(t('discovery:discoveryProfileForm.kept.loginFields', { fields: otherLoginFields.join(', ') }));

  return {
    communities: profile.snmpCommunities?.length ?? 0,
    // Secrets with no field here: the user cannot enter them again in this form.
    otherSecrets: severalLogins
      ? holdsMask(profile.snmpCredentials)
      : otherLoginFields.some((field) => holdsMask(login![field])),
    severalLogins,
    hasLogin: login !== null,
    loginHasCommunity: Boolean(login?.community),
    deepScan: profile.deepScan === true,
    schedule: schedule?.type === 'interval'
      ? t('discovery:discoveryPage.schedule.everyMinutes', { count: schedule.intervalMinutes ?? 0 })
      : [schedule?.cron, schedule?.timezone].filter(Boolean).join(' · '),
    kept,
  };
}

/** The communities as typed, one per line. */
export const communityList = (value: string): string[] =>
  value.split('\n').map((line) => line.trim()).filter(Boolean);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The login to store: what is stored, with the fields the user changed. Undefined when none was changed. */
function changedLogin(stored: Login | null, initial: SnmpSettings, next: SnmpSettings): Login | undefined {
  const fields = (Object.keys(next) as (keyof SnmpSettings)[]).filter((field) => field !== 'community');
  // What was typed for v3 does not count once the version is another one again.
  const changed = fields.filter((field) => next[field] !== initial[field] && (next.version === 'v3' || !V3_FIELDS.includes(field)));
  if (changed.length === 0) return undefined;

  const versionChanged = changed.includes('version');
  const login: Login = { version: next.version, ...stored };
  if (versionChanged && next.version !== 'v3') for (const field of V3_FIELDS) delete login[field];
  // A new v3 login takes every field as the form shows it, not only the edited ones.
  const isNewV3 = versionChanged && next.version === 'v3';
  for (const field of isNewV3 ? fields : changed) {
    const value = next[field];
    if (value === null || (value === '' && initial[field] === null)) continue;
    delete login[(ALIASES as Record<string, string>)[field] ?? field];
    if (value === '' || value === false) delete login[field];
    else login[field] = value;
  }
  if (next.version === 'v3') {
    // The agent needs a passphrase and its protocol together: one without the other fails on every host.
    for (const [passphrase, protocol] of [['authPassphrase', 'authProtocol'], ['privacyPassphrase', 'privacyProtocol']] as const) {
      if (!read(login, passphrase)) {
        delete login[protocol];
        delete login[(ALIASES as Record<string, string>)[protocol] ?? protocol];
      } else if (next[passphrase] && !read(login, protocol)) {
        login[protocol] = next[protocol];
      }
    }
  }
  return same(login, stored) ? undefined : login;
}

/** Only what the user changed: a field that is not in the PATCH body keeps its stored value. */
export function profilePatch(profile: ApiDiscoveryProfile, next: DiscoveryProfileFormValues): Record<string, unknown> {
  const initial = profileToForm(profile);
  const patch: Record<string, unknown> = {};
  if (next.name !== initial.name) patch.name = next.name;
  if (next.siteId !== initial.siteId) {
    patch.siteId = next.siteId;
    // The API moves the assets this profile discovered along with the site when this is true.
    patch.moveDiscoveredAssets = next.moveDiscoveredAssets === true;
  }
  if (!same(next.subnets, initial.subnets)) patch.subnets = next.subnets;
  if (!same([...next.methods].sort(), [...initial.methods].sort())) patch.methods = next.methods;
  const schedule = formScheduleToApi(next.schedule);
  if (schedule && !same(schedule, formScheduleToApi(initial.schedule))) patch.schedule = schedule;
  const { community } = next.snmp;
  // Beside v3 the form has the field only when communities are stored.
  const typed = community && (next.snmp.version !== 'v3' || initial.snmp.community === null) ? communityList(community) : [];
  if (community === false || typed.length > 0) patch.snmpCommunities = typed;
  const login = changedLogin(singleLogin(profile.snmpCredentials), initial.snmp, next.snmp);
  if (login) patch.snmpCredentials = login;
  // Two people: the API refuses an edit of the login when the profile was changed since it was read.
  if (profile.updatedAt && (patch.snmpCommunities || login)) patch.updatedAt = profile.updatedAt;
  if (!same(next.alertSettings, initial.alertSettings)) patch.alertSettings = next.alertSettings;
  // #7969: '' (Automatic) clears the pin.
  if ((next.pinnedDeviceId ?? '') !== initial.pinnedDeviceId) patch.pinnedDeviceId = next.pinnedDeviceId || null;
  return patch;
}

/** A new profile, whole. */
export function newProfileBody(values: DiscoveryProfileFormValues): Record<string, unknown> {
  const { version, port, timeout, retries, community, username, authProtocol, authPassphrase, privacyProtocol, privacyPassphrase } = values.snmp;
  return {
    name: values.name,
    subnets: values.subnets,
    methods: values.methods,
    schedule: formScheduleToApi(values.schedule),
    siteId: values.siteId,
    snmpCommunities: version === 'v3' ? [] : communityList(community || ''),
    snmpCredentials: {
      version, port, timeout, retries,
      ...(version === 'v3' ? { username, authProtocol, authPassphrase } : {}),
      // With a protocol and no passphrase every host refuses the login.
      ...(version === 'v3' && privacyPassphrase ? { privacyProtocol, privacyPassphrase } : {}),
    },
    alertSettings: values.alertSettings,
    pinnedDeviceId: values.pinnedDeviceId || null,
  };
}
