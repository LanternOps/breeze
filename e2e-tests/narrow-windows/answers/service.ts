import { COMPOUND, EARLIER, EMAIL, FOUR_WORDS, ID, LATER, NOW, URL_60, WORD } from '../names';
import type { Answers } from './types';

const LONG = `${WORD} ${COMPOUND} ${FOUR_WORDS} ${EMAIL} ${URL_60}`;
const CURRENCY = 'EUR';
const TODAY = NOW.slice(0, 10), YESTERDAY = EARLIER.slice(0, 10), NEXT_MONTH = LATER.slice(0, 10);

/** Ids of the records that no page of their own is opened for. */
const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const made = { createdAt: EARLIER, updatedAt: EARLIER };
const money = (amount: string) => [{ currencyCode: CURRENCY, amount }];
const address = { line1: COMPOUND, line2: FOUR_WORDS, city: WORD, region: FOUR_WORDS, postalCode: '00000', country: 'DE' };
const seller = { name: COMPOUND, address, phone: '+49 30 0000000', email: EMAIL, website: URL_60 };

// ---- Tickets ---------------------------------------------------------------

const ticket = {
  id: ID.ticket, internalNumber: 'T-2026-1234567', subject: `${WORD} ${COMPOUND}`, status: 'open', statusName: COMPOUND, statusColor: '#2563eb',
  priority: 'urgent', ticketType: 'incident', source: 'email', orgId: ID.org, orgName: FOUR_WORDS, deviceId: ID.device, deviceHostname: WORD,
  assignedTo: ID.user, assigneeName: FOUR_WORDS, submitterName: COMPOUND, unreadReplies: 12, categoryId: id(1), dueDate: LATER,
  tags: [WORD, COMPOUND, FOUR_WORDS], checklist: { done: 1, total: 3 },
  slaBreachedAt: EARLIER, responseDueAt: EARLIER, resolutionDueAt: LATER, responseWarnAt: null, resolutionWarnAt: null, slaPausedAt: null,
  slaBreachReason: 'response', firstResponseAt: null, mergedIntoTicketId: null, migrationWindowId: null, assist: null, ...made,
};
const tickets = [
  ticket,
  { ...ticket, id: id(11), internalNumber: 'T-2026-1234568', subject: FOUR_WORDS, status: 'new', statusName: 'New', priority: 'normal', ticketType: 'service_request', source: 'portal', assignedTo: null, assigneeName: null, submitterName: EMAIL, unreadReplies: 0, tags: [], slaBreachedAt: null, slaBreachReason: null },
  { ...ticket, id: id(12), internalNumber: 'T-2026-1234569', subject: 'Printer', status: 'pending', statusName: 'Pending', priority: 'low', source: 'manual', deviceId: null, deviceHostname: null, submitterName: null, unreadReplies: 0, categoryId: null, dueDate: null, tags: [], checklist: { done: 0, total: 0 }, slaBreachedAt: null, slaBreachReason: null },
];

const comment = (n: number, fields: Record<string, unknown>) => ({
  id: id(n), userId: null, portalUserId: null, authorName: FOUR_WORDS, authorType: 'user', channel: 'console', authorRole: 'technician',
  originPrincipalKind: null, commentType: 'comment', content: LONG, isPublic: true, oldValue: null, newValue: null,
  createdAt: EARLIER, editedAt: null, attachments: [], ...fields,
});
const comments = [
  comment(21, {
    authorName: COMPOUND, authorType: 'email', channel: 'email', authorRole: 'requester',
    attachments: [{ id: id(25), commentId: id(21), contentType: 'application/pdf', byteSize: 7_654_321, originalFilename: `${WORD}${COMPOUND}.pdf`, createdAt: EARLIER }],
  }),
  comment(22, { userId: ID.user, commentType: 'internal', isPublic: false, editedAt: NOW }),
  comment(23, { userId: ID.user, commentType: 'status_change', content: '', isPublic: false, oldValue: 'new', newValue: 'open' }),
  comment(24, { userId: ID.user, createdAt: NOW }),
];

const status = (n: number, coreStatus: string, name: string, color: string, isSystem = true) => ({
  id: id(n), partnerId: ID.partner, name, coreStatus, color, sortOrder: n, isSystem, isActive: true, ...made,
});
const priority = (label: string, responseSlaMinutes: number, resolutionSlaMinutes: number) => ({ label, responseSlaMinutes, resolutionSlaMinutes });

const timeEntry = {
  id: id(31), startedAt: EARLIER, endedAt: '2026-10-13T20:14:00.000Z', durationMinutes: 719, billableMinutes: 720, description: LONG,
  isBillable: true, hourlyRate: '1234567.89', currencyCode: CURRENCY, coverage: 'billable', billingStatus: 'not_billed', source: 'timer', isApproved: false,
  ticketId: ID.ticket, ticketNumber: ticket.internalNumber, ticketSubject: ticket.subject, orgId: ID.org, orgName: FOUR_WORDS,
  userId: ID.user, userName: FOUR_WORDS, workTypeId: id(41), workType: { id: id(41), name: WORD, isActive: true },
};
const timeEntries = [
  timeEntry,
  {
    ...timeEntry, id: id(32), durationMinutes: 30, billableMinutes: 0, description: 'Call', isBillable: false, hourlyRate: null, coverage: 'non_billable',
    source: 'manual', isApproved: true, ticketId: null, ticketNumber: null, ticketSubject: null, workTypeId: null, workType: null,
  },
];
const sum = (key: 'durationMinutes' | 'billableMinutes') => timeEntries.reduce((total, entry) => total + entry[key], 0);

/** The seven days of the week that was asked for; the work is on its second day. */
function timesheet(url: URL) {
  const weekStart = url.searchParams.get('weekStart') ?? '2026-10-12';
  const totals = { totalMinutes: sum('durationMinutes'), billableMinutes: sum('billableMinutes') };
  const days = Array.from({ length: 7 }, (_, n) => {
    const day = new Date(`${weekStart}T00:00:00.000Z`);
    day.setUTCDate(day.getUTCDate() + n);
    return { date: day.toISOString().slice(0, 10), ...(n === 1 ? { ...totals, entries: timeEntries } : { totalMinutes: 0, billableMinutes: 0, entries: [] }) };
  });
  return { data: { weekStart, days, totals: { ...totals, billableAmounts: money('9876543.21') } } };
}

const checklistItem = (n: number, label: string, done: boolean) => ({
  id: id(n), ticketId: ID.ticket, label, detail: LONG, position: n, done, doneAt: done ? EARLIER : null, doneByUserId: done ? ID.user : null,
  source: 'manual', sourceTemplateItemId: null, operatorTaskId: null, createdAt: EARLIER,
});
const link = (n: number, linkType: string, direction: string, subject: string) => ({
  id: id(n), direction, linkType, other: { id: id(n + 100), ticketNumber: 'T-2026-7654321', subject, status: 'open', ticketType: 'problem', deleted: false },
});

const setting = (value: unknown) => ({ value, source: 'partner' });
const approvalRequest = {
  id: id(61), ticketId: ID.ticket, orgId: ID.org, trigger: 'budget', origin: 'staff', status: 'pending', revision: 1, enforcement: 'soft',
  requestedAt: EARLIER, expiresAt: LATER, message: LONG, requestedExtensionMinutes: 600, requestedExtensionAmount: '1234567.89', currencyCode: CURRENCY,
  coverageStartsAt: null, coverageEndsAt: null, approverEmails: [EMAIL], notifyEmails: [EMAIL], decidedAt: null, decisionOrigin: null,
  signerName: null, signerEmail: null, decisionMethod: null, decisionReference: null, decisionNote: null, decidedRevision: null,
  approvedExtensionMinutes: null, approvedExtensionAmount: null, heldEntryCount: 1, requestedByUserName: FOUR_WORDS, decidedByUserName: null,
};

const ticketAnswers: Answers = {
  'GET /tickets': { data: tickets, pagination: { total: tickets.length } },
  'GET /tickets/stats': { data: { open: 1234567, unassigned: 123456, mine: 12345, breached: 1234, atRisk: 123 } },
  'GET /ticket-config': {
    data: {
      statuses: [
        status(71, 'new', 'New', '#2563eb'), status(72, 'open', 'Open', '#16a34a'), status(73, 'pending', 'Pending', '#d97706'),
        status(74, 'on_hold', 'On hold', '#6b7280'), status(75, 'resolved', 'Resolved', '#0d9488'), status(76, 'closed', 'Closed', '#374151'),
        status(77, 'open', `${WORD} ${COMPOUND}`, '#7c3aed', false), status(78, 'pending', FOUR_WORDS, '#db2777', false),
      ],
      priorities: { urgent: priority(COMPOUND, 15, 240), high: priority(FOUR_WORDS, 60, 480), normal: priority('Normal', 240, 1440), low: priority('Low', 480, 2880) },
      inbound: {
        enabled: true, address: EMAIL, addressOverride: null, inboundLocalPart: null, defaultTriageOrgId: ID.org, autoresponderEnabled: true,
        unknownSenderMode: 'quarantine', dropUnverifiedSenders: false, staffForwardRouting: false, defaultAssigneeUserId: ID.user,
        autoresponseSubject: WORD, autoresponseBody: LONG, fullMessageReply: false, slug: 'northwind', domainConfigured: true, connectedMailboxCount: 1, isHosted: false,
      },
    },
  },
  'GET /ticket-categories': {
    data: [
      { id: id(1), name: `${WORD} ${COMPOUND}`, parentId: null, isActive: true },
      { id: id(2), name: FOUR_WORDS, parentId: id(1), isActive: true },
    ],
  },
  'GET /ticket-config/email-inbound': {
    data: [
      { id: id(81), fromAddress: EMAIL, toAddress: EMAIL, subject: `${WORD} ${COMPOUND}`, parseStatus: 'quarantined', error: LONG, ticketId: null, createdAt: EARLIER },
      { id: id(82), fromAddress: EMAIL, toAddress: EMAIL, subject: 'Printer', parseStatus: 'failed', error: WORD, ticketId: null, createdAt: EARLIER },
    ],
    pagination: { total: 2 },
  },
  'GET /tickets/requesters': {
    data: [
      { id: id(83), contactId: id(83), name: `${WORD} ${COMPOUND}`, email: EMAIL, phone: null },
      { id: id(84), name: FOUR_WORDS, email: EMAIL, phone: null },
    ],
  },
  'GET /ticket-forms/available': {
    data: [{
      id: id(85), name: `${WORD} ${COMPOUND}`, description: LONG, categoryId: id(1), defaultPriority: 'normal', titleTemplate: null,
      fields: [
        { key: 'reason', label: COMPOUND, type: 'text', required: true, helpText: LONG, placeholder: WORD },
        { key: 'kind', label: WORD, type: 'select', required: false, options: [COMPOUND, WORD] },
      ],
    }],
  },
  'GET /ticket-response-templates': {
    data: [
      { id: id(86), name: `${WORD} ${COMPOUND}`, body: LONG, category: COMPOUND, sortOrder: 0, isActive: true },
      { id: id(87), name: FOUR_WORDS, body: FOUR_WORDS, category: null, sortOrder: 1, isActive: true },
    ],
  },
  'GET /ticket-checklist-templates': {
    data: [{
      id: id(88), orgId: null, partnerId: ID.partner, ownerScope: 'partner', name: `${WORD} ${COMPOUND}`, description: LONG, instructions: LONG, isActive: true,
      items: [{ id: id(89), templateId: id(88), label: COMPOUND, detail: LONG, sortOrder: 0 }], createdAt: EARLIER,
    }],
  },
  'GET /tickets/:id': {
    data: {
      ...ticket, ticketNumber: ticket.internalNumber, description: LONG, submittedBy: null, requesterContactId: id(83), submitterEmail: EMAIL,
      deviceLinkSource: 'technician', deviceLinkConfirmedBy: ID.user, deviceLinkConfirmedAt: EARLIER, deviceLinkConfirmedByName: FOUR_WORDS,
      requesterVerification: 'matched_contact', requesterContactTrust: { createdVia: 'staff', confirmed: true },
      pendingReason: null, resolutionNote: null, resolvedAt: null, mergedByUserId: null, comments,
      alertLinks: [{ id: id(91), alertId: ID.alert, linkType: 'created_from', alertTitle: `${WORD} ${COMPOUND}`, alertSeverity: 'critical', alertStatus: 'active' }],
    },
  },
  'POST /tickets/:id/reply-notifications/read': { marked: 0 },
  'GET /tickets/:id/invoices': {
    data: [
      { id: ID.invoice, invoiceNumber: `INV-${WORD}`, status: 'overdue', sentAt: '2026-11-02T09:00:00.000Z', createdAt: '2026-11-01T09:00:00.000Z', issueDate: '2026-11-02' },
      { id: id(202), invoiceNumber: null, status: 'draft', sentAt: null, createdAt: '2026-12-01T09:00:00.000Z', issueDate: null },
    ],
  },
  'GET /tickets/:id/time-entries': { data: timeEntries, total: timeEntries.length },
  'GET /tickets/:id/billing-summary': {
    data: {
      time: { totalMinutes: sum('durationMinutes'), billableMinutes: sum('billableMinutes'), includedMinutes: 0, billableAmounts: money('9876543.21'), missingRateCount: 1 },
      parts: { partsCount: 2, billableTotals: money('1234567.89') },
      defaults: { coverage: 'billable', hourlyRate: '1234567.89', currencyCode: CURRENCY, minimumMinutes: 15, isBillable: true, workTypeId: id(41) },
    },
  },
  'GET /tickets/:id/parts': {
    data: [
      { id: id(92), description: `${WORD} ${COMPOUND}`, quantity: '1000.00', unitPrice: '1234567.89', costBasis: '1034567.89', isBillable: true, catalogItemId: null, billingStatus: 'not_billed', currencyCode: CURRENCY },
      { id: id(93), description: FOUR_WORDS, quantity: '1.00', unitPrice: '12.50', costBasis: null, isBillable: false, catalogItemId: null, billingStatus: 'no_charge', currencyCode: CURRENCY },
    ],
  },
  'GET /tickets/:id/checklist': {
    data: { items: [checklistItem(51, `${WORD} ${COMPOUND}`, false), checklistItem(52, URL_60, true), checklistItem(53, FOUR_WORDS, false)], done: 1, total: 3 },
  },
  'GET /tickets/:id/links': {
    data: [link(54, 'caused_by', 'outgoing', `${WORD} ${COMPOUND}`), link(55, 'related', 'incoming', FOUR_WORDS)],
  },
  'GET /tickets/:id/approval-summary': {
    data: {
      policy: { enabled: setting(true), budgetTrigger: setting(true), afterHoursTrigger: setting(false), enforcement: setting('soft'), requestTtlHours: setting(72) },
      budget: { minutes: 600, amount: '1234567.89', currency: CURRENCY }, consumed: { minutes: 749, amount: '9876543.21' },
      held: { minutes: 719, amount: '9876543.21', entryCount: 1, unpricedEntryCount: 0 }, approvedExtensions: { minutes: 0, amount: '0.00' },
      ceiling: { minutes: 600, amount: '1234567.89' }, requests: [approvalRequest],
    },
  },
  'GET /tickets/:id/triage-suggestion': {
    enabled: true,
    suggestion: { modelVersion: 'made-up', confidence: 0.87, priority: 'high', categoryId: id(2), categoryName: COMPOUND, reasons: [LONG, WORD] },
  },
  'GET /tickets/:id/ai-drafts': {
    data: [{ id: id(94), kind: 'reply', content: LONG, editedBody: null, createdAt: EARLIER, runId: id(95), replyClass: null }],
  },
  'GET /tickets/:id/ai-proposal': { data: null },
  'GET /tickets/:id/ai-work': { data: [] },
  'GET /billing-profiles/work-types': { workTypes: [{ id: id(41), name: WORD, isActive: true }, { id: id(42), name: FOUR_WORDS, isActive: true }] },
  'GET /time-entries': { data: timeEntries, total: timeEntries.length },
  'GET /time-entries/running': { data: null },
  'GET /time-entries/timesheet': timesheet,
};

// ---- Invoices --------------------------------------------------------------

const invoice = {
  id: ID.invoice, invoiceNumber: `INV-${WORD}`, orgId: ID.org, siteId: ID.site, status: 'overdue', currencyCode: CURRENCY,
  issueDate: '2026-09-01', dueDate: YESTERDAY, sentAt: EARLIER, subtotal: '8299616.14', taxRate: '0.19', taxTotal: '1576927.07', total: '9876543.21',
  amountPaid: '1234567.89', balance: '8641975.32', depositDue: null, billToName: `${WORD} ${COMPOUND}`, notes: LONG, termsAndConditions: LONG,
  sellerSnapshot: seller, ...made,
};
const invoices = [
  invoice,
  { ...invoice, id: id(201), invoiceNumber: 'INV-2026-1234567', status: 'sent', dueDate: NEXT_MONTH, amountPaid: '0.00', balance: '9876543.21', billToName: FOUR_WORDS, notes: null },
  { ...invoice, id: id(202), invoiceNumber: null, status: 'draft', issueDate: null, dueDate: null, sentAt: null, amountPaid: '0.00', balance: '9876543.21', billToName: null, notes: null },
];
const invoiceLine = {
  id: id(211), invoiceId: ID.invoice, sourceType: 'time_entry', parentLineId: null, catalogItemId: null, ticketId: ID.ticket, ticketNumber: ticket.internalNumber,
  ticketSubject: ticket.subject, ticketCategory: COMPOUND, name: `${WORD} ${COMPOUND}`, description: LONG, quantity: '1000.00', unitPrice: '8287.12',
  costBasis: '6287.12', revenueAllocation: null, taxable: true, customerVisible: true, lineTotal: '8287116.14', isUnapprovedTime: false, sortOrder: 0,
  deviceCount: null, workedMinutes: 719, workDate: YESTERDAY,
};
const payment = {
  id: id(221), invoiceId: ID.invoice, amount: '1234567.89', method: 'bank_transfer', reference: `${WORD}${COMPOUND}`, receivedAt: EARLIER, note: LONG,
  createdAt: EARLIER, source: 'manual', accountingSync: null,
};

const invoiceAnswers: Answers = {
  'GET /invoices': { data: invoices, total: invoices.length },
  'GET /invoices/totals': {
    data: { totalCount: 1234567, fallbackCurrencyCode: CURRENCY, openCount: 123456, overdueCount: 12345, draftCount: 1234, outstanding: money('9876543.21') },
  },
  'GET /accounting/providers': {
    data: [{
      id: 'quickbooks', displayName: 'QuickBooks', configured: true,
      capabilities: { connect: true, mapping: true, customerImport: true, invoicePush: true, paymentPull: true, paymentPush: true },
    }],
    activeConnection: { provider: 'quickbooks', status: 'connected' },
  },
  'GET /invoices/:id': {
    data: {
      invoice, unappliedCount: 0, autopay: null,
      lines: [
        invoiceLine,
        {
          ...invoiceLine, id: id(212), sourceType: 'manual', ticketId: null, ticketNumber: null, ticketSubject: null, ticketCategory: null, name: FOUR_WORDS,
          description: URL_60, quantity: '1.00', unitPrice: '12500.00', costBasis: null, lineTotal: '12500.00', sortOrder: 1, workedMinutes: null, workDate: null,
        },
      ],
      source: { contracts: [{ id: ID.contract, name: `${WORD} ${COMPOUND}` }], quote: { id: ID.quote, quoteNumber: 'Q-2026-1234567' } },
      stripeConnected: true, stripeAccountCurrency: CURRENCY, currencyWarning: null,
      accountingSync: { provider: 'quickbooks', syncStatus: 'error', lastSyncedAt: EARLIER, lastError: LONG, remoteDocNumber: COMPOUND, remoteDeleted: false, question: null },
      lineDetail: { grouping: 'entry', showDate: true, showNote: true, showWorkedTime: true },
    },
  },
  'GET /invoices/:id/payments': {
    data: [payment, { ...payment, id: id(222), amount: '0.00', method: 'check', reference: FOUR_WORDS, note: null }],
  },
};

// ---- Quotes ----------------------------------------------------------------

const quote = {
  id: ID.quote, quoteNumber: 'Q-2026-1234567', title: `${WORD} ${COMPOUND}`, partnerId: ID.partner, orgId: ID.org, siteId: ID.site, status: 'draft',
  currencyCode: CURRENCY, issueDate: TODAY, expiryDate: NEXT_MONTH, subtotal: '8299616.14', taxRate: '0.19', taxTotal: '1576927.07', total: '9876543.21',
  oneTimeTotal: '9861672.80', monthlyRecurringTotal: '14870.41', annualRecurringTotal: '0.00', dueOnAcceptanceTotal: '9876543.21',
  depositType: 'none', depositPercent: null, depositAmount: null, depositDueTotal: '0.00', categoryBreakdown: [], invoiceDepositDue: null, invoiceAmountPaid: null,
  billToName: FOUR_WORDS, introNotes: LONG, terms: LONG, termsAndConditions: LONG, sellerSnapshot: null,
  coverPage: { enabled: true, title: `${WORD} ${COMPOUND}`, coverImageId: null, preparedForName: FOUR_WORDS, showPreparedBy: true },
  acceptedAt: null, declinedAt: null, convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: ID.user, ...made,
};
const quotes = [
  quote,
  { ...quote, id: id(301), quoteNumber: 'Q-2026-1234568', title: FOUR_WORDS, status: 'sent', sentAt: EARLIER },
  { ...quote, id: id(302), quoteNumber: null, title: null, expiryDate: null, billToName: null },
];
const block = (n: number, blockType: string, content: Record<string, unknown>) => ({
  id: id(n), quoteId: ID.quote, orgId: ID.org, blockType, content, sortOrder: n, createdAt: EARLIER,
});
const quoteLine = {
  id: id(321), quoteId: ID.quote, blockId: id(313), orgId: ID.org, sourceType: 'manual', catalogItemId: null, imageId: null, parentLineId: null,
  unitCost: '6287.12', sku: COMPOUND, partNumber: WORD, procurementSource: null, vendorSku: null, manufacturer: FOUR_WORDS, name: `${WORD} ${COMPOUND}`,
  description: LONG, quantity: '1000.00', unitPrice: '8287.12', taxable: true, customerVisible: true, lineTotal: '8287120.00', recurrence: 'one_time',
  depositEligible: false, itemType: 'hardware', termMonths: null, billingFrequency: null, sortOrder: 0, createdAt: EARLIER, contractLineType: null,
};

const quoteAnswers: Answers = {
  'GET /quotes': { data: quotes, total: quotes.length },
  'GET /quotes/totals': {
    data: { totalCount: 1234567, fallbackCurrencyCode: CURRENCY, awaitingCount: 123456, draftCount: 12345, outForSignature: money('9876543.21') },
  },
  'GET /quotes/:id': {
    data: {
      quote,
      blocks: [
        block(311, 'heading', { text: `${WORD} ${COMPOUND}`, level: 1 }),
        block(312, 'rich_text', { html: `<p>${LONG}</p>` }),
        block(313, 'line_items', { label: `${WORD} ${COMPOUND}`, showSubtotal: true }),
        block(314, 'callout', { variant: 'info', title: COMPOUND, html: `<p>${LONG}</p>` }),
        block(315, 'table', { columns: [{ label: WORD }, { label: COMPOUND, align: 'right' }], rows: [{ cells: [FOUR_WORDS, EMAIL] }, { cells: [URL_60, WORD] }], caption: LONG }),
      ],
      lines: [
        quoteLine,
        {
          ...quoteLine, id: id(322), sku: null, partNumber: null, manufacturer: null, name: FOUR_WORDS, description: URL_60, quantity: '1.00', unitPrice: '12496.14',
          unitCost: null, lineTotal: '12496.14', recurrence: 'monthly', itemType: 'service', termMonths: 12, billingFrequency: 'monthly', sortOrder: 1,
        },
      ],
      branding: { partnerName: COMPOUND, logoUrl: null, primaryColor: '#2563eb', footer: LONG, inheritedFooter: null, currencyCode: CURRENCY, seller },
      presentation: { theme: 'classic', pageSize: 'letter' }, billTo: { name: FOUR_WORDS, address, taxId: WORD },
      recipients: [], acceptance: null, pax8OrderId: null, pax8OrderLineCount: 0, pax8Order: null, orders: [], revisionOf: null, successor: null, contracts: [],
      stripeConnected: true, stripeAccountCurrency: CURRENCY, currencyWarning: null, autoEmailInvoiceOnAccept: true, emailConfigured: true, contractAutoValues: null,
    },
  },
  'GET /quotes/:id/device-set-estimate': { data: [] },
};

// ---- Contracts -------------------------------------------------------------

const contract = {
  id: ID.contract, partnerId: ID.partner, orgId: ID.org, name: `${WORD} ${COMPOUND}`, status: 'active', billingTiming: 'advance', intervalMonths: 1,
  startDate: YESTERDAY, endDate: '2027-10-12', nextBillingAt: NEXT_MONTH, autoIssue: true, autoRenew: true, renewalTermMonths: 12, renewalNoticeDays: 30,
  currencyCode: CURRENCY, notes: LONG, terms: LONG, createdBy: ID.user, estimatedPeriodValue: '9876543.21', autopayExcluded: false,
  sourceQuoteId: null, sourceQuote: null, ...made,
};
const contracts = [
  contract,
  { ...contract, id: id(401), name: FOUR_WORDS, status: 'draft', nextBillingAt: null, sourceQuoteId: ID.quote, sourceQuote: { id: ID.quote, quoteNumber: 'Q-2026-1234567' } },
  { ...contract, id: id(402), name: 'Backup', status: 'paused', billingTiming: 'arrears', intervalMonths: 12, endDate: null, autoRenew: false, estimatedPeriodValue: '12.50' },
];
const contractDocument = {
  id: id(411), orgId: ID.org, contractId: ID.contract, contractName: contract.name, quoteId: ID.quote, templateId: id(412), templateVersionId: id(413),
  templateName: `${WORD} ${COMPOUND}`, templateVersionNumber: 3, signerName: FOUR_WORDS, signedAt: EARLIER, signerEmail: EMAIL, acceptanceOrigin: 'customer',
  acceptanceMethod: 'typed-signature', acceptanceReference: null, evidenceAvailable: true, sourceKind: 'quote', agreementRequestId: null,
  mime: 'application/pdf', quoteNumber: 'Q-2026-1234567', byteSize: 7_654_321, sha256: '0'.repeat(64), createdAt: EARLIER,
};

const contractAnswers: Answers = {
  'GET /contracts': { data: contracts, total: contracts.length },
  'GET /contracts/totals': {
    data: { totalCount: 1234567, fallbackCurrencyCode: CURRENCY, activeCount: 123456, excludedCount: 12, monthlyRecurring: money('9876543.21') },
  },
  'GET /contracts/currency-mismatches': {
    data: {
      items: [{
        contractId: ID.contract, contractName: contract.name, orgId: ID.org, orgName: FOUR_WORDS, status: 'active', contractCurrencyCode: CURRENCY,
        orgCurrencyCode: 'USD', nextBillingAt: NEXT_MONTH, draftMonetaryInvoiceCount: 0, blockingDraftInvoiceIds: [], blockingDraftInvoices: [],
        orphanedBillingPeriodCount: 0, activeChangeEligible: true, ineligibleReason: null,
      }],
      nextCursor: null,
    },
  },
  'GET /contracts/contract-documents': { data: [contractDocument, { ...contractDocument, id: id(414), templateName: 'Frame agreement of the harbour', contractId: null, contractName: null }] },
};

// ---- Catalog and billing settings ------------------------------------------

const catalogItem = {
  id: id(501), partnerId: ID.partner, itemType: 'hardware', name: `${WORD} ${COMPOUND}`, sku: `${WORD}${COMPOUND}`, description: LONG, billingType: 'one_time',
  billingFrequency: null, commitmentTermMonths: null, costBasis: '1034567.89', costCurrency: CURRENCY, markupPercent: '19.33', unitOfMeasure: 'each',
  taxable: true, taxCategory: COMPOUND, isBundle: false, isActive: true, prices: [{ currencyCode: CURRENCY, unitPrice: '1234567.89' }], ...made,
};
const catalog = [
  catalogItem,
  { ...catalogItem, id: id(502), itemType: 'service', name: FOUR_WORDS, sku: 'SVC-1', billingType: 'recurring', billingFrequency: 'monthly', commitmentTermMonths: 12, costBasis: null, markupPercent: null, unitOfMeasure: FOUR_WORDS, taxCategory: null },
  { ...catalogItem, id: id(503), itemType: 'software', name: 'Backup', sku: null, description: null, isBundle: true, prices: [] },
];

const paymentSettings = {
  autopayOffsetDays: { value: 0, source: 'default' }, autopayOffsetRule: { value: 'earlier', source: 'default' }, autopayCap: { value: { enabled: false }, source: 'default' },
  achMode: { value: 'ach_preferred', source: 'default' }, cardFeeBps: { value: 0, source: 'default' }, achFeeAmount: { value: '0.00', source: 'default' },
  remindersEnabled: { value: false, source: 'default' }, reminderBeforeDueDays: { value: 3, source: 'default' },
  reminderRepeatDays: { value: null, source: 'default' }, overdueReminderEveryDays: { value: 7, source: 'default' },
};

const catalogAnswers: Answers = {
  'GET /catalog': { data: catalog, pagination: { total: catalog.length }, partnerCurrencyCode: CURRENCY },
  'GET /catalog/distributors/td-synnex-ec/status': { data: { configured: true, enabled: true } },
  'GET /catalog/distributors/pax8/status': { data: { configured: true, enabled: true } },
  'GET /partner/billing/payment-settings': {
    data: paymentSettings, effective: paymentSettings, inherited: paymentSettings, values: {}, autopayEnabled: true, feeAttestation: null, feeAuthorizationGaps: [],
  },
};

/** Tickets, time, billing, contracts and the catalog. */
export const serviceAnswers: Answers = { ...ticketAnswers, ...invoiceAnswers, ...quoteAnswers, ...contractAnswers, ...catalogAnswers };
