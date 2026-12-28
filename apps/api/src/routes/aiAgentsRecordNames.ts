/**
 * Names of the records a run points at (the alert or ticket that started it,
 * the ticket category it suggested). `ai_agents:read` alone does not cover
 * them: each is read, and sent, only for a caller who holds the permission of
 * that record and may see it by organization and site.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AiAgentRunTriggerRecordDto } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { alerts, ticketCategories, tickets } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { resolveOrgPartnerId } from '../services/aiAgents/effectivePolicy';
import { canManagePartnerWidePolicies } from '../services/partnerWideAccess';
import { hasPermission, PERMISSIONS, type UserPermissions } from '../services/permissions';
import { filterAlertsBySiteScope, ticketSiteScopeCondition } from './tickets/siteScope';

interface TriggeredRun {
  id: string;
  orgId: string;
  triggerKind: string;
  alertId?: string | null;
  ticketId?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function holds(permissions: UserPermissions | undefined, needed: { resource: string; action: string }): boolean {
  return !!permissions && hasPermission(permissions, needed.resource, needed.action);
}

/** The exact-device axis of an AI principal; people never carry it. */
function deviceAllowed(auth: Pick<AuthContext, 'allowedDeviceIds'>, deviceId: string | null): boolean {
  return !auth.allowedDeviceIds || (deviceId !== null && auth.allowedDeviceIds.includes(deviceId));
}

/**
 * Run id → the alert or ticket that started it. A run is absent when it was
 * started by something else, or when the caller may not see the record.
 */
export async function loadRunTriggerRecords(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  runs: readonly TriggeredRun[],
): Promise<Map<string, AiAgentRunTriggerRecordDto>> {
  const named = new Map<string, AiAgentRunTriggerRecordDto>();
  const byAlert = runs.filter((run) => run.triggerKind === 'alert' && run.alertId);
  const byTicket = runs.filter((run) => run.triggerKind === 'ticket' && run.ticketId);

  if (byAlert.length > 0 && holds(permissions, PERMISSIONS.ALERTS_READ)) {
    const rows = await db
      .select({
        id: alerts.id,
        orgId: alerts.orgId,
        title: alerts.title,
        deviceId: alerts.deviceId,
        topologySiteId: alerts.topologySiteId,
      })
      .from(alerts)
      .where(and(
        inArray(alerts.id, [...new Set(byAlert.map((run) => run.alertId!))]),
        auth.orgCondition(alerts.orgId),
      ));
    const visible = new Map((await filterAlertsBySiteScope(auth, rows))
      .filter((row) => deviceAllowed(auth, row.deviceId))
      .map((row) => [row.id, row]));
    for (const run of byAlert) {
      const alert = visible.get(run.alertId!);
      // The run's own organization, not merely one the caller can see.
      if (alert?.orgId !== run.orgId) continue;
      named.set(run.id, { kind: 'alert', id: alert.id, number: null, title: alert.title });
    }
  }

  if (byTicket.length > 0 && holds(permissions, PERMISSIONS.TICKETS_READ)) {
    const rows = await db
      .select({
        id: tickets.id,
        orgId: tickets.orgId,
        number: tickets.internalNumber,
        subject: tickets.subject,
        deviceId: tickets.deviceId,
      })
      .from(tickets)
      .where(and(
        inArray(tickets.id, [...new Set(byTicket.map((run) => run.ticketId!))]),
        auth.orgCondition(tickets.orgId),
        ticketSiteScopeCondition(auth),
        isNull(tickets.deletedAt),
      ));
    const visible = new Map(rows
      .filter((row) => deviceAllowed(auth, row.deviceId))
      .map((row) => [row.id, row]));
    for (const run of byTicket) {
      const ticket = visible.get(run.ticketId!);
      if (ticket?.orgId !== run.orgId) continue;
      named.set(run.id, { kind: 'ticket', id: ticket.id, number: ticket.number, title: ticket.subject });
    }
  }

  return named;
}

/**
 * The name of a category an agent suggested, under the rules of
 * `GET /ticket-categories`. The id is model-authored, so the read is pinned to
 * the partner of the run's own organization.
 */
export async function loadSuggestedCategoryName(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  run: { orgId: string },
  categoryId: string | undefined,
): Promise<string | undefined> {
  if (!categoryId || !UUID.test(categoryId) || !holds(permissions, PERMISSIONS.TICKETS_READ)) return undefined;
  if (auth.scope === 'partner' && !canManagePartnerWidePolicies(auth)) return undefined;
  const partnerId = await resolveOrgPartnerId(run.orgId);
  if (!partnerId) return undefined;
  const read = (activeOnly: boolean) => db
    .select({ name: ticketCategories.name })
    .from(ticketCategories)
    .where(and(
      eq(ticketCategories.id, categoryId),
      eq(ticketCategories.partnerId, partnerId),
      activeOnly ? eq(ticketCategories.isActive, true) : undefined,
    ))
    .limit(1);
  // ticket_categories is partner-axis: an organization's own context cannot
  // see it, so the read is made as GET /ticket-categories makes it.
  const [category] = auth.scope === 'organization'
    ? await runOutsideDbContext(() => withSystemDbAccessContext(() => read(true)))
    : await read(false);
  return category?.name;
}
