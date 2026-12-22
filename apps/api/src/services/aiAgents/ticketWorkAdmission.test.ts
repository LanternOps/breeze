import { describe, expect, it } from 'vitest';
import {
  MAX_TICKET_WORK_RUNS_PER_TICKET,
  REQUESTER_CHECKOUT_IS_STAFF_RECORDED,
  TICKET_WORK_PROFILE,
  TICKET_WORK_REFUSAL_ORDER,
  decideTicketWorkAdmission,
  isVerifiedRequester,
  ticketWorkCandidateDeviceId,
  ticketWorkRunCountQuery,
  type TicketWorkFacts,
  type TicketWorkRefusal,
} from './ticketWorkAdmission';

const ORG = 'org-1', D = 'dev-1', D2 = 'dev-2', U = 'user-1';
const admitFacts = (): TicketWorkFacts => ({
  agent: { enabled: true, mode: 'shadow', ticketWorkRuns: true, scope: {} },
  ticket: { orgId: ORG, status: 'open', source: 'manual', deviceId: D, deviceLinkSource: 'technician', deviceLinkConfirmedBy: U, requesterVerification: 'none' },
  device: { id: D, orgId: ORG, siteId: 's-1', status: 'online', isEphemeral: false, tags: ['lab'], groupIds: ['g-1'] },
  attestorValid: false,
  requesterAssignment: { trusted: false, deviceIds: [] },
  runs: { active: 0, total: 0 },
});
const decide = (patch: (f: TicketWorkFacts) => void) => { const f = admitFacts(); patch(f); return decideTicketWorkAdmission(f); };
const noDevice = (f: TicketWorkFacts) => { f.ticket.deviceId = null; f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null; };

describe('constants (W00 C6, C7)', () => {
  it('pins the shared names', () => {
    expect(MAX_TICKET_WORK_RUNS_PER_TICKET).toBe(3);
    expect(TICKET_WORK_PROFILE).toBe('ticket_work');
    expect(REQUESTER_CHECKOUT_IS_STAFF_RECORDED).toBe(false);
  });
});

describe('grounds', () => {
  it('alert: an alert ticket whose device came from the alert', () => {
    expect(decide((f) => { f.ticket.source = 'alert'; f.ticket.deviceLinkSource = 'alert'; f.ticket.deviceLinkConfirmedBy = null; }))
      .toEqual({ admit: true, ground: 'alert', deviceId: D });
  });

  it.each([
    ['source technician', (f: TicketWorkFacts) => { f.ticket.deviceLinkConfirmedBy = null; }],
    ['an AI link a technician confirmed', (f: TicketWorkFacts) => { f.ticket.deviceLinkSource = 'ai'; }],
    ['an AI link attested now (diagnose button)', (f: TicketWorkFacts) => { f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null; f.attestorValid = true; }],
  ])('technician_attestation: %s', (_n, p) => {
    expect(decide(p)).toEqual({ admit: true, ground: 'technician_attestation', deviceId: D });
  });

  it.each(['matched_contact', 'portal_user'])('requester_single_device: %s requester, no device on the ticket, one trusted assignment', (rv) => {
    expect(decide((f) => { noDevice(f); f.ticket.requesterVerification = rv; f.requesterAssignment = { trusted: true, deviceIds: [D, D] }; }))
      .toEqual({ admit: true, ground: 'requester_single_device', deviceId: D });
  });

  it('requester_single_device also admits an untrusted AI link that names the assigned device', () => {
    expect(decide((f) => {
      f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null;
      f.ticket.requesterVerification = 'portal_user'; f.requesterAssignment = { trusted: true, deviceIds: [D] };
    })).toEqual({ admit: true, ground: 'requester_single_device', deviceId: D });
  });

  it('the same assignment is not a ground while its source is untrusted (W00 C6)', () => {
    expect(decide((f) => { noDevice(f); f.ticket.requesterVerification = 'portal_user'; f.requesterAssignment = { trusted: false, deviceIds: [D] }; }))
      .toEqual({ admit: false, reason: 'no_device' });
  });
});

describe('refusals', () => {
  it('AI work admission for an Assist ticket requires an independent ground', () => {
    const result = decide((f) => {
      f.ticket.source = 'assist';
      f.ticket.deviceLinkSource = 'assist';
      f.ticket.deviceLinkConfirmedBy = null;
      f.ticket.requesterVerification = 'none';
    });
    expect(result).toEqual({ admit: false, reason: 'no_ground' });
  });

  it.each<[TicketWorkRefusal, (f: TicketWorkFacts) => void]>([
    ['ticket_closed', (f) => { f.ticket.status = 'resolved'; }],
    ['ticket_closed', (f) => { f.ticket.status = 'closed'; f.agent = null; }],
    ['agent_off', (f) => { f.agent = null; }],
    ['agent_off', (f) => { f.agent!.mode = 'off'; }],
    ['agent_off', (f) => { f.agent!.enabled = false; }],
    ['stage_disabled', (f) => { f.agent!.ticketWorkRuns = false; }],
    ['no_device', noDevice],
    ['no_device', (f) => { noDevice(f); f.ticket.requesterVerification = 'matched_contact'; f.requesterAssignment = { trusted: true, deviceIds: [D, D2] }; }],
    ['no_device', (f) => { noDevice(f); f.ticket.requesterVerification = 'created_contact'; f.requesterAssignment = { trusted: true, deviceIds: [D] }; }],
    ['device_out_of_scope', (f) => { f.device = null; }],
    ['device_out_of_scope', (f) => { f.device!.id = D2; }],
    ['device_out_of_scope', (f) => { f.device!.orgId = 'org-2'; }],
    ['device_out_of_scope', (f) => { f.device!.isEphemeral = true; }],
    ['device_out_of_scope', (f) => { f.agent!.scope = { siteIds: ['s-9'] }; }],
    ['device_out_of_scope', (f) => { f.device!.siteId = null; f.agent!.scope = { siteIds: ['s-1'] }; }],
    ['device_out_of_scope', (f) => { f.agent!.scope = { deviceTags: ['prod'] }; }],
    ['device_out_of_scope', (f) => { f.agent!.scope = { deviceGroupIds: [] }; }],
    ['device_out_of_scope', (f) => { f.agent!.scope = { deviceGroupIds: ['g-9'] }; }],
    ['device_decommissioned', (f) => { f.device!.status = 'decommissioned'; }],
    ['device_link_untrusted', (f) => { f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null; }],
    ['device_link_untrusted', (f) => { f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null; }],
    ['device_link_untrusted', (f) => {
      f.ticket.source = 'email'; f.ticket.deviceLinkSource = 'unknown'; f.ticket.deviceLinkConfirmedBy = null; f.ticket.requesterVerification = 'created_contact';
    }],
    ['no_ground', (f) => { f.ticket.deviceLinkSource = 'alert'; f.ticket.deviceLinkConfirmedBy = null; }], // source 'manual'
    ['run_active', (f) => { f.runs = { active: 1, total: 1 }; }],
    ['ticket_run_ceiling', (f) => { f.runs = { active: 0, total: 3 }; }],
  ])('%s', (reason, p) => {
    expect(decide(p)).toEqual({ admit: false, reason });
  });

  it('scope lists are absent = unrestricted, present = only these', () => {
    expect(decide((f) => { f.agent!.scope = { siteIds: ['s-1'], deviceTags: ['lab'], deviceGroupIds: ['g-1'] }; }).admit).toBe(true);
  });

  it('two runs is under the ceiling', () => {
    expect(decide((f) => { f.runs = { active: 0, total: 2 }; }).admit).toBe(true);
  });

  it('the order lists each of the ten refusals once, ticket_closed first', () => {
    expect(new Set(TICKET_WORK_REFUSAL_ORDER).size).toBe(10);
    expect(TICKET_WORK_REFUSAL_ORDER).toHaveLength(10);
    expect(TICKET_WORK_REFUSAL_ORDER[0]).toBe('ticket_closed');
  });

  it('a decommissioned device outside the agent scope reports out of scope', () => {
    expect(decide((f) => { f.device!.status = 'decommissioned'; f.agent!.scope = { siteIds: ['s-9'] }; }))
      .toEqual({ admit: false, reason: 'device_out_of_scope' });
  });
});

describe('precedence', () => {
  it('the earliest failing check wins', () => {
    const all = (f: TicketWorkFacts) => {
      f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null; f.device!.status = 'decommissioned'; f.runs = { active: 1, total: 5 };
    };
    expect(decide((f) => { all(f); f.ticket.status = 'closed'; f.agent!.ticketWorkRuns = false; })).toEqual({ admit: false, reason: 'ticket_closed' });
    expect(decide((f) => { all(f); f.agent!.mode = 'off'; f.agent!.ticketWorkRuns = false; })).toEqual({ admit: false, reason: 'agent_off' });
    expect(decide((f) => { all(f); f.agent!.ticketWorkRuns = false; })).toEqual({ admit: false, reason: 'stage_disabled' });
    expect(decide(all)).toEqual({ admit: false, reason: 'device_decommissioned' });
    expect(decide((f) => { all(f); f.device!.status = 'online'; })).toEqual({ admit: false, reason: 'device_link_untrusted' });
    expect(decide((f) => { f.runs = { active: 1, total: 5 }; })).toEqual({ admit: false, reason: 'run_active' });
  });

  it('ground 3 is judged before no_device: a verified requester with a trusted single assignment admits with no ticket device', () => {
    expect(decide((f) => {
      noDevice(f); f.ticket.requesterVerification = 'matched_contact'; f.requesterAssignment = { trusted: true, deviceIds: [D] };
      f.runs = { active: 0, total: 0 };
    })).toEqual({ admit: true, ground: 'requester_single_device', deviceId: D });
  });
});

describe('ticketWorkCandidateDeviceId', () => {
  it('prefers the ticket device; otherwise a single trusted assignment of a verified requester', () => {
    const f = admitFacts();
    expect(ticketWorkCandidateDeviceId(f)).toBe(D);
    noDevice(f);
    expect(ticketWorkCandidateDeviceId(f)).toBeNull();
    f.ticket.requesterVerification = 'portal_user';
    f.requesterAssignment = { trusted: true, deviceIds: [D2, D2] };
    expect(ticketWorkCandidateDeviceId(f)).toBe(D2);
    f.requesterAssignment = { trusted: true, deviceIds: [D, D2] };
    expect(ticketWorkCandidateDeviceId(f)).toBeNull();
  });
});

describe('isVerifiedRequester', () => {
  it.each([['matched_contact', true], ['portal_user', true], ['created_contact', false], ['staff_selected', false], ['none', false], [null, false]] as const)(
    '%s → %s',
    (v, out) => { expect(isVerifiedRequester({ requesterVerification: v })).toBe(out); },
  );
});

// ai_agent_runs_profile_chk refuses 'ticket_work' until W04 widens it, so no
// row-backed run count can be exercised in this wave: the two count terms are
// pinned on the compiled query instead.
describe('ticketWorkRunCountQuery', () => {
  const ORG_ID = '00000000-0000-4000-8000-0000000000a1';
  const TICKET_ID = '00000000-0000-4000-8000-0000000000b1';
  const RUN_ID = '00000000-0000-4000-8000-0000000000c1';

  it('counts ticket_work runs of this ticket in this org; active is queued or running only', () => {
    const q = ticketWorkRunCountQuery(ORG_ID, TICKET_ID).toSQL();
    expect(q.params).toEqual(expect.arrayContaining([ORG_ID, TICKET_ID, 'ticket_work', 'queued', 'running']));
    expect(q.params).not.toContain('awaiting_approval');
    expect(q.sql).toMatch(/count\(\*\) FILTER \(WHERE "ai_agent_runs"\."status" in \(\$\d+, \$\d+\)\)/);
    expect(q.sql).not.toMatch(/"ai_agent_runs"\."id" <>/);
  });

  it('excludes the re-checking run only when given', () => {
    const q = ticketWorkRunCountQuery(ORG_ID, TICKET_ID, RUN_ID).toSQL();
    expect(q.params).toContain(RUN_ID);
    expect(q.sql).toMatch(/"ai_agent_runs"\."id" <> \$\d+/);
  });
});
