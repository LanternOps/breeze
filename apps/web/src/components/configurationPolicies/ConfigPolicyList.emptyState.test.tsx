import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ConfigPolicyList, { type ListViewFilters } from './ConfigPolicyList';

const atRest: ListViewFilters = { search: '', status: 'all', notApplied: false, org: 'all', feature: 'all' };

// #3992 — a tenant with no policies was told to "try adjusting your search"
// when it had never searched, which hides the only useful next step. "No
// results" and "nothing exists yet" are different states. With server filters
// the line is: the server's total is 0 AND nothing narrows the list.
describe('ConfigPolicyList — zero-data vs no-search-results', () => {
  it('offers the create action when the total is 0 and no filter is active', () => {
    render(<ConfigPolicyList policies={[]} total={0} filters={atRest} />);

    expect(screen.queryByTestId('config-policies-no-match')).not.toBeInTheDocument();
    // Assert the SENTENCE, not just the absence of the old one: without this a
    // missing or empty `noPoliciesYet` value still satisfies the test.
    expect(screen.getByText(/no configuration policies yet/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /new policy/i })).toHaveAttribute(
      'href',
      '/configuration-policies/new',
    );
  });

  it.each([
    ['a search', { ...atRest, search: 'zzzznomatch' }],
    ['a status filter', { ...atRest, status: 'archived' as const }],
    ['the not-applied filter', { ...atRest, notApplied: true }],
    ['an organization filter', { ...atRest, org: '11111111-2222-4333-8444-555555555555' }],
  ])('says that nothing matches, with Clear, when %s matched nothing', (_label, filters) => {
    const onFiltersChange = vi.fn();
    render(<ConfigPolicyList policies={[]} total={0} filters={filters} onFiltersChange={onFiltersChange} />);

    expect(screen.getByTestId('config-policies-no-match')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-empty')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('config-policies-no-match-clear-filters'));
    expect(onFiltersChange).toHaveBeenCalledWith(atRest);
    expect(screen.queryByRole('link', { name: /new policy/i })).not.toBeInTheDocument();
  });

  // The list holds only what applies to the organization in the header. Policies
  // that are not assigned to it can exist, so "none yet" would be untrue.
  const ORG = '11111111-2222-4333-8444-555555555555';
  it('names the organization when the list only follows the header, and offers all policies', () => {
    render(
      <ConfigPolicyList policies={[]} total={0} filters={{ ...atRest, org: ORG }} filtersAtRest
        orgOptions={[{ id: ORG, name: 'Contoso' }]} />,
    );
    expect(screen.getByTestId('config-policies-empty')).toHaveTextContent('No policy applies to Contoso');
    // The list also holds what the organization owns, assigned or not.
    expect(screen.getByTestId('config-policies-empty')).toHaveTextContent(
      'Policies of other organizations, and policies of your MSP that apply only to other organizations, are not in this list.');
    expect(screen.queryByText(/no configuration policies yet/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Show all policies' })).toHaveAttribute('href', '#org=all');
    expect(screen.getByRole('link', { name: /new policy/i })).toBeInTheDocument();
  });

  it('says "this organization" while its name is not known', () => {
    render(<ConfigPolicyList policies={[]} total={0} filters={{ ...atRest, org: ORG }} filtersAtRest canCreate={false} />);
    expect(screen.getByTestId('config-policies-empty')).toHaveTextContent('No policy applies to this organization');
    expect(screen.getByRole('link', { name: 'Show all policies' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /new policy/i })).not.toBeInTheDocument();
  });
});
