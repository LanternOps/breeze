import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import FleetOrchestrationPage from './FleetOrchestrationPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // usePermissions() selects user.permissions (#6396 gates the AI launchers).
  useAuthStore: (selector: (s: { user: { permissions: Array<{ resource: string; action: string }> } }) => unknown) =>
    selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  getOrgScope: () => ({ scope: 'all' }),
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }),
  orgScopeKey: () => 'scope:all',
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));
vi.mock('./FindingsFeed', () => ({
  default: ({ onRemediate }: { onRemediate: (finding: object) => void }) => (
    <>{['a', 'b'].map((id) => <button key={id} type="button" onClick={() => onRemediate({ id, orgId: 'org-1' })}>Fix {id}</button>)}</>
  ),
}));
vi.mock('./FixPickerModal', () => ({
  default: function Picker({ finding }: { finding: { id: string } }) {
    const [startedFor] = useState(finding.id);
    return <p>Picker of {startedFor}</p>;
  },
}));
vi.mock('./RunProgressPanel', () => ({ default: () => null }));

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({ data: [] })));
});

it('another finding gets a fix picker of its own, so a late answer for the former one finds it gone', () => {
  render(<FleetOrchestrationPage />);
  fireEvent.click(screen.getByText('Fix a'));
  expect(screen.getByText('Picker of a')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Fix b'));
  expect(screen.getByText('Picker of b')).toBeInTheDocument();
});
