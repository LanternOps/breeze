import { z } from 'zod';
import { ticketPrioritySchema } from './tickets';
import { retiredLabourPricingFields } from './retiredLabourPricing';

// Ticketing-configuration validators (2026-06-12 spec). Shared between the API
// routes (zValidator) and the web settings forms. The core status / priority
// enums mirror the Postgres ticket_status / ticket_priority enums.

export const coreTicketStatusSchema = z.enum(['new', 'open', 'pending', 'on_hold', 'resolved', 'closed']);
export type CoreTicketStatusValue = z.infer<typeof coreTicketStatusSchema>;

// ticketPrioritySchema is the canonical ticket_priority enum, already defined in
// ./tickets (imported above) — re-export it rather than redeclaring, since the
// barrel re-exports both files and a duplicate const would collide.
export { ticketPrioritySchema };
export type TicketPriorityValue = z.infer<typeof ticketPrioritySchema>;

// #rrggbb only (6-digit hex). Shorthand / named colors rejected so the DB
// varchar(7) is always canonical.
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Color must be a 6-digit hex value (e.g. #1a2b3c)');

// SLA minutes: 0..525600 (one year), integer. Negatives and floats rejected.
// Nullable so a tier can be explicitly cleared back to "inherit".
const slaMinutes = z.number().int().min(0).max(525_600).nullable();

export const createTicketStatusSchema = z.object({
  name: z.string().trim().min(1).max(60),
  coreStatus: coreTicketStatusSchema,
  color: hexColor.nullable().optional(),
  sortOrder: z.number().int().min(0).optional()
});
export type CreateTicketStatusInput = z.infer<typeof createTicketStatusSchema>;

export const updateTicketStatusSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  coreStatus: coreTicketStatusSchema.optional(),   // service rejects for is_system rows
  color: hexColor.nullable().optional(),
  sortOrder: z.number().int().min(0).optional(),
  isActive: z.boolean().optional()
}).refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });
export type UpdateTicketStatusInput = z.infer<typeof updateTicketStatusSchema>;

export const reorderTicketStatusesSchema = z.object({
  ids: z.array(z.string().guid()).min(1).max(200)
}).refine((v) => new Set(v.ids).size === v.ids.length, { message: 'ids must be unique', path: ['ids'] });
export type ReorderTicketStatusesInput = z.infer<typeof reorderTicketStatusesSchema>;

export const prioritySettingsSchema = z.object({
  // v4: z.record(enum, …) requires all enum keys at runtime; partialRecord keeps
  // the v3 "override only some priorities" semantics.
  priorities: z.partialRecord(ticketPrioritySchema, z.object({
    label: z.string().trim().min(1).max(40).nullable().optional(),
    responseSlaMinutes: slaMinutes.optional(),
    resolutionSlaMinutes: slaMinutes.optional()
  }))
});
export type PrioritySettingsInput = z.infer<typeof prioritySettingsSchema>;

// #6472: the retired pricing keys are declared so a stale caller gets an actionable
// 400 naming the billing-profile replacement, never a 200 that discards the write.
export const orgTicketSettingsSchema = z.object({
  slaOverrides: z.partialRecord(ticketPrioritySchema, z.object({
    responseMinutes: slaMinutes.optional(),
    resolutionMinutes: slaMinutes.optional()
  })).optional(),
  ...retiredLabourPricingFields('organization')
}).refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });
export type OrgTicketSettingsInput = z.infer<typeof orgTicketSettingsSchema>;

// Phase 5: sender-domain -> customer-org mapping. Free email providers are
// rejected — mapping e.g. gmail.com would route every consumer sender to a
// single org.
export const FREEMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com',
  'msn.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'zoho.com'
]);

const customerDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(?=.{1,255}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/,
    'Enter a valid domain like acme.com'
  )
  .refine((d) => !FREEMAIL_DOMAINS.has(d), 'Free email providers cannot be mapped to a single organization');

export const createCustomerEmailDomainSchema = z.object({
  domain: customerDomainSchema,
  orgId: z.string().guid(),
  autoCreateContact: z.boolean().optional().default(true)
});
export type CreateCustomerEmailDomainInput = z.infer<typeof createCustomerEmailDomainSchema>;

// Org-scoped create (`/organizations/:id/customer-domains`): the org comes from the path.
export const createOrgCustomerDomainSchema = z.object({
  domain: customerDomainSchema,
  autoCreateContact: z.boolean().optional().default(true)
}).strict();
export type CreateOrgCustomerDomainInput = z.infer<typeof createOrgCustomerDomainSchema>;

// Run a live ownership check by one method (portal registration W5).
// 'cipp' is the CIPP integration's own backend (2026-12-30): written by the
// CIPP sync's auto-verify and selectable when an org reads through CIPP.
export const verifyCustomerDomainSchema = z.object({
  method: z.enum(['dns_txt', 'entra_tenant', 'google_directory', 'cipp'])
}).strict();
export type VerifyCustomerDomainInput = z.infer<typeof verifyCustomerDomainSchema>;

export const updateCustomerEmailDomainSchema = z
  .object({
    orgId: z.string().guid().optional(),
    autoCreateContact: z.boolean().optional(),
    isActive: z.boolean().optional()
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });
export type UpdateCustomerEmailDomainInput = z.infer<typeof updateCustomerEmailDomainSchema>;
