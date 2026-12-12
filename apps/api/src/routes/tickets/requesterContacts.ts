import { z } from 'zod';
import { createTicketSchema, updateTicketSchema } from '@breeze/shared';
import { db } from '../../db';
import type { AuthContext } from '../../middleware/auth';
import { findContactScope } from '../../services/contacts/crud';
import { linkLoginToContact } from '../../services/contacts/loginLink';
import { staffRouteDeviceLinkSource } from '../../services/ticketLinkProvenance';
import { TicketServiceError } from '../../services/ticketService';

const saveContactOption = { saveRequesterContact: z.boolean().optional() };
interface ManualRequester {
  saveRequesterContact?: boolean;
  submittedBy?: string | null;
  requesterContactId?: string | null;
  submitterEmail?: string | null;
  submitterName?: string | null;
}

function isManualEmailRequester(value: ManualRequester): boolean {
  return !value.saveRequesterContact ||
    (!!value.submitterEmail && !value.submittedBy && value.requesterContactId === undefined);
}

const manualEmailMessage = 'Saving a requester contact requires a manual email address without a selected login or contact';

// Staff-wire options only: machine schemas derived from the shared base remain unchanged.
export const createStaffTicketSchema = createTicketSchema.safeExtend(saveContactOption)
  .refine(isManualEmailRequester, { message: manualEmailMessage, path: ['saveRequesterContact'] });
export const updateStaffTicketSchema = updateTicketSchema.extend(saveContactOption)
  .refine(isManualEmailRequester, { message: manualEmailMessage, path: ['saveRequesterContact'] })
  .refine((value) => !value.saveRequesterContact || Object.keys(value).every((key) =>
    ['saveRequesterContact', 'submittedBy', 'submitterName', 'submitterEmail'].includes(key)), {
    message: 'Save the requester separately from other ticket fields',
    path: ['saveRequesterContact'],
  });

export async function assertRequesterContactSiteAccess(auth: AuthContext, orgId: string, contactId: string | null | undefined) {
  if (!contactId || !auth.allowedSiteIds) return;
  const scope = await findContactScope(db, contactId);
  if (!scope || scope.orgId !== orgId || (scope.siteId !== null && !auth.allowedSiteIds.includes(scope.siteId))) {
    throw new TicketServiceError('Requester contact not found', 404, 'REQUESTER_CONTACT_NOT_FOUND');
  }
}

/** Call inside the same savepoint as the ticket write; never grants roles or changes a matched person. */
export async function saveManualRequesterContact(auth: AuthContext, orgId: string, input: ManualRequester) {
  if (staffRouteDeviceLinkSource(auth) !== 'technician') {
    throw new TicketServiceError('Saving a requester contact requires an interactive session', 403, 'HUMAN_SESSION_REQUIRED');
  }
  const result = await linkLoginToContact(db, {
    orgId,
    email: input.submitterEmail,
    name: input.submitterName?.trim() || null,
    actor: { userId: auth.user.id },
    createdVia: 'staff',
    roles: [],
    unionRoles: [],
  });
  if (result.contactId && auth.allowedSiteIds) {
    const scope = await findContactScope(db, result.contactId);
    if (!scope || scope.orgId !== orgId || (scope.siteId !== null && !auth.allowedSiteIds.includes(scope.siteId))) {
      return { contactId: null, outcome: 'inaccessible' as const };
    }
  }
  return result;
}
