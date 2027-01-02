import { Hono } from 'hono';
import type { z } from 'zod';
import { withDbTransactionAndItsCommitWork } from '../../db';
import { zValidator } from '../../lib/validation';
import { requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { bulkTicketActionSchema, ERROR_CODES } from '@breeze/shared';
import {
  assertCategoryInPartner, assignTicket, changeTicketStatus, getAssigneeForValidation, softDeleteTicket,
  TicketServiceError, updateTicketFields,
} from '../../services/ticketService';
import { TicketMergedError } from '../../services/ticketMerge/errors';
import { writeRouteAudit } from '../../services/auditEvents';
import { actorFrom, getScopedTicketOr404 } from './tickets';

// NOTE: authMiddleware is applied by the hub router in ./index.ts (alerts pattern) —
// requireScope/requirePermission below depend on c.get('auth') being populated there.
export const ticketsBulkRoutes = new Hono();

type FieldChange = Pick<Parameters<typeof updateTicketFields>[1], 'priority' | 'categoryId' | 'ticketType'>;

/** The one field that a priority, category or type action sets; null for the other actions. */
function fieldChangeOf(body: z.infer<typeof bulkTicketActionSchema>): FieldChange | null {
  switch (body.action) {
    case 'priority': return { priority: body.priority };
    case 'category': return { categoryId: body.categoryId };
    case 'type': return { ticketType: body.ticketType };
    default: return null;
  }
}

// POST /tickets/bulk — bulk assign / status / priority / category / type / delete.
// Modeled on POST /alerts/bulk (alerts/alerts.ts): per-id iteration with
// {updated, skipped, failed} aggregation and one bulk-level audit entry per org.
// Taxonomy:
//   - bad assigneeId (unknown / cross-partner)  → request-level 400 (pre-validated
//     once before the loop — the same assignee applies to every ticket, so it is
//     the caller's error, not a per-ticket condition)
//   - bad categoryId (unknown / cross-partner)  → request-level 400, likewise
//   - status / priority / category / type the
//     ticket has already                        → skipped (UNCHANGED, not written)
//   - out-of-scope / not-found ids              → skipped (never reach the service)
//   - TicketServiceError (FSM-invalid, CAS,
//     per-ticket tenant validation)             → skipped (not currently actionable)
//   - unexpected per-id errors                  → failed (logged; loop continues)
// skippedReasons in the response tallies skips by TicketServiceError code (plus
// OUT_OF_SCOPE and UNCHANGED) so a counts-only result is never a black box.
// Per-ticket feed entries, events, and audits fire inside the service calls.
// status=resolved is rejected by the schema — resolving requires a per-ticket
// resolution note, so it stays a per-ticket action.
ticketsBulkRoutes.post(
  '/bulk',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('json', bulkTicketActionSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    // 'delete' is a soft-delete and needs the elevated tickets:manage grant
    // (the route-level requirePermission only asserts tickets:write, which
    // the other actions share). Partner Admin (*:*) and Org Admin hold manage.
    if (body.action === 'delete') {
      const perms = c.get('permissions') as UserPermissions | undefined;
      const canManage = perms
        ? hasPermission(perms, PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action)
        : false;
      if (!canManage) return c.json({ error: 'Deleting tickets requires ticket management permission', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    // Request-level assignee pre-validation: an unknown assignee (or, for
    // partner scope, one from another partner — every accessible ticket shares
    // auth.partnerId) fails the whole request instead of producing N
    // inscrutable skips. Org/system scope cross-partner cases are still caught
    // per-ticket by the service and land in skippedReasons.
    if (body.action === 'assign' && body.assigneeId) {
      const assignee = await getAssigneeForValidation(body.assigneeId);
      if (!assignee) {
        return c.json({ error: 'Assignee not found', code: ERROR_CODES.ASSIGNEE_NOT_FOUND }, 400);
      }
      if (auth.scope === 'partner' && auth.partnerId && assignee.partnerId !== auth.partnerId) {
        return c.json({ error: 'Assignee must belong to the same partner as the ticket', code: ERROR_CODES.ASSIGNEE_PARTNER_MISMATCH }, 400);
      }
    }

    // The same for a category, which belongs to one partner. Without a partner to
    // compare with (org/system scope) only an unknown one is refused here; the
    // service refuses another partner's ticket by ticket. An inactive category
    // is accepted, as PATCH /tickets/:id accepts it.
    if (body.action === 'category' && body.categoryId) {
      const comparesPartner = auth.scope === 'partner' && !!auth.partnerId;
      try {
        await assertCategoryInPartner(body.categoryId, auth.partnerId ?? null);
      } catch (err) {
        if (!(err instanceof TicketServiceError)) throw err;
        if (err.code === 'CATEGORY_NOT_FOUND' || (comparesPartner && err.code === 'CATEGORY_WRONG_PARTNER')) {
          return c.json({ error: err.message, code: err.code }, 400);
        }
      }
    }

    const actor = actorFrom(c);
    const fieldChange = fieldChangeOf(body);
    const results = { updated: 0, skipped: 0, failed: 0 };
    const skippedReasons: Record<string, number> = {};
    // Per-org tallies for the audit rows: only ids whose ticket was found in
    // scope, each under its own ticket's org.
    type OrgTally = {
      ticketIds: string[];
      updatedIds: string[];
      updated: number;
      skipped: number;
      failed: number;
      skippedReasons: Record<string, number>;
    };
    const byOrg = new Map<string, OrgTally>();
    const tallyFor = (orgId: string): OrgTally => {
      let tally = byOrg.get(orgId);
      if (!tally) {
        tally = { ticketIds: [], updatedIds: [], updated: 0, skipped: 0, failed: 0, skippedReasons: {} };
        byOrg.set(orgId, tally);
      }
      return tally;
    };
    const countSkip = (reason: string, tally?: OrgTally) => {
      results.skipped++;
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
      if (tally) {
        tally.skipped++;
        tally.skippedReasons[reason] = (tally.skippedReasons[reason] ?? 0) + 1;
      }
    };

    // By id, each once: two requests for the same tickets then lock their rows in
    // the same order, and neither waits for a row of the other in a circle.
    const ticketIds = [...new Set(body.ticketIds.map((id) => id.toLowerCase()))].sort();

    for (const ticketId of ticketIds) {
      // Set once the ticket is found in scope.
      const found: { tally?: OrgTally } = {};
      try {
        // In a savepoint, the lookup too: a statement that fails for one ticket
        // is caught below, takes only that ticket back, and the changes of the
        // others stay. The outbox rows and the after-commit work of that ticket
        // go with it.
        const skip = await withDbTransactionAndItsCommitWork(async (): Promise<string | null> => {
          const ticket = await getScopedTicketOr404(auth, ticketId);
          if (!ticket) return 'OUT_OF_SCOPE'; // out-of-scope or missing — indistinguishable by design
          found.tally = tallyFor(ticket.orgId);
          found.tally.ticketIds.push(ticketId);

          if (fieldChange && (Object.keys(fieldChange) as Array<keyof FieldChange>).every((key) => ticket[key] === fieldChange[key])) {
            return 'UNCHANGED';
          }
          if (body.action === 'assign') {
            // Schema refine guarantees assigneeId is present (null = unassign).
            await assignTicket(ticketId, body.assigneeId ?? null, actor);
          } else if (body.action === 'delete') {
            // Soft-delete. Already-deleted ids can't reach here (getScopedTicketOr404
            // excludes deleted rows → counted as OUT_OF_SCOPE skip above).
            await softDeleteTicket(ticketId, actor);
          } else if (fieldChange) {
            // No device-link source, unlike PATCH /tickets/:id: it is only read
            // for a new device, and a bulk change never sets one.
            await updateTicketFields(ticketId, fieldChange, actor);
          } else if (body.action === 'status') {
            // Schema refine guarantees status is present and not 'resolved'.
            // Refused with UNCHANGED when there is nothing to write.
            await changeTicketStatus(ticketId, { status: body.status! }, { refuseUnchanged: true }, actor);
          }
          return null;
        });
        if (skip) {
          countSkip(skip, found.tally);
          continue;
        }
        results.updated++;
        found.tally!.updated++;
        found.tally!.updatedIds.push(ticketId);
      } catch (err) {
        if (err instanceof TicketMergedError) {
          // #8972: a merged tombstone is read-only — a skip, like any other
          // per-ticket refusal, not a failure.
          countSkip(err.code, found.tally);
          console.warn(`[tickets/bulk] Skipped ${body.action} for merged ticket ${ticketId} (merged into ${err.mergedIntoTicketId})`);
        } else if (err instanceof TicketServiceError) {
          // FSM-invalid transition, CAS conflict, vanished ticket, or per-ticket
          // tenant validation — not currently actionable; mirrors alerts bulk's
          // "skipped" bucket, with the code surfaced via skippedReasons.
          countSkip(err.code ?? 'OTHER', found.tally);
          if (err.code !== 'UNCHANGED') console.warn(`[tickets/bulk] Skipped ${body.action} for ticket ${ticketId}: ${err.message}`);
        } else {
          results.failed++;
          if (found.tally) found.tally.failed++; // unset when the lookup itself failed
          console.error(
            `[tickets/bulk] Failed to ${body.action} ticket ${ticketId}:`,
            err instanceof Error ? err.message : err
          );
        }
      }
    }

    // One bulk-level audit entry per org (alerts bulk pattern), in addition to
    // the per-ticket audits/events emitted by the service. A partner-scope
    // caller can submit tickets from several orgs; audit reads are scoped by
    // the row's org, so each org's row carries only that org's ticket ids and
    // counts. Ids that were out of scope or missing belong to no org and are
    // in no row. Nothing is written when nothing was in scope.
    for (const [orgId, tally] of byOrg) {
      writeRouteAudit(c, {
        orgId,
        action: `ticket.bulk_${body.action}`,
        resourceType: 'ticket',
        // Prefer a ticket this row records as changed.
        resourceId: tally.updatedIds[0] ?? tally.ticketIds[0]!,
        resourceName: `Bulk ${body.action} (${tally.updated} tickets)`,
        details: {
          ticketIds: tally.ticketIds,
          updated: tally.updated,
          skipped: tally.skipped,
          failed: tally.failed,
          skippedReasons: tally.skippedReasons
        }
      });
    }

    return c.json({ data: { ...results, skippedReasons, total: ticketIds.length } });
  }
);
