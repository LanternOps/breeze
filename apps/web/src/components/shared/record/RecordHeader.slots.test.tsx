/** The slots the device, ticket and organization headers need. */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { RecordHeader } from './RecordHeader';
import type { RecordHeaderSpec } from './types';

vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }) }));

const ORG = 'org-1';
const header = (spec: Partial<RecordHeaderSpec<object>>) => (
  <RecordHeader
    kind="device"
    id="rec-1"
    record={{}}
    spec={{ title: 'Front desk PC', scope: { orgId: ORG }, actions: [], ...spec }}
    can={() => true}
    testId="rec"
  />
);

beforeEach(() => {
  useAuthStore.setState({ user: { permissions: [{ resource: 'organizations', action: 'read' }] } as never });
  useOrgStore.setState({
    organizations: [{ id: ORG, name: 'Acme Corp' }, { id: 'org-2', name: 'Other Co' }] as never,
    organizationsLoaded: true,
    currentOrgId: 'org-2',
    allOrgs: false,
    error: null,
  });
});

describe('RecordHeader: heading', () => {
  it('takes an id that focus can be sent to', () => {
    render(header({ heading: { id: 'ticket-focus-subject', muted: true } }));
    document.getElementById('ticket-focus-subject')!.focus();
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    expect(screen.getByRole('heading', { level: 1 }).className).toContain('text-muted-foreground');
  });

  it('draws an edit control beside the title, and a field in its place; there is always one h1', () => {
    const edit = <button type="button">Edit subject</button>;
    const spec = { testIds: { title: 'ticket-workbench-subject' } };
    const view = render(header({ ...spec, heading: { edit } }));
    expect(screen.getByRole('button', { name: 'Edit subject' })).toBeInTheDocument();
    expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('Front desk PC');
    view.rerender(header({ ...spec, heading: { id: 'subject', edit, field: <input aria-label="Subject" /> } }));
    expect(screen.getByRole('textbox', { name: 'Subject' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit subject' })).toBeNull();
    // The visible title is gone; a hidden one keeps the page's heading.
    expect(screen.queryByTestId('ticket-workbench-subject')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).className).toContain('sr-only');
  });
});

describe('RecordHeader: scope line', () => {
  it('offers the switch the page gives it, in the words of the page', () => {
    const run = vi.fn();
    render(
      header({
        scope: { orgId: ORG, line: { text: 'Viewing an Acme Corp device', action: { label: 'Switch to Acme Corp', run, testId: 'device-scope-switch' } } },
        testIds: { scopeLine: 'device-scope-cue' },
      }),
    );
    expect(screen.getByTestId('device-scope-cue')).toHaveTextContent('Viewing an Acme Corp device');
    fireEvent.click(within(screen.getByTestId('device-scope-cue')).getByTestId('device-scope-switch'));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('is absent, switch included, when the header shows the organization of the record', () => {
    useOrgStore.setState({ currentOrgId: ORG });
    render(header({ scope: { orgId: ORG, line: { action: { label: 'Switch', run: vi.fn() } } } }));
    expect(screen.queryByTestId('rec-scope-line')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch' })).toBeNull();
  });

  it('a page that knows better decides whether it shows', () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    const view = render(header({}));
    expect(screen.getByTestId('rec-scope-line')).toBeInTheDocument();
    view.rerender(header({ scope: { orgId: ORG, line: { show: false } } }));
    expect(screen.queryByTestId('rec-scope-line')).toBeNull();
    useOrgStore.setState({ currentOrgId: ORG, allOrgs: false });
    view.rerender(header({ scope: { orgId: ORG, line: { show: true, text: 'Viewing an Acme Corp device' } } }));
    expect(screen.getByTestId('rec-scope-line')).toHaveTextContent('Viewing an Acme Corp device');
  });
});

it('every slot keeps the test id the page had', () => {
  render(
    header({
      status: { label: 'Online', role: 'success', testId: 'device-status-pill' },
      identity: [{ label: 'Hostname', value: 'ws-01', mono: true, testId: 'device-header-hostname' }],
      facts: [<span key="f">Pending reboot</span>],
      banners: [<p key="b">Isolated</p>],
      actions: [
        { id: 'a', label: 'A', appliesTo: () => true, surfaces: ['record'], run: async () => undefined, testId: 'device-run' },
      ],
      testIds: {
        header: 'h', title: 't', identity: 'device-header-subline', scope: 'device-header-location', scopeBadge: 'sb',
        orgLink: 'ol', scopeLine: 'sl', facts: 'f', banners: 'b', actions: 'device-header-actions', more: 'device-actions-more',
      },
    }),
  );
  expect(screen.getByTestId('device-status-pill')).toHaveTextContent('Online');
  expect(screen.getByTestId('device-header-hostname')).toHaveTextContent(/^ws-01$/);
  expect(screen.getByTestId('device-header-hostname').className).toContain('font-mono');
  expect(within(screen.getByTestId('device-header-subline')).getByTestId('device-header-hostname')).toBeInTheDocument();
  expect(within(screen.getByTestId('device-header-location')).getByTestId('ol')).toHaveTextContent('Acme Corp');
  for (const id of ['h', 't', 'sb', 'sl', 'f', 'b', 'device-header-actions', 'device-actions-more']) {
    expect(screen.getByTestId(id)).toBeInTheDocument();
  }
  expect(document.querySelectorAll('[data-testid^="rec-"]')).toHaveLength(0);
});
