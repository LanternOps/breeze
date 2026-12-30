/**
 * #14311: a page that mounts the shared list with a projection (OneDrive,
 * security status, vendor updates, ...) exports its own columns: the request
 * names `projection.field` pairs with the header the page shows, and the
 * server writes each row's value of that field.
 */
import { describe, expect, it } from 'vitest';
import type { DeviceSummary } from '@breeze/shared';
import {
  deviceListExportBodySchema,
  devicesToCsv,
  exportableColumns,
  exportProjectionColumns,
} from './export';

const agent = (projections: Record<string, unknown>): DeviceSummary =>
  ({
    rowId: 'agent:1', id: '1', class: 'agent', hostname: 'qa-01', displayName: null, status: 'online',
    orgName: 'Org', siteName: 'Site', tags: [], projections,
  }) as unknown as DeviceSummary;

const include = [{ name: 'onedrive', args: {} }];

describe('export projection columns', () => {
  it('accepts projectionColumns in the body and rejects an unknown key', () => {
    const query = { scope: {}, class: 'all', page: 1, pageSize: 50 };
    const ok = deviceListExportBodySchema.safeParse({
      query, columns: ['hostname'], projectionColumns: [{ header: 'Sign-in', projection: 'onedrive', field: 'signedIn' }],
    });
    expect(ok.success).toBe(true);
    const bad = deviceListExportBodySchema.safeParse({ query, columns: ['hostname'], projectionColumns: [{ header: '', projection: 'onedrive', field: 'signedIn' }] });
    expect(bad.success).toBe(false);
  });

  it('writes the page columns after the device columns, with the headers the page sends', () => {
    const cols = exportProjectionColumns(include, [
      { header: 'Sign-in', projection: 'onedrive', field: 'signedIn' },
      { header: 'Mounted', projection: 'onedrive', field: 'mountedCount' },
      { header: 'Last reported', projection: 'onedrive', field: 'lastReportedAt' },
    ]);
    const csv = devicesToCsv(exportableColumns(['hostname']), [
      agent({ onedrive: { signedIn: true, mountedCount: 2, lastReportedAt: '2026-12-01T10:00:00.000Z' } }),
      agent({ onedrive: { signedIn: null, mountedCount: null, lastReportedAt: null } }),
    ], {}, cols);
    expect(csv.split('\n')).toEqual([
      '"Device","Hostname","Sign-in","Mounted","Last reported"',
      '"qa-01","qa-01","Yes","2","2026-12-01T10:00:00.000Z"',
      '"qa-01","qa-01","","",""',
    ]);
  });

  it('writes the exact time of the last patch install, and a blank without one (#15498)', () => {
    const cols = exportProjectionColumns([{ name: 'patch', args: {} }], [
      { header: 'Last patch installed', projection: 'patch', field: 'lastInstalledAt' },
    ]);
    const csv = devicesToCsv(exportableColumns(['hostname']), [
      agent({ patch: { lastInstalledAt: '2026-12-01T10:11:12.345Z' } }), agent({ patch: { lastInstalledAt: null } }), agent({}),
    ], {}, cols);
    expect(csv.split('\n')).toEqual([
      '"Device","Hostname","Last patch installed"', '"qa-01","qa-01","2026-12-01T10:11:12.345Z"', '"qa-01","qa-01",""', '"qa-01","qa-01",""',
    ]);
  });

  // The Firewall column reads "Unknown" for a report without a firewall
  // reading; a device with no report says so (#14388, #15690).
  it('writes Unknown for a reported device without a firewall reading, Not reported for one with no report, and a blank for a row without the projection', () => {
    const cols = exportProjectionColumns([{ name: 'securityStatus', args: {} }], [
      { header: 'Firewall', projection: 'securityStatus', field: 'firewallEnabled' },
    ]);
    const csv = devicesToCsv(['hostname'], [
      agent({ securityStatus: { reported: true, firewallEnabled: true } }),
      agent({ securityStatus: { reported: true, firewallEnabled: false } }),
      agent({ securityStatus: { reported: true, firewallEnabled: null } }),
      agent({ securityStatus: { reported: false, firewallEnabled: null } }),
      agent({}),
    ], {}, cols);
    expect(csv.split('\n')).toEqual([
      '"Device","Hostname","Firewall"',
      '"qa-01","qa-01","Yes"',
      '"qa-01","qa-01","No"',
      '"qa-01","qa-01","Unknown"',
      '"qa-01","qa-01","Not reported"',
      '"qa-01","qa-01",""',
    ]);
  });

  it('writes the words the Encryption and Password policy pages show for what was not measured', () => {
    const cols = exportProjectionColumns([{ name: 'securityStatus', args: {} }], [
      { header: 'Encryption', projection: 'securityStatus', field: 'encryptionStatus' },
      { header: 'Password', projection: 'securityStatus', field: 'passwordPolicyCompliant' },
    ]);
    const csv = devicesToCsv(['hostname'], [
      agent({ securityStatus: { reported: true, encryptionStatus: 'unencrypted', passwordPolicyCompliant: false } }),
      agent({ securityStatus: { reported: true, encryptionStatus: 'unknown', passwordPolicyCompliant: null } }),
      agent({ securityStatus: { reported: false, encryptionStatus: null, passwordPolicyCompliant: null } }),
      agent({}),
    ], {}, cols);
    expect(csv.split('\n').slice(1)).toEqual([
      '"qa-01","qa-01","unencrypted","No"', '"qa-01","qa-01","unknown","Unknown"', '"qa-01","qa-01","Not reported","Not reported"', '"qa-01","qa-01","",""',
    ]);
  });

  it('keeps a blank for an empty security field that is no fact', () => {
    const cols = exportProjectionColumns([{ name: 'securityStatus', args: {} }], [
      { header: 'Last scan', projection: 'securityStatus', field: 'lastScanAt' },
      { header: 'Risk', projection: 'securityStatus', field: 'riskLevel' },
    ]);
    const csv = devicesToCsv(['hostname'], [
      agent({ securityStatus: { reported: true, lastScanAt: null, riskLevel: 'low' } }), agent({ securityStatus: { reported: false, lastScanAt: null, riskLevel: null } }),
    ], {}, cols);
    expect(csv.split('\n').slice(1)).toEqual(['"qa-01","qa-01","","low"', '"qa-01","qa-01","",""']);
  });

  // The Removal column draws the removal's state and, on its own line, an
  // automatic uninstall; the file carries both (#14840).
  it('writes the automatic uninstall of the Removal column, alone or after the state', () => {
    const cols = exportProjectionColumns([{ name: 'softwareRemoval', args: { name: 'Browser' } }], [
      { header: 'Removal', projection: 'softwareRemoval', field: 'status' },
    ]);
    const removal = (status: string | null, automatic: string | null) => agent({ softwareRemoval: { status, automatic, runId: null, reason: null, completedAt: null } });
    const csv = devicesToCsv(['hostname'], [
      removal(null, 'queued'), removal(null, 'running'), removal(null, 'failed'),
      removal(null, 'waiting'), removal('found_again', 'queued'), removal('failed', null), removal(null, null), agent({}),
    ], {}, cols);
    expect(csv.split('\n')).toEqual([
      '"Device","Hostname","Removal"',
      '"qa-01","qa-01","automatic uninstall queued"',
      '"qa-01","qa-01","automatic uninstall running"',
      '"qa-01","qa-01","automatic uninstall failed"',
      '"qa-01","qa-01","automatic uninstall waiting for a maintenance window"',
      '"qa-01","qa-01","found_again, automatic uninstall queued"',
      '"qa-01","qa-01","failed"',
      '"qa-01","qa-01",""',
      '"qa-01","qa-01",""',
    ]);
  });

  it('writes an object value by its name and a list by its entries', () => {
    const cols = exportProjectionColumns([{ name: 'securityStatus', args: {} }, { name: 'software', args: {} }], [
      { header: 'Provider', projection: 'securityStatus', field: 'provider' },
      { header: 'Version', projection: 'software', field: 'versions' },
    ]);
    const csv = devicesToCsv(['hostname'], [agent({ securityStatus: { provider: { id: 'defender', name: 'Defender' } }, software: { versions: ['1.0', '2.0'] } })], {}, cols);
    expect(csv.split('\n')[1]).toBe('"qa-01","qa-01","Defender","1.0, 2.0"');
  });

  it('refuses a projection the query does not include and a field the projection does not read', () => {
    expect(() => exportProjectionColumns(include, [{ header: 'X', projection: 'patch', field: 'pending' }])).toThrow(/not included/);
    expect(() => exportProjectionColumns(include, [{ header: 'X', projection: 'onedrive', field: 'nope' }])).toThrow(/no field/);
  });
});
