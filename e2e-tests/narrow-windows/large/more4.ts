// Security pages of the large company: user risk, CIS, DNS, peripherals, sensitive data, EDR, trends.
// Lists page exactly as apps/api/src/routes do (limit, largest page, total, order).
import { ID, NOW } from '../names';
import { DEVICES, ORGS, USERS, ago, gid, pick } from './answers';

type Row = any;
const lazy = <T,>(make: () => T) => { let v: T | undefined; return () => (v ??= make()); };
/** A number from a row and a purpose, so that two columns do not move together. */
const h = (n: number, k: number) => { let x = Math.imul(n + 1, 0x9e3779b1) ^ Math.imul(k + 1, 0x85ebca6b); x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d); x = Math.imul(x ^ (x >>> 12), 0x297a2d39); return (x ^ (x >>> 15)) >>> 0; };
const LC = (v: unknown) => String(v ?? '').toLowerCase();
const num = (u: URL, k: string): number | undefined => { const v = u.searchParams.get(k); return v === null || v === '' || Number.isNaN(Number(v)) ? undefined : Number(v); };
const cap = (u: URL, def: number, max: number) => Math.min(max, Math.max(1, Math.floor(num(u, 'limit') ?? def)));
/** The rows of the organization asked for, with the partner-wide ones. */
const own = (rows: Row[], u: URL): Row[] => { const o = u.searchParams.get('orgId'); return o ? rows.filter((r) => r.orgId === o || r.orgId === null) : rows; };
const only = (rows: Row[], u: URL, fields: Record<string, string>): Row[] => Object.entries(fields).reduce((r, [param, field]) => { const v = u.searchParams.get(param); return v ? r.filter((x) => String(x[field]) === v) : r; }, rows);
const find = (rows: Row[], u: URL, keys: string[], param = 'search'): Row[] => { const s = LC(u.searchParams.get(param)).trim(); return s ? rows.filter((r) => keys.some((k) => LC(r[k]).includes(s))) : rows; };
const byOffset = (rows: Row[], u: URL, def: number, max: number) => { const limit = cap(u, def, max), offset = Math.max(0, num(u, 'offset') ?? 0); return { data: rows.slice(offset, offset + limit), pagination: { limit, offset, total: rows.length } }; };
const byPage = (rows: Row[], u: URL, def: number, max: number) => { const limit = cap(u, def, max), page = Math.max(1, num(u, 'page') ?? 1); return { data: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / limit)) } }; };
const newest = (rows: Row[], key: string): Row[] => rows.sort((a, b) => (a[key] < b[key] ? 1 : a[key] > b[key] ? -1 : 0));
const tally = (rows: Row[], key: string): Record<string, number> => { const out: Record<string, number> = {}; for (const r of rows) out[r[key]] = (out[r[key]] ?? 0) + 1; return out; };

const DEV: Row[] = (DEVICES as Row[]).map((d) => ({ ...d.common, osType: d.legacy.osType }));
const OWNERS: Row[] = ORGS as Row[];
const STAFF: Row[] = USERS as Row[];
const devicesOf = lazy(() => { const m = new Map<string, Row[]>(); for (const d of DEV) { const a = m.get(d.orgId); if (a) a.push(d); else m.set(d.orgId, [d]); } return m; });
const fleet = (u: URL): Row[] => { const o = u.searchParams.get('orgId'); return o ? devicesOf().get(o) ?? [] : DEV; };

// ---------------------------------------------------------------- user risk
const FIRST = ['Alex', 'Robin', 'Sam', 'Kim', 'Jamie', 'Taylor', 'Casey', 'Jordan', 'Morgan', 'Riley', 'Avery', 'Quinn', 'Rowan', 'Skyler', 'Dana', 'Jules'];
const LAST = ['Example', 'Sample', 'Muster', 'Placeholder', 'Specimen', 'Template', 'Demo', 'Testcase', 'Mockup', 'Draft', 'Pattern', 'Model'];
const FACTORS = ['mfaRisk', 'authFailureRisk', 'sessionAnomalyRisk', 'threatExposureRisk', 'softwareViolationRisk', 'deviceSecurityRisk', 'staleAccessRisk', 'recentImpactRisk'];
const PEOPLE = lazy((): Row[] => Array.from({ length: 1800 }, (_, i) => {
  const score = i < 42 ? 99 - Math.floor(i / 3) : i < 190 ? 84 - Math.floor((i - 42) / 10) : i < 640 ? 69 - Math.floor((i - 190) / 23) : Math.max(2, 49 - Math.floor((i - 640) / 24));
  const first = pick(FIRST, h(i, 1)), last = pick(LAST, h(i, 2));
  return {
    orgId: OWNERS[i % 200].id, userId: gid(2, 800000 + i), userName: `${first} ${last}`, userEmail: `${LC(first)}.${LC(last)}${i}@example.com`, score,
    trendDirection: pick(['up', 'down', 'stable', 'stable', null], h(i, 3)), calculatedAt: ago(40 + (i % 50)),
    factors: Object.fromEntries(FACTORS.map((f, n) => [f, Math.max(0, Math.min(100, score + (h(i, 10 + n) % 50) - 25))])),
    judgement: i % 23 === 5 ? { outcome: i % 2 ? 'true_positive' : 'false_positive', score, judgedAt: ago(2000 + i), judgedBy: STAFF[i % 60].name, outdated: i % 3 === 0 } : null,
  };
}));
const riskPolicy = (orgId: string) => ({
  orgId, weights: { mfaRisk: 0.14, authFailureRisk: 0.2, sessionAnomalyRisk: 0.1, threatExposureRisk: 0.2, softwareViolationRisk: 0.15, deviceSecurityRisk: 0.1, staleAccessRisk: 0.06, recentImpactRisk: 0.05 },
  thresholds: { medium: 50, high: 70, critical: 85, spikeDelta: 15, autoAssignTrainingAtOrAbove: 80 },
  interventions: { autoAssignTraining: false, trainingModuleId: 'security-awareness-baseline', notifyOnHighRisk: true, notifyOnRiskSpike: true }, updatedAt: ago(40000), updatedBy: null,
});
const RISK_EVENTS = [['auth_failure_burst', 'high', 12, '14 failed sign-ins within 10 minutes'], ['remote_session_burst', 'medium', 6, '9 remote sessions within one hour'], ['privilege_elevation_burst', 'high', 10, '6 elevation requests within one hour'], ['auth.login.new_geography', 'medium', 8, 'Signed in from a country not seen before'], ['script.off_hours_mass_execution', 'critical', 15, 'A script was run on 48 devices at night'], ['training_assigned', 'low', 0, 'Security awareness training was assigned']] as const;

// ---------------------------------------------------------------- CIS
const OS = ['windows', 'macos', 'linux'] as const;
const BENCH: Record<string, [string, string]> = { windows: ['Windows 11', '4.0.0'], macos: ['macOS 15', '1.1.0'], linux: ['Ubuntu 24.04', '1.0.0'] };
const CHECKS: Record<string, [string, string, string][]> = {
  windows: [['1.1.1', 'Ensure "Enforce password history" is set to 24 or more passwords', 'medium'], ['1.1.4', 'Ensure "Minimum password length" is set to 14 or more characters', 'high'], ['1.2.2', 'Ensure "Account lockout threshold" is set to 5 or fewer attempts', 'high'], ['2.3.1.1', 'Ensure "Accounts: Guest account status" is set to Disabled', 'critical'], ['2.3.7.4', 'Ensure the inactivity limit is set to 900 or fewer seconds', 'medium'], ['9.1.1', 'Ensure the firewall state of the domain profile is On', 'critical'], ['9.3.1', 'Ensure the firewall state of the public profile is On', 'critical'], ['17.5.1', 'Ensure "Audit Account Lockout" includes Failure', 'low'], ['18.4.2', 'Ensure the SMB v1 client driver is set to disabled', 'high'], ['18.9.5.1', 'Ensure "Turn On Virtualization Based Security" is set to Enabled', 'medium'], ['18.10.9.1', 'Ensure the system drive requires a start-up key', 'medium'], ['18.10.93.2', 'Ensure "Configure Automatic Updates" is set to Enabled', 'high']],
  macos: [['1.1', 'Ensure all software from the vendor is current', 'high'], ['2.2.1', 'Ensure the firewall is enabled', 'critical'], ['2.3.3', 'Ensure file sharing is disabled', 'medium'], ['2.6.6', 'Ensure disk encryption is enabled', 'critical'], ['2.11.1', 'Ensure the screen locks after 20 minutes or less', 'medium'], ['5.2.2', 'Ensure the password length is at least 15', 'high'], ['5.8', 'Ensure a sign-in banner exists', 'low'], ['6.1.1', 'Ensure file name extensions are shown', 'low']],
  linux: [['1.1.1.1', 'Ensure the cramfs kernel module is not available', 'low'], ['1.3.1', 'Ensure mandatory access control is installed', 'high'], ['2.1.1', 'Ensure autofs services are not in use', 'medium'], ['4.1.3', 'Ensure the firewall service is enabled', 'critical'], ['5.1.20', 'Ensure remote root sign-in is disabled', 'critical'], ['5.3.3', 'Ensure the lockout for failed password attempts is configured', 'high'], ['6.1.2', 'Ensure the journal is written to persistent storage', 'medium'], ['7.1.1', 'Ensure the permissions on /etc/passwd are configured', 'high']],
};
const BASELINES = lazy((): Row[] => newest(Array.from({ length: 260 }, (_, i) => {
  // 60 for every organization, then one for each of the 200; those are named alike.
  const wide = i < 60, osType = OS[i % 3], [label, benchmarkVersion] = BENCH[osType], level = pick(['l1', 'l1', 'l2', 'custom'], wide ? Math.floor(i / 3) : h(i, 1)) as string;
  const on = i % 11 !== 10, status = !on ? 'not_scheduled' : i % 13 === 4 ? 'reapproval_required' : i % 17 === 5 ? 'legacy_grandfathered' : 'approved';
  return {
    id: gid(2, 802000 + i), orgId: wide ? null : OWNERS[i - 60].id, partnerId: wide ? ID.partner : null, name: wide && i >= 3 ? `CIS ${label} ${level === 'custom' ? 'custom' : level.toUpperCase()} - wave ${Math.floor(i / 3)}` : `CIS ${label} ${level === 'custom' ? 'custom' : level.toUpperCase()}`,
    osType, benchmarkVersion, level, customExclusions: level === 'custom' ? [CHECKS[osType][0][0]] : [], scanSchedule: { enabled: on, intervalHours: 24, nextScanAt: on ? new Date(Date.parse(NOW) + (60 + i * 3) * 60000).toISOString() : null }, isActive: i % 19 !== 18, createdBy: STAFF[i % 60].id,
    scheduleApproval: { status, reason: status === 'reapproval_required' ? 'baseline_changed' : null, approvedBy: status === 'approved' ? STAFF[i % 60].id : null, approverName: status === 'approved' ? STAFF[i % 60].name : null, approvedAt: status === 'approved' ? ago(30000 + i) : null },
    createdAt: ago(90000 + i * 7), updatedAt: ago(100 + (h(i, 2) % 60000)),
  };
}), 'updatedAt'));
const RESULTS = lazy((): Row[] => {
  const wide = (os: string) => BASELINES().filter((b) => b.orgId === null && b.osType === os).sort((a, b) => (a.id < b.id ? -1 : 1));
  const shared: Record<string, Row[]> = { windows: wide('windows'), macos: wide('macos'), linux: wide('linux') }, mine = new Map<string, Row>(BASELINES().filter((b) => b.orgId).map((b): [string, Row] => [b.orgId, b]));
  return newest(DEV.slice(0, 4800).map((d, i) => {
    const os = d.osType as string, o = mine.get(d.orgId);
    // Most devices are measured against the standard of their system, some against a later wave.
    const b = o && o.osType === os && h(i, 1) % 3 ? o : h(i, 2) % 5 ? shared[os][0] : pick(shared[os], h(i, 3)) as Row;
    const unmeasured = h(i, 4) % 37 === 0, checkedAt = ago(20 + (h(i, 5) % 1440));
    const findings = unmeasured ? [] : CHECKS[os].map(([checkId, title, severity], n) => { const bad = h(i, 20 + n) % (4 + (n % 4)) === 0; return { checkId, title, severity, status: bad ? 'fail' : 'pass', message: bad ? 'The value on the device differs from the benchmark.' : 'The value matches the benchmark.' }; });
    const failed = findings.filter((f) => f.status === 'fail').length, total = findings.length;
    return {
      orgId: d.orgId, checkedAt, score: unmeasured ? null : Math.round(((total - failed) / total) * 100),
      result: { id: gid(2, 810000 + i), orgId: d.orgId, deviceId: d.id, baselineId: b.id, checkedAt, totalChecks: total, passedChecks: total - failed, failedChecks: failed, score: unmeasured ? null : Math.round(((total - failed) / total) * 100), scanFailure: unmeasured ? { kind: 'failed', reason: 'The device did not answer within 10 minutes.' } : null, findings, summary: {}, createdAt: checkedAt },
      baseline: b, device: { id: d.id, hostname: d.hostname, displayName: null, osType: os, status: d.status },
    };
  }), 'checkedAt');
});
const cisRows = (u: URL) => {
  const q = u.searchParams, base = q.get('baselineId'), os = q.get('osType'), s = LC(q.get('search')).trim(), lo = num(u, 'minScore'), hi = num(u, 'maxScore');
  let r = own(RESULTS(), u).filter((x) => (!base || x.baseline.id === base) && (!os || x.baseline.osType === os) && (!s || LC(x.device.hostname).includes(s) || LC(x.baseline.name).includes(s)));
  if (lo !== undefined || hi !== undefined) r = r.filter((x) => x.score !== null && x.score >= (lo ?? 0) && x.score <= (hi ?? 100));
  return q.get('sort') === 'score' ? [...r].sort((a, b) => (a.score ?? 101) - (b.score ?? 101)) : r;
};
const FIXES = lazy((): Row[] => {
  const failing = RESULTS().filter((x) => x.result.failedChecks > 0);
  return Array.from({ length: 600 }, (_, i) => {
    const x = failing[(i * 5) % failing.length], f = x.result.findings.filter((y: Row) => y.status === 'fail')[0], by = STAFF[h(i, 1) % 60], ok = STAFF[h(i, 2) % 60];
    const status = i < 90 ? 'pending_approval' : pick(['completed', 'completed', 'completed', 'failed', 'queued', 'in_progress', 'cancelled'], h(i, 3)) as string;
    const approvalStatus = status === 'pending_approval' ? 'pending' : status === 'cancelled' ? 'rejected' : 'approved', at = ago(30 + i * 55), done = status === 'completed' || status === 'failed';
    return {
      id: gid(2, 815000 + i), orgId: x.orgId, deviceId: x.device.id, baselineId: x.baseline.id, baselineResultId: x.result.id, checkId: f.checkId, action: 'apply', status, approvalStatus, requestedBy: by.id, approvedBy: approvalStatus === 'pending' ? null : ok.id, approvedAt: approvalStatus === 'pending' ? null : at, approvalNote: null,
      beforeState: done ? { value: 'not set' } : null, afterState: status === 'completed' ? { value: 'as in the benchmark' } : null, rollbackHint: done ? 'Set the former value again.' : null, details: status === 'failed' ? { error: 'Access to the setting was refused.' } : { reason: 'Quarterly hardening' }, createdAt: at, executedAt: done ? at : null,
      deviceHostname: x.device.hostname, deviceDisplayName: null, approverName: approvalStatus === 'pending' ? null : ok.name, baselineName: x.baseline.name,
    };
  });
});

// ---------------------------------------------------------------- DNS
const PROVIDERS = ['umbrella', 'cloudflare', 'dnsfilter', 'pihole', 'opendns', 'quad9', 'adguard_home'];
const DNS_NAMES = ['DNS filter', 'DNS filter', 'DNS filter', 'Head office DNS', 'Roaming clients'];
const LINKS = lazy((): Row[] => Array.from({ length: 150 }, (_, i) => {
  const st = pick(['success', 'success', 'success', 'success', 'error', 'success', 'partial', 'success', 'truncated', 'success'], h(i, 1)) as string, provider = pick(PROVIDERS, h(i, 2)), at = ago(5000 + i * 90);
  return { id: gid(2, 816000 + i), orgId: OWNERS[i].id, provider, name: pick(DNS_NAMES, h(i, 3)), description: null, config: { retentionDays: 90, storeAllowedTraffic: i % 3 === 0 }, isActive: i % 21 !== 20, lastSync: i === 7 ? null : ago(4 + (i % 50)), lastSyncStatus: i === 7 ? null : st, lastSyncError: st === 'error' && i !== 7 ? 'The provider refused the key (401).' : st === 'truncated' ? 'Some records are past the paging limit of the provider.' : null, totalEventsProcessed: 400 + (h(i, 4) % 9000), createdAt: at, updatedAt: at };
}));
const DOMAINS = Array.from({ length: 120 }, (_, i) => `${pick(['ads', 'track', 'cdn', 'login', 'update', 'files', 'stream', 'games', 'social', 'mail'], i)}${Math.floor(i / 10) + 1}.${i % 2 ? 'example.org' : 'example.com'}`);
const DNS_KINDS = ['adware', 'spam', 'malware', 'phishing', 'unknown', 'botnet', 'streaming', 'gambling', 'social_media', 'phishing', 'cryptomining', 'adult_content', 'ransomware'];
const LISTS = lazy((): Row[] => Array.from({ length: 240 }, (_, i) => {
  const l = LINKS()[(i * 7) % 150], type = h(i, 1) % 4 ? 'blocklist' : 'allowlist', syncStatus = pick(['synced', 'synced', 'synced', 'synced', 'pending', 'error', 'synced'], h(i, 2)) as string, at = ago(700 + i * 130);
  return { id: gid(2, 817000 + i), orgId: l.orgId, integrationId: l.id, integrationName: l.name, provider: l.provider, name: type === 'blocklist' ? pick(['Blocked sites', 'Blocked sites', 'Streaming off', 'Advertising off'], h(i, 3)) : pick(['Allowed sites', 'Business partners'], h(i, 3)), description: null, type,
    domains: Array.from({ length: 1 + (h(i, 4) % (i % 30 ? 24 : 180)) }, (_x, n) => ({ domain: `site${n + 1}.${type === 'blocklist' ? 'example.com' : 'example.org'}`, reason: null, addedAt: at, addedBy: STAFF[i % 60].id })), categories: [], syncStatus, lastSynced: syncStatus === 'pending' ? null : ago(20 + (i % 300)), syncError: syncStatus === 'error' ? 'The provider did not accept the list.' : null, isActive: true, createdAt: at, updatedAt: at };
}));
// 200,000 events over 90 days. None is kept: each is worked out from its number, the newest is 0.
const EVENTS = 200000, STEP = (90 * 1440) / EVENTS;
const eventKey = (i: number) => { const l = LINKS()[h(i, 1) % 6 ? h(i, 2) % 150 : 0], kind = h(i, 3) % 20; const ds = devicesOf().get(l.orgId)!; const spread = h(i, 4) % 120; const d = Math.floor((spread * (h(i, 5) % 120)) / 120);
  return { link: l, action: kind < 15 ? 'blocked' : kind < 18 ? 'allowed' : 'redirected', d, domain: DOMAINS[d], category: kind >= 15 && kind < 18 ? null : DNS_KINDS[d % DNS_KINDS.length], device: ds[h(i, 6) % Math.min(ds.length, 40)] }; };
type Key = ReturnType<typeof eventKey>;
function* events(u: URL, from = 0, withAction = true): Generator<[number, Key]> {
  const q = u.searchParams, org = q.get('orgId'), link = q.get('integrationId'), act = withAction ? q.get('action') : null, cat = q.get('category'), dev = q.get('deviceId'), dom = LC(q.get('domain')).trim();
  const now = Date.parse(NOW), age = (k: string, other: number) => { const v = Date.parse(q.get(k) ?? ''); return Number.isNaN(v) ? other : (now - v) / 60000; };
  const last = Math.min(EVENTS - 1, Math.floor(age('start', 7 * 1440) / STEP));
  for (let i = Math.max(from, Math.ceil(age('end', 0) / STEP), 0); i <= last; i++) { const e = eventKey(i); if ((!org || e.link.orgId === org) && (!link || e.link.id === link) && (!act || e.action === act) && (!cat || e.category === cat) && (!dev || e.device.id === dev) && (!dom || e.domain.includes(dom))) yield [i, e]; }
}
const eventRow = (i: number, e: Key) => ({
  id: `2d000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, orgId: e.link.orgId, integrationId: e.link.id, deviceId: e.device.id, timestamp: ago(i * STEP), domain: e.domain, queryType: pick(['A', 'AAAA', 'HTTPS'], h(i, 7)), action: e.action, category: e.category, threatType: null,
  sourceIp: `192.0.2.${1 + (h(i, 8) % 250)}`, sourceHostname: e.device.hostname, providerEventId: `evt-${i}`, metadata: {}, deviceHostname: e.device.hostname, deviceDisplayName: null,
});
const top = (m: Map<string, Row>, n: number, by = 'count') => [...m.values()].sort((a, b) => b[by] - a[by]).slice(0, n);
const bump = (m: Map<string, Row>, key: string, make: () => Row, by = 'count') => { let r = m.get(key); if (!r) m.set(key, (r = { ...make(), [by]: 0 })); r[by]++; return r; };
const windowOf = (u: URL) => ({ start: u.searchParams.get('start') ?? ago(7 * 1440), end: u.searchParams.get('end') });

// ---------------------------------------------------------------- peripherals
const CLASSES = ['storage', 'storage', 'all_usb', 'bluetooth', 'thunderbolt'], MAKERS = ['Example Storage', 'Sample Devices', 'Muster Elektronik', 'Demo Peripherals', 'Placeholder Audio'];
const PER_NAME = ['USB storage', 'USB storage', 'No memory sticks', 'Bluetooth devices', 'Docking stations', 'Read only storage'];
const RULES = lazy((): Row[] => newest(Array.from({ length: 620 }, (_, i) => {
  const wide = i % 31 === 0, org = OWNERS[i % 200], targetType = wide ? 'organization' : pick(['organization', 'organization', 'organization', 'site', 'device'], h(i, 1)) as string, ds = devicesOf().get(org.id)!, at = ago(3000 + (h(i, 2) % 200000));
  return { id: gid(2, 820000 + i), orgId: wide ? null : org.id, partnerId: wide ? ID.partner : null, name: wide ? `Standard for every customer ${i / 31 + 1}` : pick(PER_NAME, h(i, 3)), deviceClass: pick(CLASSES, h(i, 4)), action: pick(['block', 'block', 'read_only', 'alert', 'allow'], h(i, 5)), targetType, priority: 10 + (i % 90),
    targetIds: targetType === 'site' ? { siteIds: [ds[0].siteId] } : targetType === 'device' ? { deviceIds: ds.slice(0, 3).map((d) => d.id) } : {}, exceptions: Array.from({ length: h(i, 6) % 4 }, (_x, n) => ({ vendor: pick(MAKERS, i + n), product: 'Backup drive', serialNumber: `SN-${7000 + i * 4 + n}`, allow: true, reason: 'Approved for backup', expiresAt: null })), isActive: h(i, 7) % 6 !== 0, createdBy: STAFF[i % 60].id, createdAt: at, updatedAt: at };
}), 'updatedAt'));
const PLUGS = lazy((): Row[] => {
  const mine = new Map<string, Row>(); for (const p of RULES()) if (p.orgId && p.isActive && !mine.has(p.orgId)) mine.set(p.orgId, p);
  return Array.from({ length: 9000 }, (_, i) => {
    const d = DEV[h(i, 1) % 5000], eventType = pick(['connected', 'connected', 'disconnected', 'blocked', 'blocked', 'mounted_read_only', 'policy_override'], h(i, 2)) as string, p = eventType === 'connected' || eventType === 'disconnected' ? null : mine.get(d.orgId) ?? null, at = ago(i * 1.5);
    return { id: gid(2, 821000 + i), orgId: d.orgId, deviceId: d.id, policyId: p?.id ?? null, sourceEventId: `plug-${i}`, eventType, peripheralType: h(i, 3) % 5 ? 'usb' : 'bluetooth', vendor: i % 40 === 39 ? null : pick(MAKERS, h(i, 4)), product: pick(['Memory stick 64 GB', 'External drive 2 TB', 'Headset', 'Phone', 'Card reader'], h(i, 5)), serialNumber: i % 9 ? `SN-${100000 + (h(i, 6) % 90000)}` : null, details: {}, occurredAt: at, createdAt: at, deviceName: d.hostname, policyName: p?.name ?? null };
  });
});

// ---------------------------------------------------------------- sensitive data
const KINDS = ['pii', 'pii', 'pii', 'credential', 'credential', 'financial', 'pci', 'phi'];
const PATTERN: Record<string, string> = { pii: 'national_id', credential: 'password_in_file', financial: 'iban', pci: 'card_number', phi: 'medical_record_number' };
const SCAN_RULES = lazy((): Row[] => newest(Array.from({ length: 90 }, (_, i) => {
  const wide = i % 9 === 0, type = pick(['manual', 'interval', 'cron'], i) as string, at = ago(9000 + i * 400);
  return { id: gid(2, 861000 + i), orgId: wide ? null : OWNERS[(i * 3) % 200].id, partnerId: wide ? ID.partner : null, name: wide ? `Every customer, monthly ${i / 9 + 1}` : pick(['Card data', 'Passwords in files', 'Personal data', 'Personal data'], i), scope: {}, detectionClasses: pick([['pci', 'financial'], ['credential'], ['pii', 'phi'], ['credential', 'pci', 'phi', 'pii', 'financial']], i),
    schedule: type === 'manual' ? null : { enabled: i % 10 !== 9, type, ...(type === 'interval' ? { intervalMinutes: 1440 } : { cron: '0 2 * * 0', timezone: 'Europe/Berlin' }) }, isActive: i % 8 !== 7, createdBy: STAFF[i % 60].id, createdAt: at, updatedAt: at };
}), 'createdAt'));
/** 450 scans of 450 devices, so the 30,000 findings are on the devices that were scanned. */
const SCANS = lazy((): Row[] => Array.from({ length: 450 }, (_, i) => {
  const d = DEV[(i * 11 + 200) % 5000], status = i < 4 ? 'queued' : i < 10 ? 'running' : i % 15 === 11 ? 'failed' : 'completed', at = ago(6 + i * 95), rule = i % 3 ? null : SCAN_RULES().find((p) => p.orgId === null) ?? null;
  return { id: gid(2, 860000 + i), orgId: d.orgId, deviceId: d.id, deviceName: d.hostname, policyId: rule?.id ?? null, status, startedAt: status === 'queued' ? null : at, completedAt: status === 'completed' || status === 'failed' ? ago(i * 95 - 4) : null, createdAt: at };
}));
const PATHS = ['C:\\Users\\Public\\Documents\\export', 'C:\\Shares\\Accounting\\payments', 'C:\\Users\\j.doe\\Desktop\\old-list', 'C:\\Shares\\Human Resources\\Applications 2025\\Interview notes and contracts\\contact-details-final-version', 'D:\\Backup\\scan'];
const FINDINGS = lazy((): Row[] => {
  const done = SCANS().filter((s) => s.status === 'completed');
  return newest(Array.from({ length: 30000 }, (_, i) => {
    const s = done[i % done.length], dataType = pick(KINDS, h(i, 1)) as string, status = pick(['open', 'open', 'open', 'open', 'open', 'remediated', 'remediated', 'accepted', 'false_positive'], h(i, 2)) as string, fixedAt = status === 'remediated' ? ago(20 + (h(i, 3) % 40000)) : null;
    return { id: gid(2, 830000 + i), orgId: s.orgId, deviceId: s.deviceId, deviceName: s.deviceName, scanId: s.id, filePath: `${pick(PATHS, h(i, 4))}-${i}.${pick(['xlsx', 'csv', 'txt', 'docx'], h(i, 5))}`, dataType, patternId: PATTERN[dataType], matchCount: 1 + (h(i, 6) % 420), risk: pick(['critical', 'high', 'high', 'medium', 'medium', 'medium', 'low', 'low'], h(i, 7)), confidence: 0.6 + (h(i, 8) % 40) / 100,
      fileOwner: 'j.doe', fileModifiedAt: ago(50000 + i), firstSeenAt: s.completedAt, lastSeenAt: s.completedAt, occurrenceCount: 1, status, remediationAction: status === 'remediated' ? 'quarantine' : status === 'accepted' ? 'accept_risk' : status === 'false_positive' ? 'false_positive' : null, remediationMetadata: null, remediatedAt: fixedAt, createdAt: s.completedAt };
  }), 'lastSeenAt');
});
const scanCounts = lazy(() => { const m = new Map<string, Row>(); for (const f of FINDINGS()) { let c = m.get(f.scanId); if (!c) m.set(f.scanId, (c = { total: 0, byRisk: {}, byStatus: {} })); c.total++; c.byRisk[f.risk] = (c.byRisk[f.risk] ?? 0) + 1; c.byStatus[f.status] = (c.byStatus[f.status] ?? 0) + 1; } return m; });
const scanRow = (s: Row, i = 0): Row => { const findings = scanCounts().get(s.id) ?? { total: 0, byRisk: {}, byStatus: {} }; return { ...s, summary: { findings, agentSummary: s.status === 'completed' ? { filesScanned: 20000 + (h(i, 1) % 400000), filesSkipped: h(i, 2) % 900, timedOut: false, partial: i % 40 === 39, errors: [] } : null, ...(s.status === 'failed' ? { dispatch: { error: 'The device went offline.' } } : {}), commandStatus: s.status } }; };

// ---------------------------------------------------------------- EDR
const THREATS = ['EICAR-Test-File', 'Example.Trojan.Generic', 'Sample.Ransom.Demo', 'Example.Miner.A', 'Sample.Keylogger.B', 'Example.Adware.Bundle', 'Suspicious script in a document'];
const SEVERE = ['critical', 'high', 'high', 'medium', 'medium', 'medium', 'low'];
const S1 = lazy((): Row[] => Array.from({ length: 2500 }, (_, i) => {
  const d = DEV[h(i, 1) % 5000], known = i % 50 !== 49, status = i < 12 ? 'active' : pick(['active', 'in_progress', 'quarantined', 'quarantined', 'resolved', 'resolved', 'resolved', 'resolved'], h(i, 2)) as string, at = ago(25 + i * 50), threatName = pick(THREATS, h(i, 3));
  return { id: gid(2, 862000 + i), s1ThreatId: `18${String(4000000000 + i * 977)}`, orgId: d.orgId, integrationId: gid(2, 899000), deviceId: known ? d.id : null, deviceName: known ? d.hostname : null, deviceDisplayName: null, threatName, classification: pick(['Malware', 'Ransomware', 'Cryptominer', 'PUA'], h(i, 3)), severity: pick(SEVERE, h(i, 4)), status, processName: 'sample.exe', filePath: `C:\\Users\\j.doe\\Downloads\\sample-${i}.exe`, mitreTactics: [{ name: 'Execution' }, { name: 'Persistence' }], detectedAt: at, resolvedAt: status === 'resolved' ? ago(i * 50) : null, updatedAt: at, details: {}, integrationDisconnected: false };
}));
const HUNTRESS = lazy((): Row[] => Array.from({ length: 900 }, (_, i) => {
  const d = DEV[h(i, 1) % 5000], known = i % 25 !== 24, status = pick(['open', 'in_progress', 'resolved', 'resolved', 'resolved', 'dismissed'], h(i, 2)) as string, at = ago(90 + i * 140);
  return { id: gid(2, 865000 + i), orgId: d.orgId, integrationId: gid(2, 899001), deviceId: known ? d.id : null, deviceHostname: known ? d.hostname : null, deviceDisplayName: null, huntressIncidentId: String(700000 - i), severity: pick(SEVERE, h(i, 3)), category: pick(['malware', 'persistence', 'phishing', null], h(i, 4)), title: pick(['Unwanted program starts with the computer', 'Suspicious sign-in to a mailbox', 'Remote access tool found', 'Persistent foothold in a scheduled task'], h(i, 5)), description: 'A program that was not seen before starts with the computer.', recommendation: 'Remove the program and restart the computer.', status, reportedAt: at, resolvedAt: status === 'resolved' ? ago(i * 140) : null, details: {}, createdAt: at, updatedAt: at, integrationDisconnected: false };
}));
const OTHER: [string, string][] = [['example-edr', 'Example Endpoint Security'], ['sample-edr', 'Sample Defence Cloud']];
const DETECTIONS = lazy((): Row[] => Array.from({ length: 700 }, (_, i) => {
  const d = DEV[h(i, 1) % 5000], [provider, providerLabel] = OTHER[i % 3 ? 0 : 1], status = pick(['open', 'open', 'in_progress', 'mitigated', 'resolved', 'resolved', 'false_positive'], h(i, 2)) as string;
  return { id: gid(2, 867000 + i), connectionId: gid(2, 899010 + (i % 3 ? 0 : 1)), orgId: d.orgId, provider, providerLabel, vendorDetectionId: `DET-${90000 - i}`, vendorKind: 'detection', severity: pick(SEVERE, h(i, 3)), status, title: 'A file was stopped', category: 'malware', threatName: pick(THREATS, h(i, 4)), filePath: `C:\\Temp\\sample-${i}.exe`, processName: 'sample.exe', mitreTechniques: ['T1059', 'T1547'], detectedAt: ago(60 + i * 180), resolvedAt: status === 'resolved' ? ago(i * 180) : null, endpointId: gid(2, 868000 + i), breezeDeviceId: d.id, deviceName: d.hostname, deviceDisplayName: null, detached: false, promotedIncidentId: null };
}));
const isOpen = (d: Row) => ['open', 'in_progress', 'unknown'].includes(d.status);
const COVERAGE = { orgsWithEdr: 64, partial: true, notes: ['3 organizations of Example Endpoint Security have not been read for more than 24 hours.'] };
const connection = (n: number, name: string, extra: object) => ({ id: gid(2, 899000 + n), partnerId: ID.partner, name, isActive: true, lastSyncAt: ago(6), lastSyncStatus: 'success', lastSyncError: null, ...extra });
const between = (rows: Row[], u: URL, key: string) => { const a = Date.parse(u.searchParams.get('start') ?? ''), b = Date.parse(u.searchParams.get('end') ?? ''); return rows.filter((r) => { const t = Date.parse(r[key]); return (Number.isNaN(a) || t >= a) && (Number.isNaN(b) || t <= b); }); };

// ---------------------------------------------------------------- trends
const PARTS: [string, number, number][] = [['overall', 71, 1], ['antivirus', 88, 2], ['firewall', 91, 3], ['encryption', 64, 4], ['open_ports', 77, 5], ['password_policy', 58, 6], ['os_currency', 69, 7], ['admin_accounts', 52, 8], ['patch_compliance', 73, 9]];

export const more4: Record<string, (url: URL, body: any, id?: string) => unknown> = {
  // /security/user-risk
  'GET /user-risk/scores': (u) => {
    const lo = num(u, 'minScore') ?? 0, hi = num(u, 'maxScore') ?? 100, a = byPage(only(find(own(PEOPLE(), u).filter((p) => p.score >= lo && p.score <= hi), u, ['userName', 'userEmail']), u, { trendDirection: 'trendDirection' }), u, 25, 200), n = a.data.length;
    return { ...a, summary: { averageScore: n ? Math.round(a.data.reduce((s, p) => s + p.score, 0) / n) : 0, highRiskUsers: a.data.filter((p) => p.score >= 70).length, criticalRiskUsers: a.data.filter((p) => p.score >= 85).length } };
  },
  'GET /user-risk/evaluation': (u) => { const k = own(PEOPLE(), u).length / 1800; const n = (x: number) => Math.round(x * k); return { data: { windowDays: num(u, 'days') ?? 30, totalLabels: n(78), truePositives: n(61), falsePositives: n(78) - n(61), precision: n(78) ? Number((n(61) / n(78)).toFixed(4)) : null, trainingAssigned: n(214), trainingCompleted: n(131), trainingCompletionRate: n(214) ? Number((n(131) / n(214)).toFixed(4)) : null, riskSignals: n(3420), usersWithRiskSignals: n(612), repeatSignalUsers: n(233), repeatSignalRate: n(612) ? Number((n(233) / n(612)).toFixed(4)) : null } }; },
  'GET /user-risk/policy': (u) => ({ data: riskPolicy(u.searchParams.get('orgId') ?? ID.org) }),
  'GET /user-risk/users/:id': (_u, _b, id) => {
    const i = Math.max(0, PEOPLE().findIndex((p) => p.userId === id)), p = PEOPLE()[i], s = p.score as number, past = (n: number) => Math.max(0, Math.min(100, s - (n ? (h(i + n, 1) % 9) - 2 + Math.floor(n / 3) : 0)));
    return { data: {
      user: { id: p.userId, name: p.userName, email: p.userEmail, mfaEnabled: i % 3 !== 0, lastLoginAt: i % 17 ? ago(30 + i * 3) : null },
      latestScore: { score: s, factors: p.factors, trendDirection: p.trendDirection, calculatedAt: p.calculatedAt, deltaFromPrevious: s - past(1), severity: s >= 85 ? 'critical' : s >= 70 ? 'high' : s >= 50 ? 'medium' : 'low' },
      recentEvents: Array.from({ length: Math.min(100, s) }, (_, n) => { const e = pick(RISK_EVENTS, h(i + n, 2)); return { id: gid(2, 890000 + n), eventType: e[0], severity: e[1], scoreImpact: e[2], description: e[3], occurredAt: ago(50 + n * 410), details: null }; }),
      history: Array.from({ length: 30 }, (_, n) => ({ score: past(n), trendDirection: n % 4 ? 'stable' : 'up', calculatedAt: ago(40 + n * 1440) })), policy: riskPolicy(p.orgId), judgement: p.judgement,
    } };
  },

  // /cis-hardening
  'GET /cis/compliance': (u) => {
    const r = cisRows(u), on = r.filter((x) => x.baseline.isActive), ok = on.filter((x) => x.score !== null), count = (a: Row[]) => new Set(a.map((x) => x.device.id)).size, audited = count(ok), failing = count(ok.filter((x) => x.result.failedChecks > 0)), a = byOffset(r, u, 200, 500);
    return { data: a.data.map(({ result, baseline, device }) => ({ result, baseline, device })), summary: { devicesAudited: audited, averageScore: ok.length ? Math.round(ok.reduce((s, x) => s + x.score, 0) / ok.length) : null, failingDevices: failing, compliantDevices: audited - failing, scanFailedDevices: count(on.filter((x) => x.score === null)) }, pagination: a.pagination };
  },
  'GET /cis/baselines': (u) => { const on = u.searchParams.get('active'); return byOffset(find(only(own(BASELINES(), u), u, { osType: 'osType' }), u, ['name']).filter((b) => on === null || on === '' || String(b.isActive) === on), u, 100, 200); },
  'GET /cis/remediations': (u) => byOffset(find(only(own(FIXES(), u), u, { status: 'status', approvalStatus: 'approvalStatus', deviceId: 'deviceId', baselineId: 'baselineId' }), u, ['checkId', 'deviceHostname', 'baselineName']), u, 100, 200),
  'GET /cis/devices/:id/report': (_u, _b, id) => { const r = RESULTS().filter((x) => x.device.id === id), d = DEV.find((x) => x.id === id) ?? DEV[0]; return { device: { id: d.id, orgId: d.orgId, hostname: d.hostname, displayName: null, osType: d.osType, status: d.status }, reports: r.map(({ result, baseline }) => ({ result, baseline })) }; },

  // /dns-security
  'GET /dns-security/integrations': (u) => ({ data: own(LINKS(), u) }),
  'GET /dns-security/policies': (u) => ({ data: only(own(LISTS(), u), u, { integrationId: 'integrationId' }) }),
  'GET /dns-security/events': (u) => {
    const limit = cap(u, 100, 500), cursor = u.searchParams.get('cursor'), offset = cursor ? 0 : Math.max(0, num(u, 'offset') ?? 0), data: Row[] = []; let seen = 0, next: number | null = null;
    for (const [i, e] of events(u, cursor ? Number(cursor) || 0 : 0)) { if (seen >= offset && data.length < limit) data.push(eventRow(i, e)); else if (seen >= offset && next === null) { next = i; if (cursor) break; } if (++seen > 10000 && next !== null) break; }
    return { data, pagination: { limit, offset, total: cursor ? null : Math.min(seen, 10000), totalCapped: !cursor && seen > 10000, nextCursor: next === null ? null : String(next) }, window: windowOf(u) };
  },
  'GET /dns-security/stats': (u) => {
    const n = { blocked: 0, allowed: 0, redirected: 0 } as Record<string, number>, domains = new Map<string, Row>(), kinds = new Map<string, Row>(), devs = new Map<string, Row>(), topN = Math.min(100, num(u, 'topN') ?? 10);
    for (const [, e] of events(u)) { n[e.action]++; if (e.category) bump(kinds, e.category, () => ({ category: e.category })); if (e.action === 'blocked') { bump(domains, e.domain, () => ({ domain: e.domain, category: e.category })); bump(devs, e.device.id, () => ({ deviceId: e.device.id, hostname: e.device.hostname }), 'blockedCount'); } }
    // Some connections keep only what was blocked: a share of all queries would be wrong.
    return { summary: { totalQueries: n.blocked + n.allowed + n.redirected, blockedQueries: n.blocked, allowedQueries: n.allowed, redirectedQueries: n.redirected, blockedRate: null }, allowedTraffic: 'some', topBlockedDomains: top(domains, topN), topCategories: top(kinds, topN), topDevices: top(devs, topN, 'blockedCount'), source: 'raw' };
  },
  'GET /dns-security/top-blocked': (u) => {
    const m = new Map<string, Row>(), on = new Map<string, Set<string>>();
    for (const [, e] of events(u, 0, false)) if (e.action === 'blocked') { bump(m, e.domain, () => ({ domain: e.domain, category: e.category })); const s = on.get(e.domain); if (s) s.add(e.device.id); else on.set(e.domain, new Set([e.device.id])); }
    return { data: top(m, cap(u, 20, 100)).map((r) => ({ ...r, devices: on.get(r.domain)!.size })), source: 'raw' };
  },

  // /peripherals
  'GET /peripherals/policies': (u) => byOffset(only(own(RULES(), u), u, { deviceClass: 'deviceClass', action: 'action', isActive: 'isActive', targetType: 'targetType' }), u, 100, 500),
  'GET /peripherals/policies/:id': (_u, _b, id) => ({ data: RULES().find((p) => p.id === id) ?? RULES()[0] }),
  'GET /peripherals/activity': (u) => {
    const q = u.searchParams, start = Date.parse(q.get('start') ?? ago(1440)), end = Date.parse(q.get('end') ?? NOW), same = (k: string) => LC(q.get(k)).trim();
    let r = only(own(PLUGS(), u), u, { deviceId: 'deviceId', policyId: 'policyId', eventType: 'eventType', peripheralType: 'peripheralType' }).filter((e) => { const t = Date.parse(e.occurredAt); return t >= start && t <= end; });
    for (const k of ['vendor', 'product', 'serialNumber']) { const v = same(k); if (v) r = r.filter((e) => LC(e[k]) === v); }
    return byOffset(r, u, 200, 1000);
  },
  'GET /peripherals/devices/:id/effective': (_u, _b, id) => { const d = DEV.find((x) => x.id === id) ?? DEV[0]; return { data: RULES().filter((p) => p.isActive && (p.orgId === d.orgId || p.orgId === null) && p.targetType === 'organization').map((p) => ({ id: p.id, name: p.name, source: p.orgId ? 'organization' : 'partner', deviceClass: p.deviceClass, action: p.action, targetType: p.targetType, priority: p.priority })) }; },

  // /sensitive-data
  'GET /sensitive-data/dashboard': (u) => {
    const r = own(FINDINGS(), u), open = r.filter((f) => f.status === 'open'), now = Date.parse(NOW);
    return { data: { totals: { findings: r.length, open: open.length, criticalOpen: open.filter((f) => f.risk === 'critical').length, remediated24h: r.filter((f) => f.remediatedAt && now - Date.parse(f.remediatedAt) <= 86400000).length, averageOpenAgeHours: open.length ? Number((open.reduce((s, f) => s + (now - Date.parse(f.lastSeenAt)) / 3600000, 0) / open.length).toFixed(2)) : 0 }, byDataType: tally(r, 'dataType'), byRisk: tally(r, 'risk') } };
  },
  'GET /sensitive-data/report': (u) => byPage(find(only(own(FINDINGS(), u), u, { status: 'status', risk: 'risk', dataType: 'dataType', deviceId: 'deviceId', scanId: 'scanId' }), u, ['filePath', 'deviceName']), u, 50, 200),
  'GET /sensitive-data/scans': (u) => ({ data: own(SCANS(), u).slice(0, cap(u, 50, 200)).map(scanRow) }),
  'GET /sensitive-data/scans/:id': (_u, _b, id) => { const s = scanRow(SCANS().find((x) => x.id === id) ?? SCANS()[0]); return { data: { ...s, findings: s.summary.findings } }; },
  'GET /sensitive-data/policies': (u) => ({ data: own(SCAN_RULES(), u) }),

  // /security/edr
  'GET /edr/status': (u) => {
    const r = own(DETECTIONS(), u), n = fleet(u).length;
    return { data: { providers: OTHER.map(([provider, label], i) => { const endpoints = Math.round(n * (i ? 0.08 : 0.22)); return { provider, label, connectionId: gid(2, 899010 + i), connectionStatus: i ? 'reauth_required' : 'connected', tenantsMapped: i ? 18 : 46, tenantsUnmapped: i ? 2 : 7, tenantsStale: i ? 0 : 3, tenantsFailed: i, tenantsPending: 0, endpoints, linkedEndpoints: Math.round(endpoints * 0.96), unhealthyEndpoints: Math.round(endpoints * 0.03), openDetections: r.filter((d) => d.provider === provider && isOpen(d)).length, lastDetectionSyncAt: ago(i ? 3000 : 9) }; }), integrations: [{ integration: 'huntress', label: 'Huntress', orgs: u.searchParams.get('orgId') ? 1 : 120, agents: Math.round(n * 0.6) }, { integration: 'sentinelone', label: 'SentinelOne', orgs: u.searchParams.get('orgId') ? 1 : 200, agents: Math.round(n * 0.92) }], coverage: COVERAGE } };
  },
  'GET /edr/detections': (u) => {
    const q = u.searchParams, st = q.get('status') ?? 'open', sev = (q.get('severity') ?? '').split(',').filter(Boolean);
    const r = own(DETECTIONS(), u).filter((d) => (st === 'all' || (st === 'open' ? isOpen(d) : d.status === st)) && (!sev.length || sev.includes(d.severity)) && (!q.get('provider') || d.provider === q.get('provider')) && (!q.get('deviceId') || d.breezeDeviceId === q.get('deviceId')));
    return { ...byOffset(r, u, 50, 200), coverage: COVERAGE };
  },
  'GET /edr/security-agents/coverage': (u) => { const n = fleet(u).length, part = (x: number) => Math.round(n * x); return { summary: [['huntress', 0.6], ['sentinelone', 0.88]].map(([vendor, share]) => { const counts = { covered: part(share as number), gap: part(0.05), vendor_only: part(0.01), vendor_offline: part(0.02), mismatched_org: part(0.002), not_applicable: part(0.03), pending: part(0.004) }; return { vendor, total: Object.values(counts).reduce((a, b) => a + b, 0), counts }; }), data: [], pagination: { limit: cap(u, 50, 200), offset: 0, total: 0 } }; },
  'GET /s1/threats': (u) => byOffset(between(find(only(own(S1(), u), u, { status: 'status', severity: 'severity', deviceId: 'deviceId' }), u, ['threatName', 'processName', 'filePath']), u, 'detectedAt'), u, 100, 500),
  // As the route counts: "high or critical" is of all threats, the resolved ones as well.
  'GET /s1/status': (u) => { const r = own(S1(), u), totalAgents = Math.round(fleet(u).length * 0.92); return { integration: connection(0, 'SentinelOne', { managementUrl: 'https://edr.example.com' }), mapped: true, summary: { totalAgents, mappedDevices: Math.round(totalAgents * 0.97), infectedAgents: new Set(r.filter((t) => t.status === 'active' && t.deviceId).map((t) => t.deviceId)).size, activeThreats: r.filter((t) => t.status === 'active' || t.status === 'in_progress').length, highOrCriticalThreats: r.filter((t) => t.severity === 'high' || t.severity === 'critical').length, pendingActions: Math.min(14, r.length), reportedThreatCount: r.length } }; },
  'GET /huntress/incidents': (u) => { const a = byOffset(find(only(own(HUNTRESS(), u), u, { status: 'status', severity: 'severity', deviceId: 'deviceId' }), u, ['title']), u, 100, 500); return { data: a.data, total: a.pagination.total, limit: a.pagination.limit, offset: a.pagination.offset }; },
  'GET /huntress/status': (u) => {
    const r = own(HUNTRESS(), u), totalAgents = Math.round(fleet(u).length * 0.6), mappedAgents = Math.round(totalAgents * 0.95), groups = (k: string) => Object.entries(tally(r, k)).sort((a, b) => b[1] - a[1]).map(([v, count]) => ({ [k]: v, count }));
    return { integration: connection(1, 'Huntress', { lastSyncAgents: 3000, lastSyncIncidents: 900, lastSyncOrgs: 120 }), mapped: true, coverage: { totalAgents, mappedAgents, unmappedAgents: totalAgents - mappedAgents, offlineAgents: Math.round(totalAgents * 0.07) }, incidents: { open: r.filter((x) => x.status === 'open' || x.status === 'in_progress').length, bySeverity: groups('severity'), byStatus: groups('status') } };
  },

  // /security/trends
  'GET /security/trends': (u) => {
    const asked = u.searchParams.get('period'), period = asked === '7d' || asked === '90d' ? asked : '30d', days = parseInt(period, 10), org = u.searchParams.get('orgId'), k = org ? OWNERS.findIndex((o) => o.id === org) + 1 : 0;
    const dataPoints = Array.from({ length: days + 1 }, (_, i) => {
      const back = days - i, point: Record<string, string | number> = { timestamp: ago(back * 1440).slice(0, 10) };
      for (const [key, level, n] of PARTS) point[key] = Math.max(0, Math.min(100, Math.round(level + (k ? (h(k, n) % 24) - 14 : 0) - back * (n % 3 ? 0.09 : 0.03) + Math.sin((back + k) / (4 + n)) * (k ? 4 : 1.5))));
      point.vulnerability_management = Math.round((Number(point.open_ports) + Number(point.os_currency)) / 2);
      return point;
    });
    const previous = Number(dataPoints[0].overall), current = Number(dataPoints[days].overall);
    return { data: { period, dataPoints, summary: { current, previous, change: current - previous, trend: current > previous ? 'improving' : current < previous ? 'declining' : 'stable' } } };
  },
};
