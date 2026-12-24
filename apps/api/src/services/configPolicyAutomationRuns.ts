/**
 * Reading the runs of configuration-policy automations (#13827, feature
 * #13824 A1a): the run list of one policy or one automation item, and the
 * reader projection the run detail shares with it.
 *
 * Authorization is the policy's own read (`policyReadCondition`, the same
 * predicate GET /configuration-policies/:id uses). Row visibility is RLS on
 * `automation_runs`: org-owned policies through `breeze_has_org_access`, and
 * partner-owned policies through the SELECT-only
 * `automation_runs_partner_policy_select` (partner operators only).
 *
 * What a reader sees of a run: the run-level fields and counts as recorded,
 * whatever the reader's site grant. A reader limited to some sites or some
 * organizations sees the device list and log lines only for devices it can
 * read (RLS on `devices`, plus its site grant); run-level log lines, which can
 * carry text about any device, are withheld from it, as the standalone run
 * projection does (automationReadProjection.ts).
 *
 * Must be called inside the request's DB access context.
 */
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  automationRuns,
  configPolicyAutomations,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  devices,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { policyReadCondition } from './configPolicyReadScope';
import { readTriggerCounters, type TriggerCounter } from './automationQuietPeriod';
import { getRedis } from './redis';
import { loadItemTriggers } from './configPolicyAutomationTriggerReads';

export const CONFIG_POLICY_RUN_PAGE_DEFAULT = 25;
export const CONFIG_POLICY_RUN_PAGE_MAX = 100;

const DEVICE_LOOKUP_CHUNK = 1000;

type AutomationRunRow = typeof automationRuns.$inferSelect;

export type ConfigPolicyRunReader = Pick<
  AuthContext,
  'scope' | 'partnerId' | 'partnerOrgAccess' | 'accessibleOrgIds' | 'orgCondition'
> & {
  /** The caller's site grant; undefined means every site of its organizations. */
  allowedSiteIds?: readonly string[];
};

/** A run's status as the run routes answer it (`completed` reads as `success`). */
export function toRunStatus(status: AutomationRunRow['status']) {
  if (status === 'completed') return 'success';
  return status;
}

/** `[level] message` lines; entries without a message are dropped. */
export function serializeRunLogs(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  return logs.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    const message = typeof record.message === 'string' ? record.message : '';
    if (!message) return [];
    const level = typeof record.level === 'string' ? record.level : 'info';
    return [`[${level}] ${message}`];
  });
}

/** The policy, when the caller may read it; null otherwise (answered as 404). */
export async function readableConfigPolicy(
  policyId: string,
  reader: ConfigPolicyRunReader,
): Promise<{ id: string; orgId: string | null; partnerId: string | null } | null> {
  const conditions: SQL[] = [eq(configurationPolicies.id, policyId)];
  const readCondition = policyReadCondition(reader);
  if (readCondition) conditions.push(readCondition);
  const [policy] = await db
    .select({ id: configurationPolicies.id, orgId: configurationPolicies.orgId, partnerId: configurationPolicies.partnerId })
    .from(configurationPolicies)
    .where(and(...conditions))
    .limit(1);
  return policy ?? null;
}

/**
 * Whether the reader may be shown devices it cannot read: a site grant, or a
 * partner operator limited to some organizations (a partner-owned policy's
 * run spans every organization it applies to).
 */
function readerNeedsDeviceProjection(reader: ConfigPolicyRunReader): boolean {
  if (reader.allowedSiteIds !== undefined) return true;
  return reader.scope === 'partner' && reader.partnerOrgAccess !== 'all';
}

async function readableDeviceIds(
  deviceIds: readonly string[],
  allowedSiteIds: readonly string[] | undefined,
): Promise<Set<string>> {
  const visible = new Set<string>();
  if (deviceIds.length === 0) return visible;
  if (allowedSiteIds !== undefined && allowedSiteIds.length === 0) return visible;
  for (let start = 0; start < deviceIds.length; start += DEVICE_LOOKUP_CHUNK) {
    const chunk = deviceIds.slice(start, start + DEVICE_LOOKUP_CHUNK);
    const conditions: SQL[] = [inArray(devices.id, chunk)];
    if (allowedSiteIds !== undefined) conditions.push(inArray(devices.siteId, [...allowedSiteIds]));
    const rows = await db.select({ id: devices.id }).from(devices).where(and(...conditions));
    for (const row of rows) visible.add(row.id);
  }
  return visible;
}

export type ConfigPolicyRunView = {
  id: string;
  automationId: null;
  configPolicyId: string | null;
  itemKey: string | null;
  itemName: string | null;
  configItemName: string | null;
  triggeredBy: string;
  status: ReturnType<typeof toRunStatus>;
  skipReason: string | null;
  devicesNotAdmitted: number | null;
  devicesTargeted: number;
  devicesSucceeded: number;
  devicesFailed: number;
  devicesCancelled: number;
  startedAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  /** #13838 (C10) — the item's trigger that created the run; null on older runs. */
  triggerKind: string | null;
  triggerKey: string | null;
  targetDeviceIds: string[] | null;
  logs: string[];
};

/**
 * The reader's view of configuration-policy runs. Explicit field list, no
 * spread: a new `automation_runs` column must be placed here deliberately.
 * Withheld: the trigger context, the execute claim, the occurrence key and the
 * device incarnations.
 */
export async function projectConfigPolicyRunsForReader(
  runs: readonly AutomationRunRow[],
  reader: ConfigPolicyRunReader,
): Promise<ConfigPolicyRunView[]> {
  let visible: Set<string> | null = null;
  if (readerNeedsDeviceProjection(reader)) {
    const ids = new Set<string>();
    for (const run of runs) {
      for (const id of run.targetDeviceIds ?? []) ids.add(id);
      if (Array.isArray(run.logs)) {
        for (const entry of run.logs) {
          const deviceId = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).deviceId : undefined;
          if (typeof deviceId === 'string') ids.add(deviceId);
        }
      }
    }
    visible = await readableDeviceIds([...ids], reader.allowedSiteIds);
  }

  return runs.map((run) => {
    const logs = Array.isArray(run.logs) && visible
      ? run.logs.filter((entry) => {
        const deviceId = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).deviceId : undefined;
        return typeof deviceId === 'string' && visible!.has(deviceId);
      })
      : run.logs;
    return {
      id: run.id,
      automationId: null,
      configPolicyId: run.configPolicyId,
      itemKey: run.configItemKey,
      itemName: run.configItemName,
      configItemName: run.configItemName,
      triggeredBy: run.triggeredBy,
      status: toRunStatus(run.status),
      skipReason: run.skipReason,
      devicesNotAdmitted: run.devicesNotAdmitted,
      triggerKind: run.triggerKind,
      triggerKey: run.triggerKey,
      devicesTargeted: run.devicesTargeted,
      devicesSucceeded: run.devicesSucceeded,
      devicesFailed: run.devicesFailed,
      devicesCancelled: run.devicesCancelled,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      createdAt: run.createdAt,
      targetDeviceIds: run.targetDeviceIds && visible
        ? run.targetDeviceIds.filter((id) => visible!.has(id))
        : run.targetDeviceIds,
      logs: serializeRunLogs(logs),
    };
  });
}

/**
 * One page of runs, newest first, keyset on (started_at, id).
 *
 * With `itemKey`: that item's runs under every policy the caller can read (an
 * item runs under each policy that inherits it, and each run records the
 * policy it ran under). Without: every run of the policy, including runs
 * recorded before items had a key.
 *
 * The cursor is the id of the last run of the previous page; a cursor that is
 * not a run of the same list is refused.
 */
export async function listConfigPolicyAutomationRuns(
  reader: ConfigPolicyRunReader,
  input: { policyId: string; itemKey?: string; cursor?: string; limit: number },
): Promise<{
  data: ConfigPolicyRunView[];
  nextCursor: string | null;
  /**
   * #13838 (C10) — covered and dropped occurrences per trigger and UTC day,
   * last 7 days, days with neither left out: for the item's triggers with
   * `itemKey`, else every item of the policy. Null when they cannot be read.
   */
  triggerCounters: TriggerCounter[] | null;
} | 'invalid_cursor'> {
  const filters: SQL[] = [isNull(automationRuns.automationId)];
  if (input.itemKey) {
    filters.push(eq(automationRuns.configItemKey, input.itemKey));
    const readCondition = policyReadCondition(reader);
    if (readCondition) {
      filters.push(inArray(
        automationRuns.configPolicyId,
        db.select({ id: configurationPolicies.id }).from(configurationPolicies).where(readCondition),
      ));
    }
  } else {
    filters.push(eq(automationRuns.configPolicyId, input.policyId));
  }

  const conditions = [...filters];
  if (input.cursor) {
    const [cursorRun] = await db
      .select({ id: automationRuns.id })
      .from(automationRuns)
      .where(and(eq(automationRuns.id, input.cursor), ...filters))
      .limit(1);
    if (!cursorRun) return 'invalid_cursor';
    // The cursor's position is read in SQL, so the timestamp is compared as
    // stored and never round-trips through a JavaScript Date.
    conditions.push(sql`(${automationRuns.startedAt}, ${automationRuns.id}) < (
      SELECT cursor_run.started_at, cursor_run.id FROM automation_runs cursor_run WHERE cursor_run.id = ${cursorRun.id}
    )`);
  }

  const rows = await db
    .select()
    .from(automationRuns)
    .where(and(...conditions))
    .orderBy(desc(automationRuns.startedAt), desc(automationRuns.id))
    .limit(input.limit + 1);

  const page = rows.slice(0, input.limit);
  const nextCursor = rows.length > input.limit ? page[page.length - 1]!.id : null;
  return {
    data: await projectConfigPolicyRunsForReader(page, reader),
    nextCursor,
    // Counters live in Redis only: without it they are unknown, and the
    // trigger lookup is skipped.
    triggerCounters: getRedis()
      ? await readTriggerCounters(await policyItemTriggerKeys(input.policyId, input.itemKey))
      : null,
  };
}

/**
 * The trigger keys of the policy's live automation items (its own and those it
 * inherits), or of the one item with `itemKey`. An item with no trigger rows
 * reads as its legacy trigger, whose key is the item key.
 */
async function policyItemTriggerKeys(policyId: string, itemKey: string | undefined): Promise<string[]> {
  const conditions: SQL[] = [
    eq(configPolicyEffectiveFeatureLinks.configPolicyId, policyId),
    isNull(configPolicyAutomations.retiredAt),
  ];
  if (itemKey) conditions.push(eq(configPolicyAutomations.itemKey, itemKey));
  const items = await db
    .select({
      id: configPolicyAutomations.id,
      itemKey: configPolicyAutomations.itemKey,
      triggerType: configPolicyAutomations.triggerType,
      cronExpression: configPolicyAutomations.cronExpression,
      timezone: configPolicyAutomations.timezone,
      eventType: configPolicyAutomations.eventType,
    })
    .from(configPolicyAutomations)
    .innerJoin(configPolicyEffectiveFeatureLinks, eq(configPolicyEffectiveFeatureLinks.id, configPolicyAutomations.featureLinkId))
    .where(and(...conditions));
  const triggers = await loadItemTriggers(items);
  return [...triggers.values()].flatMap((list) => list.map((trigger) => trigger.id));
}
