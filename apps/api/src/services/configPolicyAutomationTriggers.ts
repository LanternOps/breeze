import { randomUUID } from 'node:crypto';
import {
  MAX_TRIGGERS,
  QUIET_PERIOD_MINUTES,
  canonicalizeTimezone,
  isJobTriggerLimitIssue,
  isValidIanaTimezone,
  jobTriggerInputListSchema,
  quietPeriodMinutesSchema,
} from '@breeze/shared';
import { AutomationValidationError } from './automationValidationError';
import { INVALID_TIME_ZONE_MESSAGE } from './scheduleTimeZone';

/**
 * The trigger list of a config-policy automation item (#13837, contract C9).
 *
 * An item carries `triggers` (each with a stable `id`, stored as
 * `config_policy_automation_triggers.trigger_key`) and `quietPeriodMinutes`.
 * The legacy single-trigger fields (`triggerType`, `cronExpression`,
 * `timezone`, `eventType`) stay accepted for one release: an older replica
 * during a rolling deploy runs them, and the worker reads them for an item
 * that has no trigger rows; a later release drops them. A save that sends only
 * `triggers` writes them from the first trigger, any other save keeps them as
 * sent. This module is the one place that decides, for a saved
 * item, which shape the caller meant and which keys its triggers keep; and,
 * for a read, an item's list.
 *
 * Pure: no query. The save path (configurationPolicy.ts) reads the live rows
 * and writes the result; the route and the assistant tool run the same
 * static check before any write.
 */

/** Triggers an item may hold: the shared ceiling (#13838; one per item until the worker ran every trigger). */
export const CONFIG_POLICY_MAX_TRIGGERS = MAX_TRIGGERS;

export type AutomationTriggerErrorCode = 'TRIGGER_LIMIT' | 'TRIGGER_INVALID' | 'TRIGGER_CONFLICT';

/**
 * A trigger list that cannot be saved. Extends AutomationValidationError, so
 * every caller that answers that with 400 answers this too; callers that can
 * carry a code check this class first.
 */
export class AutomationTriggerError extends AutomationValidationError {
  constructor(readonly code: AutomationTriggerErrorCode, message: string) {
    super(message);
    this.name = 'AutomationTriggerError';
  }
}

/**
 * A trigger as stored and read. Triggers copied from legacy fields keep those
 * fields as they were, so a schedule's cron or an event's type may be null
 * there; a list a caller authors is checked against the shared schema.
 */
export type ConfigPolicyTrigger =
  | { id: string; kind: 'schedule'; cron: string | null; timezone: string }
  | { id: string; kind: 'event'; eventType: string | null };

type TriggerShape =
  | { kind: 'schedule'; cron: string | null; timezone: string }
  | { kind: 'event'; eventType: string | null };

export interface LegacyTriggerColumns {
  triggerType: string;
  cronExpression: string | null;
  timezone: string | null;
  eventType: string | null;
}

export interface StoredTriggerRow {
  triggerKey: string;
  kind: string;
  cronExpression: string | null;
  timezone: string | null;
  eventType: string | null;
  sortOrder: number;
}

/** A live item as the save reads it before the rewrite. */
export interface LiveItemTriggers {
  itemKey: string;
  enabled?: boolean;
  legacy: LegacyTriggerColumns;
  triggers: ConfigPolicyTrigger[];
  quietPeriodMinutes: number;
}

/**
 * Which live item each item of an update is, by position: the live item's key,
 * or null for an item the save stores as a new one. A sent `itemKey` (compared
 * in lower case) counts when it is a live item's and not used twice; an item
 * without such a key is the live item of the same name when that name is unique
 * on both sides and the live item is not taken. The save
 * (normalizeConfigPolicyAutomationSettings) and the device-acting gate both
 * ask here, so the gate judges an item against the one the save will keep.
 */
export function matchLiveAutomationItems(
  items: ReadonlyArray<{ itemKey?: unknown; name: string }>,
  live: ReadonlyArray<{ itemKey: string; name: string }>,
): Array<string | null> {
  const liveKeys = new Set(live.map((item) => item.itemKey));
  const used = new Set<string>();
  const byKey = items.map((item) => {
    const sent = typeof item.itemKey === 'string' ? item.itemKey.toLowerCase() : null;
    if (!sent || !liveKeys.has(sent) || used.has(sent)) return null;
    used.add(sent);
    return sent;
  });
  const uniqueNames = (list: ReadonlyArray<{ name: string }>) => {
    const counts = new Map<string, number>();
    for (const { name } of list) counts.set(name, (counts.get(name) ?? 0) + 1);
    return (name: string) => counts.get(name) === 1;
  };
  const uniqueIncoming = uniqueNames(items);
  const uniqueLive = uniqueNames(live);
  return items.map((item, index) => {
    if (byKey[index]) return byKey[index]!;
    if (!uniqueIncoming(item.name) || !uniqueLive(item.name)) return null;
    const named = live.find((candidate) => candidate.name === item.name)!.itemKey;
    return used.has(named) ? null : named;
  });
}

/** The name the save stores for an item. */
export function automationItemName(item: Record<string, unknown>, index: number): string {
  return String(item.name ?? `Automation ${index + 1}`);
}

const LEGACY_FIELDS = ['triggerType', 'cronExpression', 'timezone', 'eventType'] as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function shapeOf(trigger: ConfigPolicyTrigger | TriggerShape): TriggerShape {
  return trigger.kind === 'schedule'
    ? { kind: 'schedule', cron: trigger.cron, timezone: trigger.timezone }
    : { kind: 'event', eventType: trigger.eventType };
}

function sameShape(a: TriggerShape | undefined, b: TriggerShape | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'schedule' && b.kind === 'schedule') return a.cron === b.cron && a.timezone === b.timezone;
  return a.kind === 'event' && b.kind === 'event' && a.eventType === b.eventType;
}

/** The shape with its zone under the name of today: US/Central and America/Chicago are one zone. */
function inCurrentZone(shape: TriggerShape): TriggerShape {
  return shape.kind === 'schedule' ? { ...shape, timezone: canonicalizeTimezone(shape.timezone) ?? shape.timezone } : shape;
}

function sameShapes(a: readonly TriggerShape[], b: readonly TriggerShape[]): boolean {
  return a.length === b.length && a.every((shape, index) => sameShape(shape, b[index]));
}

/** The legacy columns' single trigger shape: none for `manual` or any type other than schedule or event. */
function legacyShapes(columns: LegacyTriggerColumns): TriggerShape[] {
  if (columns.triggerType === 'schedule') {
    return [{ kind: 'schedule', cron: columns.cronExpression ?? null, timezone: columns.timezone || 'UTC' }];
  }
  if (columns.triggerType === 'event') return [{ kind: 'event', eventType: columns.eventType ?? null }];
  return [];
}

/**
 * An item's trigger list as read: its trigger rows by sort order (unique per
 * item; the SQL breaks a tie by row id, this keeps input order), else its
 * legacy columns' single trigger keyed by the item's own key. The second case
 * is an item saved by code that writes no trigger rows (an older replica
 * during a rolling deploy); the same rule is the SQL function
 * breeze_config_policy_automation_triggers_json (migration 2027-02-17-121000).
 */
export function readItemTriggers(
  rows: readonly StoredTriggerRow[],
  legacy: LegacyTriggerColumns,
  itemKey: string,
): ConfigPolicyTrigger[] {
  if (rows.length > 0) {
    return [...rows]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((row): ConfigPolicyTrigger => (row.kind === 'schedule'
        ? { id: row.triggerKey, kind: 'schedule', cron: row.cronExpression, timezone: row.timezone || 'UTC' }
        : { id: row.triggerKey, kind: 'event', eventType: row.eventType }));
  }
  return legacyShapes(legacy).map((shape) => ({ id: itemKey, ...shape }) as ConfigPolicyTrigger);
}

/** The legacy fields of a saved item, defaulted as the row insert defaults them. */
function inputLegacyColumns(item: Record<string, unknown>): LegacyTriggerColumns {
  return {
    triggerType: String(item.triggerType ?? 'schedule'),
    cronExpression: typeof item.cronExpression === 'string' ? item.cronExpression : null,
    timezone: typeof item.timezone === 'string' && item.timezone.length > 0 ? item.timezone : 'UTC',
    eventType: typeof item.eventType === 'string' ? item.eventType : null,
  };
}

function hasLegacyFields(item: Record<string, unknown>): boolean {
  return LEGACY_FIELDS.some((field) => item[field] !== undefined);
}

/** The legacy columns the save writes for a list it took from `triggers`. */
function legacyProjection(triggers: readonly TriggerShape[]): LegacyTriggerColumns {
  const first = triggers[0];
  if (first?.kind === 'schedule') {
    return { triggerType: 'schedule', cronExpression: first.cron, timezone: first.timezone, eventType: null };
  }
  if (first?.kind === 'event') return { triggerType: 'event', cronExpression: null, timezone: 'UTC', eventType: first.eventType };
  return { triggerType: 'manual', cronExpression: null, timezone: 'UTC', eventType: null };
}

/**
 * A sent list read without the shared schema's checks: what each entry asks
 * for, and its id when it is a uuid. `null` when the value is not a list of
 * schedule or event entries.
 */
function looseTriggers(value: unknown): Array<TriggerShape & { id?: string }> | null {
  if (!Array.isArray(value)) return null;
  const out: Array<TriggerShape & { id?: string }> = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const id = typeof entry.id === 'string' && UUID_PATTERN.test(entry.id.toLowerCase()) ? entry.id.toLowerCase() : undefined;
    if (entry.kind === 'schedule') {
      out.push({
        kind: 'schedule',
        cron: typeof entry.cron === 'string' ? entry.cron : null,
        timezone: typeof entry.timezone === 'string' && entry.timezone.length > 0 ? entry.timezone : 'UTC',
        ...(id ? { id } : {}),
      });
    } else if (entry.kind === 'event') {
      out.push({ kind: 'event', eventType: typeof entry.eventType === 'string' ? entry.eventType : null, ...(id ? { id } : {}) });
    } else {
      return null;
    }
  }
  return out;
}

function invalid(message: string): AutomationTriggerError {
  return new AutomationTriggerError('TRIGGER_INVALID', message);
}

function describeItem(item: Record<string, unknown>, index: number): string {
  return typeof item.name === 'string' && item.name.length > 0 ? `"${item.name}"` : `item ${index + 1}`;
}

/** Strict check of an authored list against the shared schema, host config_policy. */
function checkAuthoredList(value: unknown, maxTriggers: number, label: string): void {
  if (Array.isArray(value) && value.length > maxTriggers) {
    throw new AutomationTriggerError(
      'TRIGGER_LIMIT',
      `Automation ${label} has ${value.length} triggers; an automation can have at most ${maxTriggers}.`,
    );
  }
  const parsed = jobTriggerInputListSchema('config_policy', maxTriggers).safeParse(value);
  if (parsed.success) return;
  const issue = parsed.error.issues[0]!;
  if (parsed.error.issues.some(isJobTriggerLimitIssue)) {
    throw new AutomationTriggerError('TRIGGER_LIMIT', `Automation ${label}: ${parsed.error.issues.find(isJobTriggerLimitIssue)!.message}.`);
  }
  const path = issue.path.length > 0 ? ` (triggers.${issue.path.join('.')})` : '';
  throw invalid(`Automation ${label} has an invalid trigger${path}: ${issue.message}.`);
}

/**
 * Refuses a schedule whose time zone is unknown, unless the live item already
 * has that same schedule: an edit of anything else on such an item is saved.
 * `turnsOn`: the save switches the item on, so every schedule is checked.
 */
function checkTimeZones(shapes: readonly TriggerShape[], live: LiveItemTriggers | undefined, turnsOn: boolean, fromList: boolean, label: string): void {
  shapes.forEach((shape, index) => {
    if (shape.kind !== 'schedule' || isValidIanaTimezone(shape.timezone)) return;
    if (!turnsOn && live?.triggers.some((trigger) => sameShape(shapeOf(trigger), shape))) return;
    throw invalid(`Automation ${label} has an invalid trigger (${fromList ? `triggers.${index}.` : ''}timezone): ${INVALID_TIME_ZONE_MESSAGE}.`);
  });
}

function checkQuietPeriod(item: Record<string, unknown>, label: string): void {
  if (item.quietPeriodMinutes === undefined) return;
  if (!quietPeriodMinutesSchema.safeParse(item.quietPeriodMinutes).success) {
    throw invalid(
      `Automation ${label}: quietPeriodMinutes must be a whole number from ${QUIET_PERIOD_MINUTES.min} to ${QUIET_PERIOD_MINUTES.max}.`,
    );
  }
}

/**
 * The checks that need no stored state, for the route and the assistant tool
 * to run before any write (the save runs them again): `triggers` is a list
 * within the cap, a list sent without legacy fields passes the shared schema,
 * and the quiet period is in range. Returns the first refusal, or null.
 */
export function automationSettingsTriggerError(
  settings: unknown,
  maxTriggers: number = CONFIG_POLICY_MAX_TRIGGERS,
): AutomationTriggerError | null {
  if (!isRecord(settings) || !Array.isArray(settings.items)) return null;
  for (const [index, raw] of settings.items.entries()) {
    if (!isRecord(raw)) continue;
    const label = describeItem(raw, index);
    try {
      checkQuietPeriod(raw, label);
      if (raw.triggers === undefined) continue;
      if (!Array.isArray(raw.triggers)) throw invalid(`Automation ${label}: triggers must be a list.`);
      if (raw.triggers.length > maxTriggers) checkAuthoredList(raw.triggers, maxTriggers, label);
      if (!hasLegacyFields(raw)) checkAuthoredList(raw.triggers, maxTriggers, label);
      else if (!looseTriggers(raw.triggers)) throw invalid(`Automation ${label}: each trigger must be a schedule or an event.`);
    } catch (error) {
      if (error instanceof AutomationTriggerError) return error;
      throw error;
    }
  }
  return null;
}

export interface ResolvedItemTriggers {
  triggers: ConfigPolicyTrigger[];
  /** The legacy fields to write over the item's, or null to keep the item's own (the list came from them). */
  legacy: LegacyTriggerColumns | null;
  quietPeriodMinutes: number;
}

/**
 * Decides an item's trigger list for a save.
 *
 * Which shape the caller meant:
 *  - only legacy fields: the list is their single trigger (none for manual),
 *    and the legacy fields are written as sent, exactly as before;
 *  - only `triggers`: the list, checked against the shared schema, and the
 *    legacy fields are written from its first trigger;
 *  - both, and the legacy fields describe the list's first trigger: the list,
 *    with the legacy fields as sent (a caller that sends an item back as it
 *    read it);
 *  - both, disagreeing: whichever the caller changed from the live item (an
 *    editor that edits the legacy fields and sends back the list it read
 *    edited the legacy fields); both changed, neither changed (a live item
 *    that already disagreed), or a new item, is refused with TRIGGER_CONFLICT.
 *
 * Keys, never taken from the caller for a new trigger: a sent id (compared in
 * lower case) is kept only when it is one of the live item's trigger keys and
 * not used twice; a trigger without a kept id takes the key of a live trigger
 * with the same schedule or event (a zone under another name is the same), or, only when the list came from legacy
 * fields, of the live trigger of the same kind; otherwise the server mints
 * one. With no `live` (a new link's items, a new item) every key is new.
 */
export function resolveItemTriggers(
  item: Record<string, unknown>,
  live: LiveItemTriggers | undefined,
  options: { maxTriggers?: number; label?: string } = {},
): ResolvedItemTriggers {
  const maxTriggers = options.maxTriggers ?? CONFIG_POLICY_MAX_TRIGGERS;
  const label = options.label ?? describeItem(item, 0);
  checkQuietPeriod(item, label);
  const quietPeriodMinutes = typeof item.quietPeriodMinutes === 'number'
    ? item.quietPeriodMinutes
    : live?.quietPeriodMinutes ?? QUIET_PERIOD_MINUTES.default;

  const legacyColumns = inputLegacyColumns(item);
  const fromLegacy = legacyShapes(legacyColumns);
  let source: 'legacy' | 'authored' | 'echoed';
  let sent: Array<TriggerShape & { id?: string }> = [];
  if (item.triggers === undefined) {
    source = 'legacy';
  } else {
    if (!Array.isArray(item.triggers)) throw invalid(`Automation ${label}: triggers must be a list.`);
    if (item.triggers.length > maxTriggers) checkAuthoredList(item.triggers, maxTriggers, label);
    const loose = looseTriggers(item.triggers);
    if (!loose) throw invalid(`Automation ${label}: each trigger must be a schedule or an event.`);
    sent = loose;
    if (!hasLegacyFields(item)) {
      source = 'authored';
    } else if (sameShape(sent[0] && shapeOf(sent[0]), fromLegacy[0])) {
      source = 'echoed';
    } else if (live) {
      const legacyChanged = !sameShapes(fromLegacy, legacyShapes(live.legacy));
      const listChanged = !sameShapes(sent.map(shapeOf), live.triggers.map(shapeOf));
      if (legacyChanged && !listChanged) source = 'legacy';
      else if (listChanged && !legacyChanged) source = 'authored';
      else {
        throw new AutomationTriggerError(
          'TRIGGER_CONFLICT',
          `Automation ${label}: triggers and the legacy trigger fields (triggerType, cronExpression, timezone, eventType) disagree. Send one of them.`,
        );
      }
    } else {
      throw new AutomationTriggerError(
        'TRIGGER_CONFLICT',
        `Automation ${label}: triggers and the legacy trigger fields (triggerType, cronExpression, timezone, eventType) disagree. Send one of them.`,
      );
    }
    if (source === 'authored') checkAuthoredList(item.triggers, maxTriggers, label);
  }

  const shapes: Array<TriggerShape & { id?: string }> = source === 'legacy' ? fromLegacy : sent;
  // An absent `enabled` is saved as on.
  checkTimeZones(shapes, live, live?.enabled === false && item.enabled !== false, source !== 'legacy', label);
  const liveTriggers = live?.triggers ?? [];
  const ownKeys = new Set(liveTriggers.map((trigger) => trigger.id.toLowerCase()));
  const used = new Set<string>();
  const ids = shapes.map((shape) => {
    if (source === 'legacy' || !shape.id || !ownKeys.has(shape.id) || used.has(shape.id)) return undefined;
    used.add(shape.id);
    return shape.id;
  });
  // One rule for the whole list after the other, so that a close match never takes the key of an exact one.
  const adopt = (matches: (candidate: TriggerShape, shape: TriggerShape) => boolean) => shapes.forEach((shape, index) => {
    if (ids[index]) return;
    const free = liveTriggers.find((candidate) => !used.has(candidate.id.toLowerCase()) && matches(shapeOf(candidate), shape));
    if (free) used.add(ids[index] = free.id.toLowerCase());
  });
  adopt(sameShape);
  adopt((candidate, shape) => sameShape(inCurrentZone(candidate), inCurrentZone(shape)));
  if (source === 'legacy') adopt((candidate, shape) => candidate.kind === shape.kind);
  const triggers = shapes.map((shape, index) => ({ id: ids[index] ?? randomUUID(), ...shapeOf(shape) }) as ConfigPolicyTrigger);

  return {
    triggers,
    legacy: source === 'authored' ? legacyProjection(triggers) : null,
    quietPeriodMinutes,
  };
}

/**
 * What an item's triggers make run, for the device-acting automation gate
 * (routes/configurationPolicies/automationExecuteGate.ts): the legacy fields
 * as sent (projected from the list when none are sent), the trigger list's
 * schedules and events (ids and order ignored), and the quiet period (60 when
 * absent, as a new item gets; for an update the gate first fills in the value
 * the save keeps). Built from the item, with no stored state, so both ways of
 * describing a trigger are in it: a change to either changes the signature.
 * `null` when `triggers` is not a list of schedule or event entries (such an
 * item never saves).
 */
export function automationItemTriggerSignature(item: Record<string, unknown>): Record<string, unknown> | null {
  let shapes: TriggerShape[];
  if (item.triggers === undefined) {
    shapes = legacyShapes(inputLegacyColumns(item));
  } else {
    const loose = looseTriggers(item.triggers);
    if (!loose) return null;
    shapes = loose.map(shapeOf);
  }
  const legacy = hasLegacyFields(item) ? inputLegacyColumns(item) : legacyProjection(shapes);
  return {
    ...legacy,
    triggers: shapes.map((shape) => JSON.stringify(shape)).sort(),
    quietPeriodMinutes: typeof item.quietPeriodMinutes === 'number' ? item.quietPeriodMinutes : QUIET_PERIOD_MINUTES.default,
  };
}
