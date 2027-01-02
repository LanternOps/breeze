import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import AuditLogDetail, { type AuditLogEntry } from './AuditLogDetail';

const entry = (extra: Partial<AuditLogEntry> = {}): AuditLogEntry => ({
  id: 'e1',
  timestamp: '2026-12-27T10:00:00.000Z',
  action: 'device.update',
  resource: 'WS-01',
  resourceType: 'device',
  details: '{}',
  ipAddress: '',
  userAgent: '',
  result: 'failure',
  sessionId: '',
  user: { name: 'Dana Admin', email: 'dana@example.com', role: 'user' },
  changes: { before: {}, after: {} },
  ...extra,
});

const show = (value: AuditLogEntry) => {
  render(<AuditLogDetail linkableUsers={new Set()} entry={value} isOpen onClose={() => {}} />);
  return screen.getByTestId('audit-detail-result');
};

describe('the result line of the audit entry drawer', () => {
  it.each([
    ['not_saved', 'Request not saved'],
    ['unknown', 'Request outcome unknown'],
  ] as const)('says how the corrected request ended, and not that the correcting entry failed (%s)', (outcome, label) => {
    const line = show(entry({
      action: 'audit.entry.corrected',
      correction: null,
      corrects: { id: 'first', action: 'device.update', outcome },
    }));
    expect(line).toHaveTextContent(new RegExp(`${label}$`));
    expect(screen.queryByTestId('audit-result')).toBeNull();
    expect(screen.getByTestId('audit-detail')).not.toHaveTextContent('Failed');
  });

  it.each([
    ['with both fields empty', { correction: null, corrects: null }],
    ['from a server that sends neither field', {}],
  ])('shows an ordinary failed entry as failed, %s', (_name, fields) => {
    expect(within(show(entry(fields))).getByTestId('audit-result')).toHaveTextContent('Failed');
  });

  it('keeps the result of a corrected first entry', () => {
    const line = show(entry({
      result: 'success',
      correction: { id: 'correcting', outcome: 'not_saved', part: 'request' },
      corrects: null,
    }));
    expect(within(line).getByTestId('audit-result')).toHaveTextContent('Succeeded');
  });
});
