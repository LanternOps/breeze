/**
 * #12956 W02 review (A2, B5) — the device-command report scope and how the
 * reports one call makes combine into the one the release worker classifies.
 */
import { describe, expect, it } from 'vitest';
import type { DeviceCommandReport } from './commandQueue';
import {
  deviceCommandReportOf,
  mergeDeviceCommandReports,
  reportCommandResult,
  reportDeviceCommand,
  withDeviceCommandReports,
} from './deviceCommandReports';

const agent = (status: 'completed' | 'failed' | 'timeout', commandId?: string): DeviceCommandReport =>
  ({ provenance: 'agent_result', status, ...(commandId ? { commandId } : {}) });
const notSent: DeviceCommandReport = { provenance: 'refused_before_send', status: 'failed' };
const server = (commandId?: string): DeviceCommandReport =>
  ({ provenance: 'server_outcome', status: 'failed', ...(commandId ? { commandId } : {}) });

describe('withDeviceCommandReports', () => {
  it('hands every report made inside the scope (across awaits) to the callback', async () => {
    const seen: DeviceCommandReport[] = [];
    await withDeviceCommandReports((r) => seen.push(r), async () => {
      reportDeviceCommand(notSent);
      await new Promise((r) => setTimeout(r, 1));
      reportCommandResult({ status: 'failed', stderr: 'denied', provenance: 'agent_result', commandId: 'c1' });
    });
    expect(seen).toEqual([notSent, agent('failed', 'c1')]);
  });

  it('outside a scope, or with no callback, a report goes nowhere', async () => {
    expect(() => reportDeviceCommand(notSent)).not.toThrow();
    const result = { status: 'completed' as const, provenance: 'agent_result' as const };
    expect(reportCommandResult(result)).toBe(result);
    expect(await withDeviceCommandReports(undefined, async () => 7)).toBe(7);
  });

  it('the report of a result: the agent\'s own status, and server_outcome when provenance is missing', () => {
    expect(deviceCommandReportOf({ status: 'failed', agentStatus: 'completed', provenance: 'agent_result', commandId: 'c' }))
      .toEqual(agent('completed', 'c'));
    expect(deviceCommandReportOf({ status: 'completed' })).toEqual({ provenance: 'server_outcome', status: 'completed' });
  });
});

describe('mergeDeviceCommandReports', () => {
  it('the first report stands alone', () => {
    expect(mergeDeviceCommandReports(null, notSent)).toBe(notSent);
  });

  it('a later report of the same command replaces the earlier one', () => {
    expect(mergeDeviceCommandReports(server('c1'), agent('completed', 'c1'))).toEqual(agent('completed', 'c1'));
    expect(mergeDeviceCommandReports(agent('failed', 'c1'), agent('completed', 'c1'))).toEqual(agent('completed', 'c1'));
  });

  it('across commands the worst outcome stands: adverse, then ambiguous, never a completion beside a gap', () => {
    expect(mergeDeviceCommandReports(agent('failed', 'a'), agent('completed', 'b'))).toEqual(agent('failed', 'a'));
    expect(mergeDeviceCommandReports(agent('completed', 'a'), agent('failed', 'b'))).toEqual(agent('failed', 'b'));
    expect(mergeDeviceCommandReports(server('a'), agent('completed', 'b'))).toEqual(server('a'));
    expect(mergeDeviceCommandReports(agent('completed', 'a'), agent('timeout', 'b'))).toEqual(agent('timeout', 'b'));
    expect(mergeDeviceCommandReports(agent('completed', 'a'), notSent)).toEqual({ provenance: 'server_outcome', status: 'failed' });
    expect(mergeDeviceCommandReports(notSent, { provenance: 'no_row', status: 'failed' })).toEqual({ provenance: 'no_row', status: 'failed' });
    expect(mergeDeviceCommandReports(agent('completed', 'a'), agent('completed', 'b'))).toEqual(agent('completed', 'b'));
  });
});
