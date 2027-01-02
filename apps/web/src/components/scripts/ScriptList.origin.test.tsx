import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import '@/lib/i18n';

import ScriptList, { type Script } from './ScriptList';

const aiScript: Script = {
  id: 'script-ai',
  name: 'AI Script',
  language: 'bash',
  category: 'maintenance',
  osTypes: ['linux'],
  createdAt: '2026-02-09T10:00:00.000Z',
  updatedAt: '2026-02-09T10:00:00.000Z',
  origin: 'ai_proposal',
  reviewedAtHead: true,
};

const humanScript: Script = {
  id: 'script-human',
  name: 'Human Script',
  language: 'bash',
  category: 'maintenance',
  osTypes: ['linux'],
  createdAt: '2026-02-09T10:00:00.000Z',
  updatedAt: '2026-02-09T10:00:00.000Z',
  origin: 'human',
};

describe('ScriptList origin column (Task 22)', () => {
  // The filter is in the address, which the tests of a file share.
  beforeEach(() => window.history.replaceState(null, '', '/scripts'));

  it('renders an Origin column header', () => {
    render(<ScriptList scripts={[aiScript, humanScript]} />);
    expect(within(screen.getByTestId('script-table')).getByRole('columnheader', { name: 'Origin' })).toBeInTheDocument();
  });

  // The shared list keeps the actions in view at the end, over the columns that do not fit.
  it('has Status right after whose script it is, so a narrow window shows it', () => {
    render(<ScriptList scripts={[aiScript, humanScript]} />);
    const heads = within(screen.getByTestId('script-table')).getAllByRole('columnheader').map((head) => head.textContent?.trim());
    expect(heads.indexOf('Status')).toBeGreaterThan(0);
    expect(heads.indexOf('Status')).toBeLessThan(heads.indexOf('Language'));
  });

  it('shows the origin label per row', () => {
    render(<ScriptList scripts={[aiScript, humanScript]} />);
    expect(within(screen.getByTestId('script-table')).getByTestId(`script-origin-${aiScript.id}`)).toHaveTextContent('AI proposal');
    expect(within(screen.getByTestId('script-table')).getByTestId(`script-origin-${humanScript.id}`)).toHaveTextContent('Human');
  });

  it('filters by origin', () => {
    render(<ScriptList scripts={[aiScript, humanScript]} />);
    fireEvent.click(screen.getByTestId('script-filter-quick-ai-proposal'));
    expect(screen.getByTestId(`script-table-row-${aiScript.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`script-table-row-${humanScript.id}`)).not.toBeInTheDocument();
  });

  it('badges a reviewed AI script and an edited-since-review one differently', () => {
    render(
      <ScriptList
        scripts={[aiScript, { ...aiScript, id: 's3', reviewedAtHead: false, originProposalId: 'proposal-1' }]}
      />
    );
    expect(within(screen.getByTestId('script-table')).getByTestId(`script-badge-reviewed-${aiScript.id}`)).toBeInTheDocument();
    expect(within(screen.getByTestId('script-table')).getByTestId('script-badge-edited-since-review-s3')).toBeInTheDocument();
  });

  it('says that there is nothing yet when there is nothing to list', async () => {
    render(<ScriptList scripts={[]} />);
    expect(await screen.findByTestId('script-state-empty')).toBeInTheDocument();
  });

  it('shows a neutral "Not reviewed" badge for an AI-proposal script with no originProposalId', () => {
    const neverProposed: Script = {
      ...aiScript,
      id: 's-never-proposed',
      reviewedAtHead: false,
      originProposalId: null
    };
    render(<ScriptList scripts={[neverProposed]} />);
    expect(within(screen.getByTestId('script-table')).getByTestId(`script-badge-not-reviewed-${neverProposed.id}`)).toBeInTheDocument();
    expect(within(screen.getByTestId('script-table')).queryByTestId(`script-badge-edited-since-review-${neverProposed.id}`)).not.toBeInTheDocument();
  });

  it('still shows "Edited since review" for an AI-proposal script that HAS an originProposalId', () => {
    const editedProposed: Script = {
      ...aiScript,
      id: 's3',
      reviewedAtHead: false,
      originProposalId: 'proposal-1'
    };
    render(<ScriptList scripts={[editedProposed]} />);
    expect(within(screen.getByTestId('script-table')).getByTestId(`script-badge-edited-since-review-${editedProposed.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`script-badge-not-reviewed-${editedProposed.id}`)).not.toBeInTheDocument();
  });
});
