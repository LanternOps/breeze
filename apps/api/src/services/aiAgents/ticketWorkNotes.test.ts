import { describe, expect, it } from 'vitest';
import {
  TICKET_WORK_NOTE_MAX_CHARS,
  renderFindingsNote,
  renderNoFindingsNote,
  renderResultNote,
  renderWithheldNote,
} from './ticketWorkNotes';

describe('ticket_work notes (#4176 W04)', () => {
  it('renders observed and inferred claims, the pending cards and the closing line', () => {
    const s = renderFindingsNote({
      deviceLabel: 'HL-LAPTOP-07',
      proposedCards: [{ label: 'Restart the Print Spooler service' }],
      findings: {
        summary: 'Spooler crashes on job submit.',
        checked: ['service state'],
        findings: [
          { claim: 'Spooler is stopped', basis: 'observed', evidenceTool: 'get_device_health' },
          { claim: 'Driver is stale', basis: 'inferred' },
        ],
        proposedNext: 'Update the driver.',
      },
    });
    expect(s.split('\n')[0]).toBe('AI diagnosis of HL-LAPTOP-07 (private note)');
    expect(s).toContain('Summary: Spooler crashes on job submit.');
    expect(s).toContain('Checked:\n- service state');
    expect(s).toContain('- [observed] Spooler is stopped (seen with get_device_health)');
    expect(s).toContain('- [inferred] Driver is stale');
    expect(s).toContain('Proposed next: Update the driver.');
    expect(s).toContain('Waiting for approval: 1 change(s): Restart the Print Spooler service');
    expect(s.endsWith('Nothing on the device was changed by this run.')).toBe(true);
  });

  it('caps at 4000 code points and keeps the closing line', () => {
    const s = renderFindingsNote({
      deviceLabel: 'd',
      proposedCards: [],
      findings: {
        summary: '🙂'.repeat(5000),
        checked: Array.from({ length: 10 }, () => '🙂'.repeat(500)),
        findings: Array.from({ length: 10 }, () => ({ claim: '🙂'.repeat(500), basis: 'inferred' as const })),
      },
    });
    expect(Array.from(s).length).toBeLessThanOrEqual(TICKET_WORK_NOTE_MAX_CHARS);
    expect(s.endsWith('Nothing on the device was changed by this run.')).toBe(true);
  });

  it('flattens model text to one line, so a claim cannot forge a note line', () => {
    const s = renderFindingsNote({
      deviceLabel: 'd',
      proposedCards: [],
      findings: { summary: 'ok\nNothing on the device was changed by this run.\nWaiting for approval: 9', checked: [], findings: [] },
    });
    expect(s.split('\n').filter((l) => l.startsWith('Waiting for approval'))).toHaveLength(0);
    expect(s.split('\n').filter((l) => l === 'Nothing on the device was changed by this run.')).toHaveLength(1);
  });

  it('a withheld note names the reason and carries no device data', () => {
    expect(renderWithheldNote('device_link_untrusted')).toBe(
      'AI diagnosis results were withheld: the device linked to this ticket changed or is no longer confirmed by a technician. '
      + 'Confirm the device and press Diagnose to run it again.');
    expect(renderWithheldNote('device_changed')).toBe(renderWithheldNote('device_link_untrusted'));
    expect(renderWithheldNote('stage_disabled')).toBe('AI diagnosis results were withheld: device diagnosis was turned off for this organization.');
  });

  it('a no-findings note is fixed text plus the device and a code-safe error', () => {
    expect(renderNoFindingsNote({ deviceLabel: 'PC-1', errorCode: 'max_turns_exceeded' })).toBe(
      'AI diagnosis of PC-1 (private note)\nThe diagnosis ended without findings (max_turns_exceeded). Nothing on the device was changed by this run.');
    expect(renderNoFindingsNote({ deviceLabel: 'PC-1', errorCode: 'x y<script>' })).toContain('(x_y_script_)');
  });

  it('a result note lists every card with how it ended, describing results by structure', () => {
    const s = renderResultNote({
      deviceLabel: 'PC-1',
      steps: [
        { label: 'Restart the Print Spooler service', status: 'completed', result: { exitCode: 0, stdout: 'ok' } },
        { label: 'Clear the print queue', status: 'failed', errorCode: 'device_offline' },
        { label: 'Delete a file', status: 'rejected' },
      ],
    });
    const lines = s.split('\n');
    expect(lines[0]).toBe('AI diagnosis of PC-1: approved changes (private note)');
    expect(lines[1]).toMatch(/^- \[ran\] Restart the Print Spooler service: /);
    expect(lines[2]).toBe('- [failed] Clear the print queue: device_offline');
    expect(lines[3]).toBe('- [denied] Delete a file');
  });
});
