import { Hono } from 'hono';
import { authMiddleware } from '../../middleware/auth';
import { ticketsRoutes as ticketsApiRoutes } from './tickets';
import { ticketsBulkRoutes } from './bulk';
import { ticketExportRoutes } from './export';
import { ticketPartsRoutes } from './parts';
import { ticketMoveOrgRoutes } from './moveOrg';
import { ticketMergeRoutes } from './merge';
import { ticketAttachmentRoutes } from './attachments';
import { ticketAiDraftsRoutes } from './aiDrafts';
import { ticketAiWorkRoutes } from './aiWork';
import { ticketChecklistRoutes } from './checklist';
import { ticketLinkRoutes } from './links';
import { ticketDeviceLinkRoutes } from './deviceLink';
import { ticketAssistConversationRoutes } from './assistConversation';
import { ticketReplyNotificationRoutes } from './replyNotifications';
import { ticketAssistPresenceRoutes } from './assistPresence';

export const ticketsRoutes = new Hono();

// Apply auth middleware to all routes — requireScope/requirePermission in the
// sub-routers depend on c.get('auth') being populated (same pattern as alerts/index.ts)
ticketsRoutes.use('*', authMiddleware);

// Literal-path routers BEFORE the /:id-bearing routers so they are never
// captured by a param matcher (Hono matching is registration-ordered).
ticketsRoutes.route('/', ticketExportRoutes);  // /export/... before /:id
ticketsRoutes.route('/', ticketPartsRoutes);   // /parts/:id + /:id/parts before generic /:id
ticketsRoutes.route('/', ticketsBulkRoutes);   // /bulk before /:id
// move-org BEFORE core /:id routes so POST /:id/move-org is not captured by
// the generic /:id param matcher (mirrors devices/index.ts mount ordering).
ticketsRoutes.route('/', ticketMoveOrgRoutes);
// merge BEFORE core /:id routes for the same reason (#8972): /:id/merge and
// /:id/merge-preview must not be captured by a shorter /:id route.
ticketsRoutes.route('/', ticketMergeRoutes);
// attachments BEFORE core /:id routes so /:id/attachments and
// /:id/attachments/:attachmentId/content are not captured by the generic
// /:id param matcher (W08 #3902).
ticketsRoutes.route('/', ticketAttachmentRoutes);
// ai-drafts BEFORE the generic /:id routes for the same reason — its own
// segment count doesn't collide with bare /:id, but registration order stays
// consistent with the rest of this file's mount ordering rule.
ticketsRoutes.route('/', ticketAiDraftsRoutes);
// ai-work (the Diagnose button, #4176 W04) BEFORE the generic /:id routes, same rule.
ticketsRoutes.route('/', ticketAiWorkRoutes);
// checklist BEFORE core /:id routes so /checklist/:itemId is not captured by
// the generic /:id param matcher, and /:id/checklist/reorder is not captured by
// a shorter /:id route (#5783 W01).
ticketsRoutes.route('/', ticketChecklistRoutes);
// links BEFORE core /:id routes so /:id/links and /:id/links/:linkId are not
// captured by a shorter /:id route (#7900 W02).
ticketsRoutes.route('/', ticketLinkRoutes);
// device confirm BEFORE core /:id routes so /:id/device/confirm is not
// captured by a shorter /:id route (#4176 W03).
ticketsRoutes.route('/', ticketDeviceLinkRoutes);
// assist-conversation (#13240 W07) BEFORE core /:id routes, same rule.
ticketsRoutes.route('/', ticketAssistConversationRoutes);
ticketsRoutes.route('/', ticketAssistPresenceRoutes);
ticketsRoutes.route('/', ticketReplyNotificationRoutes);
ticketsRoutes.route('/', ticketsApiRoutes);
