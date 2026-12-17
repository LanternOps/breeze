import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { FlowIssue } from '@breeze/shared';
import { FlowIssuesPanel } from './FlowIssuesPanel';

const warning: FlowIssue = { code: 'schema', severity: 'warning', message: 'Check this.', pointer: '/name' } as FlowIssue;

// #14387: the panel's "No validation issues." is left out while another
// message on the page refuses the flow (the filter target's), so the two
// never read as a contradiction.
describe('FlowIssuesPanel: the no-issues line', () => {
  it('says there are no issues when there are none', () => {
    render(<FlowIssuesPanel issues={[]} />);
    expect(screen.getByTestId('flow-issues-none')).toHaveTextContent('No validation issues.');
  });

  it('says nothing about issues while another message refuses the flow', () => {
    render(<FlowIssuesPanel issues={[]} hideNone />);
    expect(screen.queryByTestId('flow-issues-none')).toBeNull();
    expect(screen.queryByText('No validation issues.')).toBeNull();
  });

  it('still lists the issues there are', () => {
    render(<FlowIssuesPanel issues={[warning]} hideNone />);
    expect(screen.getByTestId('flow-issue-schema')).toBeInTheDocument();
  });
});
