// Actions on many devices of which a part is refused, and documents with many lines.
import { DEVICE_BULK_ACTIONS } from '../../../packages/shared/src/constants/deviceBulkActions';
import { DEVICES, INVOICES, QUOTES, TICKETS, at, gid, list, pick } from './answers';
import { more1 } from './more1';
import { ID, NOW } from '../names';

/** A contract that is still a draft: its page is the editor, with 300 lines. */
export const DRAFT_CONTRACT = gid(2, 970000);

const LC = (v: unknown) => String(v ?? '').toLowerCase();
const LIMITS = DEVICE_BULK_ACTIONS as Record<string, any>;
function matching(q: any, excluded: string[], action: string) {
  let r = DEVICES; const org = q?.scope?.orgIds; if (org?.length) r = r.filter((d) => org.includes(d.common.orgId)); if (q?.search) r = r.filter((d) => LC(d.common.hostname).includes(LC(q.search)));
  const all = r.length, out = new Set(excluded); r = r.filter((d) => !out.has(d.list.rowId)); const unticked = all - r.length; const l = LIMITS[action]!;
  const fit = l.classes.includes('agent') ? r.filter((d) => !l.excludeStatuses.includes(d.common.status) && !l.inMaintenance) : [];
  const orgs = new Set(fit.map((d) => d.common.orgId)).size;
  return { fit, skipped: { ...(unticked ? { excluded: unticked } : {}), ...(r.length - fit.length ? { status: r.length - fit.length } : {}) }, block: l.sameOrg && orgs > 1 ? 'mixedOrg' : fit.length < l.minTargets ? 'belowMin' : null, over: fit.length > l.maxTargets, max: l.maxTargets };
}
// Every tenth device says no: three reasons, as the routes give them.
const refusals = (ids: string[], codes: [string, string][]) => { const no = ids.filter((_, i) => i % 10 === 9); return { no: no.map((deviceId, i) => ({ deviceId, code: pick(codes, i)[0], message: pick(codes, i)[1] })), yes: ids.filter((_, i) => i % 10 !== 9) }; };
const line0 = at('GET /invoices/:id').data.lines[0];
const invoiceLines = Array.from({ length: +(process.env.INV ?? 2000) }, (_, i) => ({ ...line0, id: gid(2, 910000 + i), ticketId: TICKETS[i % 1200]!.id, ticketNumber: TICKETS[i % 1200]!.internalNumber, ticketSubject: TICKETS[i % 1200]!.subject, ticketCategory: null, name: 'Remote help', description: pick(['Remote help', 'On site', 'Preparation', 'Phone'], i), quantity: '0.75', unitPrice: '120.00', lineTotal: '90.00', sortOrder: i, workedMinutes: 45 }));
const qline0 = at('GET /quotes/:id').data.lines[0];
const quoteLines = Array.from({ length: +(process.env.QUO ?? 300) }, (_, i) => ({ ...qline0, id: gid(2, 920000 + i), name: `Notebook 14 inch ${i + 1}`, description: 'With a dock', sku: `SKU-${i}`, sortOrder: i }));

export const more5: Record<string, (url: URL, body: any, id?: string) => unknown> = {
  'POST /devices/query/targets': (_u, b) => {
    if (b.countOnly) return { counts: Object.fromEntries(b.actions.map((a: string) => { const m = matching(b.query, b.excluded ?? [], a); return [a, { eligible: m.fit.length, overCap: m.over, blockReason: m.block }]; })) };
    const m = matching(b.query, b.excluded ?? [], b.action); const ok = !m.over && !m.block;
    return { eligibleIds: ok ? m.fit.map((d) => d.common.id) : [], eligibleCount: m.fit.length, maxTargets: m.max, overCap: m.over, blockReason: m.block, skipped: m.skipped, deviceReportedFields: b.query?.search ? ['hostname'] : [], ...(b.action === 'move-site' && ok ? { moveFacts: m.fit.map((d) => ({ id: d.common.id, siteId: d.common.siteId })) } : {}) };
  },
  'POST /devices/bulk/commands': (_u, b) => { const { yes, no } = refusals(b.deviceIds, [['DECOMMISSIONED', 'Cannot send commands to a decommissioned device.'], ['TARGET_NOT_FOUND', 'Device not found or access denied.'], ['AGENT_UPGRADE_REQUIRED', 'The agent is too old.']]);
    if (b.type === 'wake') return { bulkId: gid(2, 1), succeeded: yes.map((deviceId) => ({ deviceId, commandId: gid(2, 2), relayDeviceId: deviceId })), failed: no };
    const off = new Set(DEVICES.filter((d) => d.common.status === 'offline').map((d) => d.common.id));
    return { commands: yes.map((deviceId, i) => ({ id: gid(2, 930000 + i), deviceId, type: b.type, status: 'pending', createdAt: NOW })), failed: no, skipped: yes.slice(0, 2).map((deviceId) => ({ deviceId, code: 'ALREADY_PENDING', commandId: gid(2, 3) })), queuedOffline: yes.filter((x) => off.has(x)) }; },
  'POST /devices/bulk/site': (_u, b) => { const ids = (b.devices ?? b.moves ?? b.deviceIds).map((x: any) => x.deviceId ?? x.id ?? x); const results = ids.map((id: string, i: number) => ({ id, outcome: i % 10 === 9 ? pick(['conflict', 'not_found', 'forbidden'], Math.floor(i / 10)) : 'moved' })); return { results, summary: { moved: results.filter((r: any) => r.outcome === 'moved').length, total: ids.length } }; },
  'POST /devices/bulk/maintenance': (_u, b) => { const { yes, no } = refusals(b.deviceIds, [['STATE_CONFLICT', 'Cannot enter maintenance mode while the device is "updating".']]); return { succeeded: yes.map((deviceId) => ({ deviceId, action: 'entered', maintenanceUntil: NOW })), failed: no }; },
  'POST /scripts/:id/execute': (_u, b) => ({ requestId: gid(2, 9), status: 'partially_queued', targets: b.deviceIds.map((requestedDeviceId: string, i: number) => i % 10 === 9 ? { requestedDeviceId, admission: pick(['denied', 'suppressed', 'excluded'], Math.floor(i / 10)), reasonCode: pick(['os_mismatch', 'maintenance', 'decommissioned'], Math.floor(i / 10)) } : { requestedDeviceId, admission: 'admitted', executionId: gid(2, 940000 + i), commandId: gid(2, 950000 + i), batchId: gid(2, 10), delivery: 'delivered' }) }),
  'POST /orgs/:id/invoices/assemble': () => ({ data: { invoice: { id: INVOICES[1]!.id }, blockedByCurrency: [], heldForHourBlock: null,
    missingRate: Array.from({ length: 140 }, (_, i) => ({ timeEntryId: gid(2, 960000 + i), id: gid(2, 960000 + i), ticketId: TICKETS[i]!.id, ticketNumber: TICKETS[i]!.internalNumber, ticketSubject: TICKETS[i]!.subject, subject: TICKETS[i]!.subject, description: 'Remote help', startedAt: NOW, hours: '0.75', minutes: 45, durationMinutes: 45, technicianName: 'Robin Example', userName: 'Robin Example' })) } }),
  'GET /invoices/:id': (_u, _b, id) => { const a = at('GET /invoices/:id'); if (id === ID.invoice) return a; const r = INVOICES.find((x) => x.id === id) ?? INVOICES[1]!; const d = a.data; return { data: { ...d, invoice: { ...d.invoice, id, invoiceNumber: null, status: 'draft', orgId: r.orgId, billToName: r.billToName, subtotal: '180000.00', total: '214200.00', balance: '214200.00' }, lines: invoiceLines, accountingSync: null } }; },
  'GET /quotes/:id': (_u, _b, id) => { const a = at('GET /quotes/:id'); if (id === ID.quote) return a; const r = QUOTES.find((x) => x.id === id) ?? QUOTES[1]!; const d = a.data, b = d.blocks.find((x: any) => x.blockType === 'line_items' || x.type === 'line_items') ?? d.blocks[2]; return { data: { ...d, quote: { ...d.quote, id, status: 'draft', orgId: r.orgId, billToName: r.billToName, title: r.title }, blocks: [b], lines: quoteLines.map((l) => ({ ...l, blockId: b.id })) } }; },
  'POST /quotes': () => ({ data: { id: QUOTES[1]!.id } }), 'POST /invoices': () => ({ data: { id: INVOICES[1]!.id } }),
  'GET /contracts/:id': (u, b, id) => { const real = more1['GET /contracts/:id']!; if (id !== DRAFT_CONTRACT) return real(u, b, id); const a = real(u, b, ID.contract) as any; return { data: { ...a.data, contract: { ...a.data.contract, id, status: 'draft' }, periods: [] } }; },
  'POST /contracts': () => ({ data: { id: DRAFT_CONTRACT } }), 'GET /pax8/integration': () => ({ data: null }),
  'GET /software/catalog/:id/versions': (_u, _b, id) => { const rows = Array.from({ length: 3 }, (_, i) => ({ id: gid(2, 980000 + i), catalogId: id, version: `4.${3 - i}.0`, isLatest: i === 0, releaseDate: NOW, supportedOs: ['windows'], architecture: 'x64', fileType: 'msi', fileSize: 48234567, downloadUrl: 'https://example.com/setup.msi', createdAt: NOW })); return { data: rows, versions: rows }; },
  'GET /software/catalog/:id/install-methods': () => ({ data: [], installMethods: [] }), 'GET /software/builtin-packages': () => ({ data: [] }),
};
