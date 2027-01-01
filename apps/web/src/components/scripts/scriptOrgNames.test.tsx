/** Whose script a row is: by the name of the organization, which opens its record. */
import '@/lib/i18n';
import { act, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';

const scope = vi.hoisted(() => ({ value: 'partner' }));
vi.mock('@/lib/authScope', () => {
  const claims = () => ({ scope: scope.value, partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved', claims: claims() }) };
});

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import ScriptList, { type Script } from './ScriptList';
import { ScriptScope } from './ScriptScope';
import { scriptRunColumns } from './scriptRunColumns';
import type { ScriptExecution } from './scriptRun';

const script = { name: 'Clean up', language: 'bash', category: 'maintenance', osTypes: ['linux'], createdAt: '2026-02-09T10:00:00.000Z', updatedAt: '2026-02-09T10:00:00.000Z' } as const;
const SCRIPTS = [
  { ...script, id: 's1', orgId: 'org-1', partnerId: null, isSystem: false },
  { ...script, id: 's2', orgId: null, partnerId: 'p1', isSystem: false },
] as unknown as Script[];
const ORGS = [{ id: 'org-1', name: 'Acme Dental' }, { id: 'org-2', name: 'Bolt Ltd' }];
const orgs = (currentOrgId: string | null) => useOrgStore.setState({
  currentOrgId, allOrgs: currentOrgId === null, organizationsLoaded: true, error: null,
  organizations: ORGS,
} as never);

beforeEach(() => {
  scope.value = 'partner';
  window.history.replaceState(null, '', '/scripts');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  orgs(null);
});

describe('the list of scripts', () => {
  it.each([['all organizations', null], ['one organization', 'org-1']])('with %s in view the name of the organization opens it', async (_what, current) => {
    orgs(current);
    render(<ScriptList scripts={SCRIPTS} organizations={ORGS} />);
    const row = within(await screen.findByTestId('script-table-row-s1'));
    expect(row.getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', '/organizations/org-1');
    const shared = within(screen.getByTestId('script-table-row-s2'));
    expect(shared.getByTestId('scope-badge')).toHaveTextContent('Partner-wide');
  });

  it('the name is no link for a person of one organization', async () => {
    scope.value = 'organization';
    render(<ScriptList scripts={SCRIPTS} organizations={ORGS} />);
    const row = within(await screen.findByTestId('script-table-row-s1'));
    expect(row.getByTestId('scope-badge')).toHaveTextContent('Acme Dental');
    expect(row.queryByRole('link', { name: 'Acme Dental' })).toBeNull();
  });
});

describe('before the names of the organizations are read', () => {
  it('the badge is text, and becomes the link once the name is known', () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false } as never);
    render(<ScriptScope orgId="org-1" partnerId={null} isSystem={false} />);
    expect(screen.getByTestId('scope-badge')).toHaveTextContent('Organization');
    expect(screen.queryByRole('link')).toBeNull();
    act(() => orgs(null));
    expect(screen.getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', '/organizations/org-1');
  });
});

describe('a run in a list of script runs', () => {
  const cell = (over: Partial<ScriptExecution>) => {
    const run = { id: 'r1', scriptId: 's1', scriptName: 'Clean up', deviceId: 'd1', status: 'completed', scriptIsSystem: false, scriptOrgId: 'org-1', scriptPartnerId: null, ...over } as ScriptExecution;
    const [name] = scriptRunColumns('script', { t: i18n.getFixedT(null, 'scripts') as never, sortable: false });
    return render(<>{name!.cell(run)}</>);
  };

  it('names the organization that owns the script, as a link', () => {
    cell({});
    expect(screen.getByTestId('script-run-source-r1')).toHaveTextContent('Acme Dental');
    expect(screen.getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', '/organizations/org-1');
  });

  it('keeps the words of a system script and of a script of all organizations', () => {
    cell({ scriptIsSystem: true, scriptOrgId: null }).unmount();
    cell({ id: 'r2', scriptOrgId: null, scriptPartnerId: 'p1' });
    expect(screen.getByTestId('script-run-source-r2')).toHaveTextContent('Partner-wide');
  });
});
