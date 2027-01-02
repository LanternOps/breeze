import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';

const previewMock = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api/vulnerabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/vulnerabilities')>()),
  previewRemediateVuln: previewMock,
}));

import { VulnBulkActionModal } from './VulnBulkActionModal';

const open = () => render(
  <VulnBulkActionModal kind="remediate" count={3} deviceCount={2} findingIds={['a', 'b', 'c']} busy={false} onCancel={() => {}} onSubmit={() => {}} />,
);

describe('remediation preview (#14577)', () => {
  beforeEach(() => { previewMock.mockReset(); });

  it('says how many devices get an install, and what is skipped and why', async () => {
    previewMock.mockResolvedValue({
      scheduled: 1, installs: 1, deviceIds: ['d1'],
      skipped: [{ id: 'b', reason: 'patch_not_approved' }, { id: 'c', reason: 'not_installable' }],
    });
    open();
    expect(screen.getByTestId('vuln-bulk-submit')).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('remediation-preview')).toHaveTextContent('1 device will get an install, for 1 finding.'));
    expect(screen.getByTestId('remediation-preview')).toHaveTextContent('2 findings will be skipped');
    expect(screen.getByTestId('remediation-preview')).toHaveTextContent('cannot be installed by the agent');
    expect(screen.getByTestId('vuln-bulk-submit')).toBeEnabled();
  });

  it('cannot be confirmed when nothing would be installed', async () => {
    previewMock.mockResolvedValue({ scheduled: 0, installs: 0, deviceIds: [], skipped: [{ id: 'a', reason: 'held_version' }] });
    open();
    await waitFor(() => expect(screen.getByTestId('remediation-preview')).toHaveTextContent('Nothing can be installed now.'));
    expect(screen.getByTestId('vuln-bulk-submit')).toBeDisabled();
  });

  it('says so and still allows it when the preview cannot be read', async () => {
    previewMock.mockRejectedValue(new Error('down'));
    open();
    await waitFor(() => expect(screen.getByTestId('remediation-preview')).toHaveTextContent('Could not check what will be installed.'));
    expect(screen.getByTestId('vuln-bulk-submit')).toBeEnabled();
  });
});
