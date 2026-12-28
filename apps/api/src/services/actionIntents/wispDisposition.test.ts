/**
 * #12956 W02 Task 6 (R2, R3; plan D4, wave map C7 "Disposition") — the pure
 * classifier from release evidence to a Wisp attempt's `wisp_dispatch`, and,
 * for a tool that reports its device command, the terminal status.
 *
 * The integration suite (`wispDisposition.integration.test.ts`) drives the real
 * release pipeline; this file pins every row of the table on its own.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyWispDisposition,
  WISP_DEVICE_COMMAND_AWAITING_TOOLS,
  WISP_DEVICE_WORK_QUEUEING_TOOLS,
  type WispDispositionEvidence,
} from './wispDisposition';
import type { DeviceCommandReport } from '../commandQueue';

const report = (r: DeviceCommandReport) => r;
const returned = (
  toolName: string,
  rep: DeviceCommandReport | null,
  returnedError = false,
): WispDispositionEvidence => ({ kind: 'tool_returned', toolName, report: rep, returnedError });

describe('classifyWispDisposition — stops and failures outside the tool result', () => {
  it('a stop before the tool ran is not_dispatched', () => {
    expect(classifyWispDisposition({ kind: 'not_run' })).toEqual({ disposition: 'not_dispatched' });
  });

  it('a thrown tool, a secret-guard failure and execution_lost are indeterminate', () => {
    expect(classifyWispDisposition({ kind: 'tool_threw' })).toEqual({ disposition: 'indeterminate' });
    expect(classifyWispDisposition({ kind: 'secret_guard_failed' })).toEqual({ disposition: 'indeterminate' });
    expect(classifyWispDisposition({ kind: 'execution_lost' })).toEqual({ disposition: 'indeterminate' });
  });
});

describe('classifyWispDisposition — manage_services decides from its report, never from the string', () => {
  it('the device tools a Wisp intent can carry are of two kinds: wait for the answer, or queue and return', () => {
    expect([...WISP_DEVICE_COMMAND_AWAITING_TOOLS].sort()).toEqual(['execute_command', 'manage_services', 'run_script']);
    expect([...WISP_DEVICE_WORK_QUEUEING_TOOLS].sort()).toEqual(['remediate_vulnerability']);
  });

  it('refused_before_send and no_row are not_dispatched, failed', () => {
    for (const provenance of ['refused_before_send', 'no_row'] as const) {
      expect(classifyWispDisposition(returned('manage_services', report({ provenance, status: 'failed' }))))
        .toEqual({ disposition: 'not_dispatched', status: 'failed', errorCode: 'tool_returned_error' });
    }
  });

  it('agent_result completed is dispatched and completed', () => {
    expect(classifyWispDisposition(returned('manage_services', report({ provenance: 'agent_result', status: 'completed', commandId: 'c' }))))
      .toEqual({ disposition: 'dispatched', status: 'completed' });
  });

  it('agent_result failed is dispatched and failed (adverse)', () => {
    expect(classifyWispDisposition(returned('manage_services', report({ provenance: 'agent_result', status: 'failed', commandId: 'c' }))))
      .toEqual({ disposition: 'dispatched', status: 'failed', errorCode: 'tool_returned_error' });
  });

  it('agent_result with status timeout, and server_outcome, are indeterminate and failed', () => {
    expect(classifyWispDisposition(returned('manage_services', report({ provenance: 'agent_result', status: 'timeout', commandId: 'c' }))))
      .toEqual({ disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error' });
    for (const status of ['completed', 'failed', 'timeout'] as const) {
      expect(classifyWispDisposition(returned('manage_services', report({ provenance: 'server_outcome', status, commandId: 'c' }))))
        .toEqual({ disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error' });
    }
  });

  it('no report from a manage_services call that returned is indeterminate and failed', () => {
    expect(classifyWispDisposition(returned('manage_services', null)))
      .toEqual({ disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error' });
  });

  it('the returned-error heuristic never moves a manage_services decision', () => {
    const agentCompleted = report({ provenance: 'agent_result', status: 'completed', commandId: 'c' });
    expect(classifyWispDisposition(returned('manage_services', agentCompleted, true)))
      .toEqual({ disposition: 'dispatched', status: 'completed' });
    const agentFailed = report({ provenance: 'agent_result', status: 'failed', commandId: 'c' });
    expect(classifyWispDisposition(returned('manage_services', agentFailed, false)))
      .toEqual({ disposition: 'dispatched', status: 'failed', errorCode: 'tool_returned_error' });
  });
});

describe('classifyWispDisposition — a device tool other than manage_services (review A2, B5)', () => {
  it('a tool that waits for the answer and returned with no report is indeterminate and failed, never completed', () => {
    for (const tool of ['run_script', 'execute_command']) {
      expect(classifyWispDisposition(returned(tool, null, false)), tool)
        .toEqual({ disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error' });
    }
  });

  it('remediate_vulnerability that returned without an error is completed, indeterminate: the work was queued, nobody has heard back', () => {
    expect(classifyWispDisposition(returned('remediate_vulnerability', null, false)))
      .toEqual({ disposition: 'indeterminate', status: 'completed' });
  });

  it('remediate_vulnerability that returned an error is indeterminate and failed', () => {
    expect(classifyWispDisposition(returned('remediate_vulnerability', null, true)))
      .toEqual({ disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error' });
  });

  it('a report, if remediate_vulnerability ever made one, still decides', () => {
    const agentFailed = report({ provenance: 'agent_result', status: 'failed', commandId: 'c' });
    expect(classifyWispDisposition(returned('remediate_vulnerability', agentFailed, false)))
      .toEqual({ disposition: 'dispatched', status: 'failed', errorCode: 'tool_returned_error' });
    const refused = report({ provenance: 'no_row', status: 'failed' });
    expect(classifyWispDisposition(returned('remediate_vulnerability', refused, false)))
      .toEqual({ disposition: 'not_dispatched', status: 'failed', errorCode: 'tool_returned_error' });
  });

  // #13017: a call that scheduled nothing returns an error and reports refused_before_send.
  it('remediate_vulnerability that scheduled nothing (refused_before_send, returned error) is not_dispatched and failed', () => {
    const refused = report({ provenance: 'refused_before_send', status: 'failed' });
    expect(classifyWispDisposition(returned('remediate_vulnerability', refused, true)))
      .toEqual({ disposition: 'not_dispatched', status: 'failed', errorCode: 'tool_returned_error' });
  });

  it('a stderr-only agent failure (no `error` in the string) is dispatched and failed', () => {
    const agentFailed = report({ provenance: 'agent_result', status: 'failed' });
    expect(classifyWispDisposition(returned('execute_command', agentFailed, false)))
      .toEqual({ disposition: 'dispatched', status: 'failed', errorCode: 'tool_returned_error' });
  });

  it('an agent completion is dispatched and completed', () => {
    const agentDone = report({ provenance: 'agent_result', status: 'completed' });
    expect(classifyWispDisposition(returned('run_script', agentDone, false))).toEqual({ disposition: 'dispatched', status: 'completed' });
  });
});

describe('classifyWispDisposition — a tool that sends no device command', () => {
  it('a completed result is dispatched', () => {
    expect(classifyWispDisposition(returned('manage_alerts', null, false))).toEqual({ disposition: 'dispatched', status: 'completed' });
  });

  it('a returned error is indeterminate and failed', () => {
    expect(classifyWispDisposition(returned('manage_alerts', null, true)))
      .toEqual({ disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error' });
  });

  it('a report it made through the shared command path decides', () => {
    const refused = report({ provenance: 'refused_before_send', status: 'failed' });
    expect(classifyWispDisposition(returned('manage_alerts', refused, false)))
      .toEqual({ disposition: 'not_dispatched', status: 'failed', errorCode: 'tool_returned_error' });
  });
});
