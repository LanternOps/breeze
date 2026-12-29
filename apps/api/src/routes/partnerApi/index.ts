import { Hono } from 'hono';
import { partnerApiAuthMiddleware } from '../../middleware/partnerApiAuth';
import { partnerDeviceRoutes } from './devices';
import { partnerOrganizationRoutes } from './organizations';
import { partnerInventoryRoutes } from './inventory';
import { partnerRelationshipRoutes } from './relationships';
import { partnerConfigurationRoutes } from './configuration';
import { partnerConfigurationFlowRoutes } from './configurationFlows';
import { partnerProvisioningRoutes } from './provisioning';
import { partnerContractRoutes } from './contracts';
import { partnerAlertRoutes } from './alerts';
import { partnerTicketRoutes } from './tickets';
import { partnerDeviceStatusRoutes } from './deviceStatus';
import { partnerTicketWriteRoutes } from './ticketWrites';
import { partnerAlertWriteRoutes } from './alertWrites';
import { partnerEmailReviewRoutes } from './emailReview';
import { partnerExportAuditMiddleware } from './audit';

export const partnerApiRoutes = new Hono();

// Audit is deliberately outermost: after `next()` it resumes only after the
// auth middleware has released the held partner-RLS request context.
partnerApiRoutes.use('*', partnerExportAuditMiddleware);
// All versioned partner-export endpoints added beneath this router inherit the
// dedicated partner-service-principal authentication and partner RLS context.
partnerApiRoutes.use('*', partnerApiAuthMiddleware);
partnerApiRoutes.route('/', partnerOrganizationRoutes);
partnerApiRoutes.route('/', partnerDeviceRoutes);
partnerApiRoutes.route('/', partnerInventoryRoutes);
partnerApiRoutes.route('/', partnerRelationshipRoutes);
partnerApiRoutes.route('/', partnerConfigurationRoutes);
partnerApiRoutes.route('/', partnerConfigurationFlowRoutes);
// Provisioning writes (#3243). Non-GET routes must ALSO be listed in the
// writeSurface.test.ts allowlist — adding a route here alone fails CI.
partnerApiRoutes.route('/', partnerProvisioningRoutes);
partnerApiRoutes.route('/', partnerContractRoutes);
// alerts:read (opt-in scope). Read-only latest-state feed; see alerts.ts.
partnerApiRoutes.route('/', partnerAlertRoutes);
partnerApiRoutes.route('/', partnerTicketRoutes);
// device-status:read (opt-in scope, #7577). Live state, outside the
// material-change export and its watermark; see deviceStatus.ts.
partnerApiRoutes.route('/', partnerDeviceStatusRoutes);
// tickets:write (opt-in). Create/update/status/assign/comment through
// ticketService; the principal acts as itself. Non-GET routes must ALSO be
// listed in writeSurface.test.ts.
partnerApiRoutes.route('/', partnerTicketWriteRoutes);

// alerts:write (opt-in). CAS acknowledge/resolve as the principal itself;
// no alert content. Non-GET routes must ALSO be listed in writeSurface.test.ts.
partnerApiRoutes.route('/', partnerAlertWriteRoutes);

// email-review:read / email-review:write (opt-in, #15065). Held inbound mail and
// the customer email domains. Non-GET routes must ALSO be listed in writeSurface.test.ts.
partnerApiRoutes.route('/', partnerEmailReviewRoutes);
