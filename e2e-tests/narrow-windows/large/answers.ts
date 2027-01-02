// The large company. Lists page exactly as apps/api/src/routes do (limit, largest page, total).
import { ID, NOW } from '../names';
import { deviceAnswers } from '../answers/devices';
import { operationAnswers } from '../answers/operations';
import { organizationAnswers } from '../answers/organizations';
import { serviceAnswers } from '../answers/service';
import { shellAnswers } from '../answers/shell';
export const base: Record<string, any> = { ...shellAnswers, ...deviceAnswers, ...organizationAnswers, ...serviceAnswers, ...operationAnswers };
export const at = (k: string) => { const a = base[k]; return typeof a === 'function' ? a(new URL('http://x/')) : a; };
export const row0 = (k: string) => { const a = at(k); return (Array.isArray(a) ? a : a.data ?? a.flows ?? a.entries)[0]; };
export const gid = (p: number, n: number) => `${p}0000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const ago = (min: number) => new Date(Date.parse(NOW) - min * 60000).toISOString();
export const pick = <T,>(a: readonly T[], n: number) => a[((n % a.length) + a.length) % a.length];
// A fixed shuffle, so that neighbours are not alike.
export const mix = (n: number) => (Math.imul(n + 7, 2654435761) >>> 0);

const A = ['Harbour', 'Northwind', 'Lakeside', 'Riverside', 'Summit', 'Oakfield', 'Granite', 'Bluewater', 'Maple', 'Cedar', 'Ironbridge', 'Silverline', 'Westgate', 'Eastgate', 'Highland', 'Meadow', 'Stonebridge', 'Clearview', 'Redwood', 'Fairmont'];
const B = ['Dental Group', 'Legal Partners', 'Accounting', 'Logistics', 'Veterinary Clinic', 'Architects', 'Insurance', 'Property Management', 'Manufacturing', 'Primary School'];
const SPECIAL = [
  'Northwind Harbour Logistics Partners',
  'Association of Independent Municipal Waterworks, Northern Region', // 64
  'Association of Independent Municipal Waterworks, Southern Region',
  'Regional Cooperative for Agricultural Machinery and Spare Parts AG', // 66
  'Donaudampfschifffahrtsgesellschaft Betriebs- und Verwaltungs-GmbH', // 65
  'International Foundation for the Preservation of Historic Bridges', // 65
  'Общество с ограниченной ответственностью «Северная гавань»',
  'Lakeside Veterinary Clinic and Emergency Animal Hospital - Downtown',
  'Lakeside Veterinary Clinic and Emergency Animal Hospital - Airport',
];
export const ORGS = Array.from({ length: 200 }, (_, i) => ({
  ...row0('GET /orgs/organizations'), id: i === 0 ? ID.org : i === 1 ? ID.otherOrg : gid(3, i), slug: `customer-${i}`,
  name: SPECIAL[i] ?? `${pick(A, i)} ${pick(B, Math.floor(i / 20))}`, deviceCount: 0,
  billingAddressLine1: '1 Example Street', billingAddressLine2: null, billingAddressCity: 'Example', billingAddressRegion: null,
}));
const TOWN = ['Head office', 'Warehouse', 'Branch office North', 'Branch office South', 'Production hall 1', 'Production hall 2', 'Data center', 'Reception', 'Workshop', 'Training center', 'Outpost East', 'Outpost West', 'Home workers', 'Showroom', 'Archive'];
export const SITES = ORGS.flatMap((o, i) => Array.from({ length: i < 2 ? 15 : 1 + (mix(i) % 15) }, (_, s) => ({
  ...row0('GET /orgs/sites'), id: i === 0 && s === 0 ? ID.site : gid(4, i * 16 + s), orgId: o.id, orgName: o.name, name: TOWN[s], timezone: 'Europe/Berlin', deviceCount: 0, removedDeviceCount: 0,
  address: { line1: `${s + 1} Example Street`, line2: '', city: 'Example', state: '', postalCode: '00000', country: 'DE' },
})));
const sitesOf = new Map<string, typeof SITES>(); for (const s of SITES) sitesOf.set(s.orgId, [...(sitesOf.get(s.orgId) ?? []), s]);

const OSS = [['windows', 'Windows 11 Pro 24H2', 'workstation'], ['windows', 'Windows Server 2022 Standard', 'server'], ['macos', 'macOS 15.1', 'workstation'], ['linux', 'Ubuntu 24.04 LTS', 'server']] as const;
const FIRST_DEVICES = +(process.env.FIRST_ORG_DEVICES ?? 640);
const KIND = ['WS', 'LAPTOP', 'SRV', 'KIOSK'];
const q0 = (at('POST /devices/query') as any).data[0];
export const DEVICES = Array.from({ length: 5000 }, (_, i) => {
  // The first customer has 640 devices (or as many as FIRST_ORG_DEVICES says), the rest share the others.
  const org = i < FIRST_DEVICES ? ORGS[0] : ORGS[1 + (i % 199)]; const ss = sitesOf.get(org.id)!; const site = pick(ss, mix(i));
  const os = OSS[[0, 0, 0, 0, 1, 1, 2, 3][mix(i) % 8]!]!; const st = mix(i) % 11 < 8 ? 'online' : 'offline';
  const id = i === 0 ? ID.device : gid(5, i);
  // Every customer names its front desk alike: 200 devices share one name.
  const hostname = i === 0 ? 'NWH-SRV-0001' : i >= FIRST_DEVICES && i < FIRST_DEVICES + 200 ? 'FRONTDESK-01' : `${org.name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'SEV'}-${pick(KIND, mix(i))}-${String(i).padStart(4, '0')}`;
  const common = { id, hostname, displayName: null, orgId: org.id, orgName: org.name, siteId: site.id, siteName: site.name, status: st, lastSeenAt: st === 'online' ? NOW : ago(600 + i), agentVersion: '0.135.0', tags: i % 7 ? [] : ['server'] };
  return { common, legacy: { ...row0('GET /devices'), ...common, osType: os[0], osVersion: os[1], deviceRole: os[2] },
    list: { ...q0, ...common, rowId: `agent:${id}`, agentId: id, os: os[0], osVersion: os[1], deviceRole: os[2], serialNumber: `SN${100000 + i}`, cpuModel: 'Example CPU 8', hardwareModel: 'Example Model 5', productSku: 'EX-5', agentServerUrl: 'https://rmm.example.com', lastUser: 'j.doe', activeVpns: [] } };
});
for (const d of DEVICES) { ORGS.find((o) => o.id === d.common.orgId)!.deviceCount++; SITES.find((s) => s.id === d.common.siteId)!.deviceCount++; }

const SEV = ['critical', 'high', 'medium', 'medium', 'low', 'low', 'info'];
const AT = ['Disk C: is nearly full', 'Device offline for more than 30 minutes', 'CPU above 95 % for 15 minutes', 'Backup has not run for 3 days', 'Service "Print Spooler" stopped', 'Memory above 90 %', 'Certificate expires in 7 days'];
export const ALERTS = Array.from({ length: 3000 }, (_, i) => { const d = DEVICES[mix(i) % 5000]!.common; return {
  ...row0('GET /alerts'), id: i === 0 ? ID.alert : gid(6, i), title: pick(AT, i), message: `${pick(AT, i)} on ${d.hostname}`, severity: pick(SEV, mix(i)), status: i % 9 ? 'active' : 'acknowledged',
  deviceId: d.id, deviceName: d.hostname, deviceHostname: d.hostname, ownerLabel: d.hostname, subjectName: d.hostname, orgId: d.orgId, orgName: d.orgName, ruleName: pick(AT, i), triggeredAt: ago(i * 7), createdAt: ago(i * 7),
  correlationGroupId: null, correlationRole: null, correlationGroupStatus: null, correlationMemberCount: null, correlationChildCount: null, noiseReductionPercent: null, aiVerdict: null, stale: false, deviceOfflineSince: null, siteId: d.siteId }; });
const FIRST = ['Alex', 'Robin', 'Sam', 'Kim', 'Jamie', 'Taylor', 'Casey', 'Jordan', 'Morgan', 'Riley'], LAST = ['Example', 'Sample', 'Muster', 'Placeholder', 'Specimen', 'Template'];
export const USERS = Array.from({ length: 60 }, (_, i) => ({ ...row0('GET /users'), id: i === 0 ? ID.user : gid(7, i), name: `${pick(FIRST, i)} ${pick(LAST, Math.floor(i / 10))}`, email: `person${i}@example.com`, roleName: i % 5 ? 'Technician' : 'Administrator' }));
const SUBJ = ['Printer does not print', 'Password reset', 'New employee starts Monday', 'Mail does not arrive', 'VPN drops every few minutes', 'Laptop is slow', 'Request for software'];
export const TICKETS = Array.from({ length: 1200 }, (_, i) => { const d = DEVICES[mix(i + 9) % 5000]!.common; const u = USERS[mix(i) % 60]!; return {
  ...row0('GET /tickets'), id: i === 0 ? ID.ticket : gid(8, i), internalNumber: `T-2026-${String(101200 - i).padStart(6, '0')}`, subject: pick(SUBJ, i), statusName: 'Open', priority: pick(['urgent', 'high', 'normal', 'normal', 'low'], mix(i)), orgId: d.orgId, orgName: d.orgName, deviceId: d.id, deviceHostname: d.hostname,
  assignedTo: i % 4 ? u.id : null, assigneeName: i % 4 ? u.name : null, submitterName: 'Jamie Example', unreadReplies: i % 6 ? 0 : 1, tags: [], createdAt: ago(i * 31), updatedAt: ago(i * 11), siteId: d.siteId }; });
const SC = ['Clear temporary files', 'Restart print spooler', 'Collect event logs', 'Update root certificates', 'Repair Windows Update', 'Check disk health', 'Rotate local administrator password', 'Inventory installed fonts'];
export const SCRIPTS = Array.from({ length: 400 }, (_, i) => { const o = i % 3 ? null : ORGS[i % 200]!; return { ...row0('GET /scripts'), id: i === 0 ? ID.script : gid(9, i), name: i % 10 === 9 ? 'Clear temporary files' : `${pick(SC, i)} ${Math.floor(i / 8) + 1}`, description: 'Runs as the system account.', category: pick(['Maintenance', 'Security', 'Printing', 'Diagnostics'], i), osTypes: [pick(['windows', 'macos', 'linux'], mix(i) % 4)], orgId: o?.id ?? null, orgName: o?.name ?? null, partnerId: o ? null : ID.partner }; });
export const POLICIES = Array.from({ length: 150 }, (_, i) => { const o = i % 3 ? null : ORGS[i % 200]!; const b = row0('GET /configuration-policies'); return { ...b, id: i === 0 ? ID.policy : gid(1, 4096 + i), name: i % 15 === 14 ? 'Workstations standard' : `${pick(['Workstations', 'Servers', 'Kiosks', 'Laptops'], i)} ${pick(['standard', 'strict', 'pilot'], i)} ${i}`, description: 'Updates, alerts and backup.', orgId: o?.id ?? null, orgName: o?.name ?? null, partnerId: o ? null : ID.partner,
  appliesTo: { ...b.appliesTo, assignmentCount: 200, targets: ORGS.slice(0, 3).map((x, n) => ({ assignmentId: gid(1, 9000 + i * 4 + n), level: 'organization', targetId: x.id, name: x.name, roleFilter: [], osFilter: [] })) } }; });
export const GROUPS = Array.from({ length: 90 }, (_, i) => { const o = ORGS[(i * 7) % 200]!; const p = i % 4 === 1; const own = p ? [] : DEVICES.filter((d) => d.common.orgId === o.id).map((d) => d.common.id); return { ...row0('GET /device-groups'), id: gid(1, 8192 + i), orgId: p ? null : o.id, orgName: p ? null : o.name, ownerScope: p ? 'partner' : 'organization', name: p ? `Fleet wide ${i}` : i % 5 ? 'All servers' : `Group of pilots ${i}`, description: '', type: i % 2 ? 'dynamic' : 'static', deviceCount: p ? 5000 : own.length, deviceIds: own, policy: null }; });
export const INVOICES = Array.from({ length: 800 }, (_, i) => { const o = ORGS[mix(i) % 200]!; return { ...row0('GET /invoices'), id: i === 0 ? ID.invoice : gid(1, 16384 + i), invoiceNumber: `INV-2026-${String(800 - i).padStart(6, '0')}`, orgId: o.id, orgName: o.name, billToName: o.name, status: pick(['sent', 'overdue', 'paid', 'draft', 'paid'], mix(i)), subtotal: '707894.94', taxTotal: '134500.04', total: `${100000 + (mix(i) % 899999)}.98`, amountPaid: '0.00', balance: `${100000 + (mix(i) % 899999)}.98` }; });
export const QUOTES = Array.from({ length: 300 }, (_, i) => { const o = ORGS[mix(i) % 200]!; return { ...row0('GET /quotes'), id: i === 0 ? ID.quote : gid(1, 20480 + i), quoteNumber: `Q-2026-${String(300 - i).padStart(6, '0')}`, title: 'Renewal of the workstations', orgId: o.id, billToName: o.name, total: `${100000 + (mix(i) % 899999)}.98`, status: pick(['draft', 'sent', 'accepted', 'declined'], i) }; });
export const CONTRACTS = Array.from({ length: 260 }, (_, i) => { const o = ORGS[i % 200]!; return { ...row0('GET /contracts'), id: i === 0 ? ID.contract : gid(1, 24576 + i), name: i % 2 ? 'Managed service' : 'Managed service, servers', orgId: o.id, estimatedPeriodValue: '123456.78' }; });
export const CATALOG = Array.from({ length: 300 }, (_, i) => ({ ...row0('GET /catalog'), id: gid(1, 28672 + i), name: `${pick(['Notebook 14 inch', 'Notebook 14 inch, 32 GB', 'Managed endpoint', 'Firewall, one year', 'Monitor 27 inch'], i)} ${Math.floor(i / 5) + 1}`, sku: `SKU-${1000 + i}`, description: '', costBasis: '103456.78', prices: [{ currencyCode: 'EUR', unitPrice: '123456.78' }] }));
export const SOFTWARE = Array.from({ length: 1400 }, (_, i) => ({ ...row0('GET /software-inventory'), name: `${pick(['Example Reader', 'Example Office', 'Example Browser', 'Example Runtime x64'], i)} ${i}`, vendor: 'Example Software', deviceCount: 5000 - i * 3, versions: [{ version: '12.4.1', count: 5000 - i * 3 }] }));
const PT = ['Cumulative Update for Windows 11 24H2 for x64-based Systems', 'Security Intelligence Update', '.NET 9.0 Update for x64', 'Example Browser'];
export const PATCHES = Array.from({ length: 1100 }, (_, i) => ({ ...row0('GET /patches'), id: gid(1, 32768 + i), title: `${pick(PT, i)} (KB50${String(10000 + i)})`, externalId: `KB50${10000 + i}`, outstandingDeviceCount: Math.max(1, 4900 - i * 4), description: '', vendor: 'Example' }));
const logs = Array.from({ length: 12840 }, (_, i) => ({ ...row0('GET /audit-logs/logs'), id: gid(2, 65536 + i), timestamp: ago(i * 3), orgId: ORGS[mix(i) % 200]!.id }));
const many = (k: string, n: number, over: (i: number) => object) => Array.from({ length: n }, (_, i) => ({ ...row0(k), id: gid(2, 200000 + k.length * 5000 + i), ...over(i) }));
const AUTOS = many('GET /automations', 180, (i) => ({ name: `Nightly job ${i + 1}`, description: '', orgId: ORGS[i]!.id, conversion: null }));
const KEYS = many('GET /enrollment-keys', 420, (i) => ({ name: `Roll-out ${i + 1}`, orgId: ORGS[i % 200]!.id, siteName: 'Head office' }));
const APIKEYS = many('GET /api-keys', 130, (i) => ({ name: `Integration ${i + 1}`, orgId: ORGS[i]!.id, orgName: ORGS[i]!.name }));
const HOOKS = many('GET /webhooks', 130, (i) => ({ name: `Hook ${i + 1}`, orgId: ORGS[i]!.id }));
const MONS = many('GET /monitor-definitions', 160, (i) => ({ name: `Watch ${i + 1}`, description: '', orgId: i % 2 ? ORGS[i]!.id : null, partnerId: i % 2 ? null : ID.partner }));
const FLOWS = many('GET /flows', 150, (i) => ({ name: `Flow ${i + 1}`, orgId: ORGS[i]!.id }));
const ROLES = many('GET /roles', 24, (i) => ({ name: `Role ${i + 1}`, description: '', userCount: 60 }));
const FIELDS = many('GET /custom-fields', 60, (i) => ({ name: `Field ${i + 1}`, fieldKey: `field_${i + 1}` }));
const RINGS = many('GET /update-rings', 30, (i) => ({ name: `Ring ${i + 1}`, description: '', ringOrder: i }));
const ENTRIES = many('GET /time-entries', 640, (i) => ({ startedAt: ago(i * 50 + 60), endedAt: ago(i * 50 + 15), durationMinutes: 45, billableMinutes: 45, description: 'Remote help', hourlyRate: '120.00', userId: USERS[i % 60]!.id, userName: USERS[i % 60]!.name, orgId: ORGS[i % 200]!.id, orgName: ORGS[i % 200]!.name, ticketId: TICKETS[i]!.id, ticketNumber: TICKETS[i]!.internalNumber, ticketSubject: TICKETS[i]!.subject }));
const SWCAT = Array.from({ length: 240 }, (_, i) => ({ id: gid(2, 400000 + i), orgId: null, partnerId: ID.partner, name: `Package ${i + 1}`, vendor: 'Example Software', description: '', category: 'utility', iconUrl: null, websiteUrl: null, isManaged: true, integrationProvider: null, createdAt: NOW, updatedAt: NOW, latestVersion: '1.2.3', versionCount: 1 }));
const SUMS = (rows: any[], k: string, keys: string[]) => Object.fromEntries(keys.map((x) => [x, rows.filter((r) => r[k] === x).length]));

const LC = (v: unknown) => String(v ?? '').toLowerCase();
type Paging = { def?: number; max?: number; mode?: 'page' | 'offset' | 'none'; total?: 'pagination' | 'top' | 'topIfAsked' };
export function list(rows: any[], url: URL, searchIn: string[], p: Paging = {}, filters: Record<string, string> = {}) {
  const q = url.searchParams; let r = rows;
  const org = q.get('orgId') ?? q.get('organizationId'); if (org && 'orgId' in (rows[0] ?? {})) r = r.filter((x) => x.orgId === org || (x.orgId === null));
  const s = LC(q.get('search') ?? q.get('q')).trim(); if (s) r = r.filter((x) => searchIn.some((k) => LC(x[k]).includes(s)));
  for (const [param, field] of Object.entries(filters)) { const v = q.get(param); if (v) { const set = v.split(','); r = r.filter((x) => Array.isArray(x[field]) ? x[field].some((y: string) => set.includes(y)) : set.includes(String(x[field]))); } }
  const max = p.max ?? 100, def = p.def ?? 50, limit = Math.min(max, Math.max(1, parseInt(q.get('limit') ?? String(def), 10) || def));
  if (p.mode === 'none') return { data: r, total: r.length };
  const page = Math.max(1, parseInt(q.get('page') ?? '1', 10) || 1), offset = p.mode === 'offset' ? parseInt(q.get('offset') ?? '0', 10) || 0 : (page - 1) * limit;
  const data = r.slice(offset, offset + limit);
  if (p.total === 'topIfAsked') return q.get('includeTotal') === 'true' ? { data, total: r.length } : { data };
  if (p.total === 'top') return { data, total: r.length, limit, offset };
  return { data, pagination: p.mode === 'offset' ? { limit, offset, total: r.length } : { page, limit, total: r.length } };
}
function devicesFor(url: URL) { const q = url.searchParams; let r = DEVICES;
  const org = q.get('orgId'), site = q.get('siteId'), s = LC(q.get('search')), os = q.get('osType'), st = q.get('status');
  if (org) r = r.filter((d) => d.common.orgId === org); if (site) r = r.filter((d) => d.common.siteId === site); if (os) r = r.filter((d) => d.legacy.osType === os); if (st) r = r.filter((d) => d.common.status === st);
  if (s) r = r.filter((d) => LC(d.common.hostname).includes(s)); return r; }
const byName = [...DEVICES].sort((a, b) => a.common.hostname < b.common.hostname ? -1 : a.common.hostname > b.common.hostname ? 1 : a.common.id < b.common.id ? -1 : 1);
const inName = (r: typeof DEVICES) => { const s = new Set(r); return r.length === 5000 ? byName : byName.filter((d) => s.has(d)); };
const alertSum = (r: any[]) => { const open = r; return { bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0, ...SUMS(r, 'severity', ['critical', 'high', 'medium', 'low', 'info']) }, openBySeverity: SUMS(open, 'severity', ['critical', 'high', 'medium', 'low', 'info']), byStatus: { ...SUMS(r, 'status', ['active', 'acknowledged']), resolved: 12345, suppressed: 48, dismissed: 7 }, stale: 0, total: r.length + 12400 }; };

export const big: Record<string, (url: URL, body: any, id?: string) => unknown> = {
  'GET /orgs/partners': () => { const a = structuredClone(at('GET /orgs/partners')); a.data[0].name = 'Example Managed Services'; return a; },
  'GET /orgs/partners/me': () => ({ ...at('GET /orgs/partners/me'), name: 'Example Managed Services' }),
  'GET /partner/me': () => ({ ...at('GET /partner/me'), name: 'Example Managed Services' }),
  'GET /orgs/organizations': (u) => list(ORGS, u, ['name']), 'GET /orgs': (u) => list(ORGS, u, ['name']),
  'GET /orgs/organizations/:id': (_u, _b, id) => ({ ...at('GET /orgs/organizations/:id'), ...(ORGS.find((o) => o.id === id) ?? {}) }),
  'GET /orgs/sites': (u) => list(SITES, u, ['name']),
  'GET /orgs/account-readiness': () => { const a = at('GET /orgs/account-readiness'); return { ...a, orgs: ORGS.map((o, i) => ({ ...a.orgs[i % 2], orgId: o.id, setup: { ...a.orgs[i % 2].setup, sites: sitesOf.get(o.id)!.length, devices: o.deviceCount, lastSeenAt: NOW } })) }; },
  'GET /devices': (u) => { const q = u.searchParams, limit = Math.min(1000, parseInt(q.get('limit') ?? '500', 10) || 500); const cursorMode = !q.has('page') || q.has('cursor'); const r = inName(devicesFor(u));
    if (cursorMode) { const o = parseInt(q.get('cursor') ?? '0', 10) || 0; return { data: r.slice(o, o + limit).map((d) => d.legacy), pagination: { nextCursor: o + limit < r.length ? String(o + limit) : null, limit, ...(q.get('includeTotal') === 'true' ? { total: r.length } : {}) }, sort: { by: 'hostname', dir: 'asc' } }; }
    const page = Number(q.get('page')); return { data: r.slice((page - 1) * limit, page * limit).map((d) => d.legacy), pagination: { page, limit, total: r.length } }; },
  'GET /devices/options': (u) => { const q = u.searchParams, limit = Math.min(100, Number(q.get('limit') ?? 50)); let r = inName(devicesFor(u)); const o = Number(q.get('cursor') ?? 0) || 0; const inc = (q.get('includeIds') ?? '').split(',').filter(Boolean);
    // `orgId` is what the repair of finding 1 needs. The route did not send it when this was written.
    const pub = (d: any) => ({ id: d.common.id, hostname: d.common.hostname, displayName: null, orgId: d.common.orgId, siteId: d.common.siteId, siteName: d.common.siteName, osType: d.legacy.osType, status: d.common.status, deviceRole: d.legacy.deviceRole });
    const rows = new Map(r.slice(o, o + limit).map((d) => [d.common.id, pub(d)])); for (const d of DEVICES) if (inc.includes(d.common.id)) rows.set(d.common.id, pub(d));
    return { data: [...rows.values()], page: { nextCursor: o + limit < r.length ? String(o + limit) : null, returned: rows.size, total: r.length, hasMore: o + limit < r.length, observedAt: NOW } }; },
  'GET /devices/stats': (u) => { const r = devicesFor(u), on = r.filter((d) => d.common.status === 'online').length; return { data: { total: r.length, online: on, offline: r.length - on, byStatus: { online: on, offline: r.length - on }, migrationRequiredCount: 3, logShippingFailingCount: 12 } }; },
  'GET /devices/attention-counts': () => ({ counts: {} }),
  'POST /devices/query': (_u, b) => { const sc = b?.scope ?? {}; let r = DEVICES; if (sc.orgIds?.length) r = r.filter((d) => sc.orgIds.includes(d.common.orgId)); if (sc.siteIds?.length) r = r.filter((d) => sc.siteIds.includes(d.common.siteId)); if (b?.search) r = r.filter((d) => LC(d.common.hostname).includes(LC(b.search)));
    r = inName(r); const n = b?.pageSize ?? 50, p = b?.page ?? 1; return { data: r.slice((p - 1) * n, p * n).map((d) => d.list), pagination: { page: p, pageSize: n, total: r.length }, classCounts: { agent: r.length, network: 0, manual: 0 }, appliedSort: b?.sort ?? null, evaluatedAt: NOW }; },
  'GET /devices/:id': (_u, _b, id) => { const d = DEVICES.find((x) => x.common.id === id); return { ...at('GET /devices/:id'), ...(d ? { ...d.common, osType: d.legacy.osType } : {}) }; },
  'GET /alerts': (u) => list(ALERTS, u, ['title', 'deviceHostname'], {}, { severity: 'severity', status: 'status', deviceId: 'deviceId', siteId: 'siteId' }),
  'GET /alerts/summary': (u) => alertSum(list(ALERTS, u, [], { mode: 'none' }).data),
  'GET /device-groups/:id/devices': (_u, _b, id) => { const g = GROUPS.find((x) => x.id === id)!; const r = g.ownerScope === 'partner' ? DEVICES : DEVICES.filter((d) => g.deviceIds.includes(d.common.id)); return { data: r.map((d) => ({ deviceId: d.common.id, orgId: d.common.orgId, isPinned: false, addedAt: NOW, addedBy: 'dynamic_rule', siteId: d.common.siteId, hostname: d.common.hostname, displayName: null, status: d.common.status, osType: d.legacy.osType })), total: r.length }; },
  'GET /configuration-policies/:id': (_u, _b, id) => { const a = at('GET /configuration-policies/:id'); return id === gid(1, 4097) ? { ...a, ...(a.data ? {} : POLICIES[1]), ...(a.data ? { data: { ...a.data, ...POLICIES[1] } } : {}) } : a; },
  'GET /monitor-definitions/:id': () => ({ data: { ...MONS[0], kind: 'patch_compliance', config: {}, attachments: [] } }),
  'GET /scripts/:id': (_u, _b, id) => { const a = at('GET /scripts/:id'), r = SCRIPTS.find((x: any) => x.id === id && x.id !== ID.script); if (!r) return a; const o = { ...(a.data ?? a), ...r, orgId: r.orgId ?? null, parameters: [] }; return a.data ? { ...a, data: o } : o; },
  'GET /nav/counts': () => ({ alerts: 3000, tickets: 1200 }),
  'GET /tickets': (u) => list(TICKETS, u, ['subject', 'internalNumber', 'orgName'], {}, { priority: 'priority', deviceId: 'deviceId', siteId: 'siteId' }),
  'GET /tickets/stats': (u) => { const r = list(TICKETS, u, [], { mode: 'none' }).data as any[]; return { data: { open: r.length, unassigned: r.filter((t) => !t.assignedTo).length, mine: r.filter((t) => t.assignedTo === ID.user).length, breached: r.length, atRisk: 0 } }; },
  'GET /scripts': (u) => list(SCRIPTS, u, ['name'], {}, { osType: 'osTypes', language: 'language', category: 'category' }),
  'GET /configuration-policies': (u) => list(POLICIES, u, ['name'], { def: 25 }, { status: 'status' }),
  'GET /device-groups': (u) => list(GROUPS, u, ['name'], { mode: 'none' }),
  'GET /users': () => ({ data: USERS }), 'GET /orgs/:id/users': () => ({ data: USERS }),
  'GET /invoices': (u) => list(INVOICES, u, ['invoiceNumber', 'billToName'], { total: 'topIfAsked' }, { status: 'status' }),
  'GET /invoices/totals': (u) => { const r = list(INVOICES, u, [], { mode: 'none' }).data as any[]; return { data: { totalCount: r.length, fallbackCurrencyCode: 'EUR', openCount: 320, overdueCount: 160, draftCount: 160, outstanding: [{ currencyCode: 'EUR', amount: '176543210.98' }] } }; },
  'GET /quotes': (u) => list(QUOTES, u, ['quoteNumber', 'title'], { total: 'topIfAsked' }, { status: 'status' }),
  'GET /contracts': (u) => list(CONTRACTS, u, ['name'], { total: 'topIfAsked' }, { status: 'status' }),
  'GET /catalog': (u) => { const q = u.searchParams; const a: any = list(CATALOG, u, ['name', 'sku'], { max: 200 }); return q.has('page') ? { ...a, nextCursor: null, partnerCurrencyCode: 'EUR' } : { data: a.data, nextCursor: a.pagination.total > a.pagination.limit ? a.data.at(-1)?.id : null, partnerCurrencyCode: 'EUR' }; },
  'GET /software-inventory': (u) => list(SOFTWARE, u, ['name', 'vendor'], { max: 500, mode: 'offset' }),
  'GET /patches': (u) => { const a: any = list(PATCHES, u, ['title'], { max: 200 }); return { ...a, counts: { microsoft: 800, third_party: 300 }, pagination: { ...a.pagination, catalogTotal: 1100 } }; },
  'GET /audit-logs': (u) => { const a: any = list(logs, u, ['action']); return { entries: a.data, pagination: a.pagination }; }, 'GET /audit-logs/logs': (u) => list(logs, u, ['action']),
  'GET /automations': (u) => ({ ...list(AUTOS, u, ['name']), jobCounts: { notMoved: 180 } }),
  'GET /enrollment-keys': (u) => list(KEYS, u, ['name']), 'GET /api-keys': (u) => ({ ...list(APIKEYS, u, ['name']), mcpToolListDefault: 'full', isAdmin: true }), 'GET /webhooks': (u) => list(HOOKS, u, ['name']),
  'GET /monitor-definitions': (u) => ({ data: list(MONS, u, ['name'], { mode: 'none' }).data }),
  'GET /flows': (u) => { const a: any = list(FLOWS, u, ['name']); return { flows: a.data, total: a.pagination.total }; },
  'GET /roles': () => ({ data: ROLES }), 'GET /custom-fields': () => ({ data: FIELDS }), 'GET /update-rings': () => ({ data: RINGS }),
  'GET /time-entries': (u) => list(ENTRIES, u, [], { max: 200, mode: 'offset', total: 'top' }, { userId: 'userId', ticketId: 'ticketId' }),
  'GET /software/catalog': (u) => list(SWCAT, u, ['name']),
  'GET /search': (u) => { const q = LC(u.searchParams.get('q')), lim = Number(u.searchParams.get('limit') ?? 20), n = Math.max(1, Math.min(8, Math.ceil(lim / 4))); const org = (o: any) => ({ orgId: o.orgId ?? null, orgName: ORGS.find((x) => x.id === o.orgId)?.name ?? null });
    const hit = (rows: any[], k: string) => rows.filter((r) => LC(r[k]).includes(q)).slice(0, n);
    return { results: [
      ...hit(DEVICES.map((d) => d.common), 'hostname').map((d) => ({ id: d.id, type: 'devices', title: d.hostname, description: d.status, ...org(d) })), ...hit(SITES, 'name').map((s) => ({ id: s.id, type: 'sites', title: s.name, href: `/sites/${s.id}`, ...org(s) })),
      ...hit(SCRIPTS, 'name').map((s) => ({ id: s.id, type: 'scripts', title: s.name, description: s.description, ...org(s) })), ...hit(ALERTS, 'title').map((a) => ({ id: a.id, type: 'alerts', title: a.title, description: a.severity, ...org(a) })),
      ...hit(ORGS, 'name').map((o) => ({ id: o.id, type: 'organizations', title: o.name, orgId: o.id, orgName: o.name })), ...hit(TICKETS, 'subject').map((t) => ({ id: t.id, type: 'tickets', title: `${t.internalNumber} ${t.subject}`, ...org(t) })),
    ] }; },
};
