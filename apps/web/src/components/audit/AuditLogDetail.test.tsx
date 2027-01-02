import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import AuditLogDetail, { type AuditLogEntry } from './AuditLogDetail';

const entry = (user: Partial<AuditLogEntry['user']>): AuditLogEntry => ({
  id: 'e1',
  timestamp: '2026-10-01T12:00:00.000Z',
  action: 'script.execute',
  resource: 'Disk cleanup',
  resourceType: 'script',
  details: '{}',
  ipAddress: '10.0.0.1',
  userAgent: 'test',
  sessionId: '',
  user: { name: 'Dana Admin', email: 'dana@example.com', role: 'user', ...user } as AuditLogEntry['user'],
  changes: { before: {}, after: {} },
});

// #9672
describe('AuditLogDetail user info', () => {
  it('shows the actor type without a dangling separator when no department exists', () => {
    render(<AuditLogDetail linkableUsers={new Set()} entry={entry({})} isOpen onClose={() => {}} />);
    expect(screen.getByText('dana@example.com')).toBeTruthy();
    expect(document.body.textContent).not.toContain('user - ');
    expect(document.body.textContent).not.toMatch(/user\s*-\s*$/m);
  });
});

it('names the resource of an entry without a name by its kind, in words', () => {
  render(<AuditLogDetail linkableUsers={new Set()} entry={{ ...entry({}), resource: 'audit_log', resourceType: 'audit_log' }} isOpen onClose={() => {}} />);
  expect(screen.getByText('Audit log')).toBeInTheDocument();
  expect(screen.getByText('(audit_log)')).toBeInTheDocument();
  // Also under the title.
  expect(screen.getByTestId('audit-detail-subtitle')).toHaveTextContent('Audit log');
  expect(screen.getByTestId('audit-detail-subtitle')).not.toHaveTextContent('audit_log');
});

// #9941: no before-state is stored and non-update actions carry no after-state,
// so the snapshot must not render empty "{}" blocks.
describe('AuditLogDetail changes snapshot', () => {
  const withChanges = (changes: AuditLogEntry['changes']): AuditLogEntry => ({ ...entry({}), changes });

  it('shows a "no field changes" note instead of empty BEFORE {} / AFTER {} blocks', () => {
    render(
      <AuditLogDetail linkableUsers={new Set()} entry={withChanges({ before: {}, after: {} })} isOpen onClose={() => {}} />
    );
    expect(screen.getByTestId('audit-detail-no-changes')).toBeTruthy();
    expect(screen.queryByTestId('audit-detail-before')).toBeNull();
    expect(screen.queryByTestId('audit-detail-after')).toBeNull();
    expect(document.querySelector('pre')).toBeNull();
  });

  it('shows only the side that has recorded fields', () => {
    render(
      <AuditLogDetail linkableUsers={new Set()} entry={withChanges({ before: {}, after: { name: 'Renamed' } })} isOpen onClose={() => {}} />
    );
    expect(screen.queryByTestId('audit-detail-no-changes')).toBeNull();
    expect(screen.queryByTestId('audit-detail-before')).toBeNull();
    expect(screen.getByTestId('audit-detail-after').textContent).toContain('"name": "Renamed"');
  });

  it('shows both sides when both have recorded fields', () => {
    render(
      <AuditLogDetail
        linkableUsers={new Set()}
        entry={withChanges({ before: { name: 'Old' }, after: { name: 'New' } })}
        isOpen
        onClose={() => {}}
      />
    );
    expect(screen.getByTestId('audit-detail-before').textContent).toContain('"name": "Old"');
    expect(screen.getByTestId('audit-detail-after').textContent).toContain('"name": "New"');
  });

  it('treats a missing changes object as no field changes', () => {
    const e = { ...entry({}) } as Partial<AuditLogEntry>;
    delete e.changes;
    render(<AuditLogDetail linkableUsers={new Set()} entry={e as AuditLogEntry} isOpen onClose={() => {}} />);
    expect(screen.getByTestId('audit-detail-no-changes')).toBeTruthy();
  });
});

describe('AuditLogDetail result', () => {
  const show = (result?: AuditLogEntry['result']) =>
    render(<AuditLogDetail linkableUsers={new Set()} entry={{ ...entry({}), result }} isOpen onClose={() => {}} />);

  it.each([
    ['success', 'Succeeded'],
    ['failure', 'Failed'],
    ['denied', 'Denied'],
  ] as const)('says that an action ended as %s', (result, words) => {
    show(result);
    expect(screen.getByTestId('audit-detail-result')).toHaveTextContent(`Result: ${words}`);
  });

  it('says so when the answer has no result', () => {
    show();
    expect(screen.getByTestId('audit-detail-result')).toHaveTextContent('Not reported');
    expect(screen.queryByTestId('audit-result')).toBeNull();
  });
});
