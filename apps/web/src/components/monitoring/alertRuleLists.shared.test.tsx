// What the two lists of alert rules do as shared lists: search, filter and pages, each under its own keys of the address.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { encodeListFilter } from '../shared/list/useListHashState';
import BuiltInAlertRules from './BuiltInAlertRules';
import LegacyRulesTable from './LegacyRulesTable';
import { alertsPerson, convertButton, listsRule, ruleRow, ruleSwitch } from './ruleListTestKit';

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Rule = Record<string, unknown> & { id: string; name: string };
const rule = (n: number, over: Record<string, unknown> = {}): Rule => ({
  id: `r-${n}`, name: `Rule ${n}`, severity: 'medium', orgId: 'org-1', partnerId: null, isActive: true, managedByMonitorId: null,
  convertedToMonitorId: null, templateName: 'Template', targetType: 'org', ...over,
});
const many = (n: number, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => rule(i + 1, over));
const conditions = (field: string, value: string) =>
  encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field, operator: 'equals', value }] }));

let builtIn: Rule[];
let legacy: Rule[];
beforeEach(() => {
  builtIn = [];
  legacy = [];
  window.location.hash = '';
  useAuthStore.setState(alertsPerson());
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }] } as never);
  request.mockReset().mockImplementation(async (input, init) => {
    if (init?.method) return json({ isActive: JSON.parse(String(init.body ?? '{}')).isActive });
    const url = new URL(String(input), 'http://x');
    const org = url.searchParams.get('orgId');
    const rows = url.searchParams.has('systemManaged')
      ? builtIn.filter((one) => !org || one.orgId === org).map((one) => ({ ...one, systemManaged: true }))
      : legacy;
    const page = Number(url.searchParams.get('page') ?? 1);
    return json({ data: rows.slice((page - 1) * 100, page * 100), pagination: { total: rows.length } });
  });
});
afterEach(() => {
  useAuthStore.setState({ user: null } as never);
  window.location.hash = '';
});

/** The two lists, each with how it is drawn and where its rules come from. */
const LISTS = [
  { name: 'Built-in alerts', draw: () => render(<BuiltInAlertRules />), fill: (rows: Rule[]) => { builtIn = rows; }, prefix: 'builtin', id: 'builtin-rules', scope: 'Search built-in alerts by name or organization' },
  { name: 'Legacy alert rules', draw: () => render(<LegacyRulesTable />), fill: (rows: Rule[]) => { legacy = rows; }, prefix: 'legacy', id: 'legacy-alert-rules', scope: 'Search alert rules by name, template or organization' },
] as const;

describe.each(LISTS)('$name', ({ draw, fill, prefix, id, scope }) => {
  it('shows fifty rules, then the rest on page 2', async () => {
    fill(many(60));
    draw();
    await ruleRow('Rule 1');
    expect(listsRule('Rule 55')).toBe(false);
    fireEvent.click(screen.getByTestId(`${id}-pager-next`));
    expect(listsRule('Rule 55')).toBe(true);
    expect(window.location.hash).toContain(`${prefix}.page=2`);
  });

  it('finds a rule of another page', async () => {
    fill([...many(60), rule(61, { name: 'Disk is full' })]);
    draw();
    await ruleRow('Rule 1');
    fireEvent.change(screen.getByRole('textbox', { name: scope }), { target: { value: 'disk' } });
    await ruleRow('Disk is full');
    expect(listsRule('Rule 1')).toBe(false);
    expect(window.location.hash).toContain(`${prefix}.q=disk`);
  });

  it.each([['severity', 'critical', 'Worst'], ['state', 'inactive', 'Off']])('a link with %s=%s shows only those', async (field, value, name) => {
    fill([rule(1), rule(2, { name: 'Worst', severity: 'critical' }), rule(3, { name: 'Off', isActive: false })]);
    window.location.hash = `#${prefix}.filters=${conditions(field, value)}`;
    draw();
    await ruleRow(name);
    expect(listsRule('Rule 1')).toBe(false);
  });

  it('sorts all rules by name', async () => {
    fill(many(60).reverse().map((one, i) => ({ ...one, name: `Rule ${String(60 - i).padStart(2, '0')}` })));
    draw();
    fireEvent.click(await screen.findByTestId(`${id}-table-sort-name`));
    expect(within(screen.getByTestId(`${id}-table`)).getAllByRole('row')[1]).toHaveTextContent('Rule 01');
  });

  it('says that nothing matches, and Clear shows the rules again', async () => {
    fill(many(2));
    window.location.hash = `#${prefix}.q=nowhere`;
    draw();
    fireEvent.click(await screen.findByTestId(`${id}-state-clear-filters`));
    await ruleRow('Rule 1');
  });
});

describe('a list of which only a part was read', () => {
  it.each(LISTS)('$name: says so, offers no order, and does not call a search without a hit complete', async ({ draw, prefix, id }) => {
    // The server names more rules than the list reads.
    let n = 0;
    request.mockImplementation(async () => {
      n += 1;
      return json({ data: Array.from({ length: 100 }, (_, i) => ({ ...rule(n * 1000 + i), systemManaged: id === 'builtin-rules' })), pagination: { total: 1_000_000 } });
    });
    window.location.hash = `#${prefix}.q=nowhere`;
    draw();
    expect(await screen.findByText('None of the rules that were read match. Not every rule was read.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await ruleRow('Rule 1000');
    expect(screen.queryByTestId(`${id}-table-sort-name`)).toBeNull();
  });
});

describe('two lists on one page', () => {
  it('never read each other\'s page or search, nor those of the list above', async () => {
    builtIn = many(60);
    legacy = many(60).map((one) => ({ ...one, id: `l-${one.id}`, name: `Old ${one.name}` }));
    window.location.hash = '#q=nothing&page=9&builtin.page=2&legacy.q=old%20rule%207';
    render(<><BuiltInAlertRules /><LegacyRulesTable /></>);
    await ruleRow('Rule 55');
    await ruleRow('Old Rule 7');
    expect(listsRule('Old Rule 1')).toBe(false);
    fireEvent.click(screen.getByTestId('builtin-rules-pager-prev'));
    await ruleRow('Rule 1');
    expect(window.location.hash).toContain('legacy.q=old%20rule%207');
    expect(window.location.hash).toContain('q=nothing&page=9');
  });
});

describe('Built-in alerts: the switch', () => {
  it('turns a rule of page 2 off and leaves the page where it is', async () => {
    builtIn = many(60);
    window.location.hash = '#builtin.page=2';
    render(<BuiltInAlertRules />);
    fireEvent.click(ruleSwitch(await ruleRow('Rule 55'))!);
    await waitFor(async () => expect(ruleSwitch(await ruleRow('Rule 55'))).not.toBeChecked());
    expect(window.location.hash).toContain('builtin.page=2');
  });

  it('two rules can be switched one after the other; each waits for its own answer only', async () => {
    builtIn = many(2);
    render(<BuiltInAlertRules />);
    await ruleRow('Rule 1');
    request.mockImplementation(() => new Promise(() => {}));
    const first = ruleSwitch(await ruleRow('Rule 1'))!;
    const second = ruleSwitch(await ruleRow('Rule 2'))!;
    fireEvent.click(first);
    fireEvent.click(first);
    fireEvent.click(second);
    expect(first).toBeDisabled();
    expect(second).toBeDisabled();
    expect(request.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(2);
  });

  it('someone who may only read sees whether a rule is on', async () => {
    useAuthStore.setState(alertsPerson(['read']));
    builtIn = [rule(1), rule(2, { isActive: false })];
    render(<BuiltInAlertRules />);
    const row = await ruleRow('Rule 1');
    expect(ruleSwitch(row)).toBeNull();
    expect(within(row).getByText('Active')).toBeInTheDocument();
    expect(within(await ruleRow('Rule 2')).getByText('Inactive')).toBeInTheDocument();
  });

  it('after a switch of the organization nothing of the former one is left, also not its late answer', async () => {
    builtIn = [rule(1, { name: 'Of Contoso' }), rule(2, { name: 'Of Fabrikam', orgId: 'org-2' })];
    const normal = request.getMockImplementation()!;
    let late!: (answer: Response) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const { rerender } = render(<BuiltInAlertRules orgId="org-1" />);
    rerender(<BuiltInAlertRules orgId="org-2" />);
    await ruleRow('Of Fabrikam');
    late(await normal('/alerts/rules?systemManaged=true&orgId=org-1') as Response);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listsRule('Of Contoso')).toBe(false);

    request.mockImplementation(() => new Promise(() => {}));
    rerender(<BuiltInAlertRules orgId="org-1" />);
    expect(listsRule('Of Fabrikam')).toBe(false);
  });
});

describe('Legacy alert rules: Convert', () => {
  it('is not offered to someone who may only read', async () => {
    useAuthStore.setState(alertsPerson(['read']));
    legacy = many(1);
    render(<LegacyRulesTable />);
    expect(convertButton(await ruleRow('Rule 1'))).toBeNull();
  });

  it('is off, with the reason, for a rule of every organization without access to all of them', async () => {
    useAuthStore.setState(alertsPerson(['read', 'write'], false));
    legacy = [rule(1, { orgId: null, partnerId: 'p-1' })];
    render(<LegacyRulesTable />);
    const button = convertButton(await ruleRow('Rule 1'))!;
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'This rule applies to every organization. Only a person with access to all of them can convert it.');
  });

  it('a refused read says that access is missing and offers no Retry', async () => {
    request.mockReset().mockResolvedValue(json({ error: 'Forbidden' }, 403));
    render(<LegacyRulesTable />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
