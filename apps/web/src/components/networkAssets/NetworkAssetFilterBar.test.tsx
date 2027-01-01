import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import '@/lib/i18n';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import NetworkAssetFilterBar, { type NetworkAssetFilterBarProps } from './NetworkAssetFilterBar';
import { networkAssetFilterSupports, type NetworkAssetFilterChoices } from './networkAssetFilters';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ORG, SITE, PROFILE, GONE] = [id(1), id(2), id(3), id(9)] as [string, string, string, string];
const ONE_ORG: NetworkAssetFilterChoices = {
  organizations: null,
  sites: [{ id: SITE, name: 'HQ' }],
  profiles: [{ id: PROFILE, name: 'Office', count: 12 }],
  networks: [{ cidr: '10.0.0.0/24' }, { cidr: '10.1.0.0/16' }],
};
const ALL_ORGS: NetworkAssetFilterChoices = { ...ONE_ORG, organizations: [{ id: ORG, name: 'Contoso' }], profiles: null };

const supports = networkAssetFilterSupports('api');
function Page(props: Partial<NetworkAssetFilterBarProps>) {
  const state = useListFilterHash({ supports });
  return (
    <>
      <NetworkAssetFilterBar state={state} supports={supports} choices={ONE_ORG} {...props} />
      <output data-testid="held">{String(state.held)}</output>
    </>
  );
}
const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const open = (conditions: FilterConditionGroup['conditions'] = [], props: Partial<NetworkAssetFilterBarProps> = {}) => {
  window.location.hash = conditions.length > 0 ? `filters=${encodeListFilter({ operator: 'AND', conditions })}` : '';
  return render(<Page {...props} />);
};
const applied = () => parseListHash(window.location.hash).filter?.conditions ?? [];
const byId = (part: string) => screen.getByTestId(`network-assets-filter-${part}`);
const offered = () => {
  fireEvent.click(byId('add'));
  return within(byId('fields')).getAllByRole('button').map((b) => b.getAttribute('data-testid')!.replace('network-assets-filter-field-', ''));
};
const addField = (key: string) => {
  fireEvent.click(byId('add'));
  fireEvent.click(byId(`field-${key}`));
};
const phone = (width: number) =>
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1] ?? 0), media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  }));

const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
beforeEach(() => {
  // The strip of one-click filters measures itself.
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 60 });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 2000 });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidth!);
  Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
});

describe('what it offers', () => {
  it('one organization: the profile, not the organization', () => {
    open();
    const keys = offered();
    expect(keys).toEqual(expect.arrayContaining(['site', 'profile', 'type', 'approval', 'monitoring', 'collection', 'network', 'lastSeen', 'linked', 'manufacturer', 'tags']));
    expect(keys).not.toContain('organization');
  });

  it('several: the organization, not the profile', () => {
    open([], { choices: ALL_ORGS });
    const keys = offered();
    expect(keys).toContain('organization');
    expect(keys).not.toContain('profile');
  });

  it('a choice without a site to choose is not offered', () => {
    open([], { choices: { ...ONE_ORG, sites: [], profiles: [] } });
    const keys = offered();
    expect(keys).not.toContain('site');
    expect(keys).not.toContain('profile');
    expect(keys).toContain('network');
  });

  it('says what the search looks in, and hands on each key', () => {
    open();
    const search = byId('search');
    expect(search).toHaveAttribute('placeholder', 'Search name, host name, IP, MAC, manufacturer or model');
    fireEvent.change(search, { target: { value: 'core' } });
    expect(parseListHash(window.location.hash).search).toBe('core');
  });

  it('a one-click filter sets its condition, and a second click takes it off', () => {
    open();
    const chip = () => screen.getByRole('button', { name: 'Outside the scanned networks' });
    fireEvent.click(chip());
    expect(applied()).toEqual([where('network', 'equals', 'outside')]);
    fireEvent.click(screen.getByRole('button', { name: 'No address' }));
    expect(applied()).toEqual([where('network', 'equals', 'none')]);
    fireEvent.click(screen.getByRole('button', { name: 'No address' }));
    expect(applied()).toEqual([]);
  });
});

describe('a condition from a link', () => {
  it('a profile that is gone reads "Unknown profile", does not hold the list, and can be removed', () => {
    open([where('profile', 'equals', GONE)]);
    expect(byId('chip-profile')).toHaveTextContent('Unknown profile');
    expect(screen.getByTestId('held')).toHaveTextContent('false');
    fireEvent.click(byId('chip-profile-remove'));
    expect(applied()).toEqual([]);
  });

  it('a profile reads as its name, without the number of assets, which the choices show', () => {
    open([where('profile', 'in', [PROFILE])]);
    expect(byId('chip-profile')).toHaveTextContent(/Office$/);
    fireEvent.click(byId('chip-profile'));
    expect(within(byId('chip-profile-editor')).getByLabelText('Office: 12')).toBeChecked();
  });

  it('a profile keeps its field with All organizations, and an organization with one', () => {
    open([where('profile', 'equals', GONE)], { choices: ALL_ORGS });
    expect(byId('chip-profile')).toHaveTextContent('Unknown profile');
    expect(offered()).not.toContain('profile');
    cleanup();
    open([where('organization', 'equals', ORG)]);
    expect(byId('chip-organization')).toHaveTextContent('Organization not known');
  });

  it('names that are still being read are not called unknown', () => {
    open([where('site', 'equals', GONE)], { choices: { ...ONE_ORG, sites: [] }, namesState: 'loading' });
    expect(byId('chip-site')).toHaveTextContent('Loading…');
  });

  it('nor are names that could not be read', () => {
    open([where('site', 'equals', GONE)], { choices: { ...ONE_ORG, sites: [] }, namesState: 'failed' });
    expect(byId('chip-site')).toHaveTextContent('Name not available');
  });

  it('one the list cannot apply holds it, with the reason, until Clear', () => {
    open([where('type', 'equals', 'toaster')]);
    expect(screen.getByTestId('held')).toHaveTextContent('true');
    expect(byId('reasons')).toHaveTextContent('This list cannot be filtered by that.');
    fireEvent.click(byId('clear'));
    expect(screen.getByTestId('held')).toHaveTextContent('false');
  });
});

describe.each([['a wide window', 1280], ['390 px', 390]])('the network field at %s', (_name, width) => {
  beforeEach(() => phone(width));
  const start = () => {
    if (width < 640) fireEvent.click(byId('filters'));
    addField('network');
    return within(byId('chip-network-editor'));
  };
  const type = (editor: ReturnType<typeof within>, text: string) => fireEvent.change(editor.getByTestId('network-assets-filter-range'), { target: { value: text } });
  const apply = () => fireEvent.click(byId('chip-network-apply'));

  it('takes a chosen range, "No address" and "Outside the scanned networks"', () => {
    open();
    const editor = start();
    fireEvent.click(editor.getByLabelText('10.1.0.0/16'));
    fireEvent.click(editor.getByLabelText('No address'));
    expect(editor.getByLabelText('Outside the scanned networks')).toBeInTheDocument();
    apply();
    expect(applied()).toEqual([where('network', 'in', ['10.1.0.0/16', 'none'])]);
  });

  it('takes a typed range beside a chosen one', () => {
    open();
    const editor = start();
    fireEvent.click(editor.getByLabelText('10.0.0.0/24'));
    type(editor, '10.1.0.0/1');
    type(editor, ' 2001:db8::/32 ');
    apply();
    expect(applied()).toEqual([where('network', 'in', ['10.0.0.0/24', '2001:db8::/32'])]);
  });

  it('refuses what is no range, says so, and keeps the choices', () => {
    open();
    const editor = start();
    type(editor, '10.0.0.0/99');
    expect(byId('chip-network-editor')).toHaveTextContent('"10.0.0.0/99": not a valid CIDR range or IP address');
    expect(byId('chip-network-apply')).toBeDisabled();
    expect(editor.getByRole('textbox', { name: 'Subnet (CIDR)' })).toHaveAttribute('aria-invalid', 'true');
    expect(editor.getByLabelText('10.0.0.0/24')).toBeInTheDocument();
    type(editor, '10.0.0.0/8');
    expect(byId('chip-network-apply')).toBeEnabled();
  });

  it('Enter keeps a typed range as a choice and makes room for the next', () => {
    open();
    const editor = start();
    type(editor, '10.2.0.0/16');
    fireEvent.keyDown(editor.getByTestId('network-assets-filter-range'), { key: 'Enter' });
    expect(editor.getByTestId('network-assets-filter-range')).toHaveValue('');
    expect(editor.getByLabelText('10.2.0.0/16')).toBeChecked();
    type(editor, '10.3.0.0/16');
    apply();
    expect(applied()).toEqual([where('network', 'in', ['10.2.0.0/16', '10.3.0.0/16'])]);
  });

  it('typing through a range that is chosen already does not take it away', () => {
    open();
    const editor = start();
    fireEvent.click(editor.getByLabelText('10.0.0.0/24'));
    type(editor, '10.0.0.0/24');
    type(editor, '10.0.0.0/2');
    type(editor, '');
    apply();
    expect(applied()).toEqual([where('network', 'in', ['10.0.0.0/24'])]);
  });

  it('ticking the range that is typed keeps it, once, and empties the box', () => {
    open();
    const editor = start();
    type(editor, '10.1.0.0/16');
    fireEvent.click(editor.getByLabelText('10.1.0.0/16'));
    expect(editor.getByLabelText('10.1.0.0/16')).toBeChecked();
    expect(editor.getByTestId('network-assets-filter-range')).toHaveValue('');
    apply();
    expect(applied()).toEqual([where('network', 'in', ['10.1.0.0/16'])]);
  });

  it('Escape leaves the filter as it was', () => {
    open();
    const editor = start();
    type(editor, '10.7.0.0/16');
    fireEvent.keyDown(editor.getByTestId('network-assets-filter-range'), { key: 'Escape' });
    expect(applied()).toEqual([]);
    expect(screen.queryByTestId('network-assets-filter-chip-network-editor')).toBeNull();
  });

  it('a click outside keeps the typed range, as in every other field', async () => {
    open();
    type(start(), '10.7.0.0/16');
    act(() => { fireEvent.mouseDown(document.body); });
    await waitFor(() => expect(applied()).toEqual([where('network', 'in', ['10.7.0.0/16'])]));
  });
});

it('a typed range of a link stands in its editor and can be taken out', () => {
  open([where('network', 'equals', '10.200.0.0/16')]);
  expect(byId('chip-network')).toHaveTextContent('10.200.0.0/16');
  fireEvent.click(byId('chip-network'));
  const editor = within(byId('chip-network-editor'));
  fireEvent.click(editor.getByLabelText('10.200.0.0/16'));
  fireEvent.click(editor.getByLabelText('10.0.0.0/24'));
  fireEvent.click(byId('chip-network-apply'));
  expect(applied()).toEqual([where('network', 'in', ['10.0.0.0/24'])]);
});

describe('the network field in Advanced', () => {
  const panel = () => within(byId('advanced-panel'));
  const boxes = () => panel().getAllByTestId('network-assets-filter-range');
  const type = (box: HTMLElement, text: string) => fireEvent.change(box, { target: { value: text } });

  it('applies a typed range once it can be read, and says why until then', () => {
    open([where('network', 'in', ['none'])]);
    fireEvent.click(byId('advanced'));
    type(boxes()[0]!, '10.7.0.0/');
    expect(byId('advanced-panel-held')).toHaveTextContent('"10.7.0.0/": not a valid CIDR range or IP address');
    expect(applied()).toEqual([where('network', 'in', ['none'])]);
    type(boxes()[0]!, '10.7.0.0/16');
    expect(boxes()[0]).toHaveValue('10.7.0.0/16');
    expect(applied()).toEqual([where('network', 'in', ['none', '10.7.0.0/16'])]);
  });

  it('a range that another control took off does not come back with the next choice', () => {
    open([where('network', 'in', ['10.0.0.0/24'])]);
    fireEvent.click(byId('advanced'));
    type(boxes()[0]!, '10.7.0.0/16');
    fireEvent.click(screen.getByRole('button', { name: 'Linked to a device' }));
    fireEvent.click(screen.getByRole('button', { name: 'No address' }));
    expect(boxes()[0]).toHaveValue('');
    fireEvent.click(panel().getByLabelText('10.1.0.0/16'));
    const network = applied().find((c) => 'field' in c && c.field === 'network') as FilterCondition;
    expect(network.value).toEqual(['none', '10.1.0.0/16']);
  });

  it('the text of a removed row does not pass to the row that takes its place', () => {
    const any: FilterConditionGroup = { operator: 'OR', conditions: [where('network', 'in', ['none']), where('network', 'in', ['10.0.0.0/24'])] };
    window.location.hash = `filters=${encodeListFilter(any)}`;
    render(<Page />);
    fireEvent.click(byId('advanced'));
    type(boxes()[0]!, '10.7.0.0/16');
    // Both chips are of the network field; the first is the one typed into.
    fireEvent.click(screen.getAllByTestId('network-assets-filter-chip-network-remove')[0]!);
    expect(boxes()).toHaveLength(1);
    expect(boxes()[0]).toHaveValue('');
    fireEvent.click(panel().getByLabelText('10.1.0.0/16'));
    expect(applied()).toEqual([where('network', 'in', ['10.0.0.0/24', '10.1.0.0/16'])]);
  });
});
