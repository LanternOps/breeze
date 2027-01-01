import { describe, it, expect, vi, beforeEach } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../stores/auth', () => ({ fetchWithAuth }));
vi.mock('../components/shared/Toast', () => ({ showToast }));

import { mapEdrSeverity, promoteToIncident, findingToIncident } from './incidents';
import { exampleDetail, exampleRow } from '../components/security/threats/threatsTestKit';
import { ActionError } from './runAction';

describe('promoteToIncident suppressErrorToast', () => {
  const input: any = { orgId: 'o', title: 'abc', classification: 'edr-detection', severity: 'p3' };
  const conflict = () => ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ error: 'This finding has already been promoted to an incident' }) } as Response);

  it('toasts a 409 by default (existing callers unchanged)', async () => {
    fetchWithAuth.mockResolvedValueOnce(conflict());
    await expect(promoteToIncident(input)).rejects.toBeInstanceOf(ActionError);
    expect(showToast).toHaveBeenCalled();
  });

  it('suppresses the toast when asked, still throwing ActionError(409)', async () => {
    fetchWithAuth.mockResolvedValueOnce(conflict());
    const err = await promoteToIncident(input, { suppressErrorToast: (s) => s === 409 }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(err.status).toBe(409);
    expect(showToast).not.toHaveBeenCalled();
  });
});

function ok(b: unknown) {
  return { ok: true, status: 201, json: async () => b } as Response;
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('mapEdrSeverity', () => {
  it('maps EDR severities to p1-p4 with a safe default', () => {
    expect(mapEdrSeverity('critical')).toBe('p1');
    expect(mapEdrSeverity('HIGH')).toBe('p2');
    expect(mapEdrSeverity('medium')).toBe('p3');
    expect(mapEdrSeverity('low')).toBe('p4');
    expect(mapEdrSeverity(null)).toBe('p3');
    expect(mapEdrSeverity('weird')).toBe('p3');
  });
});

describe('promoteToIncident', () => {
  it('POSTs /incidents and returns the new id', async () => {
    let body: unknown;
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return Promise.resolve(ok({ id: 'inc-1' }));
    });
    const res = await promoteToIncident({
      orgId: 'org-1',
      title: 'X',
      classification: 'sentinelone-threat',
      severity: 'p1',
      affectedDevices: ['dev-9'],
    });
    expect(res).toEqual({ id: 'inc-1' });
    expect(fetchWithAuth.mock.calls[0][0]).toBe('/incidents');
    expect((body as any).orgId).toBe('org-1');
    expect((body as any).severity).toBe('p1');
  });
});

describe('findingToIncident', () => {
  it.each([
    ['breeze', 'security_threat', 'b0000000-0000-4000-8000-000000000001', 'breeze-threat', 'Breeze: Eicar-Test-File', 'p2', 'Promoted from Breeze threat "Eicar-Test-File" on Front desk.'],
    ['s1', 's1_threat', 's1-threat-1', 'sentinelone-threat', 'SentinelOne: example.exe', 'p1', 'Promoted from SentinelOne threat "example.exe" on Front desk.'],
    ['huntress', 'huntress_incident', 'huntress-incident-1', 'huntress-incident', 'Huntress: Persistent foothold', 'p3', 'Promoted from Huntress incident "Persistent foothold" on Front desk.'],
    ['edr', 'edr_detection', 'f0000000-0000-4000-8000-000000000001', 'edr-detection', 'Bitdefender GravityZone: Suspicious script', 'p3', 'Promoted from Bitdefender GravityZone detection "Suspicious script" on Front desk.'],
  ] as const)('%s: its line of the id table, a classification and a summary', (kind, sourceType, sourceRef, classification, title, severity, summary) => {
    const row = exampleRow(kind);
    expect(findingToIncident(row)).toEqual({
      orgId: row.orgId, title, classification, severity, summary, sourceType, sourceRef,
      affectedDevices: [row.device!.id], detectedAt: row.foundAt,
    });
  });

  it.each([['critical', 'p1'], ['high', 'p2'], ['medium', 'p3'], ['unknown', 'p3'], ['low', 'p4'], ['info', 'p4']] as const)('a finding of severity %s gives %s', (severity, incident) => {
    expect(findingToIncident(exampleRow('s1', { severity })).severity).toBe(incident);
  });

  it('puts the recommendation in the summary, else the description', () => {
    const row = exampleRow('huntress');
    expect(findingToIncident(row, exampleDetail(row)).summary).toMatch(/on Front desk\. What to do about it\.$/);
    expect(findingToIncident(row, exampleDetail(row, { recommendation: null })).summary).toMatch(/on Front desk\. What was found\.$/);
    expect(findingToIncident(row, exampleDetail(row, { recommendation: null, description: null })).summary).toMatch(/on Front desk\.$/);
  });

  it('names a device by its hostname when it has no display name, and does without a device', () => {
    const row = exampleRow('s1');
    expect(findingToIncident({ ...row, device: { ...row.device!, displayName: null } }).summary).toContain('on pc-01.');
    const bare = findingToIncident({ ...row, device: null });
    expect(bare.summary).toContain('on an unknown device.');
    expect(bare.affectedDevices).toEqual([]);
  });

  it('keeps to the lengths that the route takes', () => {
    const row = exampleRow('huntress', { title: 'x'.repeat(900) });
    const input = findingToIncident(row, exampleDetail(row, { recommendation: 'y'.repeat(20000) }));
    expect(input.title).toHaveLength(500);
    expect(input.summary).toHaveLength(10000);
  });
});
