/** The scope line: what describes the primary action, and when it has nothing to say. */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';
import { RecordHeader } from './RecordHeader';
import type { RecordAction, RecordHeaderSpec } from './types';

vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));

const ORG = 'org-1';
const KNOWN = [{ id: ORG, name: 'Acme Corp' }, { id: 'org-2', name: 'Other Co' }];
const action = (extra: Partial<RecordAction<object>> = {}) =>
  ({ id: 'go', label: 'Work here', appliesTo: () => true, surfaces: ['record'], primary: true, run: async () => undefined, ...extra }) as RecordAction<object>;
const header = (spec: Partial<RecordHeaderSpec<object>> = {}) => (
  <RecordHeader kind="device" id="rec-1" record={{}} spec={{ title: 'PC', scope: { orgId: ORG }, actions: [], ...spec }} can={() => true} testId="rec" />
);
const store = (organizations: Array<{ id: string; name: string }>, currentOrgId: string | null = 'org-2') =>
  useOrgStore.setState({ organizations: organizations as never, organizationsLoaded: true, currentOrgId, allOrgs: currentOrgId === null, error: null });
const primary = () => screen.getByTestId('rec-action-go');
const LINE = 'The header shows Other Co; this page shows Acme Corp';

beforeEach(() => store(KNOWN));

describe('describes the primary action', () => {
  it('when the action asks for it', () => {
    render(header({ actions: [action({ describedByScopeLine: true })] }));
    expect(primary()).toHaveAccessibleDescription(LINE);
  });

  it('by the sentence, without the button beside it', () => {
    const line = { action: { label: 'Switch', run: () => undefined } };
    render(header({ scope: { orgId: ORG, line }, actions: [action({ describedByScopeLine: true })] }));
    expect(screen.getByTestId('rec-scope-line')).toHaveTextContent('Switch');
    expect(screen.getByTestId('rec-scope-line')).toHaveClass('print:hidden'); // On paper there is no header.
    expect(primary()).toHaveAccessibleDescription(LINE);
  });

  it('together with the reason that it is blocked, the reason last', () => {
    render(header({ actions: [action({ describedByScopeLine: true, blockedReason: 'A change is running.' })] }));
    expect(primary()).toHaveAccessibleDescription(`${LINE} A change is running.`);
  });

  it('also when it is a link', () => {
    render(header({ actions: [action({ describedByScopeLine: true, run: undefined, href: '/go' })] }));
    expect(screen.getByRole('link', { name: 'Work here' })).toHaveAccessibleDescription(LINE);
  });

  it('not without being asked, and never by a line that is not drawn', () => {
    const view = render(header({ actions: [action()] }));
    expect(primary()).not.toHaveAttribute('aria-describedby');
    store(KNOWN, ORG);
    view.rerender(header({ actions: [action({ describedByScopeLine: true })] }));
    expect(screen.queryByTestId('rec-scope-line')).toBeNull();
    expect(primary()).not.toHaveAttribute('aria-describedby');
  });
});
