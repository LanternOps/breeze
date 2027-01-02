import type { C2CConfig } from './c2cTypes';

// What the form can write: `createC2cConfigSchema` and `updateC2cConfigSchema` of `routes/c2c/schemas.ts`.

export const SCOPES_BY_PROVIDER: Record<string, readonly string[]> = {
  microsoft_365: ['mail', 'calendar', 'contacts', 'onedrive', 'sharepoint', 'teams'],
  google_workspace: ['gmail', 'gdrive', 'gcalendar', 'gcontacts'],
};
export const ALL_SCOPES: readonly string[] = Object.values(SCOPES_BY_PROVIDER).flat();
/** Scopes that are products: their names are the same in every language. */
export const PRODUCT_SCOPES: Record<string, string> = {
  onedrive: 'OneDrive',
  sharepoint: 'SharePoint',
  teams: 'Microsoft Teams',
  gmail: 'Gmail',
  gdrive: 'Google Drive',
};
export const FREQUENCIES = ['hourly', 'daily', 'weekly'] as const;
export const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
const LIMITS = { keepDays: 3650, keepVersions: 1000 } as const;

/** Parts of a configuration that are stored as free JSON, so a value can be one the form has no field for. */
export type JsonPart = 'targetUsers' | 'schedule' | 'retention';

export interface ConfigDraft {
  connectionId: string;
  name: string;
  backupScope: string;
  /** One address per line. */
  targetUsers: string;
  storageConfigId: string;
  frequency: string;
  time: string;
  dayOfWeek: string;
  keepDays: string;
  keepVersions: string;
  isActive: boolean;
}

export const EMPTY_DRAFT: ConfigDraft = {
  connectionId: '',
  name: '',
  backupScope: '',
  targetUsers: '',
  storageConfigId: '',
  frequency: '',
  time: '',
  dayOfWeek: '',
  keepDays: '',
  keepVersions: '',
  isActive: true,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const wholeUpTo = (value: unknown, min: number, max: number) =>
  value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const READABLE: Record<JsonPart, (value: unknown) => boolean> = {
  targetUsers: (value) => Array.isArray(value) && value.every((user) => typeof user === 'string' && !/[\n,]/.test(user)),
  schedule: (value) =>
    isRecord(value) &&
    onlyKeys(value, ['frequency', 'time', 'dayOfWeek']) &&
    (FREQUENCIES as readonly unknown[]).includes(value.frequency) &&
    (value.time === undefined || (typeof value.time === 'string' && TIME.test(value.time))) &&
    wholeUpTo(value.dayOfWeek, 0, 6),
  retention: (value) =>
    isRecord(value) &&
    onlyKeys(value, ['keepDays', 'keepVersions']) &&
    wholeUpTo(value.keepDays, 1, LIMITS.keepDays) &&
    wholeUpTo(value.keepVersions, 1, LIMITS.keepVersions),
};

/** The stored parts the form has no field for. A save leaves them alone. */
export function unreadableParts(config: C2CConfig): JsonPart[] {
  return (Object.keys(READABLE) as JsonPart[]).filter((part) => {
    const value = config[part];
    return value !== null && value !== undefined && !READABLE[part](value);
  });
}

const text = (value: unknown) => (value === undefined || value === null ? '' : String(value));

export function draftOf(config: C2CConfig): ConfigDraft {
  const hidden = unreadableParts(config);
  const part = (name: JsonPart) => (hidden.includes(name) || !isRecord(config[name]) ? {} : (config[name] as Record<string, unknown>));
  const schedule = part('schedule');
  const retention = part('retention');
  return {
    connectionId: config.connectionId,
    name: config.name,
    backupScope: config.backupScope,
    targetUsers: hidden.includes('targetUsers') || !Array.isArray(config.targetUsers) ? '' : config.targetUsers.join('\n'),
    storageConfigId: config.storageConfigId ?? '',
    frequency: text(schedule.frequency),
    time: text(schedule.time),
    dayOfWeek: text(schedule.dayOfWeek),
    keepDays: text(retention.keepDays),
    keepVersions: text(retention.keepVersions),
    isActive: config.isActive,
  };
}

export const usersOf = (draft: ConfigDraft): string[] =>
  draft.targetUsers.split(/[\n,]/).map((user) => user.trim()).filter(Boolean);

/**
 * Hourly runs have no time, and only weekly ones have a day. One that is stored beside such a
 * frequency anyway stays in view; with another frequency it goes.
 */
const keptWith = (draft: ConfigDraft, stored: ConfigDraft, field: 'time' | 'dayOfWeek') =>
  draft.frequency !== '' && draft.frequency === stored.frequency && stored[field] !== '';
export const showsTime = (draft: ConfigDraft, stored: ConfigDraft): boolean =>
  draft.frequency === 'daily' || draft.frequency === 'weekly' || keptWith(draft, stored, 'time');
export const showsDay = (draft: ConfigDraft, stored: ConfigDraft): boolean =>
  draft.frequency === 'weekly' || keptWith(draft, stored, 'dayOfWeek');

const scheduleOf = (draft: ConfigDraft, stored: ConfigDraft) => ({
  frequency: draft.frequency,
  ...(showsTime(draft, stored) && draft.time ? { time: draft.time } : {}),
  ...(showsDay(draft, stored) && draft.dayOfWeek ? { dayOfWeek: Number(draft.dayOfWeek) } : {}),
});
const retentionOf = (draft: ConfigDraft) => ({
  ...(draft.keepDays ? { keepDays: Number(draft.keepDays) } : {}),
  ...(draft.keepVersions ? { keepVersions: Number(draft.keepVersions) } : {}),
});

/** The fields that a person changed, as the update route takes them. `replaced`: unreadable parts they chose to set anew. */
export function changesOf(draft: ConfigDraft, stored: ConfigDraft, replaced: ReadonlySet<JsonPart> = new Set()): Record<string, unknown> {
  const differs = (...fields: (keyof ConfigDraft)[]) => fields.some((field) => draft[field] !== stored[field]);
  const changes: Record<string, unknown> = {};
  if (draft.name.trim() !== stored.name.trim()) changes.name = draft.name.trim();
  if (differs('backupScope')) changes.backupScope = draft.backupScope;
  if (replaced.has('targetUsers') || usersOf(draft).join('\n') !== usersOf(stored).join('\n')) changes.targetUsers = usersOf(draft);
  if (differs('storageConfigId')) changes.storageConfigId = draft.storageConfigId || null;
  // The route replaces a schedule and a retention as a whole.
  if (draft.frequency && (replaced.has('schedule') || differs('frequency', 'time', 'dayOfWeek'))) changes.schedule = scheduleOf(draft, stored);
  if (replaced.has('retention') || differs('keepDays', 'keepVersions')) changes.retention = retentionOf(draft);
  if (differs('isActive')) changes.isActive = draft.isActive;
  return changes;
}

/** The draft with one part as it is stored: what "Set a new value" had opened is taken back. */
export function withStoredPart(draft: ConfigDraft, stored: ConfigDraft, part: JsonPart): ConfigDraft {
  if (part === 'targetUsers') return { ...draft, targetUsers: stored.targetUsers };
  if (part === 'retention') return { ...draft, keepDays: stored.keepDays, keepVersions: stored.keepVersions };
  return { ...draft, frequency: stored.frequency, time: stored.time, dayOfWeek: stored.dayOfWeek };
}

/** The body for the create route: only the fields that were filled in. */
export function createBodyOf(draft: ConfigDraft): Record<string, unknown> {
  const { isActive: _never, ...changes } = changesOf(draft, EMPTY_DRAFT);
  return { connectionId: draft.connectionId, ...changes };
}

export type DraftProblem =
  | { field: 'connectionId' | 'name' | 'backupScope' | 'noUsers' | 'time' | 'dayOfWeek' | 'frequency' | 'retention' }
  | { field: 'targetUsers'; value: string }
  | { field: 'keepDays' | 'keepVersions'; max: number };

const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

/** What stops a save. A stored value nobody touched is never a problem: it is not sent. */
export function problemsOf(draft: ConfigDraft, changes: Record<string, unknown>, replaced: ReadonlySet<JsonPart> = new Set()): DraftProblem[] {
  const problems: DraftProblem[] = [];
  if (!draft.connectionId) problems.push({ field: 'connectionId' });
  const name = draft.name.trim();
  if (!name || name.length > 200) problems.push({ field: 'name' });
  if (!draft.backupScope) problems.push({ field: 'backupScope' });
  if ('targetUsers' in changes) {
    const users = usersOf(draft);
    // What the backup would do with an empty list is not decided anywhere, so none is sent.
    if (users.length === 0) problems.push({ field: 'noUsers' });
    const bad = users.find((user) => !EMAIL.test(user));
    if (bad !== undefined) problems.push({ field: 'targetUsers', value: bad });
  }
  if (replaced.has('schedule') && !draft.frequency) problems.push({ field: 'frequency' });
  if ('schedule' in changes) {
    if (draft.frequency !== 'hourly' && !TIME.test(draft.time)) problems.push({ field: 'time' });
    if (draft.frequency === 'weekly' && draft.dayOfWeek === '') problems.push({ field: 'dayOfWeek' });
  }
  if ('retention' in changes) {
    if (!draft.keepDays && !draft.keepVersions) problems.push({ field: 'retention' });
    for (const field of ['keepDays', 'keepVersions'] as const) {
      if (draft[field] && (!/^\d+$/.test(draft[field]) || !wholeUpTo(Number(draft[field]), 1, LIMITS[field]))) {
        problems.push({ field, max: LIMITS[field] });
      }
    }
  }
  return problems;
}
