// The large company's network: assets, discovery, the topology map, printers, the posture report, charts and the device comparison.
// Shapes, limits and orders follow apps/api/src/routes and services. Everything here is made up.
import { ID, NOW } from '../names';
import { ago, at, big, DEVICES, gid, list, mix, ORGS, pick, SITES } from './answers';

type Any = any;
const DAY = 86_400_000;
const now = Date.parse(NOW);
const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const low = (v: unknown) => String(v ?? '').toLowerCase();
const count = (rows: Any[], test: (r: Any) => boolean) => rows.filter(test).length;
const ORG_NAME = new Map<string, string>(ORGS.map((o: Any) => [o.id, o.name]));

// ---------------------------------------------------------------- Discovery profiles and jobs

// SITES[0..14] are the sites of the first customer; SITES[0] is ID.site with four ranges of its own.
const rangeOf = (s: number) => (s < 15 ? `10.0.${3 + s}` : `10.${1 + (s >> 8)}.${s & 255}`);
const FIRST_SITE = new Map<string, number>();
SITES.forEach((s: Any, i: number) => { if (!FIRST_SITE.has(s.orgId)) FIRST_SITE.set(s.orgId, i); });

const PROFILE_NAMES = ['Office network', 'Servers', 'Guest wireless', 'Printers', 'Cameras', 'Voice', 'Production machines', 'Nightly full scan'];
const alertSettings = { enabled: true, alertOnNew: true, alertOnDisappeared: false, alertOnChanged: false, changeRetentionDays: 90 };
// 220 profiles of the first customer, then one for each other customer.
const PROFILES: Any[] = Array.from({ length: 220 + 199 }, (_, p) => {
  const own = p < 220;
  const org: Any = own ? ORGS[0] : ORGS[p - 219];
  const s = own ? (p < 4 ? 0 : 1 + ((p - 4) % 14)) : FIRST_SITE.get(org.id)!;
  const kind = p % 5 === 0 ? 'manual' : p % 5 === 1 ? 'cron' : 'interval';
  return {
    id: gid(2, 710000 + p), orgId: org.id, siteId: SITES[s]!.id, name: own ? pick(PROFILE_NAMES, p) : 'Office network',
    description: null, enabled: p % 9 !== 8, subnets: [own ? `10.0.${p}.0/24` : `${rangeOf(s)}.0/24`],
    methods: p % 3 ? ['arp', 'ping', 'snmp'] : ['arp', 'ping', 'snmp', 'port_scan'],
    schedule: { type: kind, cron: kind === 'cron' ? '0 2 * * *' : null, intervalMinutes: kind === 'interval' ? 240 : null, timezone: 'Europe/Berlin' },
    deepScan: false, resolveHostnames: true, snmpCommunities: [], alertSettings, pinnedDeviceId: null,
    createdAt: ago(60 * 24 * (30 + p)), updatedAt: ago(60 * 24 * 5), lastRunAt: ago(20 + p * 3),
  };
});
const JOBS: Any[] = Array.from({ length: 900 }, (_, i) => {
  const p = PROFILES[i % 220]!;
  const status = i % 23 === 7 ? 'failed' : i % 41 === 9 ? 'cancelled' : 'completed';
  const start = now - (i * 17 + 20) * 60000;
  const hosts = 20 + (mix(i) % 200);
  return {
    id: gid(2, 711000 + i), orgId: p.orgId, siteId: p.siteId, profileId: p.id, profileName: p.name, agentId: DEVICES[mix(i) % 640]!.common.id, status,
    scheduledAt: iso(start - 30000), startedAt: iso(start), completedAt: iso(start + 95000 + (mix(i) % 200) * 1000), hostsScanned: 254,
    hostsDiscovered: status === 'completed' ? hosts : 0, newAssets: status === 'completed' && i % 6 === 0 ? 1 + (mix(i) % 5) : 0,
    errors: status === 'failed' ? { message: 'The scan agent did not answer in time.' } : null, createdAt: iso(start - 30000),
  };
});
// The route puts the next run of every enabled, scheduled profile in front.
const NEXT: Any[] = PROFILES.filter((p) => p.enabled && p.schedule.type !== 'manual').map((p) => ({
  id: `next-${p.id}`, orgId: p.orgId, siteId: p.siteId, profileId: p.id, profileName: p.name, agentId: null, status: 'pending',
  scheduledAt: iso(now + 3_600_000), startedAt: null, completedAt: null, hostsScanned: null, hostsDiscovered: null, newAssets: null, errors: null, createdAt: NOW,
}));

// ---------------------------------------------------------------- Network assets

const MAKERS = ['Example Networks', 'Sample Devices', 'Placeholder Print', 'Muster Systems'];
const OTHER_TYPES = ['switch', 'workstation', 'workstation', 'phone', 'access_point', 'workstation', 'camera', 'server', 'phone', 'iot', 'nas', 'workstation', 'router', 'firewall', 'unknown', 'phone', 'workstation'];
const PREFIX: Record<string, string> = {
  printer: 'PRN', switch: 'SWITCH', workstation: 'PC', phone: 'PHONE', access_point: 'AP', camera: 'CAM', server: 'SRV', iot: 'SENSOR', nas: 'NAS', router: 'ROUTER', firewall: 'FW', unknown: 'HOST',
};
const SNMP_TYPES = new Set(['printer', 'switch', 'router', 'firewall', 'access_point', 'nas']);
const siteDevices = DEVICES.filter((d: Any) => d.common.siteId === ID.site);
let nextLinked = 0;
const assetId = (i: number) => gid(2, 700000 + i);
const hex2 = (n: number) => (n & 255).toString(16).padStart(2, '0');

const ASSETS: Any[] = Array.from({ length: 4000 }, (_, i) => {
  const m = mix(i);
  const s = i < 800 ? 0 : 1 + (m % (SITES.length - 1));
  const site: Any = SITES[s];
  const type = i % 20 < 3 ? 'printer' : OTHER_TYPES[(i % 20) - 3]!;
  // At the first site names are unique. Elsewhere every customer counts from 01, as they do.
  const hostname = type === 'unknown' ? null : `${PREFIX[type]}-${i < 800 ? String(i).padStart(4, '0') : String(1 + (m % 6)).padStart(2, '0')}`;
  const ip = i < 800 ? `10.0.${i % 4}.${10 + Math.floor(i / 4)}` : i % 131 === 7 ? null : `${rangeOf(s)}.${10 + (i % 240)}`;
  const agent: Any = i < 800 && (type === 'workstation' || type === 'server') ? siteDevices[nextLinked++] : undefined;
  const profile = i < 800 ? PROFILES[i % 4] : s < 15 ? PROFILES[3 + s] : FIRST_SITE.get(site.orgId) === s ? PROFILES.find((p) => p.orgId === site.orgId) : undefined;
  const snmpOn = SNMP_TYPES.has(type) && (i === 3 || m % 5 !== 0);
  const collection = !snmpOn ? 'not_configured' : i === 3 ? 'collecting'
    : pick(['collecting', 'collecting', 'collecting', 'collecting', 'collecting', 'collecting', 'failing', 'no_agent', 'no_template', 'partial', 'never_polled', 'paused'], m >>> 4);
  const checks = { total: i % 17 === 0 ? 2 : 0, active: i % 34 === 0 ? 2 : 0 };
  const monitoring = (snmpOn && collection !== 'paused') || checks.active > 0 ? 'active' : snmpOn || checks.total > 0 ? 'paused' : 'none';
  const seen = ago((m % 2000) * (i % 12 ? 1 : 30));
  const state = m % 7 === 0 ? 'not_responding' : m % 11 === 0 ? 'unverified' : 'responding';
  const name = hostname ?? ip ?? assetId(i);
  return {
    id: assetId(i), name, orgId: site.orgId, orgName: site.orgName, siteId: site.id, siteName: site.name, ipAddress: ip,
    manufacturer: type === 'unknown' ? null : type === 'printer' ? 'Placeholder Print' : pick(MAKERS, m >>> 3), model: type === 'unknown' ? null : `Example ${type === 'printer' ? 'Laser' : 'Model'} ${100 + (m % 9) * 100}`,
    facts: {
      label: null, hostname, macAddress: `02:00:${hex2(i >> 16)}:${hex2(i >> 8)}:${hex2(i)}:${hex2(m)}`, nicVendor: type === 'unknown' ? null : pick(MAKERS, m >>> 3), type,
      approvalStatus: i % 3 === 0 ? 'pending' : i % 40 === 1 ? 'dismissed' : 'approved', linkedDevice: agent ? { id: agent.common.id, name: agent.common.hostname } : null,
      profile: profile ? { id: profile.id, name: profile.name } : null, tags: i % 9 ? [] : ['floor-2'],
      webPages: SNMP_TYPES.has(type) ? { state: 'found', pages: [{ port: 443, scheme: 'https', tls: 'untrusted', confirmed: true }] } : { state: i % 2 ? 'none' : 'unchecked', pages: [] },
      firstSeenAt: ago(60 * 24 * 90 + i), lastSeenAt: seen,
      reachability: { state, source: state === 'unverified' ? null : 'scan', observedAt: state === 'unverified' ? null : seen, lastKnown: null },
      monitoring, collection, snmp: snmpOn ? { version: 'v2c', intervalSeconds: 300, lastPolledAt: collection === 'never_polled' ? null : ago(4), isActive: collection !== 'paused' } : null, checks,
    },
  };
});
const ASSET = new Map<string, Any>(ASSETS.map((a) => [a.id, a]));

const ipNumber = (ip: string | null) => (ip ? ip.split('.').reduce((n, x) => n * 256 + Number(x), 0) : null);
const inRange = (ip: string | null, cidr: string) => {
  const [net, len] = cidr.split('/'); const a = ipNumber(ip), b = ipNumber(net!); if (a === null || b === null) return false;
  const size = 2 ** (32 - Number(len)); return Math.floor(a / size) === Math.floor(b / size);
};
const RANGES = new Map<string, string[]>();
for (const p of PROFILES) RANGES.set(p.orgId, [...(RANGES.get(p.orgId) ?? []), ...p.subnets]);
const inNetwork = (a: Any, v: string) => v === 'none' ? a.ipAddress === null
  : v === 'outside' ? a.ipAddress !== null && !(RANGES.get(a.orgId) ?? []).some((c) => inRange(a.ipAddress, c)) : inRange(a.ipAddress, v);
const FIELD: Record<string, (a: Any) => Any> = {
  organization: (a) => a.orgId, site: (a) => a.siteId, profile: (a) => a.facts.profile?.id ?? null, type: (a) => a.facts.type, approval: (a) => a.facts.approvalStatus,
  monitoring: (a) => a.facts.monitoring, collection: (a) => a.facts.collection, linked: (a) => a.facts.linkedDevice !== null, lastSeen: (a) => a.facts.lastSeenAt,
  manufacturer: (a) => a.manufacturer, tags: (a) => a.facts.tags,
};
const UNIT: Record<string, number> = { minutes: 60000, hours: 3_600_000, days: DAY, weeks: 7 * DAY, months: 30 * DAY };
function matches(a: Any, f: Any): boolean {
  if (Array.isArray(f?.conditions)) return f.conditions.length === 0 || (f.operator === 'OR' ? f.conditions.some((c: Any) => matches(a, c)) : f.conditions.every((c: Any) => matches(a, c)));
  const values: Any[] = [f.value].flat();
  const not = ['notEquals', 'notIn', 'notContains'].includes(f.operator);
  if (f.field === 'network') return values.some((v) => inNetwork(a, String(v))) !== not;
  const own = FIELD[f.field]?.(a) ?? null; const held: Any[] = [own].flat();
  const text = held.map(low);
  switch (f.operator) {
    case 'isNull': case 'isEmpty': return own === null || held.length === 0;
    case 'isNotNull': case 'isNotEmpty': return own !== null && held.length > 0;
    case 'withinLast': return now - Date.parse(own) <= f.value.amount * (UNIT[f.value.unit] ?? DAY);
    case 'notWithinLast': return now - Date.parse(own) > f.value.amount * (UNIT[f.value.unit] ?? DAY);
    case 'before': return Date.parse(own) < Date.parse(f.value);
    case 'after': return Date.parse(own) > Date.parse(f.value);
    case 'contains': case 'notContains': return text.some((x) => x.includes(low(f.value))) !== not;
    case 'startsWith': return text.some((x) => x.startsWith(low(f.value)));
    case 'endsWith': return text.some((x) => x.endsWith(low(f.value)));
    case 'hasAll': return values.every((v) => text.includes(low(v)));
    default: return values.some((v) => text.includes(low(v))) !== not;
  }
}
const APPROVALS = ['pending', 'approved', 'dismissed'], MONITORING = ['active', 'paused', 'none'];
const COLLECTIONS = ['failing', 'no_agent', 'no_template', 'partial', 'never_polled', 'paused', 'collecting', 'not_configured'];
const SORT: Record<string, (a: Any) => Any> = {
  name: (a) => a.name, organization: (a) => a.orgName, site: (a) => a.siteName, manufacturer: (a) => a.manufacturer, model: (a) => a.model, linkedDevice: (a) => a.facts.linkedDevice?.name ?? null,
  profile: (a) => a.facts.profile?.name ?? null, type: (a) => a.facts.type, mac: (a) => a.facts.macAddress, ip: (a) => ipNumber(a.ipAddress), approval: (a) => APPROVALS.indexOf(a.facts.approvalStatus),
  monitoring: (a) => MONITORING.indexOf(a.facts.monitoring), collection: (a) => COLLECTIONS.indexOf(a.facts.collection), snmp: (a) => a.facts.snmp?.lastPolledAt ?? null, checks: (a) => a.facts.checks.active, lastSeen: (a) => a.facts.lastSeenAt,
};
const inScope = (rows: Any[], url: URL) => {
  const org = url.searchParams.get('orgId'), site = url.searchParams.get('siteId');
  return rows.filter((r) => (!org || r.orgId === org) && (!site || r.siteId === site));
};
function assetList(url: URL) {
  const q = url.searchParams; let rows = inScope(ASSETS, url);
  if (q.get('monitored') === 'true') rows = rows.filter((a) => a.facts.monitoring !== 'none');
  const s = low(q.get('search')).trim();
  if (s) rows = rows.filter((a) => [a.name, a.ipAddress, a.facts.macAddress, a.manufacturer, a.model].some((v) => low(v).includes(s)));
  const filter = q.get('filter'); if (filter) { const f = JSON.parse(filter); rows = rows.filter((a) => matches(a, f)); }
  const key = SORT[q.get('sortBy') ?? 'lastSeen'] ?? SORT.lastSeen!, sign = q.get('sortDir') === 'asc' ? 1 : -1;
  rows = rows.map((a) => ({ a, k: key(a) })).sort((x, y) => {
    if (x.k === null || y.k === null) return x.k === y.k ? (x.a.id < y.a.id ? -sign : sign) : x.k === null ? 1 : -1;
    const d = typeof x.k === 'number' ? x.k - (y.k as number) : natural.compare(String(x.k), String(y.k));
    return sign * (d || (x.a.id < y.a.id ? -1 : 1));
  }).map((x) => x.a);
  const limit = Number(q.get('limit') ?? 50), page = Number(q.get('page') ?? 1);
  return { data: rows.slice((page - 1) * limit, page * limit), page, limit, total: q.get('includeTotal') === 'false' ? null : rows.length };
}
const ALL_TYPES = ['workstation', 'server', 'printer', 'router', 'switch', 'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown', 'website', 'service'];
function assetSummary(url: URL) {
  const rows = inScope(ASSETS, url), org = url.searchParams.get('orgId'), site = url.searchParams.get('siteId'), only = url.searchParams.get('profileId');
  const held = new Set(ASSETS.filter((a) => !org || a.orgId === org).map((a) => a.siteId));
  const active = count(rows, (a) => a.facts.monitoring === 'active'), paused = count(rows, (a) => a.facts.monitoring === 'paused');
  const found = new Map<string, number>(); for (const a of rows) if (a.facts.profile) found.set(a.facts.profile.id, (found.get(a.facts.profile.id) ?? 0) + 1);
  const scanned = PROFILES.filter((p) => (!org || p.orgId === org) && (!site || p.siteId === site) && (!only || p.id === only));
  return { data: {
    total: rows.length, approval: Object.fromEntries(APPROVALS.map((x) => [x, count(rows, (a) => a.facts.approvalStatus === x)])),
    pendingByType: ALL_TYPES.map((type) => ({ type, count: count(rows, (a) => a.facts.approvalStatus === 'pending' && a.facts.type === type) })).filter((x) => x.count > 0),
    monitoring: { configured: active + paused, active, paused, attention: count(rows, (a) => ['failing', 'no_agent', 'no_template', 'partial'].includes(a.facts.collection)) },
    sites: SITES.filter((x: Any) => held.has(x.id)).map((x: Any) => ({ id: x.id, orgId: x.orgId, name: x.name, orgName: x.orgName }))
      .sort((a: Any, b: Any) => natural.compare(a.orgName, b.orgName) || natural.compare(a.name, b.name) || (a.id < b.id ? -1 : 1)),
    profiles: PROFILES.filter((p) => found.has(p.id)).map((p) => ({ id: p.id, orgId: p.orgId, name: p.name, count: found.get(p.id)! })).sort((a, b) => natural.compare(a.name, b.name) || (a.id < b.id ? -1 : 1)),
    networks: scanned.flatMap((p) => p.subnets.map((cidr: string) => ({ cidr, orgId: p.orgId, orgName: ORG_NAME.get(p.orgId)! }))).sort((a: Any, b: Any) => natural.compare(a.orgName, b.orgName) || natural.compare(a.cidr, b.cidr)),
  } };
}
/** The older shape, of GET /discovery/assets and its detail. */
const discovered = (a: Any) => ({
  id: a.id, orgId: a.orgId, assetType: a.facts.type, approvalStatus: a.facts.approvalStatus, isOnline: a.facts.reachability.state === 'responding', reachability: { ...a.facts.reachability, detail: {} },
  hostname: a.facts.hostname, label: null, ipAddress: a.ipAddress, macAddress: a.facts.macAddress, manufacturer: a.manufacturer, model: a.model, nicVendor: a.facts.nicVendor,
  openPorts: a.facts.webPages.pages.map((p: Any) => ({ port: p.port, service: p.scheme, web: { scheme: p.scheme, tls: p.tls } })), osFingerprint: null, snmpData: null, responseTimeMs: 3,
  linkedDeviceId: a.facts.linkedDevice?.id ?? null, linkedDeviceName: a.facts.linkedDevice?.name ?? null, linkSource: a.facts.linkedDevice ? 'auto' : null, typeSource: 'auto', detectedAssetType: a.facts.type,
  snmpMonitoringEnabled: a.facts.snmp?.isActive ?? false, networkMonitoringEnabled: a.facts.checks.active > 0, monitoringEnabled: a.facts.monitoring === 'active', discoveryMethods: ['arp', 'ping'],
  profileId: a.facts.profile?.id ?? null, profileName: a.facts.profile?.name ?? null, profileSubnets: PROFILES.find((p) => p.id === a.facts.profile?.id)?.subnets ?? [], notes: null, tags: a.facts.tags,
  firstSeenAt: a.facts.firstSeenAt, lastSeenAt: a.facts.lastSeenAt, createdAt: a.facts.firstSeenAt, updatedAt: a.facts.lastSeenAt,
});

// ---------------------------------------------------------------- SNMP: what one asset collects, and its history

// 30 interfaces. No chart in the web console draws 30 lines over 90 days; this one reaches 64 lines over at most 30 days.
const PORTS = Array.from({ length: 30 }, (_, i) => String(i + 1));
const LOAD = '1.3.6.1.4.1.99999.1.1', OCTETS = '1.3.6.1.2.1.2.2.1.10', OCTETS_OUT = '1.3.6.1.2.1.2.2.1.16', PAGES = '1.3.6.1.2.1.43.10.2.1.4', SUPPLY = '1.3.6.1.2.1.43.11.1.1.9';
const OIDS: Record<string, { name: string; type: string; instances: string[] }> = {
  [LOAD]: { name: 'Interface load, percent', type: 'Gauge32', instances: PORTS }, [OCTETS]: { name: 'ifInOctets', type: 'Counter32', instances: PORTS },
  [OCTETS_OUT]: { name: 'ifOutOctets', type: 'Counter32', instances: PORTS }, [PAGES]: { name: 'prtMarkerLifeCount', type: 'Counter32', instances: ['1.1'] },
  [SUPPLY]: { name: 'prtMarkerSuppliesLevel', type: 'Integer', instances: ['1.1', '1.2', '1.3', '1.4'] },
};
const PRINTER_TEMPLATE = gid(2, 712001), SWITCH_TEMPLATE = gid(2, 712000);
const template = (id: string, name: string, deviceClass: string, source: string, oids: string[], i: number) => ({
  id, orgId: source === 'custom' ? ID.org : null, name, description: 'Made for the tests.', source, vendor: 'Example Networks', deviceClass,
  oids: oids.map((oid) => ({ oid, name: OIDS[oid]!.name, type: OIDS[oid]!.type, mode: 'walk', cadence: 'fast' })), oidCount: oids.length, createdAt: ago(60 * 24 * (10 + i)),
});
const TEMPLATES = [
  template(SWITCH_TEMPLATE, 'Switch, 30 ports', 'switch', 'custom', [LOAD, OCTETS, OCTETS_OUT], 0), template(PRINTER_TEMPLATE, 'Printer', 'printer', 'builtin', [SUPPLY, PAGES], 1),
  ...Array.from({ length: 78 }, (_, i) => template(gid(2, 712002 + i), `Example template ${i + 1}`, pick(['switch', 'router', 'firewall', 'nas'], i), i % 3 ? 'custom' : 'builtin', [LOAD, OCTETS], i + 2)),
];
function monitored(id: string | undefined) {
  const a = ASSET.get(id ?? '') ?? ASSETS[3]; const snmp = a.facts.snmp; const reachability = { ...a.facts.reachability, detail: {} };
  const networkMonitors = { totalCount: a.facts.checks.total, activeCount: a.facts.checks.active };
  const status = ({ collecting: 'ok', partial: 'failing' } as Record<string, string>)[a.facts.collection] ?? a.facts.collection;
  if (!snmp) return { enabled: a.facts.checks.active > 0, snmpDevice: null, networkMonitors, reachability, collection: { templateId: null, lastPolledAt: null, pollingInterval: null, status: 'never_polled', consecutiveFailures: 0, oids: [] }, recentMetrics: [] };
  const templateId = a.facts.collection === 'no_template' ? null : a.facts.type === 'printer' ? PRINTER_TEMPLATE : SWITCH_TEMPLATE;
  const t = TEMPLATES.find((x) => x.id === templateId); const never = !snmp.lastPolledAt;
  return {
    enabled: snmp.isActive || a.facts.checks.active > 0, networkMonitors, reachability, recentMetrics: [],
    snmpDevice: { id: gid(2, 713000), templateId, pollingInterval: 300, port: 161, snmpVersion: 'v2c', isActive: snmp.isActive, lastPolled: snmp.lastPolledAt, lastStatus: status === 'ok' ? 'online' : 'offline', lastError: null, lastErrorAt: null },
    collection: { templateId, lastPolledAt: snmp.lastPolledAt, pollingInterval: 300, status, consecutiveFailures: status === 'ok' ? 0 : 3, oids: (t?.oids ?? []).map((o) => ({
      baseOid: o.oid, name: o.name, mode: 'walk', cadence: 'fast', state: never ? 'never_polled' : status === 'ok' ? 'collecting' : 'stale', observedAt: snmp.lastPolledAt, error: null,
      instances: never ? [] : OIDS[o.oid]!.instances.map((n, k) => ({ oid: `${o.oid}.${n}`, instance: n, value: String(10 + ((k * 7) % 80)), valueType: o.type, observedAt: snmp.lastPolledAt })),
    })) },
  };
}
function metricHistory(url: URL) {
  const q = url.searchParams, to = Date.parse(q.get('to') ?? NOW), from = Date.parse(q.get('from') ?? iso(to - DAY));
  const hours = (to - from) / 3_600_000, asked = q.get('bucket') ?? 'auto';
  const bucket = asked !== 'auto' ? asked : hours <= 6 ? '1m' : hours <= 48 ? '5m' : hours <= 720 ? '1h' : '1d';
  const step = ({ '1m': 60000, '5m': 300000, '1h': 3_600_000, '1d': DAY } as Record<string, number>)[bucket] ?? DAY;
  const oids = (q.get('oid') ?? LOAD).split(',').filter(Boolean), delta = q.get('delta') === '1', cap = Math.max(1, Math.floor(64 / oids.length));
  const series = oids.flatMap((oid) => {
    const base = Object.keys(OIDS).find((b) => oid === b || oid.startsWith(`${b}.`)) ?? LOAD, o = OIDS[base]!;
    return o.instances.filter((n) => oid === base || oid === `${base}.${n}`).slice(0, cap).map((n, k) => {
      const points: Array<[string, number]> = []; let sum = 1_000_000 * (k + 1);
      for (let t = Math.ceil(from / step) * step, i = 0; t < to && i < 2000; t += step, i++) {
        const wave = Math.round(20 + ((k * 13) % 60) + 12 * Math.sin(i / 9 + k) + (mix(i * 31 + k) % 7));
        const grown = (o.type.startsWith('Counter') ? 40_000 : 1) * wave; sum += grown;
        points.push([iso(t), o.type.startsWith('Counter') && !delta ? sum : grown]);
      }
      return { oid: `${base}.${n}`, instance: n, name: o.name, points };
    });
  });
  return { series, truncatedSeries: false, bucket, from: iso(from), to: iso(to) };
}

// ---------------------------------------------------------------- Printers

const COLOURS = ['black', 'cyan', 'magenta', 'yellow'];
const PRINTERS: Any[] = ASSETS.filter((a) => a.facts.type === 'printer').map((a, i) => {
  const m = mix(i + 3), c = a.facts.collection, polled = !['not_configured', 'never_polled', 'no_agent', 'no_template'].includes(c), colour = i % 3 !== 0;
  const supplies = !polled || i % 29 === 5 ? [] : COLOURS.slice(0, colour ? 4 : 1).map((col, k) => {
    const percent = i % 6 === 0 && k === 0 ? 3 + (m % 7) : i % 6 === 1 && k === 1 ? 12 + (m % 8) : 25 + ((m >>> (k * 3)) % 75), days = Math.round(percent * 1.1);
    return { instance: `1.${k + 1}`, label: `${col[0]!.toUpperCase()}${col.slice(1)} toner EX-${500 + k}`, colorant: col, type: 'toner', kind: 'consumable', percent, levelState: 'numeric',
      runsOutInDays: days, runsOutCapped: false, estimateBasis: { fromPercent: Math.min(100, percent + 25), toPercent: percent, spanDays: 28 }, lastReplacedOn: k === 0 ? day(now - 40 * DAY) : null };
  });
  const status = c === 'collecting' ? 'ok' : c === 'partial' ? 'failing' : c; const some = (p: number, d: number) => supplies.some((s) => s.percent <= p || s.runsOutInDays <= d);
  const state = c === 'not_configured' ? 'not_monitored' : status !== 'ok' ? 'not_reporting' : !supplies.length ? 'no_supply_data' : some(10, 7) ? 'critical' : some(20, 14) ? 'low' : 'ok';
  return {
    assetId: a.id, name: a.name, orgId: a.orgId, orgName: a.orgName, siteId: a.siteId, siteName: a.siteName, ipAddress: a.ipAddress, manufacturer: a.manufacturer, model: a.model,
    serialNumber: polled ? `EXP${100000 + i}` : null, state, stateReason: state === 'not_reporting' ? status : null, lastPolledAt: a.facts.snmp?.lastPolledAt ?? null, lifeCount: polled ? 20000 + (m % 400000) : null,
    pages30d: polled ? 100 + (m % 9000) : null, pages30dPartial: i % 13 === 0, errors: polled && i % 25 === 0 ? ['lowPaper'] : [], supplies, webPages: a.facts.webPages,
  };
}).sort((a, b) => natural.compare(a.orgName, b.orgName) || natural.compare(a.name, b.name) || (a.assetId < b.assetId ? -1 : 1));
function printerFleet(url: URL) {
  const printers = inScope(PRINTERS, url), is = (s: string) => count(printers, (p) => p.state === s);
  return { generatedAt: NOW, truncated: false, supplyHistoryTruncated: false, printers, summary: {
    monitored: printers.length - is('not_monitored'), low: is('low'), critical: is('critical'), runsOutSoon: count(printers, (p) => p.supplies.some((s: Any) => s.runsOutInDays <= 14)), notReporting: is('not_reporting'), notMonitored: is('not_monitored') } };
}
function printerUsage(url: URL) {
  const q = url.searchParams, to = (q.get('to') ?? day(now)).slice(0, 10), from = (q.get('from') ?? day(now - 29 * DAY)).slice(0, 10), days = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1);
  const orgs = new Map<string, Any>();
  inScope(PRINTERS, url).filter((p) => p.lifeCount !== null).forEach((p, i) => {
    const partial = p.pages30dPartial, covered = partial ? Math.ceil(days / 2) : days, pages = Math.round((p.pages30d / 30) * covered);
    const org = orgs.get(p.orgId) ?? { orgId: p.orgId, orgName: p.orgName, totalPages: 0, printerCount: 0, replacements: 0, printers: [] }; orgs.set(p.orgId, org);
    const replaced = i % 5 === 0 ? [{ label: 'Black toner EX-500', on: day(Date.parse(from) + Math.floor(days / 3) * DAY) }] : [];
    org.printers.push({ assetId: p.assetId, name: p.name, siteName: p.siteName, serialNumber: p.serialNumber, startCount: p.lifeCount - pages, endCount: p.lifeCount, pages, pagesPerDay: Math.round((pages / covered) * 10) / 10,
      daysCovered: covered, partial, firstReadingOn: day(Date.parse(to) - (covered - 1) * DAY), breaks: i % 37 === 0 ? [{ kind: 'reset', on: day(Date.parse(from) + DAY) }] : [], replaced });
    org.totalPages += pages; org.printerCount++; org.replacements += replaced.length;
  });
  return { range: { from, to, days }, truncated: false, orgs: [...orgs.values()] };
}

// ---------------------------------------------------------------- Topology of ID.site: 4 networks, 4 gateways, 800 devices

const netNode = (n: number) => gid(2, 720000 + n), gwNode = (n: number) => gid(2, 720004 + n), deviceNode = (i: number) => gid(2, 720100 + i);
const health = (scope: 'node' | 'relationship') => ({ status: 'unknown', coverage: 'unmonitored', scope, originNodeId: null, resultId: null, reasons: [{ code: 'monitoring_unavailable', message: 'No monitoring result applies.' }], freshness: 'unknown' });
const evidence = { classes: ['observed'], methods: ['os_interface'], count: '1', lastObservedAt: ago(5) };
const nodeBase = { role: null, bindings: [], lifecycle: 'active', freshness: 'fresh', evidence, availableActions: [] };
const SITE_ASSETS = ASSETS.slice(0, 800);
const AGENT_STATUS = new Map<string, string>(siteDevices.map((d: Any) => [d.common.id, d.common.status]));
const NODES: Any[] = [
  ...[0, 1, 2, 3].map((n) => ({ ...nodeBase, id: netNode(n), kind: 'network', label: `10.0.${n}.0/24`, health: health('node') })),
  ...[0, 1, 2, 3].map((n) => ({ ...nodeBase, id: gwNode(n), kind: 'gateway', label: `10.0.${n}.1`, health: health('node') })),
  ...SITE_ASSETS.map((a, i) => { const agent = a.facts.linkedDevice; return {
    ...nodeBase, id: deviceNode(i), kind: 'endpoint', label: agent?.name ?? a.name, health: health('node'),
    bindings: [{ id: gid(2, 740000 + i), type: agent ? 'device' : 'discovered_asset', referenceId: agent?.id ?? a.id }],
    inventory: { source: agent ? 'device' : 'discovered_asset', name: agent?.name ?? a.name, addresses: [a.ipAddress], mac: a.facts.macAddress, vendor: a.facts.nicVendor, model: a.model, os: agent ? 'Windows 11 Pro 24H2' : null, type: a.facts.type,
      presence: agent ? { state: AGENT_STATUS.get(agent.id) ?? 'offline', source: 'agent', agentStatus: AGENT_STATUS.get(agent.id) ?? 'offline', lastSeenAt: NOW } : { state: a.facts.reachability.state === 'responding' ? 'online' : a.facts.reachability.state === 'unverified' ? 'unknown' : 'offline', source: 'scan', agentStatus: null, lastSeenAt: a.facts.lastSeenAt } },
  }; }),
];
const edge = (id: string, kind: string, source: string, target: string) => ({
  id, kind, directionality: 'directed', sourceNodeId: source, targetNodeId: target, sourceInterfaceId: null, targetInterfaceId: null, meaning: kind, directness: null, evidence,
  confidence: 'high', lifecycle: 'active', freshness: 'fresh', health: health('relationship'), excluded: false, availableActions: [],
});
const EDGES: Any[] = SITE_ASSETS.flatMap((_, i) => [edge(gid(2, 730000 + i * 2), 'network_member', deviceNode(i), netNode(i % 4)), edge(gid(2, 730001 + i * 2), 'default_route', deviceNode(i), gwNode(i % 4))]);
const PAGE_TOKEN = (after: number) => gid(2, 790000 + after), GROUP_TOKEN = (n: number) => gid(2, 795000 + n);
const permissions = { canEdit: true, canDiagnose: true, canConfigureMonitoring: true };
/** `after`: how many nodes the former pages held. `only`: the members of one network card. */
function graph(url: URL, after = 0, only?: number) {
  const q = url.searchParams, view = q.get('view') ?? 'overview', limit = Math.min(1000, Math.max(1, Number(q.get('limit') ?? 500)));
  const physical = view === 'physical', focus = q.get('focusNodeId');
  let all = physical ? [] : NODES;
  if (only !== undefined) all = NODES.filter((n) => n.id === netNode(only) || EDGES.some((e) => e.sourceNodeId === n.id && e.targetNodeId === netNode(only)));
  if (focus && !physical) { const near = new Set([focus, ...EDGES.filter((e) => e.sourceNodeId === focus || e.targetNodeId === focus).flatMap((e) => [e.sourceNodeId, e.targetNodeId])]); all = NODES.filter((n) => near.has(n.id)).sort((a, b) => Number(b.id === focus) - Number(a.id === focus)); }
  const nodes = all.slice(after, after + limit), here = new Set(nodes.map((n) => n.id)), whole = new Set(all.map((n) => n.id));
  const possible = EDGES.filter((e) => whole.has(e.sourceNodeId) && whole.has(e.targetNodeId));
  const relationships = possible.filter((e) => here.has(e.sourceNodeId) && here.has(e.targetNodeId)).slice(0, Math.min(2000, limit * 2));
  const scope = `presentation:${view}:s1`, rest = all.length - after - nodes.length;
  // A card counts the complete site; its members are those of this page.
  const cards = physical ? [] : [0, 1, 2, 3].flatMap((n) => {
    const members = SITE_ASSETS.map((_, i) => i).filter((i) => i % 4 === n && here.has(deviceNode(i))).map((i) => ({ nodeId: deviceNode(i), placement: 'observed', primary: true, stale: false }));
    const common = { view, frontierToken: GROUP_TOKEN(n), authority: false, memberCount: 200 }, prefix = `10.0.${n}.0/24`, address = `10.0.${n}.1`;
    return [
      ...(members.length || here.has(netNode(n)) ? [{ ...common, id: `${scope}:net-${n}`, role: 'network_group', label: prefix, group: { kind: 'network', basis: 'inferred_site_prefix', networkClass: 'lan', prefix, address: null, gatewayAddresses: [address], conflict: false, observerCount: 200, members,
        canonicalNodeIds: here.has(netNode(n)) ? [netNode(n)] : [], declaration: { state: 'declared', sources: ['discovery_profile'] } } }] : []),
      ...(here.has(gwNode(n)) ? [{ ...common, memberCount: 1, id: `${scope}:gw-${n}`, role: 'gateway_group', label: `Reported gateway ${address}`, group: { kind: 'gateway', basis: 'reported_gateway', networkClass: null, prefix: null, address, gatewayAddresses: [], conflict: false, observerCount: 200, members: [], canonicalNodeIds: [gwNode(n)] } }] : []),
    ];
  });
  const ids = new Set(cards.map((c) => c.id));
  const edges = [0, 1, 2, 3].filter((n) => ids.has(`${scope}:net-${n}`) && ids.has(`${scope}:gw-${n}`)).map((n) => ({
    id: `${scope}:rv-${n}`, sourceNodeId: `${scope}:net-${n}`, targetNodeId: `${scope}:gw-${n}`, relationshipKind: null, presentationOnly: true, authority: false, meaning: 'aggregate', role: 'routes_via',
    contributingRelationshipIds: EDGES.filter((e) => e.targetNodeId === gwNode(n)).map((e) => e.id), memberCount: 200, frontierToken: GROUP_TOKEN(n) }));
  const omitted = all.length - nodes.length;
  return {
    schemaVersion: 1, siteId: ID.site, view, asOf: NOW, revisions: { graph: '1', health: '1', layout: '0' }, nodes, relationships, presentation: { nodes: cards, edges }, layout: { algorithm: 'none', version: 0, positions: [] },
    counts: { totalNodes: all.length, totalRelationships: possible.length, visibleNodes: nodes.length, visibleRelationships: relationships.length, omittedNodes: omitted, omittedRelationships: possible.length - relationships.length },
    coverage: omitted > 0 ? { state: 'limited', reasons: [{ code: 'projection_bounded', message: 'Some canonical nodes or connections are outside this bounded projection.' }] } : { state: 'complete', reasons: [] },
    frontier: rest > 0 && only === undefined && !focus ? [{ token: PAGE_TOKEN(after + nodes.length), label: 'More devices', memberCount: rest }] : [], permissions: { ...permissions, canMoveDevices: true },
  };
}
function topologyNodes(url: URL) {
  const q = url.searchParams, limit = Math.min(200, Number(q.get('limit') ?? 100)), s = low(q.get('q')).trim(), from = Number(q.get('cursor') ?? 0) || 0;
  const rows = NODES.filter((n) => !s || [n.label, ...(n.inventory?.addresses ?? []), n.inventory?.mac].some((v) => low(v).includes(s)));
  return { siteId: ID.site, graphRevision: '1', total: rows.length, nodes: rows.slice(from, from + limit), cursor: from + limit < rows.length ? String(from + limit) : null };
}
const yes = { available: true, reason: null }, no = { available: false, reason: 'capability_unavailable' };

// ---------------------------------------------------------------- Management posture of 5,000 devices

// The report looks for two product names of its own (FleetPostureReport.tsx, SEPARATE_REMOTE_ACCESS); they stand here so that its box is drawn.
const PRODUCTS: Record<string, string[]> = {
  rmm: ['Example RMM', 'Sample Agent', 'ScreenConnect'], remoteAccess: ['Splashtop', 'Example Remote', 'Sample Assist'], endpointSecurity: ['Example Shield', 'Sample Defence', 'Placeholder Guard'],
  backup: ['Example Backup', 'Sample Vault'], mdm: ['Example MDM'], patchManagement: ['Sample Patcher'],
};
const STATUSES = ['active', 'installed', 'active', 'unknown'];
const INDEX = new Map<string, number>(DEVICES.map((d: Any, i: number) => [d.common.id, i]));
/** Null: never scanned. */
function scannedAt(i: number): string | null { const m = mix(i + 5) % 20; return m === 0 ? null : m < 3 ? ago(60 * 24 * (8 + (mix(i) % 100))) : ago(mix(i) % 9000); }
function detections(i: number, category: string): Array<{ product: string; status: string; version: string }> {
  const names = PRODUCTS[category] ?? [], m = mix(i * 3 + category.length);
  if (!scannedAt(i) || !names.length || m % 10 > (category === 'endpointSecurity' ? 8 : 4)) return [];
  const one = (k: number) => ({ product: pick(names, (m >>> 5) + k), status: pick(STATUSES, (m >>> 9) + k), version: `12.${m % 9}.1` });
  return m % 13 === 0 && names.length > 1 ? [one(0), one(1)] : [one(0)];
}
function postureSummary(url: URL) {
  const q = url.searchParams, category = q.get('category') ?? 'rmm', stalenessDays = Number(q.get('stalenessDays') ?? 7), org = q.get('orgId');
  const zero = () => ({ totalDevices: 0, neverScanned: 0, stale: 0, scannedNoneDetected: 0, detectedDevices: 0, freshDetectedDevices: 0 });
  const totals: Any = zero(), orgs = new Map<string, Any>();
  DEVICES.forEach((d: Any, i: number) => {
    if (org && d.common.orgId !== org) return;
    const o = orgs.get(d.common.orgId) ?? { orgId: d.common.orgId, ...zero(), found: new Map<string, Any>() }; orgs.set(d.common.orgId, o);
    const scan = scannedAt(i), fresh = scan !== null && now - Date.parse(scan) <= stalenessDays * DAY, hits = detections(i, category);
    const add = (k: string) => { o[k]++; totals[k]++; };
    add('totalDevices'); if (!scan) add('neverScanned'); else if (!fresh) add('stale');
    if (scan && !hits.length) add('scannedNoneDetected');
    if (hits.length) { add('detectedDevices'); if (fresh) add('freshDetectedDevices'); }
    for (const h of hits) { const key = `${h.product}|${h.status}`, row = o.found.get(key) ?? { product: h.product, status: h.status, deviceCount: 0, freshDeviceCount: 0 }; row.deviceCount++; if (fresh) row.freshDeviceCount++; o.found.set(key, row); }
  });
  // The query orders by organization id, then product, then status.
  return { data: { category, stalenessDays, totals, orgs: [...orgs.values()].sort((a, b) => (a.orgId < b.orgId ? -1 : 1)).map(({ found, ...o }) => ({ ...o, products: [...found.keys()].sort().map((k) => found.get(k)) })) } };
}
function postureDevices(url: URL) {
  const q = url.searchParams, category = q.get('category') ?? 'rmm', limit = Math.min(500, Math.max(1, Number(q.get('limit') ?? 50) || 50)), page = Math.max(1, Number(q.get('page') ?? 1) || 1), org = q.get('orgId'), status = q.get('status');
  const rows = DEVICES.flatMap((d: Any, i: number) => {
    const hit = org && d.common.orgId !== org ? undefined : detections(i, category).find((h) => h.product === q.get('product') && (!status || h.status === status));
    return hit ? [{ id: d.common.id, orgId: d.common.orgId, siteId: d.common.siteId, hostname: d.common.hostname, displayName: null, status: d.common.status, osType: d.legacy.osType, lastSeenAt: d.common.lastSeenAt, collectedAt: scannedAt(i), detectionStatus: hit.status, detectionVersion: hit.version }] : [];
  }).sort((a: Any, b: Any) => natural.compare(a.hostname, b.hostname) || (a.id < b.id ? -1 : 1));
  return { data: { devices: rows.slice((page - 1) * limit, page * limit), total: rows.length, page, limit } };
}
/** The report's lists are the shared device list with the posture projection; any other question is the common answer's. */
function devicesQuery(url: URL, body: Any) {
  const args = (body?.include ?? []).find((x: Any) => x?.name === 'managementPosture')?.args;
  const all = big['POST /devices/query']!; if (!args) return all(url, body);
  const conditions: Any[] = []; const walk = (f: Any) => { if (Array.isArray(f?.conditions)) f.conditions.forEach(walk); else if (f?.field) conditions.push(f); }; walk(body?.filter);
  // The common answer gives the scope, the search and the order; the filter is applied here, over every page.
  const rows: Any[] = []; for (let page = 1; ; page++) { const a: Any = all(url, { ...body, page, pageSize: 5000 }); rows.push(...a.data); if (rows.length >= a.pagination.total || !a.data.length) break; }
  const shown = rows.flatMap((r) => {
    const i = INDEX.get(r.agentId ?? r.id) ?? 0, at2 = scannedAt(i), hit = args.product ? detections(i, args.category).find((h) => h.product === args.product && (!args.status || h.status === args.status)) : undefined;
    const keep = conditions.every((c) => c.field === 'managementPosture.detected' ? (hit !== undefined) === ((c.value === true) === (c.operator !== 'notEquals'))
      : c.field !== 'managementPosture.scannedAt' ? true : c.operator === 'isNull' ? at2 === null : c.operator === 'isNotNull' ? at2 !== null
        : c.operator === 'notWithinLast' ? at2 !== null && now - Date.parse(at2) > c.value.amount * (UNIT[c.value.unit] ?? DAY) : c.operator === 'withinLast' ? at2 !== null && now - Date.parse(at2) <= c.value.amount * (UNIT[c.value.unit] ?? DAY) : true);
    return keep ? [{ ...r, projections: { ...(r.projections ?? {}), managementPosture: { detected: hit !== undefined, status: hit?.status ?? null, version: hit?.version ?? null, scannedAt: at2 } } }] : [];
  });
  const pageSize = body?.pageSize ?? 50, page = body?.page ?? 1;
  return { data: shown.slice((page - 1) * pageSize, page * pageSize), pagination: { page, pageSize, total: shown.length }, classCounts: { agent: shown.length, network: 0, manual: 0 }, appliedSort: body?.sort ?? null, evaluatedAt: NOW };
}

// ---------------------------------------------------------------- Security trends, and the devices that are compared

function trends(url: URL) {
  const period = url.searchParams.get('period') ?? '30d', days = period === '7d' ? 7 : period === '90d' ? 90 : 30, org = url.searchParams.get('orgId'), shift = org ? mix(ORGS.findIndex((o: Any) => o.id === org)) % 25 : 0;
  const score = (i: number, base: number, k: number) => Math.max(0, Math.min(100, Math.round(base - shift + i * 0.08 + 3 * Math.sin((i + k * 5) / 6))));
  const dataPoints = Array.from({ length: days }, (_, n) => { const i = n + 90 - days; return {
    timestamp: day(now - (days - 1 - n) * DAY), overall: score(i, 74, 0), antivirus: score(i, 88, 1), firewall: score(i, 84, 2), encryption: score(i, 66, 3), open_ports: score(i, 79, 4), password_policy: score(i, 71, 5),
    os_currency: score(i, 62, 6), admin_accounts: score(i, 77, 7), patch_compliance: score(i, 69, 8), vulnerability_management: score(i, 58, 9) }; });
  const previous = dataPoints[0]!.overall, current = dataPoints[dataPoints.length - 1]!.overall;
  return { data: { period, dataPoints, summary: { current, previous, change: current - previous, trend: current > previous ? 'improving' : current < previous ? 'declining' : 'stable' } } };
}
function device(url: URL, body: Any, id?: string) {
  const a: Any = big['GET /devices/:id']!(url, body, id), n = INDEX.get(id ?? '') ?? 0;
  return { ...a, hardware: { ...(a.hardware ?? {}), cpuModel: pick(['Example CPU 8', 'Example CPU 12'], n), ramTotalMb: pick([8192, 16384, 32768], n), diskTotalGb: pick([256, 512, 1024], n) },
    // The newest 288 samples, five minutes apart.
    recentMetrics: Array.from({ length: 288 }, (_, i) => { const wave = (k: number, base: number) => Math.round((base + (n % 4) * 9 + 11 * Math.sin((i + n * 7 + k * 40) / 17)) * 10) / 10; return { timestamp: ago(i * 5), cpuPercent: wave(0, 24), ramPercent: wave(1, 45), diskPercent: wave(2, 51), uptimeSeconds: 864000 - i * 300 }; }) };
}
function devicePatches(id?: string) {
  const a: Any = at('GET /devices/:id/patches'), n = INDEX.get(id ?? '') ?? 0;
  const patches = Array.from({ length: 60 }, (_, i) => ({ id: gid(2, 780000 + i), name: `Example update ${i + 1} (KB50${20000 + i})`, title: `Example update ${i + 1} (KB50${20000 + i})`, source: 'microsoft', severity: 'important', status: (i + n) % 6 === 0 ? 'pending' : 'installed' }));
  return { ...a, data: { ...a.data, patches } };
}
function deviceSoftware(url: URL, id?: string) {
  const n = INDEX.get(id ?? '') ?? 0;
  const rows = Array.from({ length: 180 }, (_, i) => i).filter((i) => i < 120 || (i + n) % 4 === 0).map((i) => ({ id: gid(2, 781000 + i), deviceId: id, name: `Example program ${String(i + 1).padStart(3, '0')}`, version: `3.${i % 9}.0`, vendor: 'Example Software', lastSeen: NOW, availableUpdate: null }));
  return { ...list(rows, url, ['name'], { max: 1000 }), thirdPartyUpdatesManaged: false };
}

export const more3: Record<string, (url: URL, body: any, id?: string) => unknown> = {
  'GET /network/assets': (u) => assetList(u),
  'GET /network/assets/summary': (u) => assetSummary(u),
  'GET /discovery/profiles': (u) => ({ data: inScope(PROFILES, u) }),
  'GET /discovery/profiles/:id': (_u, _b, id) => PROFILES.find((p) => p.id === id) ?? PROFILES[0],
  'GET /discovery/profiles/:id/movable-assets': (_u, _b, id) => ({ count: count(ASSETS, (a) => a.facts.profile?.id === id), siteId: PROFILES.find((p) => p.id === id)?.siteId ?? ID.site }),
  'GET /discovery/jobs': (u) => ({ data: [...inScope(NEXT, u), ...inScope(JOBS, u)] }),
  'GET /discovery/assets': (u) => ({ data: inScope(ASSETS, u).map(discovered).sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : -1)) }),
  'GET /discovery/assets/:id': (_u, _b, id) => { const a = ASSET.get(id ?? '') ?? ASSETS[0]; return { data: { ...discovered(a), siteId: a.siteId, siteName: a.siteName, siteTimezone: 'Europe/Berlin', probe: null, autoLinkSuppressedAt: null, suggestedBridgeDeviceId: null } }; },
  'GET /monitoring/assets/:id': (_u, _b, id) => monitored(id),
  'GET /monitoring/assets/:id/thresholds': () => ({ data: [] }),
  'GET /monitoring/assets/:id/metrics': (u) => metricHistory(u),
  'GET /snmp/templates': (u) => { const s = low(u.searchParams.get('search')), source = u.searchParams.get('source'); return { data: TEMPLATES.filter((t) => (!s || low(t.name).includes(s)) && (!source || t.source === source)) }; },
  'GET /monitoring/printers': (u) => printerFleet(u),
  'GET /monitoring/printers/usage': (u) => printerUsage(u),
  'GET /orgs/sites/:id': (_u, _b, id) => SITES.find((s: Any) => s.id === id) ?? SITES[0],
  'GET /topology/sites/:id/settings': (_u, _b, id) => ({
    siteId: id, settingsRevision: '1', flags: { materialization: true, ui: true, physical: false, interfaceHealth: false, diagnostics: true, ai: false },
    capabilities: { materialization: yes, ui: yes, collection: yes, physical: no, interfaceHealth: no, diagnostics: yes, ai: no, recurringMonitoring: no }, permissions,
    resolved: { settings: { targets: {}, policies: {} }, digest: 'a'.repeat(64), provenance: {}, validationEffects: [] },
    binding: { partnerVersionId: null, orgVersionId: null, bindingRevision: '1', defaultsVersion: 1, schemaVersion: 1, resolverVersion: 1, overrides: { targets: {}, policies: {} } },
  }),
  'GET /topology/sites/:id/graph': (u, _b, id) => ({ ...graph(u), siteId: id }),
  // The token of "More devices", or of one network card. It is the second id of the path; the stage hands over the first only.
  'GET /topology/sites/:id/expansions/:token': (u, _b, id) => { const n = parseInt(u.pathname.split('-').pop()!, 16) - 790000; return { ...(n >= 5000 ? graph(u, 0, n - 5000) : graph(u, n)), siteId: id }; },
  'GET /topology/sites/:id/nodes': (u, _b, id) => ({ ...topologyNodes(u), siteId: id }),
  'GET /topology/sites/:id/exclusions': (u) => ({ view: u.searchParams.get('view') ?? 'overview', graphRevision: '1', items: [], nextCursor: null }),
  'GET /topology/sites/:id/presence': (_u, _b, id) => ({
    schemaVersion: 1, siteId: id, asOf: NOW, authority: false, coverage: 'not_configured', ignoredDeclarations: 0, declaredNetworks: [], assigned: [], visitors: [],
    counts: { observedElsewhere: 0, unidentified: 0, unknown: 0, visiting: 0 }, truncated: { assigned: false, visitors: false },
  }),
  'POST /topology/sites/:id/health': (_u, b, id) => ({
    siteId: id, graphRevision: '1', healthRevision: '1', freshUntil: null, nodes: (b?.nodeIds ?? []).map((x: string) => ({ id: x, health: health('node') })), relationships: (b?.relationshipIds ?? []).map((x: string) => ({ id: x, health: health('relationship') })),
  }),
  'GET /devices/management-posture/summary': (u) => postureSummary(u),
  'GET /devices/management-posture/devices': (u) => postureDevices(u),
  'POST /devices/query': (u, b) => devicesQuery(u, b),
  'GET /security/trends': (u) => trends(u),
  'GET /config': () => { const a = at('GET /config'); return { ...a, previewFeatures: [...new Set([...(a.previewFeatures ?? []), 'c2c_backup'])] }; },
  'GET /config/preview-features': () => ({ partnerPreviews: [{ key: 'device_compare', enabledAt: NOW }] }),
  'GET /devices/:id': (u, b, id) => device(u, b, id),
  'GET /devices/:id/patches': (_u, _b, id) => devicePatches(id),
  'GET /devices/:id/software': (u, _b, id) => deviceSoftware(u, id),
};
