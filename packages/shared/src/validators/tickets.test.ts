import { describe, it, expect } from 'vitest';
import {
  createTicketSchema, createTicketBaseSchema, refineChangeTicketStatus, changeTicketStatusBaseSchema,
  externalTicketIdSchema, externalTicketUrlSchema,
  updateTicketSchema, changeTicketStatusSchema,
  assignTicketSchema, addTicketCommentSchema, listTicketsQuerySchema,
  ticketCategoryInputSchema, bulkTicketActionSchema, editCommentSchema, moveTicketOrgSchema,
  createTicketFromChatSchema, TICKET_STATUS_TRANSITIONS
} from './tickets';
import { TIME_ENTRY_MAX_MINUTES } from '../constants/timeEntryLimits';

describe('ticket validators', () => {
  it('accepts a minimal valid create payload', () => {
    const r = createTicketSchema.safeParse({
      orgId: '3f2f1d8e-1111-4222-8333-444455556666',
      subject: 'Printer offline'
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.priority).toBeUndefined();
  });

  it('createTicketSchema: subject optional only when formId present; formResponses passthrough', () => {
    const orgId = '3f2f1d8e-1111-4222-8333-444455556666';
    const formId = '9a8b7c6d-1111-4222-8333-444455556666';
    expect(createTicketSchema.safeParse({ orgId }).success).toBe(false); // no subject, no form
    expect(createTicketSchema.safeParse({ orgId, formId }).success).toBe(true);
    const r = createTicketSchema.safeParse({ orgId, formId, formResponses: { affected_user: 'jdoe' } });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.formResponses).toEqual({ affected_user: 'jdoe' });
  });

  it('createTicketSchema: formResponses without formId is rejected', () => {
    const orgId = '3f2f1d8e-1111-4222-8333-444455556666';
    const formId = '9a8b7c6d-1111-4222-8333-444455556666';
    // formResponses with no formId has nothing to validate against — reject it.
    const bad = createTicketSchema.safeParse({ orgId, subject: 'x', formResponses: { affected_user: 'jdoe' } });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues.some((i) => i.path[0] === 'formResponses' && /requires formId/i.test(i.message))).toBe(true);
    }
    // formId + formResponses together still accepted.
    expect(createTicketSchema.safeParse({ orgId, formId, formResponses: { affected_user: 'jdoe' } }).success).toBe(true);
    // Plain ticket (neither) still accepted.
    expect(createTicketSchema.safeParse({ orgId, subject: 'x' }).success).toBe(true);
  });

  it('createTicketSchema: priority no longer injects a default', () => {
    const r = createTicketSchema.safeParse({ orgId: '3f2f1d8e-1111-4222-8333-444455556666', subject: 'x' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.priority).toBeUndefined();
  });

  it('rejects empty subject and invalid orgId', () => {
    expect(createTicketSchema.safeParse({ orgId: 'nope', subject: 'x' }).success).toBe(false);
    expect(createTicketSchema.safeParse({ orgId: '3f2f1d8e-1111-4222-8333-444455556666', subject: '' }).success).toBe(false);
  });

  it('requires resolutionNote when status is resolved', () => {
    expect(changeTicketStatusSchema.safeParse({ status: 'resolved' }).success).toBe(false);
    expect(changeTicketStatusSchema.safeParse({ status: 'resolved', resolutionNote: 'Replaced toner' }).success).toBe(true);
    expect(changeTicketStatusSchema.safeParse({ status: 'open' }).success).toBe(true);
  });

  it('changeTicketStatusSchema: both status and statusId → invalid', () => {
    const r = changeTicketStatusSchema.safeParse({
      status: 'open',
      statusId: '3f2f1d8e-1111-4222-8333-444455556666'
    });
    expect(r.success).toBe(false);
  });

  it('changeTicketStatusSchema: neither status nor statusId → invalid', () => {
    const r = changeTicketStatusSchema.safeParse({});
    expect(r.success).toBe(false);
  });

  it('changeTicketStatusSchema: statusId only (uuid) → valid', () => {
    const r = changeTicketStatusSchema.safeParse({
      statusId: '3f2f1d8e-1111-4222-8333-444455556666'
    });
    expect(r.success).toBe(true);
  });

  it('changeTicketStatusSchema: statusId with non-uuid → invalid', () => {
    const r = changeTicketStatusSchema.safeParse({ statusId: 'not-a-uuid' });
    expect(r.success).toBe(false);
  });

  it('changeTicketStatusSchema: status=resolved without resolutionNote → invalid', () => {
    const r = changeTicketStatusSchema.safeParse({ status: 'resolved' });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues.some(i => i.path.includes('resolutionNote'))).toBe(true);
    }
  });

  // P2-4 (#4191), Task A10: aiDraftId relaxes the resolutionNote requirement —
  // the draft supplies the text server-side.
  it('changeTicketStatusSchema: status=resolved with aiDraftId (no resolutionNote) → valid', () => {
    const r = changeTicketStatusSchema.safeParse({
      status: 'resolved',
      aiDraftId: '3f2f1d8e-1111-4222-8333-444455556666',
    });
    expect(r.success).toBe(true);
  });

  it('changeTicketStatusSchema: aiDraftId must be a uuid', () => {
    expect(changeTicketStatusSchema.safeParse({ status: 'resolved', aiDraftId: 'not-a-uuid' }).success).toBe(false);
  });

  it('assign accepts a uuid or null (unassign)', () => {
    expect(assignTicketSchema.safeParse({ assigneeId: null }).success).toBe(true);
    expect(assignTicketSchema.safeParse({ assigneeId: '3f2f1d8e-1111-4222-8333-444455556666' }).success).toBe(true);
    expect(assignTicketSchema.safeParse({ assigneeId: 'me' }).success).toBe(false);
  });

  it('comment requires non-empty content and defaults to public', () => {
    const r = addTicketCommentSchema.safeParse({ content: 'hi' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.isPublic).toBe(true);
    expect(addTicketCommentSchema.safeParse({ content: '' }).success).toBe(false);
  });

  it('list query coerces paging and validates enums', () => {
    const r = listTicketsQuerySchema.safeParse({ page: '2', limit: '25', statusGroup: 'open', assignee: 'me' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.page).toBe(2);
      expect(r.data.sort).toBe('triage');
    }
    expect(listTicketsQuerySchema.safeParse({ statusGroup: 'weird' }).success).toBe(false);
    // #8313: the imported filter is a strict boolean string.
    expect(listTicketsQuerySchema.parse({ imported: 'true' }).imported).toBe(true);
    expect(listTicketsQuerySchema.parse({ imported: 'false' }).imported).toBe(false);
    expect(listTicketsQuerySchema.safeParse({ imported: '1' }).success).toBe(false);
  });

  it('list query accepts an optional deviceId uuid filter', () => {
    const ok = listTicketsQuerySchema.safeParse({ deviceId: '3f2f1d8e-1111-4222-8333-444455556666' });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.deviceId).toBe('3f2f1d8e-1111-4222-8333-444455556666');
    expect(listTicketsQuerySchema.safeParse({ deviceId: 'not-a-uuid' }).success).toBe(false);
  });

  // #14528: "Tickets on this site's devices" filters the queue by device site.
  it('list query accepts a uuid siteId', () => {
    const ok = listTicketsQuerySchema.safeParse({ siteId: '7a6b5c4d-3333-4444-8555-666677778888' });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.siteId).toBe('7a6b5c4d-3333-4444-8555-666677778888');
    expect(listTicketsQuerySchema.parse({}).siteId).toBeUndefined();
  });

  it('list query rejects a non-uuid siteId', () => {
    expect(listTicketsQuerySchema.safeParse({ siteId: 'not-a-uuid' }).success).toBe(false);
    expect(listTicketsQuerySchema.safeParse({ siteId: '' }).success).toBe(false);
  });

  it('listTicketsQuerySchema accepts slaState values', () => {
    for (const v of ['ok', 'at_risk', 'breached', 'breaching']) {
      expect(listTicketsQuerySchema.parse({ slaState: v }).slaState).toBe(v);
    }
    expect(() => listTicketsQuerySchema.parse({ slaState: 'nope' })).toThrow();
  });

  describe('requester fields', () => {
    const ORG = '3f2f1d8e-1111-4222-8333-444455556666';
    const PORTAL_USER = '5a6b7c8d-1234-4321-abcd-000011112222';
    const CONTACT = '9c8d7e6f-2222-4333-8444-555566667777';

    it('createTicketSchema accepts a portal-user requester (submittedBy)', () => {
      const r = createTicketSchema.safeParse({ orgId: ORG, subject: 'x', submittedBy: PORTAL_USER });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.submittedBy).toBe(PORTAL_USER);
    });

    it('createTicketSchema accepts a free-text requester (name + email)', () => {
      const r = createTicketSchema.safeParse({ orgId: ORG, subject: 'x', submitterName: 'Jane', submitterEmail: 'jane@example.com' });
      expect(r.success).toBe(true);
    });

    it('createTicketSchema rejects a non-uuid submittedBy and a malformed email', () => {
      expect(createTicketSchema.safeParse({ orgId: ORG, subject: 'x', submittedBy: 'nope' }).success).toBe(false);
      expect(createTicketSchema.safeParse({ orgId: ORG, subject: 'x', submitterEmail: 'not-an-email' }).success).toBe(false);
    });

    it('updateTicketSchema accepts requester changes incl null to clear the portal link', () => {
      expect(updateTicketSchema.safeParse({ submittedBy: PORTAL_USER }).success).toBe(true);
      expect(updateTicketSchema.safeParse({ submittedBy: null, submitterName: 'Jane', submitterEmail: 'jane@example.com' }).success).toBe(true);
      expect(updateTicketSchema.safeParse({ submitterName: null, submitterEmail: null }).success).toBe(true);
    });

    it('updateTicketSchema rejects a malformed requester email', () => {
      expect(updateTicketSchema.safeParse({ submitterEmail: 'bad' }).success).toBe(false);
    });

    it('updateTicketSchema rejects an empty submitterName (clear via null, not "")', () => {
      expect(updateTicketSchema.safeParse({ submitterName: '' }).success).toBe(false);
      expect(updateTicketSchema.safeParse({ submitterName: null }).success).toBe(true);
    });

    // #5367: the staff create/update surface can now name the canonical
    // requester PERSON directly (`tickets.requester_contact_id`), not just a
    // portal login. A missing field here is not a validation error — it is a
    // SILENT DROP, because the schema strips unknown keys before the route
    // spreads the body into `createTicket`.
    it('createTicketSchema accepts and preserves requesterContactId', () => {
      const r = createTicketSchema.safeParse({ orgId: ORG, subject: 'x', requesterContactId: CONTACT });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.requesterContactId).toBe(CONTACT);
    });

    it('createTicketSchema rejects a non-uuid requesterContactId', () => {
      expect(createTicketSchema.safeParse({ orgId: ORG, subject: 'x', requesterContactId: 'nope' }).success).toBe(false);
    });

    it('updateTicketSchema accepts requesterContactId, incl null to clear the contact link', () => {
      const set = updateTicketSchema.safeParse({ requesterContactId: CONTACT });
      expect(set.success).toBe(true);
      if (set.success) expect(set.data.requesterContactId).toBe(CONTACT);

      const cleared = updateTicketSchema.safeParse({ requesterContactId: null });
      expect(cleared.success).toBe(true);
      if (cleared.success) expect(cleared.data.requesterContactId).toBeNull();
    });

    it('updateTicketSchema rejects a non-uuid requesterContactId', () => {
      expect(updateTicketSchema.safeParse({ requesterContactId: 'nope' }).success).toBe(false);
    });
  });

  it('updateTicketSchema accepts SLA override minutes', () => {
    expect(updateTicketSchema.parse({ responseSlaMinutes: 30, resolutionSlaMinutes: 120 }))
      .toEqual({ responseSlaMinutes: 30, resolutionSlaMinutes: 120 });
    expect(updateTicketSchema.parse({ responseSlaMinutes: null }).responseSlaMinutes).toBeNull();
  });

  it('updateTicketSchema rejects non-positive SLA minutes', () => {
    expect(() => updateTicketSchema.parse({ responseSlaMinutes: 0 })).toThrow();
    expect(() => updateTicketSchema.parse({ resolutionSlaMinutes: -5 })).toThrow();
  });

  it('category validates hex color', () => {
    expect(ticketCategoryInputSchema.safeParse({ name: 'Hardware', color: '#1c8a9e' }).success).toBe(true);
    expect(ticketCategoryInputSchema.safeParse({ name: 'Hardware', color: 'teal' }).success).toBe(false);
  });

  // #6472: retired pricing fields are rejected, never silently stripped.
  it.each(['defaultBillable', 'defaultHourlyRate', 'rateCurrency'])('category rejects retired %s with an actionable message', (field) => {
    const result = ticketCategoryInputSchema.safeParse({ name: 'a', [field]: 'ignored' });
    expect(result.success).toBe(false);
    if (result.success) return;
    const issue = result.error.issues.find((i) => i.path[0] === field);
    expect(issue?.message).toContain(field);
    expect(issue?.message).toContain('billing profile');
  });
  it('category update (partial) still rejects a retired pricing field', () => {
    expect(ticketCategoryInputSchema.partial().safeParse({ defaultHourlyRate: 90 }).success).toBe(false);
  });

  describe('bulkTicketActionSchema', () => {
    const ID = '3f2f1d8e-1111-4222-8333-444455556666';
    const ASSIGNEE = '5a6b7c8d-1234-4321-abcd-000011112222';

    it('accepts assign with a uuid assignee and with null (unassign)', () => {
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'assign', assigneeId: ASSIGNEE }).success).toBe(true);
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'assign', assigneeId: null }).success).toBe(true);
    });

    it('rejects assign without an assigneeId (refine branch)', () => {
      const r = bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'assign' });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues[0]?.path).toEqual(['assigneeId']);
    });

    it('accepts status for non-resolved statuses', () => {
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'status', status: 'closed' }).success).toBe(true);
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'status', status: 'on_hold' }).success).toBe(true);
    });

    it('rejects status action without a status (refine branch)', () => {
      const r = bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'status' });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues[0]?.path).toEqual(['status']);
    });

    it('rejects resolved — resolving requires a per-ticket resolution note (refine branch)', () => {
      const r = bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'status', status: 'resolved' });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues[0]?.path).toEqual(['status']);
    });

    it('enforces ticketIds bounds: 1-100 uuids', () => {
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [], action: 'status', status: 'closed' }).success).toBe(false);
      expect(bulkTicketActionSchema.safeParse({ ticketIds: ['not-a-uuid'], action: 'status', status: 'closed' }).success).toBe(false);
      const tooMany = Array.from({ length: 101 }, () => ID);
      expect(bulkTicketActionSchema.safeParse({ ticketIds: tooMany, action: 'status', status: 'closed' }).success).toBe(false);
    });

    it('accepts action:delete with no extra fields (soft-delete)', () => {
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'delete' }).success).toBe(true);
    });

    it('rejects an unknown action', () => {
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [ID], action: 'purge' }).success).toBe(false);
    });

    it.each([
      ['priority', { priority: 'urgent' }],
      ['category', { categoryId: ASSIGNEE }],
      ['category', { categoryId: null }],
      ['type', { ticketType: 'problem' }],
    ])('accepts %s with its own field %j', (action, field) => {
      const r = bulkTicketActionSchema.safeParse({ ticketIds: [ID], action, ...field });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data).toEqual({ ticketIds: [ID], action, ...field });
    });

    it.each([
      ['priority', 'priority', {}],
      ['priority', 'priority', { priority: null }],
      ['priority', 'priority', { priority: 'critical' }],
      ['category', 'categoryId', {}],
      ['category', 'categoryId', { categoryId: 'not-a-uuid' }],
      ['type', 'ticketType', {}],
      ['type', 'ticketType', { ticketType: 'outage' }],
    ])('rejects %s when %s is missing or not one of its values: %j', (action, path, field) => {
      const r = bulkTicketActionSchema.safeParse({ ticketIds: [ID], action, ...field });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues[0]?.path).toEqual([path]);
    });

    it('keeps only the field of the action chosen', () => {
      const r = bulkTicketActionSchema.parse({ ticketIds: [ID], action: 'type', ticketType: 'change', priority: 'low', status: 'closed' });
      expect(r).toEqual({ ticketIds: [ID], action: 'type', ticketType: 'change' });
    });

    it('keeps the limit of 100 tickets for the field actions', () => {
      const tooMany = Array.from({ length: 101 }, () => ID);
      expect(bulkTicketActionSchema.safeParse({ ticketIds: tooMany, action: 'priority', priority: 'low' }).success).toBe(false);
      expect(bulkTicketActionSchema.safeParse({ ticketIds: [], action: 'priority', priority: 'low' }).success).toBe(false);
    });

    it('the earlier actions still ignore a key that is not theirs, whatever it holds', () => {
      const extra = { priority: 'critical', categoryId: 'x', ticketType: 7 };
      expect(bulkTicketActionSchema.parse({ ticketIds: [ID], action: 'assign', assigneeId: null, ...extra })).toEqual({ ticketIds: [ID], action: 'assign', assigneeId: null });
      expect(bulkTicketActionSchema.parse({ ticketIds: [ID], action: 'status', status: 'closed', ...extra })).toEqual({ ticketIds: [ID], action: 'status', status: 'closed' });
      expect(bulkTicketActionSchema.parse({ ticketIds: [ID], action: 'delete', ...extra })).toEqual({ ticketIds: [ID], action: 'delete' });
    });
  });

  describe('editCommentSchema', () => {
    it('accepts non-empty content', () => {
      expect(editCommentSchema.parse({ content: 'updated' })).toEqual({ content: 'updated' });
    });
    it('rejects empty content', () => {
      expect(editCommentSchema.safeParse({ content: '' }).success).toBe(false);
    });
  });

  describe('moveTicketOrgSchema', () => {
    it('accepts a uuid orgId', () => {
      const id = '11111111-1111-1111-1111-111111111111';
      expect(moveTicketOrgSchema.parse({ orgId: id })).toEqual({ orgId: id });
    });
    it('rejects a non-uuid orgId', () => {
      expect(moveTicketOrgSchema.safeParse({ orgId: 'nope' }).success).toBe(false);
    });
    it('leaves acceptCurrencyMismatch undefined when omitted', () => {
      const id = '11111111-1111-1111-1111-111111111111';
      expect(moveTicketOrgSchema.parse({ orgId: id }).acceptCurrencyMismatch).toBeUndefined();
    });
    it('accepts a boolean acceptCurrencyMismatch and rejects a non-boolean', () => {
      const id = '11111111-1111-1111-1111-111111111111';
      expect(moveTicketOrgSchema.parse({ orgId: id, acceptCurrencyMismatch: true })).toEqual({ orgId: id, acceptCurrencyMismatch: true });
      expect(moveTicketOrgSchema.safeParse({ orgId: id, acceptCurrencyMismatch: 'yes' }).success).toBe(false);
    });
  });
});

describe('listTicketsQuerySchema wantsPerson (#13240 W07)', () => {
  it('parses true and false like imported, and is absent by default', () => {
    expect(listTicketsQuerySchema.parse({ wantsPerson: 'true' }).wantsPerson).toBe(true);
    expect(listTicketsQuerySchema.parse({ wantsPerson: 'false' }).wantsPerson).toBe(false);
    expect(listTicketsQuerySchema.parse({}).wantsPerson).toBeUndefined();
    expect(listTicketsQuerySchema.safeParse({ wantsPerson: '1' }).success).toBe(false);
  });
});

describe('listTicketsQuerySchema showMerged (#8972)', () => {
  it('parses showMerged true/false strings and leaves it undefined when omitted', () => {
    expect(listTicketsQuerySchema.parse({ showMerged: 'true' }).showMerged).toBe(true);
    expect(listTicketsQuerySchema.parse({ showMerged: 'false' }).showMerged).toBe(false);
    expect(listTicketsQuerySchema.parse({}).showMerged).toBeUndefined();
    expect(listTicketsQuerySchema.safeParse({ showMerged: 'maybe' }).success).toBe(false);
  });
});

describe('listTicketsQuerySchema sort updated (#12064)', () => {
  it('accepts sort=updated', () => {
    expect(listTicketsQuerySchema.parse({ sort: 'updated' }).sort).toBe('updated');
  });
});

describe('createTicketFromChatSchema', () => {
  const base = { subject: 'Outlook would not open', description: 'Sarah could not open Outlook.', status: 'open' as const, timeMinutes: 15, billable: true };

  it('accepts a valid open-ticket payload', () => {
    expect(createTicketFromChatSchema.parse(base)).toMatchObject({ status: 'open', timeMinutes: 15 });
  });

  it('requires a resolutionNote when status is resolved', () => {
    const r = createTicketFromChatSchema.safeParse({ ...base, status: 'resolved' });
    expect(r.success).toBe(false);
  });

  it('accepts a resolved payload with a resolutionNote', () => {
    const r = createTicketFromChatSchema.safeParse({ ...base, status: 'resolved', resolutionNote: 'Rebuilt the mail profile.' });
    expect(r.success).toBe(true);
  });

  it('rejects negative timeMinutes and empty subject', () => {
    expect(createTicketFromChatSchema.safeParse({ ...base, timeMinutes: -1 }).success).toBe(false);
    expect(createTicketFromChatSchema.safeParse({ ...base, subject: '' }).success).toBe(false);
  });

  it('holds the time to the same 24 hours as every other time entry', () => {
    expect(createTicketFromChatSchema.safeParse({ ...base, timeMinutes: TIME_ENTRY_MAX_MINUTES }).success).toBe(true);
    const r = createTicketFromChatSchema.safeParse({ ...base, timeMinutes: TIME_ENTRY_MAX_MINUTES + 1 });
    expect(r.error?.issues.map((i) => i.message)).toEqual(['A time entry can be at most 24 hours long']);
  });
});

describe('addTicketCommentSchema attachmentIds (W08)', () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

  it('defaults attachmentIds to [] and still requires content when empty', () => {
    expect(addTicketCommentSchema.parse({ content: 'hi' })).toMatchObject({ attachmentIds: [] });
    expect(addTicketCommentSchema.safeParse({ content: '' }).success).toBe(false);
  });

  it('allows empty content when at least one attachment id is present', () => {
    const r = addTicketCommentSchema.safeParse({ content: '', attachmentIds: [uuid(1)] });
    expect(r.success).toBe(true);
  });

  it('caps attachmentIds at 5 and rejects non-uuids', () => {
    expect(addTicketCommentSchema.safeParse({ content: 'x', attachmentIds: [1, 2, 3, 4, 5, 6].map(uuid) }).success).toBe(false);
    expect(addTicketCommentSchema.safeParse({ content: 'x', attachmentIds: ['nope'] }).success).toBe(false);
  });
});

describe('ticket category default time entry minutes', () => {
  describe.each([
    ['create', ticketCategoryInputSchema, { name: 'Hardware' }],
    ['update', ticketCategoryInputSchema.partial(), {}]
  ] as const)('%s', (_operation, schema, base) => {
    it.each([1, 30, 1440, null])('preserves %s', (defaultTimeEntryMinutes) => {
      expect(schema.parse({ ...base, defaultTimeEntryMinutes }))
        .toHaveProperty('defaultTimeEntryMinutes', defaultTimeEntryMinutes);
    });

    it('allows omission without injecting a default', () => {
      expect(schema.parse(base)).not.toHaveProperty('defaultTimeEntryMinutes');
    });

    it.each([0, -1, 1441, 1.5, '30', true])('rejects %s', (defaultTimeEntryMinutes) => {
      expect(schema.safeParse({ ...base, defaultTimeEntryMinutes }).success).toBe(false);
    });
  });
});

describe('createTicketFromChatSchema billing defaults', () => {
  const payload = { subject: 'Printer repair', status: 'open', timeMinutes: 15 };
  it('omits billable so the card determines billing', () => {
    const parsed = createTicketFromChatSchema.parse(payload);
    expect(parsed).not.toHaveProperty('billable');
  });
  it.each([true, false])('preserves an explicit billable override of %s', (billable) => {
    expect(createTicketFromChatSchema.parse({ ...payload, billable }).billable).toBe(billable);
  });
  it('rejects a non-boolean override', () => {
    expect(createTicketFromChatSchema.safeParse({ ...payload, billable: 'true' }).success).toBe(false);
  });
});

describe('ticket validators — Partner API base schemas (Wave 1)', () => {
  const orgId = '3f2f1d8e-1111-4222-8333-444455556666';

  it('externalTicketIdSchema/externalTicketUrlSchema are exported for the Partner API and rejected on the staff schemas', () => {
    expect(externalTicketIdSchema.parse('  PSA-12345 ')).toBe('PSA-12345');
    expect(externalTicketIdSchema.safeParse('   ').success).toBe(false);
    expect(externalTicketIdSchema.safeParse('a'.repeat(256)).success).toBe(false);
    expect(externalTicketUrlSchema.safeParse('https://psa.example.com/t/12345').success).toBe(true);
    expect(externalTicketUrlSchema.safeParse('http://psa.local/1').success).toBe(true);
    for (const bad of ['javascript:alert(1)', 'ftp://psa.example.com/1', 'not a url']) {
      expect(externalTicketUrlSchema.safeParse(bad).success).toBe(false);
    }
    // The staff schemas strip them: the ref lives in ticket_external_refs and
    // is only written through the Partner API.
    const created = createTicketSchema.safeParse({ orgId, subject: 'x', externalTicketId: 'PSA-1' });
    expect(created.success).toBe(true);
    if (created.success) expect('externalTicketId' in created.data).toBe(false);
    const updated = updateTicketSchema.safeParse({ externalTicketUrl: 'https://psa.example/1' });
    expect(updated.success).toBe(true);
    if (updated.success) expect('externalTicketUrl' in updated.data).toBe(false);
  });

  it('createTicketBaseSchema is the bare object, so a machine surface can .omit() from it', () => {
    const partnerSchema = createTicketBaseSchema.omit({ formId: true, formResponses: true, submittedBy: true });
    const r = partnerSchema.safeParse({ orgId, subject: 'x', formId: '9a8b7c6d-1111-4222-8333-444455556666' });
    expect(r.success).toBe(true);
    if (r.success) expect('formId' in r.data).toBe(false);
  });

  it('refineChangeTicketStatus is the shared rule set: a schema without aiDraftId still enforces resolutionNote', () => {
    const machineSchema = changeTicketStatusBaseSchema.omit({ aiDraftId: true }).superRefine(refineChangeTicketStatus);
    expect(machineSchema.safeParse({ status: 'resolved' }).success).toBe(false);
    expect(machineSchema.safeParse({ status: 'resolved', resolutionNote: 'done' }).success).toBe(true);
    expect(machineSchema.safeParse({ status: 'open', statusId: orgId }).success).toBe(false);
    expect(machineSchema.safeParse({}).success).toBe(false);
    // Unknown keys are stripped, so an aiDraftId smuggled in is dropped rather than honoured.
    const r = machineSchema.safeParse({ status: 'resolved', aiDraftId: orgId });
    expect(r.success).toBe(false);
  });
});

describe('W03 provenance keys are not on the staff HTTP schemas (#4176)', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';
  it('create and update drop deviceLinkSource and requesterVerification', () => {
    const created = createTicketSchema.parse({
      orgId, subject: 'Printer', deviceLinkSource: 'technician', requesterVerification: 'matched_contact',
    });
    expect(created).not.toHaveProperty('deviceLinkSource');
    expect(created).not.toHaveProperty('requesterVerification');
    const updated = updateTicketSchema.parse({
      subject: 'Printer', deviceLinkSource: 'technician', requesterVerification: 'portal_user',
      deviceLinkConfirmedBy: orgId,
    });
    expect(updated).not.toHaveProperty('deviceLinkSource');
    expect(updated).not.toHaveProperty('requesterVerification');
    expect(updated).not.toHaveProperty('deviceLinkConfirmedBy');
  });
});

describe('TICKET_STATUS_TRANSITIONS', () => {
  it('equals the server lifecycle table', () => {
    expect(TICKET_STATUS_TRANSITIONS).toEqual({
      new: ['open', 'pending', 'on_hold', 'resolved', 'closed'],
      open: ['pending', 'on_hold', 'resolved', 'closed'],
      pending: ['open', 'on_hold', 'resolved', 'closed'],
      on_hold: ['open', 'pending', 'resolved', 'closed'],
      resolved: ['open', 'closed'],
      closed: ['open'],
    });
  });
});
