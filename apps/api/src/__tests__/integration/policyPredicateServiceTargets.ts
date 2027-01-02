/**
 * The alert, ticket and device vulnerability tables as targets of
 * policyPredicateDifferential.integration.test.ts, with the statements the
 * product runs on them and on the tables whose policies read them.
 */
import {
  fixedId, ORG_TENANT, rowId, SEEDED, TENANT_OFFSET, u, type Step, type Target, type Tenant, type Tenants,
} from './policyPredicateDifferentialModel';
import { AB, blindSteps, multiUpdate, special } from './policyPredicateNetworkTargets';

// Table numbers of the fixed ids.
const NO = { alerts: 40, tickets: 41, findings: 42, vulnerabilities: 43, notifications: 44, comments: 45 } as const;

// Rows on the device the devices script moves to the other organization: a
// SECURITY DEFINER trigger gives them the device's new organization.
const MOVED_DEVICE = (k: Tenant) => rowId(6, k, 'move');
export const ON_MOVED_DEVICE = {
  'public.alerts': (k: Tenant) => special(NO.alerts, 101, k),
  'public.tickets': (k: Tenant) => special(NO.tickets, 101, k),
  'public.device_vulnerabilities': (k: Tenant) => special(NO.findings, 101, k),
} as const;

// Statements on a table whose policies read the target: rows 1 and 2 of each
// tenant are seeded, row 3 is inserted.
const childId = (table: number, k: Tenant, n: number) => fixedId(table, TENANT_OFFSET[k] + n);
function childSteps(what: string, on: string, table: string, no: number, cols: string, row: (id: string, k: Tenant) => string, set: string): Step[] {
  return [
    { name: `read ${what}s`, kind: 'read', sql: `SELECT ${cols} FROM ${table} ORDER BY id` },
    ...AB.flatMap((k): Step[] => [
      { name: `insert a ${what} on the ${k} ${on}`, kind: 'insert', sql: `INSERT INTO ${table} (${cols}) VALUES ${row(childId(no, k, 3), k)} RETURNING id` },
      { name: `update a ${what} on the ${k} ${on}`, kind: 'update', sql: `UPDATE ${table} SET ${set} WHERE id = ${u(childId(no, k, 1))} RETURNING id` },
      { name: `delete a ${what} on the ${k} ${on}`, kind: 'delete', sql: `DELETE FROM ${table} WHERE id = ${u(childId(no, k, 2))} RETURNING id` },
    ]),
  ];
}

const multiInsert = (table: string, cols: string, rows: [string, string]): Step => ({
  name: 'multi-row insert into A and B', kind: 'insert', sql: `INSERT INTO ${table} (${cols}) VALUES ${rows.join(', ')} RETURNING ${cols}`,
});

// ---------------------------------------------------------------------------
// alerts, and alert_notifications, whose policies read it
// ---------------------------------------------------------------------------

const ALERT_COLS = 'id, org_id, device_id, status, severity, title';
const alertRow = (t: Tenants, id: string, k: Tenant, title: string, device = t.device[k]) =>
  `(${u(id)}, ${u(t.org[k])}, ${u(device)}, 'active', 'high', '${title}')`;
const alertInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.alerts (${ALERT_COLS}) VALUES ${alertRow(t, id, k, `inserted ${k}`)}`;
// The open alert of one workload is raised once.
const raise = (t: Tenants, n: number, k: Tenant) =>
  `INSERT INTO public.alerts (id, org_id, severity, title, owner_kind, owner_ref) VALUES `
  + `(${u(special(NO.alerts, n, k))}, ${u(t.org[k])}, 'high', 'raised ${n}', 'backup_workload', 'ppd-${k}') ON CONFLICT DO NOTHING RETURNING id, title`;
const NOTIFICATION_COLS = 'id, alert_id, status, error_message';
const notificationRow = (id: string, k: Tenant) => `(${u(id)}, ${u(rowId(NO.alerts, k, 'keep'))}, 'pending', 'seeded')`;
export const ALERTS: Target = {
  table: 'public.alerts',
  no: NO.alerts,
  cols: ALERT_COLS,
  policies: 4,
  id: (tenant, role) => rowId(NO.alerts, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.alerts (${ALERT_COLS}) VALUES `
    + SEEDED.map(([k, r]) => alertRow(t, rowId(NO.alerts, k, r), k, `${k} ${r}`)).join(', ')
    + AB.map((k) => `, ${alertRow(t, ON_MOVED_DEVICE['public.alerts'](k), k, `${k} on moved device`, MOVED_DEVICE(k))}`).join(''),
    `INSERT INTO public.alert_notifications (${NOTIFICATION_COLS}) VALUES `
    + AB.flatMap((k) => [1, 2].map((n) => notificationRow(childId(NO.notifications, k, n), k))).join(', '),
  ],
  insert: alertInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, device_id = ${u(t.device[to])}`,
  inPlaceSet: `status = 'acknowledged', acknowledged_at = now()`,
  extra: (t) => [
    ...AB.flatMap((k): Step[] => [
      { name: `raise the ${k} alert twice`, kind: 'insert', sql: [raise(t, 102, k), raise(t, 103, k)] },
      {
        name: `resolve the ${k} alert`, kind: 'update',
        sql: `UPDATE public.alerts SET status = 'resolved', resolved_at = now(), resolution_reason = 'manual', resolution_note = 'done' `
          + `WHERE id = ${u(rowId(NO.alerts, k, 'keep'))} AND status <> 'resolved' RETURNING ${ALERT_COLS}`,
      },
    ]),
    ...childSteps('notification', 'alert', 'public.alert_notifications', NO.notifications, NOTIFICATION_COLS, notificationRow, `status = 'sent', sent_at = now()`),
    multiInsert('public.alerts', ALERT_COLS, [alertRow(t, fixedId(NO.alerts, 61), 'A', 'multi A'), alertRow(t, fixedId(NO.alerts, 62), 'B', 'multi B')]),
    multiUpdate('public.alerts', 'title', ALERT_COLS),
    ...blindSteps(t, 'public.alerts', (id, k) => alertInsert(t, id, k), fixedId(NO.alerts, 70), `title = 'blind'`, `org_id = ${u(t.org.B)}`),
  ],
};

// ---------------------------------------------------------------------------
// tickets, and ticket_comments, whose policies read it and whose trigger
// updates the ticket with the caller's own access
// ---------------------------------------------------------------------------

const TICKET_COLS = 'id, org_id, device_id, ticket_number, subject, status';
const ticketRow = (t: Tenants, id: string, k: Tenant, subject: string, device = t.device[k]) =>
  `(${u(id)}, ${u(t.org[k])}, ${u(device)}, 'ppd-${id}', '${subject}', 'open')`;
const ticketInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.tickets (${TICKET_COLS}) VALUES ${ticketRow(t, id, k, `inserted ${k}`)}`;
const COMMENT_COLS = 'id, ticket_id, author_type, content';
const commentRow = (id: string, k: Tenant) => `(${u(id)}, ${u(rowId(NO.tickets, k, 'keep'))}, 'email', 'seeded')`;
// Named by a finding, which the ticket's delete unlinks.
const LINKED_TICKET = (k: Tenant) => special(NO.tickets, 102, k);
export const TICKETS: Target = {
  table: 'public.tickets',
  no: NO.tickets,
  cols: TICKET_COLS,
  policies: 4,
  id: (tenant, role) => rowId(NO.tickets, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.tickets (${TICKET_COLS}) VALUES `
    + SEEDED.map(([k, r]) => ticketRow(t, rowId(NO.tickets, k, r), k, `${k} ${r}`)).join(', ')
    + AB.map((k) => `, ${ticketRow(t, ON_MOVED_DEVICE['public.tickets'](k), k, `${k} on moved device`, MOVED_DEVICE(k))}`
      + `, ${ticketRow(t, LINKED_TICKET(k), k, `${k} linked`)}`).join(''),
    `INSERT INTO public.ticket_comments (${COMMENT_COLS}) VALUES `
    + AB.flatMap((k) => [1, 2].map((n) => commentRow(childId(NO.comments, k, n), k))).join(', '),
  ],
  insert: ticketInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, device_id = ${u(t.device[to])}`,
  inPlaceSet: `status = 'resolved', resolved_at = now(), resolution_note = 'updated'`,
  extra: (t) => [
    ...childSteps('comment', 'ticket', 'public.ticket_comments', NO.comments, COMMENT_COLS, commentRow, `content = 'updated', edited_at = now()`),
    ...AB.map((k): Step => ({
      name: `delete the ${k} ticket a finding names`, kind: 'delete', sql: `DELETE FROM public.tickets WHERE id = ${u(LINKED_TICKET(k))} RETURNING id`,
    })),
    multiInsert('public.tickets', TICKET_COLS, [ticketRow(t, fixedId(NO.tickets, 61), 'A', 'multi A'), ticketRow(t, fixedId(NO.tickets, 62), 'B', 'multi B')]),
    multiUpdate('public.tickets', 'subject', TICKET_COLS),
    ...blindSteps(t, 'public.tickets', (id, k) => ticketInsert(t, id, k), fixedId(NO.tickets, 70), `subject = 'blind'`, `org_id = ${u(t.org.B)}`),
  ],
};

// ---------------------------------------------------------------------------
// device_vulnerabilities
// ---------------------------------------------------------------------------

const VULNERABILITY = fixedId(NO.vulnerabilities, 1);
export const LINKED_FINDING = (k: Tenant) => special(NO.findings, 102, k);
const FINDING_COLS = 'id, org_id, device_id, vulnerability_id, status, mitigation_note, detected_at';
const FINDING_READ = 'id, org_id, device_id, status, mitigation_note, ticket_id';
const findingRow = (t: Tenants, id: string, k: Tenant, note: string, device = t.device[k]) =>
  `(${u(id)}, ${u(t.org[k])}, ${u(device)}, ${u(VULNERABILITY)}, 'open', '${note}', '2020-01-01')`;
const findingInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.device_vulnerabilities (${FINDING_COLS}) VALUES ${findingRow(t, id, k, `inserted ${k}`)}`;
export const DEVICE_VULNERABILITIES: Target = {
  table: 'public.device_vulnerabilities',
  no: NO.findings,
  cols: FINDING_READ,
  policies: 4,
  id: (tenant, role) => rowId(NO.findings, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.vulnerabilities (id, cve_id, source, description, raw_payload) VALUES (${u(VULNERABILITY)}, 'CVE-2020-99999', 'nvd', 'ppd', '{}')`,
    `INSERT INTO public.device_vulnerabilities (${FINDING_COLS}) VALUES `
    + SEEDED.map(([k, r]) => findingRow(t, rowId(NO.findings, k, r), k, `${k} ${r}`)).join(', ')
    + AB.map((k) => `, ${findingRow(t, ON_MOVED_DEVICE['public.device_vulnerabilities'](k), k, `${k} on moved device`, MOVED_DEVICE(k))}`
      + `, ${findingRow(t, LINKED_FINDING(k), k, `${k} linked`)}`).join(''),
    ...AB.map((k) => `UPDATE public.device_vulnerabilities SET ticket_id = ${u(LINKED_TICKET(k))} WHERE id = ${u(LINKED_FINDING(k))}`),
  ],
  insert: findingInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, device_id = ${u(t.device[to])}`,
  inPlaceSet: `status = 'accepted', accepted_until = now(), mitigation_note = 'updated'`,
  extra: (t) => [
    ...AB.map((k): Step => ({
      name: `open a ticket for the ${k} finding`, kind: 'update',
      sql: `UPDATE public.device_vulnerabilities SET ticket_id = ${u(rowId(NO.tickets, k, 'keep'))} WHERE id = ${u(rowId(NO.findings, k, 'keep'))} RETURNING ${FINDING_READ}`,
    })),
    multiInsert('public.device_vulnerabilities', FINDING_COLS, [findingRow(t, fixedId(NO.findings, 61), 'A', 'multi A'), findingRow(t, fixedId(NO.findings, 62), 'B', 'multi B')]),
    multiUpdate('public.device_vulnerabilities', 'mitigation_note', FINDING_READ),
    ...blindSteps(t, 'public.device_vulnerabilities', (id, k) => findingInsert(t, id, k), fixedId(NO.findings, 70),
      `mitigation_note = 'blind'`, `org_id = ${u(t.org.B)}`),
  ],
};

export const SERVICE_TARGETS: Target[] = [ALERTS, TICKETS, DEVICE_VULNERABILITIES];

/** The rows of the two child tables, as the owner reads them, without clock values. */
export const SERVICE_WITNESS = `
  SELECT w.kind, w.row FROM (
    SELECT 'alert_notifications' AS kind, (to_jsonb(x) - 'created_at' - 'sent_at')::text AS row FROM public.alert_notifications x
    UNION ALL SELECT 'ticket_comments', (to_jsonb(x) - 'created_at' - 'edited_at')::text FROM public.ticket_comments x
  ) w ORDER BY w.kind, w.row COLLATE "C"
`;
