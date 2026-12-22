import { beforeEach, describe, expect, it, vi } from 'vitest';

const ledger = vi.hoisted(() => ({
  switchOn: true,
  provenance: { keyParked: true, deployKeyId: 'k1' as string | null },
}));

vi.mock('../unassignedPool/holdingAreaAccess', () => ({
  readHoldingAreaTechnicianAccess: vi.fn(async () => ledger.switchOn),
  readParkProvenance: vi.fn(async () => ledger.provenance),
}));

import { loadTechnicianTriageFacts } from './access';
import { readParkProvenance } from '../unassignedPool/holdingAreaAccess';

const exec = {} as never;
const input = (sourceParked: boolean) => ({
  partnerId: 'p1', sourceDeviceId: 'd1', sourceParked, evidenceLevel: 'hint' as const,
});

// #14584 follow-up: the §9.3 facts carry the ledger read behind keyParked,
// so confirm can record it without reading the ledger again.
describe('loadTechnicianTriageFacts', () => {
  beforeEach(() => {
    vi.mocked(readParkProvenance).mockClear();
    ledger.switchOn = true;
    ledger.provenance = { keyParked: true, deployKeyId: 'k1' };
  });

  it('a parked source with the switch on: keyParked and the provenance from one ledger read', async () => {
    const facts = await loadTechnicianTriageFacts(exec, input(true));
    expect(facts).toEqual({
      technicianAccess: true, keyParked: true, evidenceLevel: 'hint',
      provenance: { keyParked: true, deployKeyId: 'k1' },
    });
    expect(readParkProvenance).toHaveBeenCalledTimes(1);
    expect(readParkProvenance).toHaveBeenCalledWith(exec, 'd1', true);
  });

  it('a source no longer parked reads the ledger whatever the switch', async () => {
    ledger.switchOn = false;
    ledger.provenance = { keyParked: false, deployKeyId: null };
    const facts = await loadTechnicianTriageFacts(exec, input(false));
    expect(facts).toMatchObject({ technicianAccess: false, keyParked: false, provenance: { keyParked: false, deployKeyId: null } });
    expect(readParkProvenance).toHaveBeenCalledWith(exec, 'd1', false);
  });

  it('a parked source with the switch off: key-parked, the ledger is not read, no provenance', async () => {
    ledger.switchOn = false;
    const facts = await loadTechnicianTriageFacts(exec, input(true));
    expect(facts).toEqual({ technicianAccess: false, keyParked: true, evidenceLevel: 'hint' });
    expect(readParkProvenance).not.toHaveBeenCalled();
  });
});
