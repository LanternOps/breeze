// Software policies, logs, the ticket import, access reviews and one organization with 40 sites and 300 people.
// Lists page as apps/api/src/routes do. Own ids: gid(2, 600000..699999).
import { ID, NOW } from '../names';
import { ORGS, SITES, DEVICES, USERS, SOFTWARE, ago, at, gid, list, mix, pick, row0 } from './answers';

type Answer = (url: URL, body: any, id?: string) => unknown;
const num = (v: string | null | undefined, def: number, max: number) => Math.min(max, Math.max(1, parseInt(v ?? String(def), 10) || def));
const from0 = (v: string | null | undefined) => Math.max(0, parseInt(v ?? '0', 10) || 0);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
/** A list that goes on after the last id. */
const after = (rows: any[], url: URL, key: string) => {
  const q = url.searchParams, limit = num(q.get('limit'), 100, 500), a = q.get('after');
  const start = a ? rows.findIndex((r) => r[key] === a) + 1 : 0, data = rows.slice(start, start + limit);
  return { data, next: start + limit < rows.length ? data.at(-1)?.[key] ?? null : null };
};
const GIVEN = ['Alex', 'Robin', 'Sam', 'Kim', 'Jamie', 'Taylor', 'Casey', 'Jordan', 'Morgan', 'Riley', 'Avery', 'Quinn', 'Drew', 'Skyler', 'Rowan', 'Charlie', 'Frankie', 'Marion', 'Noel', 'Andrea'];
const FAMILY = ['Example', 'Sample', 'Muster', 'Placeholder', 'Specimen', 'Template', 'Testfield', 'Demoson', 'Trial', 'Pattern', 'Draft', 'Model', 'Fixture', 'Mockford', 'Standin'];
const personName = (i: number) => `${pick(GIVEN, i)} ${pick(FAMILY, Math.floor(i / 20))}`;

// ---- Software policies -------------------------------------------------------------------------------------------
const MODES = ['blocklist', 'allowlist', 'blocklist', 'audit'] as const;
const PNAME: Record<string, string[]> = {
  blocklist: ['Blocked remote access tools', 'Blocked games', 'Blocked file sharing', 'Unsupported runtimes'],
  allowlist: ['Required office software', 'Required security software', 'Approved for kiosks', 'Approved for servers'],
  audit: ['Watch browser versions', 'Watch trial software', 'Watch developer tools', 'Watch media players'],
};
const SWPOL = upTo(260).map((i) => {
  const mode = MODES[i % 4]!, own = i % 3 === 0 ? ORGS[i % 200]! : null;
  return {
    id: gid(2, 600000 + i), orgId: own ? own.id : null, partnerId: own ? null : ID.partner,
    // Some customers' policies are called alike.
    name: i % 12 === 0 ? 'Blocked remote access tools' : `${pick(PNAME[mode]!, Math.floor(i / 4))} ${Math.floor(i / 16) + 1}${i % 4 === 2 ? ', servers' : ''}`,
    description: i % 2 ? 'Reviewed with the customer every quarter.' : null, mode,
    rules: {
      software: upTo(3 + (i % 9)).map((n) => ({ name: SOFTWARE[(i * 11 + n) % 1400]!.name, vendor: 'Example Software', ...(mode === 'allowlist' ? { minVersion: '12.0' } : { reason: 'Not supported by the service desk' }) })),
      ...(mode === 'allowlist' ? { allowUnknown: true } : {}),
    },
    targetType: null, targetIds: null, priority: 50, isActive: i % 13 !== 12, enforceMode: mode !== 'audit' && i % 5 === 0,
    remediationOptions: mode !== 'audit' && i % 5 === 0 ? { autoUninstall: mode === 'blocklist', autoInstall: mode === 'allowlist', gracePeriod: 24, cooldownMinutes: 120 } : null,
    createdBy: USERS[i % 60]!.id, createdAt: ago(200000 + i * 300), updatedAt: ago(i * 240 + 30), approvalGeneration: 1, managedByLinkId: null,
  };
});
const SHARED = SWPOL.filter((p) => p.partnerId && p.isActive && p.mode !== 'audit');
// 4,000 violations on 2,600 devices, the newest first.
const VIOL = upTo(4000).map((i) => {
  const d = DEVICES[(640 + i * 37) % 2600]!, p = SHARED[(i + Math.floor(i / 2600) * 13) % SHARED.length]!, tries = i % 6 === 0;
  return {
    device: { id: d.common.id, hostname: d.common.hostname, displayName: null, status: d.common.status, osType: d.legacy.osType },
    compliance: {
      id: gid(2, 601000 + i), policyId: p.id, status: 'violation',
      violations: p.rules.software.slice(0, 1 + (i % 3)).map((s) => p.mode === 'allowlist'
        ? { type: 'missing', rule: { name: s.name }, severity: 'medium', detectedAt: ago(i * 3 + 900) }
        : { type: 'unauthorized', software: { name: s.name, version: '12.4.1', vendor: s.vendor }, severity: i % 4 ? 'medium' : 'high', detectedAt: ago(i * 3 + 900) }),
      lastChecked: ago(i), remediationStatus: p.mode === 'blocklist' && tries ? 'failed' : 'none',
      lastRemediationError: p.mode === 'blocklist' && tries ? 'The uninstaller ended with code 1603.' : null,
      installRemediationStatus: p.mode === 'allowlist' && tries ? 'pending' : 'none',
      lastInstallRemediationAttempt: p.mode === 'allowlist' && tries ? ago(i + 60) : null, installRemediationAttempts: p.mode === 'allowlist' && tries ? 1 : 0,
    },
  };
});
const policyOf = (id?: string) => SWPOL.find((p) => p.id === id) ?? SWPOL[1]!;
const reach = (p: (typeof SWPOL)[number]) => (p.orgId ? ORGS.find((o) => o.id === p.orgId)!.deviceCount : 5000);

const CSTATES = ['mismatched_org', 'gap', 'vendor_offline', 'vendor_only', 'pending', 'not_applicable', 'covered'];
const REASON: Record<string, (string | null)[]> = { mismatched_org: ['vendor_org_mismatch'], gap: ['install_failed', 'installer_missing', 'org_not_mapped', 'install_not_armed'], pending: ['install_pending', 'awaiting_vendor_report'] };
const stateFor = (n: number) => (n < 1 ? 'mismatched_org' : n < 9 ? 'gap' : n < 13 ? 'vendor_offline' : n < 15 ? 'vendor_only' : n < 19 ? 'pending' : n < 22 ? 'not_applicable' : 'covered');
const COVER = DEVICES.flatMap((d, i) => (i % 3 === 0 ? ['huntress', 'sentinelone'] : ['huntress']).map((vendor, v) => {
  const state = stateFor(mix(i * 2 + v) % 100), alone = state === 'vendor_only';
  return {
    id: gid(2, 610000 + i + v * 5000), orgId: d.common.orgId, deviceId: alone ? null : d.common.id, deviceName: alone ? null : d.common.hostname, deviceHostname: alone ? null : d.common.hostname,
    vendor, state, reasonCode: REASON[state] ? pick(REASON[state]!, i) : null, detail: null, lastEvaluatedAt: ago(20), stateChangedAt: ago(60 + i * 5), setupPath: null,
  };
})).sort((a, b) => CSTATES.indexOf(a.state) - CSTATES.indexOf(b.state) || (a.stateChangedAt < b.stateChangedAt ? 1 : -1));

// ---- Logs --------------------------------------------------------------------------------------------------------
const EVENTS = [
  ['warning', 'system', 'Service Control Manager', 7031, 'The Print Spooler service terminated unexpectedly. It has done this 3 time(s).'],
  ['error', 'application', 'Application Error', 1000, 'Faulting application name: example-reader.exe, version: 12.4.1.0, exception code: 0xc0000005'],
  ['info', 'security', 'Security-Auditing', 4624, 'An account was successfully logged on.'],
  ['warning', 'security', 'Security-Auditing', 4625, 'An account failed to log on. Unknown user name or bad password.'],
  ['error', 'system', 'DistributedCOM', 10010, 'The server did not register with DCOM within the required timeout.'],
  ['critical', 'hardware', 'Kernel-Power', 41, 'The system has rebooted without cleanly shutting down first.'],
  ['warning', 'hardware', 'Disk', 153, 'The IO operation at logical block address 0x12ab34 for Disk 0 was retried.'],
  ['info', 'application', 'Example Backup', 210, 'The backup of volume C: finished in 14 minutes.'],
  ['error', 'application', 'Example Backup', 215, 'The backup of volume D: failed: the target does not answer.'],
  ['info', 'system', 'WindowsUpdateClient', 19, 'Installation successful: Security Intelligence Update'],
] as const;
const QNAMES = ['Failed logons', 'Unexpected restarts', 'Backup errors', 'Disk warnings', 'Print spooler stops', 'Application crashes', 'Installed updates', 'Critical events'];
const QFILTER: Record<string, unknown>[] = [
  { query: 'failed to log on', category: ['security'], lastHours: 24 }, { query: 'rebooted', level: ['critical'], lastHours: 168 }, { query: 'backup', level: ['error'], lastHours: 72 }, { category: ['hardware'], level: ['warning', 'error'], lastHours: 168 },
  { query: 'Print Spooler', lastHours: 24 }, { source: 'Application Error', level: ['error'], lastHours: 24 }, { source: 'WindowsUpdateClient', lastHours: 72 }, { level: ['critical'], lastHours: 24 },
];
const QUERIES = upTo(120).map((i) => ({
  id: gid(2, 670000 + i), orgId: ORGS[(i * 3) % 200]!.id, name: i % 10 === 9 ? 'Failed logons' : `${pick(QNAMES, i)}${i < 8 ? '' : ` ${Math.floor(i / 8) + 1}`}`, description: i % 3 ? null : 'Checked every morning by the service desk.',
  filters: pick(QFILTER, i), createdBy: USERS[i % 60]!.id, isShared: i % 4 !== 0, runCount: mix(i) % 400, lastRunAt: i % 7 ? ago(i * 45) : null, createdAt: ago(i * 700 + 90),
}));
const searchLogs: Answer = (url, b) => {
  const saved: any = b?.savedQueryId ? QUERIES.find((x) => x.id === b.savedQueryId)?.filters ?? {} : {}, f: any = { ...saved, ...Object.fromEntries(Object.entries(b ?? {}).filter(([, v]) => v !== undefined && v !== null)) };
  const org = f.orgId ?? url.searchParams.get('orgId'), query = String(f.query ?? '').toLowerCase().trim();
  let pool = DEVICES; if (org) pool = pool.filter((d) => d.common.orgId === org); if (f.deviceIds?.length) pool = pool.filter((d) => f.deviceIds.includes(d.common.id)); if (f.siteIds?.length) pool = pool.filter((d) => f.siteIds.includes(d.common.siteId));
  const ev = EVENTS.filter((e) => (!f.level?.length || f.level.includes(e[0])) && (!f.category?.length || f.category.includes(e[1])) && (!f.source || e[2].toLowerCase().includes(String(f.source).toLowerCase())) && (!query || `${e[2]} ${e[4]}`.toLowerCase().includes(query)));
  const total = Math.round((250_000 * pool.length * ev.length) / (DEVICES.length * EVENTS.length));
  const end = Date.parse(f.timeRange?.end ?? NOW), start = f.timeRange?.start ? Date.parse(f.timeRange.start) : end - (f.lastHours ?? 24) * 3600_000;
  const limit = Math.min(1000, Math.max(1, Number(f.limit ?? 100))), offset = f.cursor ? Number(f.cursor) || 0 : Number(f.offset ?? 0), step = total ? (end - start) / total : 0, up = f.sortOrder === 'asc';
  const results = upTo(Math.max(0, Math.min(limit, total - offset))).map((k) => {
    const n = up ? total - 1 - offset - k : offset + k, d = pick(pool, mix(n)).common, e = pick(ev, mix(n * 3 + 1)), timestamp = new Date(end - Math.round(n * step)).toISOString();
    return {
      log: { id: gid(2, 620000 + (n % 50000)), orgId: d.orgId, deviceId: d.id, timestamp, level: e[0], category: e[1], source: e[2], eventId: String(e[3]), message: e[4], details: { channel: e[1] === 'security' ? 'Security' : 'System', recordId: 9_000_000 - n }, createdAt: timestamp },
      device: { id: d.id, hostname: d.hostname, displayName: null, siteId: d.siteId }, site: { id: d.siteId, name: d.siteName },
    };
  });
  const more = offset + results.length < total, mode = f.countMode ?? 'exact';
  return { results, total: mode === 'none' ? null : total, totalMode: mode, limit, offset: f.cursor ? 0 : offset, hasMore: more, nextCursor: more ? String(offset + results.length) : null, ...(b?.savedQueryId || f.lastHours ? { timeRange: { start: new Date(start).toISOString(), end: new Date(end).toISOString() } } : {}) };
};

// ---- Ticket import -----------------------------------------------------------------------------------------------
const source = (i: number, label: string, more: object = {}) => ({
  id: gid(2, 671000 + i), partnerId: ID.partner, module: 'zammad', label, baseUrl: `https://helpdesk${i || ''}.example.com`, principalId: gid(2, 671050 + i), ownerUserId: ID.user, options: {}, hasCredentials: true,
  revokedAt: null, revokedBy: null, createdBy: ID.user, createdAt: ago(20000 + i * 9000), updatedAt: ago(900 + i * 9000), activeRunId: null, ...more,
});
// The first has saved mappings and runs, the second none: there every equal name is suggested.
const SOURCES = [source(0, 'Old help desk'), source(1, 'Help desk of the branch in the north'), source(2, 'Archive help desk', { hasCredentials: false, revokedAt: ago(30000), revokedBy: ID.user })];
// 180 customers as the old help desk calls them: two of three as in Breeze, the others nearly.
const SRC_ORGS = upTo(180).map((i) => { const n = ORGS[i]!.name; return { key: String(i + 2), name: i % 3 !== 2 ? n : i % 2 ? `${n} (old)` : n.replace(/ (Group|Partners|Clinic|School)$/, '').toUpperCase(), active: i % 17 !== 16 }; });
const CATS = ['Hardware', 'Software', 'Network', 'Accounts and access', 'Printing', 'Mail', 'Telephony', 'Backup', 'Security', 'Projects', 'Purchasing', 'On-site visits'].map((name, i) => ({ ...row0('GET /ticket-categories'), id: gid(2, 686000 + i), name, parentId: null, isActive: true }));
const GROUPS = ['Service desk', 'Second level', 'Field service', 'Network team', 'Server team', 'Purchasing', 'Accounting', 'Projects', 'Night shift', 'Mail and calendar', 'Printers', 'Telephony', 'Security', 'Web shop', 'Sales', 'Training', 'Former team North', 'Former team South'];
const detail = (s: (typeof SOURCES)[number]) => ({
  ...s, mappings: s === SOURCES[0]
    ? { orgs: SRC_ORGS.flatMap((o, i) => (i % 3 !== 2 ? [{ sourceOrgKey: o.key, sourceOrgName: o.name, orgId: ORGS[i]!.id }] : [])), categories: GROUPS.slice(0, 12).map((g, i) => ({ sourceGroupKey: String(i + 1), sourceGroupName: g, categoryId: CATS[i]!.id })) }
    : { orgs: [], categories: [] },
});
const sourceOf = (id?: string) => SOURCES.find((s) => s.id === id) ?? SOURCES[0]!;
const counters = (done: boolean) => ({
  tickets: { seen: 12000, created: done ? 7800 : 0, resumed: 0, unchanged: 0, skipped: 4160, failed: done ? 40 : 0 }, comments: { written: done ? 54210 : 0, skipped: 312, systemSkipped: 18044 },
  attachments: { written: done ? 9120 : 0, skipped: 210, bytes: done ? 7_340_032_000 : 0, alternativesIgnored: 2204 }, linksWritten: done ? 431 : 0, linksAsNotes: done ? 66 : 0, statusKept: 0, contentTruncated: 9, clockClamped: 0, deletedInSource: 0, hiddenInSource: 0,
  removedInBreeze: 0, mergedInBreeze: 0, ownersUnmatched: 1830, requestersWithoutContact: 920, contactsCreated: done ? 640 : 0, commentsChangedInSource: 0, commentsMissingInSource: 0, requestersChangedInSource: 0, orgsChangedInSource: 0,
  customAttributes: { asset_number: 3120, cost_center: 2204 }, moduleCounts: {}, issuesWritten: 900, issuesDropped: 0,
  predicted: { creates: 7840, resumes: 0, comments: 54400, attachments: 9300, attachmentBytes: 7_516_192_768, attachmentsSkipped: 210, invalid: 4, contactsToCreate: Object.fromEntries(ORGS.slice(0, 120).map((o, i) => [o.id, 1 + (mix(i) % 20)])), contactsToCreateOverCap: 0 },
});
const WIN = gid(2, 671100);
const RUNS = upTo(6).map((i) => ({
  id: gid(2, 671200 + i), sourceId: SOURCES[0]!.id, kind: i === 1 ? 'import' : 'dry_run', windowId: i === 1 ? WIN : null, state: 'completed', stopReason: null, phase: 'done', counters: counters(i === 1),
  startedBy: ID.user, startedAt: ago(900 + i * 1500), heartbeatAt: ago(700 + i * 1500), finishedAt: ago(700 + i * 1500),
}));
const IKIND = ['skipped_no_org', 'skipped_no_org', 'owner_unmatched', 'attachments_skipped', 'failed'];
const ISSUES = upTo(900).map((i) => { const kind = pick(IKIND, i); return { id: gid(2, 672000 + i), sourceTicketKey: String(4000 + i * 13), sourceTicketNumber: String(2_024_000 + i * 13), kind, code: kind === 'failed' ? 'internal_error' : kind === 'skipped_no_org' ? 'no_org' : null, count: kind === 'attachments_skipped' ? 1 + (i % 4) : 1, createdAt: ago(800) }; });
const MADE = upTo(640).map((i) => ({ contactId: gid(2, 674000 + i), orgId: ORGS[mix(i) % 120]!.id, name: personName(i), email: `requester${i}@example.com`, sourceUserKey: String(9000 + i), createdAt: ago(800), keptBecause: [] }));
const migWindow = (i: number, n: number) => {
  const orgs = ORGS.slice(0, n).map((o, k) => ({ orgId: o.id, ticketsImported: 20 + (mix(k) % 46), commentsImported: 140 + (mix(k) % 320), attachmentsImported: 20 + (mix(k) % 60) }));
  const sum = (k: 'ticketsImported' | 'commentsImported' | 'attachmentsImported') => orgs.reduce((a, o) => a + o[k], 0);
  return {
    id: i ? gid(2, 671100 + i) : WIN, partnerId: ID.partner, principalId: SOURCES[0]!.principalId, sourceLabel: SOURCES[0]!.label, status: i ? 'closed' : 'open', openedAt: ago(2600 + i * 20000), endsAt: i ? ago(i * 20000) : ago(-4000), writesPerHour: 20000,
    openedBy: ID.user, closedBy: i ? ID.user : null, closedReason: i ? 'closed_by_admin' : null, closedAt: i ? ago(1000 + i * 20000) : null, orgIds: orgs.map((o) => o.orgId),
    counts: { orgs, ticketsImported: sum('ticketsImported'), commentsImported: sum('commentsImported'), attachmentsImported: sum('attachmentsImported') },
  };
};
const WINDOWS = [migWindow(0, 180), migWindow(1, 12), migWindow(2, 3)];

// ---- Access reviews ----------------------------------------------------------------------------------------------
// The route answers the oldest first.
const REVIEWS = upTo(80).map((i) => {
  const status = i < 72 ? 'completed' : i < 77 ? 'in_progress' : 'pending', u = USERS[mix(i) % 60]!, made = (80 - i) * 10080;
  return {
    id: gid(2, 680000 + i), name: i % 4 === 3 ? 'Access review of administrators' : `Access review week ${1 + (i % 52)}`, description: i % 3 ? null : 'Everyone with access to customer systems.', status,
    reviewerId: u.id, reviewerName: u.name, dueDate: `${ago(made - 20160).slice(0, 10)}T00:00:00.000Z`, createdAt: ago(made), completedAt: status === 'completed' ? ago(made - 12000) : null,
  };
});
const ROLE = ['Technician', 'Technician', 'Service desk', 'Dispatcher', 'Administrator', 'Read only'];
const PERMS = ['devices:read', 'devices:write', 'devices:execute', 'tickets:read', 'tickets:write', 'organizations:read', 'scripts:read', 'scripts:execute', 'alerts:read', 'reports:read', 'users:read', 'billing:read'];
const reviewOf: Answer = (_u, _b, id) => {
  const { reviewerName: _name, ...r } = REVIEWS.find((x) => x.id === id) ?? REVIEWS[72]!, done = r.status === 'completed', begun = r.status === 'in_progress';
  return {
    ...r, viewer: { userId: ID.user, selfDecision: null },
    items: upTo(300).map((i) => {
      const k = mix(i) % 6, decided = done || (begun && i % 3 === 0);
      return {
        id: gid(2, 681000 + i), userId: gid(2, 684000 + i), userName: personName(i), userEmail: `member${i}@example.com`, lastActiveAt: i % 11 ? ago(mix(i) % 90000) : null, roleId: gid(2, 687000 + k), roleName: ROLE[k]!,
        decision: decided ? (i % 10 ? 'approved' : 'revoked') : 'pending', notes: decided && i % 10 === 0 ? 'Left the team.' : null, reviewedAt: decided ? ago(600 + i) : null, selfDecided: false, permissions: PERMS.slice(0, k === 4 ? 12 : 4 + k),
      };
    }),
  };
};

// ---- One organization with 40 sites and 300 people ---------------------------------------------------------------
const ALLSITES = [...SITES, ...upTo(25).map((i) => ({ ...SITES[0]!, id: gid(2, 683000 + i), name: i < 20 ? `Branch office ${String(i + 1).padStart(2, '0')}` : `Regional distribution and returns center for the coastal area ${i - 19}`, deviceCount: 0, address: { ...SITES[0]!.address, line1: `${i + 20} Example Street` } }))];
const ORGSITES = ALLSITES.filter((s) => s.orgId === ID.org);
const JOB = ['Office manager', 'Accountant', 'Warehouse lead', 'IT coordinator', 'Head of production', 'Reception', 'Sales', 'Managing director'], CROLE = ['billing', 'technical', 'escalation', 'admin', 'site', 'after_hours', 'portal'];
const contactsOf = (org: string) => upTo(org === ID.org ? 300 : 12).map((i) => ({
  ...row0('GET /orgs/organizations/:id/contacts'), id: org === ID.org ? gid(2, 682000 + i) : gid(2, 682500 + i), orgId: org, siteId: org === ID.org && i % 4 ? ORGSITES[mix(i) % 40]!.id : null,
  name: personName(i), email: i % 13 === 12 ? null : `member${i}@example.com`, phone: `+1 555 01${String(i % 100).padStart(2, '0')}`, mobile: null, title: i % 9 ? pick(JOB, mix(i)) : null,
  roles: i % 3 ? [] : [pick(CROLE, i), ...(i % 2 ? [] : [pick(CROLE, i + 2)])].filter((r, n, a) => a.indexOf(r) === n), isPrimary: i === 0, notes: null, createdAt: ago(90000 + i), updatedAt: ago(4000 + i),
  createdVia: i % 20 === 19 ? 'email' : 'staff', requesterConfirmedBy: null, requesterConfirmedAt: null,
}));
const orgUsers = (org?: string) => upTo(org === ID.org ? 300 : 8).map((i) => ({
  ...row0('GET /orgs/:id/users'), id: gid(2, 684000 + i), name: personName(i), email: `member${i}@example.com`, roleId: gid(2, 687100 + (i % 25 ? 1 : 0)), roleName: i % 25 ? 'Organization user' : 'Organization administrator',
  status: i % 17 === 16 ? 'invited' : i % 29 === 28 ? 'disabled' : 'active', lastLoginAt: i % 17 === 16 ? null : ago(mix(i) % 60000), mfaEnabled: i % 3 !== 0, mfaProtected: i % 3 !== 0, mfaStatus: i % 3 ? 'enrolled' : 'not_required', mfaEnrollmentDeadline: null,
  siteIds: org === ID.org && i % 5 === 0 ? ORGSITES.slice(i % 30, (i % 30) + 1 + (i % 7)).map((s) => s.id) : null, createdAt: ago(90000 + i),
}));
const logins = (org?: string) => upTo(org === ID.org ? 120 : 2).map((i) => ({
  ...row0('GET /orgs/organizations/:id/portal-users'), id: gid(2, 685000 + i), email: `member${i}@example.com`, name: personName(i), contactId: org === ID.org ? gid(2, 682000 + i) : gid(2, 682500 + i), authMethod: 'password', browserAccess: 'granted',
  effectiveStatus: i % 10 === 9 ? 'pending_setup' : i % 23 === 22 ? 'disabled' : 'active',
}));
const contactPage: Answer = (u, _b, id) => {
  const q = u.searchParams, site = q.get('siteId'), by = q.get('sort') ?? 'name', dir = q.get('order') === 'desc' ? -1 : 1;
  const role = q.get('role'); let r: any[] = contactsOf(id ?? ID.org);
  if (site) r = r.filter((c) => (site === 'none' ? c.siteId === null : c.siteId === site)); if (role) r = r.filter((c) => c.roles.includes(role));
  const cmp = (a: any, b: any, k: string, s: number) => (a[k] === b[k] ? 0 : a[k] === null ? 1 : b[k] === null ? -1 : s * String(a[k]).localeCompare(String(b[k])));
  r.sort((a, b) => cmp(a, b, by, dir) || cmp(a, b, 'name', 1) || cmp(a, b, 'id', 1));
  const limit = num(q.get('limit'), 50, 100), page = Math.max(1, parseInt(q.get('page') ?? '1', 10) || 1);
  return { data: r.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: r.length } };
};

export const more2: Record<string, Answer> = {
  'GET /software-policies': (u) => {
    const q = u.searchParams, limit = num(q.get('limit'), 50, 200), offset = from0(q.get('offset')), active = (q.get('isActive') ?? 'true') === 'true', mode = q.get('mode');
    const r = SWPOL.filter((p) => p.isActive === active && (!mode || p.mode === mode));
    return { data: r.slice(offset, offset + limit), pagination: { total: r.length, limit, offset } };
  },
  'GET /software-policies/compliance/overview': () => ({ total: 5000, compliant: 2100, violations: 2600, unknown: 300 }),
  'GET /software-policies/violations': (u) => {
    const q = u.searchParams, p = q.get('policyId'), d = q.get('deviceId');
    const data = VIOL.filter((v) => (!p || v.compliance.policyId === p) && (!d || v.device.id === d)).slice(0, num(q.get('limit'), 100, 500));
    return { data, total: data.length };
  },
  'GET /software-policies/:id': (_u, _b, id) => ({ data: policyOf(id) }),
  'GET /software-policies/:id/coverage': (_u, _b, id) => { const n = reach(policyOf(id)); return { data: { assignedDeviceCount: n, appliesToDeviceCount: n, overriddenBy: [] } }; },
  'GET /software-policies/:id/install-preview': (_u, _b, id) => { const p = policyOf(id); return { eligibleDeviceCount: p.mode === 'allowlist' ? VIOL.filter((v) => v.compliance.policyId === p.id).length : 0 }; },
  'GET /software-policies/:id/remediate/preview': (_u, _b, id) => {
    const p = policyOf(id), rows = VIOL.filter((v) => v.compliance.policyId === p.id && p.mode === 'blocklist');
    const targets = rows.map((v) => ({ deviceId: v.device.id, titles: v.compliance.violations.map((x: any) => ({ name: x.software.name as string, vendor: x.software.vendor as string | null, version: x.software.version as string | null })) }));
    const names = new Map<string, number>(); for (const t of targets) for (const x of t.titles) names.set(x.name, (names.get(x.name) ?? 0) + 1);
    return {
      policy: { id: p.id, name: p.name, mode: p.mode }, deviceIds: targets.map((t) => t.deviceId), deviceCount: targets.length, uninstallCount: targets.reduce((a, t) => a + t.titles.length, 0),
      software: [...names].map(([name, deviceCount]) => ({ name, deviceCount })).sort((a, b) => b.deviceCount - a.deviceCount), softwareDistinctCount: names.size,
      sampleDevices: rows.slice(0, 10).map((v, i) => ({ deviceId: v.device.id, hostname: v.device.hostname, uninstalls: targets[i]!.titles.map((x) => ({ name: x.name, version: x.version ?? undefined })) })),
      totalTargetDevices: targets.length, capped: false, maxDevices: 500, targets, targetsCapped: false, managedByBreeze: [],
    };
  },
  'GET /edr/security-agents/coverage': (u) => {
    const q = u.searchParams, org = q.get('orgId'), dev = q.get('deviceId'), vendor = q.get('vendor'), states = (q.get('state') ?? '').split(',').filter(Boolean);
    const all = COVER.filter((r) => (!org || r.orgId === org) && (!dev || r.deviceId === dev) && (!vendor || r.vendor === vendor)), r = states.length ? all.filter((x) => states.includes(x.state)) : all;
    const limit = num(q.get('limit'), 50, 200), offset = from0(q.get('offset'));
    const summary = ['huntress', 'sentinelone'].map((v) => { const own = all.filter((x) => x.vendor === v); return { vendor: v, total: own.length, counts: Object.fromEntries(CSTATES.map((s) => [s, own.filter((x) => x.state === s).length])) }; }).filter((s) => s.total > 0);
    return { summary, data: r.slice(offset, offset + limit), pagination: { limit, offset, total: r.length } };
  },

  'GET /logs/queries': () => ({ data: QUERIES }),
  'POST /logs/search': searchLogs,

  'GET /ticket-imports/modules': () => ({ data: [{ id: 'zammad', label: 'Zammad', optionsSchema: null }] }),
  'GET /ticket-imports/sources': () => ({ data: SOURCES }),
  'GET /ticket-imports/sources/:id': (_u, _b, id) => ({ data: detail(sourceOf(id)) }),
  'GET /ticket-imports/sources/:id/runs': (_u, _b, id) => ({ data: RUNS.filter((r) => r.sourceId === id) }),
  'POST /ticket-imports/sources/:id/preflight': () => ({
    data: {
      connect: { identity: { key: '3', name: 'Import Example', email: 'import@example.com' }, permissions: ['ticket.agent'], warnings: [{ code: 'group_inactive', detail: 'Former team North' }], clockSkewMs: 420, sourceVersion: '6.4.1' },
      catalog: {
        orgs: SRC_ORGS, groups: GROUPS.map((name, i) => ({ key: String(i + 1), name, active: i < 16, readable: true })), priorities: ['1 low', '2 normal', '3 high'].map((name, i) => ({ key: String(i + 1), name })),
        states: ['new', 'open', 'pending reminder', 'closed', 'merged', 'pending close', 'waiting for supplier', 'on site'].map((name, i) => ({ key: String(i + 1), name })),
        attributes: [{ key: 'asset_number', name: 'Asset number' }, { key: 'cost_center', name: 'Cost center' }], counts: { users: 3400, invalidRows: 4 },
      },
      objectStorage: { configured: true },
    },
  }),
  'PUT /ticket-imports/sources/:id/mappings': (_u, b, id) => { const d = detail(sourceOf(id)); return { data: { ...d, options: b?.options ?? d.options, mappings: { orgs: b?.orgs ?? d.mappings.orgs, categories: b?.categories ?? d.mappings.categories } } }; },
  'GET /ticket-imports/runs/:id': (_u, _b, id) => ({ data: RUNS.find((r) => r.id === id) ?? RUNS[0] }),
  'GET /ticket-imports/runs/:id/issues': (u) => { const k = u.searchParams.get('kind'); return after(k ? ISSUES.filter((i) => i.kind === k) : ISSUES, u, 'id'); },
  'GET /ticket-imports/sources/:id/created-contacts': (u, _b, id) => after(id === SOURCES[0]!.id ? MADE : [], u, 'contactId'),
  'POST /ticket-imports/sources/:id/source-users/resolve': (_u, b) => ({ data: Object.fromEntries(((b?.keys ?? []) as string[]).map((k) => { const i = Number(k) || 0; return [k, { name: personName(i), email: `requester${i}@example.com` }]; })) }),
  'GET /migration-windows': () => ({ data: WINDOWS }),
  'GET /ticket-categories': () => ({ data: CATS }),

  'GET /access-reviews': () => ({ data: REVIEWS }),
  'GET /access-reviews/:id': reviewOf,

  'GET /orgs/sites': (u) => list(ALLSITES, u, ['name']),
  'GET /orgs/organizations/:id/contacts': contactPage,
  'GET /orgs/organizations/:id/portal-users': (_u, _b, id) => ({ ...at('GET /orgs/organizations/:id/portal-users'), data: logins(id) }),
  'GET /orgs/:id/users': (_u, _b, id) => ({ data: orgUsers(id) }),
};
