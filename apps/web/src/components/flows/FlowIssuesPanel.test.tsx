// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { installAstroClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';
import type { FlowIssue } from '@breeze/shared';
import { FlowIssuesPanel } from './FlowIssuesPanel';

const scroll = vi.hoisted(() => ({ scrollWithinNearest: vi.fn() }));
vi.mock('@/lib/scrollWithin', () => scroll);

async function expectHashLinkClick(testId: string, expected: string) {
  const router = installAstroClientRouterStandIn();
  window.location.hash = '';
  try {
    const changed = new Promise<void>((resolve) => {
      window.addEventListener('hashchange', (e) => {
        if ((e as HashChangeEvent).newURL.endsWith(expected)) resolve();
      });
    });
    await userEvent.click(screen.getByTestId(testId));
    expect(window.location.hash).toBe(expected);
    await expect(changed).resolves.toBeUndefined();
  } finally {
    router.uninstall();
    window.location.hash = '';
  }
}

describe('FlowIssuesPanel step link', () => {
  it('click sets #step-<id> and fires hashchange under the Astro router', async () => {
    const issues = [{ code: 'X', severity: 'error', message: 'bad', stepId: 'notify' }] as unknown as FlowIssue[];
    render(<FlowIssuesPanel issues={issues} />);
    const link = screen.getByText('notify');
    link.setAttribute('data-testid', 'flow-issue-step-link');
    await expectHashLinkClick('flow-issue-step-link', '#step-notify');
  });
});

describe('FlowIssuesPanel step link and the rest of the address', () => {
  const issues = [{ code: 'X', severity: 'error', message: 'bad', stepId: 'notify' }] as unknown as FlowIssue[];

  it('keeps the other keys, as they are at the click, and brings the step into view', async () => {
    window.history.replaceState(null, '', '#document&from=@a1');
    render(<><FlowIssuesPanel issues={issues} /><p id="step-notify" /></>);
    const link = screen.getByRole('link', { name: 'notify' });
    expect(link).toHaveAttribute('href', '#step-notify&from=@a1');
    window.history.replaceState(null, '', '#document&from=@b2');
    await userEvent.click(link);
    expect(window.location.hash).toBe('#step-notify&from=@b2');
    expect(scroll.scrollWithinNearest.mock.calls).toEqual([[document.getElementById('step-notify'), { block: 'start' }]]);
    window.location.hash = '';
  });
});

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
    // No "Issues" heading with nothing under it.
    expect(screen.queryByTestId('flow-issues')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('still lists the issues there are', () => {
    render(<FlowIssuesPanel issues={[warning]} hideNone />);
    expect(screen.getByTestId('flow-issue-schema')).toBeInTheDocument();
  });
});
