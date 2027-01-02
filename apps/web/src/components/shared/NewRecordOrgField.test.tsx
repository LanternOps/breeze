import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewRecordOrg } from '../../hooks/useNewRecordOrg';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { NewRecordOrgField } from './NewRecordOrgField';

vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<object>()), fetchWithAuth: vi.fn() }));

const MANY = Array.from({ length: 200 }, (_, i) => ({ id: `org-${i}`, name: `Customer ${String(i).padStart(3, '0')}`, partnerId: 'p', status: 'active' }) as Organization);
const before = useOrgStore.getState();
const nobody: NewRecordOrg = { orgId: null, name: '', asks: true, openedForOrg: false, chosen: false, elsewhere: false, listOrg: null, choose: () => {} };

beforeEach(() => useOrgStore.setState({ organizations: MANY, organizationsLoaded: true, error: null }));
afterEach(() => useOrgStore.setState(before, true));

describe('NewRecordOrgField with 200 organizations', () => {
  it('finds one by typing', () => {
    const choose = vi.fn();
    render(<NewRecordOrgField org={{ ...nobody, choose }} id="new-org" unsetMessage={null} selectRef={createRef<HTMLSelectElement>()} />);
    const field = screen.getByLabelText('Organization');
    expect(field).toHaveTextContent('Choose an organization');
    fireEvent.click(field);
    fireEvent.change(screen.getByTestId('new-org-search'), { target: { value: '173' } });
    fireEvent.keyDown(screen.getByTestId('new-org-search'), { key: 'Enter' });
    expect(choose).toHaveBeenCalledWith('org-173');
  });

  it('takes the focus and says why Save waits', () => {
    const ref = createRef<HTMLSelectElement>();
    render(<NewRecordOrgField org={nobody} id="new-org" unsetMessage="Choose the organization of this flow." selectRef={ref} />);
    act(() => ref.current!.focus());
    expect(screen.getByLabelText('Organization')).toHaveFocus();
    expect(screen.getByLabelText('Organization')).toBeInvalid();
    expect(screen.getByLabelText('Organization')).toHaveAccessibleDescription('Choose the organization of this flow.');
  });

  it('says that the list is on its way, and no id', () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false });
    render(<NewRecordOrgField org={{ ...nobody, orgId: 'org-173', name: 'org-173' }} id="new-org" unsetMessage={null} selectRef={createRef<HTMLSelectElement>()} />);
    expect(screen.getByLabelText('Organization')).toHaveTextContent(/^Loading/);
  });
});
