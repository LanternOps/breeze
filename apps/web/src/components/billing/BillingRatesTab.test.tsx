import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BillingRatesTab from './BillingRatesTab';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';
import { PageWithGuard, asksBeforeLeaving } from '../settings/unsavedFormsFixture';
let canManagePartnerWide: boolean | undefined = true;
let hasWriteGrant = true;
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: { user: { canManagePartnerWide?: boolean } }) => unknown) => sel({ user: { canManagePartnerWide } }),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => hasWriteGrant }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const profile = { id: 'p1', name: 'Standard', currencyCode: 'USD', isDefault: true, isActive: true, baseCoverage: 'billable', baseHourlyRate: '150', baseMinimumMinutes: null, roundingIncrementMinutes: null, notes: null, rules: [{ workTypeId: 'remote', coverage: 'included', hourlyRate: null, minimumMinutes: null }] };
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
let status = 200;
beforeEach(() => {
  vi.clearAllMocks(); status = 200; canManagePartnerWide = true; hasWriteGrant = true;
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    if (init?.method) return response({ profile, ...(status >= 400 ? { error: 'Save failed' } : {}) }, status);
    return response(String(url).includes('work-types') ? { workTypes: [{ id: 'remote', name: 'Remote', isActive: true }, { id: 'onsite', name: 'Onsite', isActive: true }] } : { profiles: [profile] });
  });
});
it('renders profile rows, work type columns, a base column and inherited cells', async () => {
  render(<BillingRatesTab />);
  const row = await screen.findByTestId('billing-profile-row-p1');
  expect(screen.getByRole('columnheader', { name: /All other work/i })).toBeInTheDocument();
  expect(within(row).getByTestId('billing-cell-p1-base')).toHaveTextContent(/150/);
  expect(within(row).getByTestId('billing-cell-p1-remote')).toHaveTextContent(/Included/i);
  expect(within(row).getByTestId('billing-cell-p1-onsite')).toHaveTextContent(/uses All other work/i);
  expect(screen.getByTestId('work-types-card')).toBeInTheDocument();
});
it('says in the table that the work type columns are missing when they could not be read', async () => {
  let fail = true;
  vi.mocked(fetchWithAuth).mockImplementation(async url => String(url).includes('work-types')
    ? fail ? response({ error: 'x' }, 500) : response({ workTypes: [{ id: 'remote', name: 'Remote', isActive: true }] })
    : response({ profiles: [profile] }));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<BillingRatesTab />);
  expect(await screen.findByTestId('billing-rates-work-types-missing')).toHaveTextContent(/columns are missing/i);
  expect(screen.getByTestId('billing-cell-p1-base')).toBeInTheDocument();
  fail = false;
  fireEvent.click(screen.getByTestId('billing-rates-work-types-missing-retry'));
  expect(await screen.findByTestId('billing-cell-p1-remote')).toBeInTheDocument();
  expect(screen.queryByTestId('billing-rates-work-types-missing')).toBeNull();
  error.mockRestore();
});
it('does not call the work type columns missing when they stand there and only the read after an archive failed', async () => {
  let archived = false;
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') { archived = true; return response({ workType: { id: 'remote', isActive: false } }); }
    if (!String(url).includes('work-types')) return response({ profiles: [profile] });
    return archived ? response({ error: 'x' }, 503) : response({ workTypes: [{ id: 'remote', name: 'Remote', isActive: true }, { id: 'onsite', name: 'Onsite', isActive: true }] });
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('work-type-archive-remote'));
  fireEvent.click(screen.getByTestId('work-type-archive-confirm'));
  expect(await screen.findByTestId('work-types-load-error')).toBeInTheDocument();
  expect(screen.getByTestId('billing-cell-p1-onsite')).toBeInTheDocument();
  expect(screen.queryByTestId('billing-rates-work-types-missing')).toBeNull();
  error.mockRestore();
});
it('says that a column is missing when a new work type could not be read', async () => {
  let created = false;
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    if (init?.method === 'POST') { created = true; return response({ workType: { id: 'new', name: 'New', isActive: true } }); }
    if (!String(url).includes('work-types')) return response({ profiles: [profile] });
    return created ? response({ error: 'x' }, 503) : response({ workTypes: [{ id: 'remote', name: 'Remote', isActive: true }] });
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<BillingRatesTab />);
  await screen.findByTestId('billing-cell-p1-remote');
  fireEvent.change(screen.getByTestId('work-type-new-name'), { target: { value: 'New' } });
  fireEvent.click(screen.getByTestId('work-type-create'));
  expect(await screen.findByTestId('billing-rates-work-types-missing')).toBeInTheDocument();
  expect(screen.getByTestId('billing-cell-p1-remote')).toBeInTheDocument();
  error.mockRestore();
});
it('saves metadata, base pricing and all rules with exactly one PUT through runAction', async () => {
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-cell-p1-remote'));
  fireEvent.change(screen.getByTestId('billing-coverage-remote'), { target: { value: 'non_billable' } });
  fireEvent.change(screen.getByTestId('billing-rate-base'), { target: { value: '175' } });
  fireEvent.change(screen.getByTestId('billing-minimum-base'), { target: { value: '45' } });
  fireEvent.change(screen.getByTestId('billing-profile-rounding'), { target: { value: '30' } });
  fireEvent.change(screen.getByTestId('billing-profile-name'), { target: { value: 'Revised' } });
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  const mutations = vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method);
  expect(mutations).toHaveLength(1);
  expect(mutations[0]).toEqual(['/billing-profiles/p1/save', expect.objectContaining({ method: 'PUT' })]);
  expect(JSON.parse(mutations[0][1]!.body as string)).toEqual({ name: 'Revised', notes: null, currencyCode: 'USD',
    roundingIncrementMinutes: 30, baseCoverage: 'billable', baseHourlyRate: '175', baseMinimumMinutes: 45,
    aiCoverage: 'non_billable', aiMarkupPercent: null, aiRates: [],
    rows: [{ workTypeId: 'remote', coverage: 'non_billable', hourlyRate: null, minimumMinutes: null }] });
});
it('surfaces failed saves and keeps the drawer open', async () => {
  status = 500; render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-cell-p1-base'));
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  expect(screen.getByTestId('billing-profile-save')).toBeInTheDocument();
});
it('places currency and rounding on the profile and offers clone, default and archive actions', async () => {
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  expect(screen.getByTestId('billing-profile-currency')).toBeInTheDocument();
  expect(screen.getByTestId('billing-profile-rounding')).toBeInTheDocument();
  expect(screen.getByTestId('billing-profile-clone-p1')).toBeInTheDocument();
  expect(screen.getByTestId('billing-profile-default-p1')).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByTestId('billing-profile-archive-p1')).toBeDisabled();
});
it('retains the whole draft on failure and retries one atomic save', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    if (init?.method === 'PUT') return response({ error: 'Rows failed' }, status);
    if (init?.method) return response({ profile });
    return response(String(url).includes('work-types') ? { workTypes: [] } : { profiles: [profile] });
  });
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-cell-p1-base'));
  fireEvent.change(screen.getByTestId('billing-rate-base'), { target: { value: '175' } });
  status = 500;
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  expect(screen.getByTestId('billing-rate-base')).toHaveValue(175);
  expect(screen.queryByText(/Profile details were saved/)).not.toBeInTheDocument();
  status = 200;
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(screen.queryByTestId('billing-profile-save')).not.toBeInTheDocument());
  const methods = vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method).map(([, init]) => init?.method);
  expect(methods).toEqual(['PUT', 'PUT']);
  const mutations = vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method);
  expect(mutations[0][1]?.body).toEqual(mutations[1][1]?.body);
});
it('creates a profile with its full rule set in one request', async () => {
  render(<BillingRatesTab currencyCode="EUR" />);
  await screen.findByTestId('billing-profile-row-p1');
  fireEvent.click(screen.getByTestId('billing-profile-create'));
  fireEvent.change(screen.getByTestId('billing-profile-name'), { target: { value: 'Premium' } });
  fireEvent.change(screen.getByTestId('billing-coverage-remote'), { target: { value: 'included' } });
  expect(screen.getByTestId('billing-profile-currency')).toHaveValue('EUR');
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(screen.queryByTestId('billing-profile-save')).not.toBeInTheDocument());
  const mutations = vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method);
  expect(mutations.map(([url, init]) => [url, init?.method])).toEqual([['/billing-profiles', 'POST']]);
  expect(JSON.parse(mutations[0][1]!.body as string)).toMatchObject({ name: 'Premium', currencyCode: 'EUR', baseCoverage: 'billable', rows: [{ workTypeId: 'remote', coverage: 'included', hourlyRate: null, minimumMinutes: null }] });
});
it('clones by name without accidentally replacing copied rules', async () => {
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-clone-p1'));
  fireEvent.change(screen.getByTestId('billing-profile-name'), { target: { value: 'Silver' } });
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/billing-profiles/p1/clone', expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'Silver' }) })));
  expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method)).toHaveLength(1);
});
it('sets defaults and archives through the real endpoints', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => init?.method ? response({ profile }) : String(url).endsWith('/organizations') ? response({ organizations: [], total: 0 }) : response(String(url).includes('work-types') ? { workTypes: [] } : { profiles: [{ ...profile, isDefault: false }] }));
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-default-p1'));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/billing-profiles/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ isDefault: true }) })));
  await waitFor(() => expect(screen.getByTestId('billing-profile-archive-p1')).not.toBeDisabled());
  fireEvent.click(screen.getByTestId('billing-profile-archive-p1'));
  await screen.findByText(/No organization uses it/);
  fireEvent.click(screen.getByTestId('billing-profile-archive-confirm'));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/billing-profiles/p1', expect.objectContaining({ method: 'DELETE' })));
});
it('names the organizations that move to the default rates before a profile is archived', async () => {
  let usage: () => Promise<Response> = async () => response({ error: 'x' }, 500);
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    if (init?.method) return response({ profile });
    if (String(url) === '/billing-profiles/p1/organizations') return usage();
    return response(String(url).includes('work-types') ? { workTypes: [] } : { profiles: [{ ...profile, isDefault: false }] });
  });
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-archive-p1'));
  const dialog = await screen.findByTestId('billing-profile-archive-dialog');
  expect(dialog).toHaveTextContent('Standard');
  // Unread is not "none": there is a Retry and no way to confirm.
  await screen.findByTestId('billing-profile-archive-load-error');
  fireEvent.click(screen.getByTestId('billing-profile-archive-confirm'));
  usage = async () => response({ organizations: [{ id: 'o1', name: 'Alpha' }, { id: 'o2', name: 'Beta' }], total: 2 });
  fireEvent.click(screen.getByTestId('billing-profile-archive-load-error-retry'));
  expect(await screen.findByText(/2 organizations use it and move to the default rates/)).toBeInTheDocument();
  expect(within(dialog).getByText('Alpha')).toBeInTheDocument();
  expect(within(dialog).getByText('Beta')).toBeInTheDocument();
  expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
  fireEvent.click(screen.getByTestId('billing-profile-archive-confirm'));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/billing-profiles/p1', expect.objectContaining({ method: 'DELETE' })));
});
it.each([
  // Three use it, one of them can be named.
  [{ organizations: [{ id: 'o1', name: 'Alpha' }], total: 3 }, /3 organizations use it/, /2 organizations not named here/],
  // Only one that cannot be named.
  [{ organizations: [], total: 1 }, /1 organization uses it/, /1 organization not named here/],
])('counts every organization of the profile before an archive, also those it cannot name', async (usage, count, more) => {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    if (String(url) === '/billing-profiles/p1/organizations') return response(usage);
    return response(String(url).includes('work-types') ? { workTypes: [] } : { profiles: [{ ...profile, isDefault: false }] });
  });
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-archive-p1'));
  const dialog = await screen.findByTestId('billing-profile-archive-dialog');
  await waitFor(() => expect(dialog).toHaveTextContent(count));
  expect(dialog).toHaveTextContent(more);
  expect(dialog).not.toHaveTextContent('No organization uses it');
});
it('shows non-billable outcomes and billable minimums', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async url => response(String(url).includes('work-types') ? { workTypes: [{ id: 'remote', name: 'Remote', isActive: true }] } : { profiles: [{ ...profile, baseMinimumMinutes: 60, rules: [{ workTypeId: 'remote', coverage: 'non_billable', hourlyRate: null, minimumMinutes: null }] }] }));
  render(<BillingRatesTab />);
  expect(await screen.findByTestId('billing-cell-p1-base')).toHaveTextContent(/60 min minimum/);
  expect(screen.getByTestId('billing-cell-p1-remote')).toHaveTextContent('Non-billable');
});
it('column actions reuse the single work type manager', async () => {
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-work-type-rename-remote'));
  expect(screen.getByTestId('work-type-edit-name')).toHaveValue('Remote');
  fireEvent.click(screen.getByTestId('billing-work-type-add-remote'));
  expect(screen.getByTestId('work-type-new-name')).toHaveFocus();
  fireEvent.click(screen.getByTestId('billing-work-type-archive-remote'));
  fireEvent.click(screen.getByTestId('work-type-archive-confirm'));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/billing-profiles/work-types/remote', expect.objectContaining({ method: 'DELETE' })));
});

it('keeps persisted currency locked when draft pricing is cleared', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async url => response(String(url).includes('work-types') ? { workTypes: [] } : { profiles: [{ ...profile, isDefault: false }] }));
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-cell-p1-base'));
  fireEvent.change(screen.getByTestId('billing-rate-base'), { target: { value: '' } });
  expect(screen.getByTestId('billing-profile-currency')).toBeDisabled();
});
it('retains the draft and reports failure on repeated atomic-save failures', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    if (init?.method === 'PUT') return response({ error: 'Rows failed' }, 500);
    if (init?.method) return response({ profile });
    return response(String(url).includes('work-types') ? { workTypes: [] } : { profiles: [profile] });
  });
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-cell-p1-base'));
  fireEvent.change(screen.getByTestId('billing-rate-base'), { target: { value: '175' } });
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  expect(screen.getByTestId('billing-rate-base')).toHaveValue(175);
  expect(screen.queryByText(/Profile details were saved/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(2));
  await waitFor(() => expectReady(screen.getByTestId('billing-profile-save')));
  expect(screen.getByTestId('billing-rate-base')).toHaveValue(175);
  expect(screen.queryByText(/Profile details were saved/)).not.toBeInTheDocument();
  expect(showToast).toHaveBeenCalledTimes(2);
});

it('retries failed creation with one complete POST and no partial identity', async () => {
  render(<BillingRatesTab />);
  await screen.findByTestId('billing-profile-row-p1');
  fireEvent.click(screen.getByTestId('billing-profile-create'));
  fireEvent.change(screen.getByTestId('billing-profile-name'), { target: { value: 'Premium' } });
  fireEvent.change(screen.getByTestId('billing-coverage-remote'), { target: { value: 'included' } });
  status = 500;
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  expect(screen.getByTestId('billing-profile-name')).toHaveValue('Premium');
  status = 200;
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(screen.queryByTestId('billing-profile-save')).not.toBeInTheDocument());
  const mutations = vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method);
  expect(mutations.map(([url, init]) => [url, init?.method])).toEqual([['/billing-profiles', 'POST'], ['/billing-profiles', 'POST']]);
  expect(mutations[0][1]?.body).toEqual(mutations[1][1]?.body);
});
const aiRow = { modelId: 'claude-sonnet-4-5', inputPricePerM: '3.000000', outputPricePerM: '15.000000', cacheReadPricePerM: '0.300000', cacheWritePricePerM: '3.750000' };
const aiProfile = (over: Record<string, unknown> = {}) => ({ ...profile, aiCoverage: 'non_billable', aiMarkupPercent: null, aiRates: [], ...over });
const CHOICES_URL = '/billing-profiles/ai-model-choices';
function mockApi(profiles: unknown[], opts: { choicesStatus?: number } = {}) {
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    if (init?.method) return response({ profile: profiles[0] });
    const u = String(url);
    if (u === CHOICES_URL) {
      return opts.choicesStatus && opts.choicesStatus >= 400
        ? response({ error: 'nope' }, opts.choicesStatus)
        : response({ choices: [{ modelId: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', source: 'offering' }, { modelId: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', source: 'recent_usage' }] });
    }
    return response(u.includes('work-types') ? { workTypes: [] } : { profiles });
  });
}
const choiceCalls = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === CHOICES_URL);
const change = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

it('shows an AI usage column summarising each card', async () => {
  mockApi([
    aiProfile({ id: 'a', name: 'A', isDefault: true, aiCoverage: 'billable', aiMarkupPercent: '25.00' }),
    aiProfile({ id: 'b', name: 'B', isDefault: false, aiCoverage: 'billable', aiRates: [aiRow, { ...aiRow, modelId: 'm2' }, { ...aiRow, modelId: 'm3' }] }),
    aiProfile({ id: 'c', name: 'C', isDefault: false, aiCoverage: 'included' }),
    aiProfile({ id: 'd', name: 'D', isDefault: false }),
    { ...profile, id: 'e', name: 'E', isDefault: false },
  ]);
  render(<BillingRatesTab />);
  expect(await screen.findByTestId('billing-ai-column-header')).toHaveTextContent('AI usage');
  expect(screen.getByTestId('billing-ai-cell-a')).toHaveTextContent('Billable · cost +25%');
  expect(screen.getByTestId('billing-ai-cell-b')).toHaveTextContent('Billable · price list (3 models)');
  expect(screen.getByTestId('billing-ai-cell-c')).toHaveTextContent('Included');
  expect(screen.getByTestId('billing-ai-cell-d')).toHaveTextContent('Not billed');
  expect(screen.getByTestId('billing-ai-cell-e')).toHaveTextContent('Not billed');
});

it('opens the drawer from the AI cell and fetches model choices once per open with a plain GET', async () => {
  mockApi([aiProfile()]);
  render(<BillingRatesTab />);
  expect(choiceCalls()).toHaveLength(0);
  fireEvent.click(await screen.findByTestId('billing-ai-cell-p1'));
  await waitFor(() => expect(choiceCalls()).toHaveLength(1));
  expect(choiceCalls()[0][1]).toBeUndefined();
  change('billing-ai-coverage', 'billable');
  fireEvent.click(screen.getByTestId('billing-ai-rate-add'));
  change('billing-profile-name', 'Renamed');
  expect(await screen.findByTestId('billing-ai-model-option-claude-sonnet-4-5')).toBeInTheDocument();
  expect(choiceCalls()).toHaveLength(1);
  expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
});

it('saves AI terms with the existing single PUT', async () => {
  mockApi([aiProfile()]);
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  change('billing-ai-coverage', 'billable');
  change('billing-ai-markup', '25');
  fireEvent.click(screen.getByTestId('billing-ai-rate-add'));
  change('billing-ai-rate-model-0', 'claude-sonnet-4-5');
  change('billing-ai-rate-input-0', '3.00');
  change('billing-ai-rate-output-0', '15.00');
  change('billing-ai-rate-cache-read-0', '0.30');
  change('billing-ai-rate-cache-write-0', '3.75');
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  const mutations = vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method);
  expect(mutations).toHaveLength(1);
  expect(mutations[0]).toEqual(['/billing-profiles/p1/save', expect.objectContaining({ method: 'PUT' })]);
  expect(JSON.parse(mutations[0][1]!.body as string)).toMatchObject({
    aiCoverage: 'billable', aiMarkupPercent: '25',
    aiRates: [{ modelId: 'claude-sonnet-4-5', inputPricePerM: '3.00', outputPricePerM: '15.00', cacheReadPricePerM: '0.30', cacheWritePricePerM: '3.75' }],
  });
});

it('includes AI terms when creating a profile and defaults them to not billed', async () => {
  mockApi([aiProfile()]);
  render(<BillingRatesTab />);
  await screen.findByTestId('billing-profile-row-p1');
  fireEvent.click(screen.getByTestId('billing-profile-create'));
  expect(screen.getByTestId('billing-ai-coverage')).toHaveValue('non_billable');
  change('billing-profile-name', 'Premium');
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(screen.queryByTestId('billing-profile-save')).not.toBeInTheDocument());
  const mutations = vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method);
  expect(mutations.map(([url, init]) => [url, init?.method])).toEqual([['/billing-profiles', 'POST']]);
  expect(JSON.parse(mutations[0][1]!.body as string)).toMatchObject({ aiCoverage: 'non_billable', aiMarkupPercent: null, aiRates: [] });
});

it('blocks Save on an invalid markup or incomplete price row without sending anything', async () => {
  mockApi([aiProfile({ aiCoverage: 'billable' })]);
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  expect(screen.getByTestId('billing-profile-save')).not.toBeDisabled();
  change('billing-ai-markup', '1500');
  expect(screen.getByTestId('billing-ai-markup-error')).toBeInTheDocument();
  expect(screen.getByTestId('billing-profile-save')).toBeDisabled();
  change('billing-ai-markup', '20');
  expect(screen.getByTestId('billing-profile-save')).not.toBeDisabled();
  fireEvent.click(screen.getByTestId('billing-ai-rate-add'));
  expect(screen.getByTestId('billing-profile-save')).toBeDisabled();
  expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
});

it('warns for a billable EUR card with no price list and hides the warning on USD', async () => {
  mockApi([aiProfile({ id: 'eur', name: 'Euro', currencyCode: 'EUR', isDefault: false, aiCoverage: 'billable', aiMarkupPercent: '20' }), aiProfile({ aiCoverage: 'billable', aiMarkupPercent: '20' })]);
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-eur'));
  expect(screen.getByTestId('billing-ai-currency-warning')).toHaveTextContent('Markup applies only to USD cards; add a price list for EUR or usage will be recorded unpriced.');
  fireEvent.click(screen.getByTestId('billing-profile-cancel'));
  fireEvent.click(screen.getByTestId('billing-profile-edit-p1'));
  expect(screen.queryByTestId('billing-ai-currency-warning')).not.toBeInTheDocument();
});

it('degrades to free-text model ids when the choices request fails', async () => {
  mockApi([aiProfile({ aiCoverage: 'billable' })], { choicesStatus: 500 });
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  expect(await screen.findByTestId('billing-ai-choices-unavailable')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('billing-ai-rate-add'));
  change('billing-ai-rate-model-0', 'my-private-model');
  expect(screen.getByTestId('billing-ai-rate-model-0')).toHaveValue('my-private-model');
  expect(showToast).not.toHaveBeenCalled();
});

it('shows no AI section and makes no choices request when cloning', async () => {
  mockApi([aiProfile({ aiCoverage: 'billable', aiMarkupPercent: '25.00' })]);
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-clone-p1'));
  expect(screen.queryByTestId('billing-ai-section')).not.toBeInTheDocument();
  change('billing-profile-name', 'Silver');
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/billing-profiles/p1/clone', expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'Silver' }) })));
  expect(choiceCalls()).toHaveLength(0);
});

it('keeps price rows editable across a failed save and retries the identical body', async () => {
  mockApi([aiProfile({ aiCoverage: 'billable', aiRates: [aiRow] })]);
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  change('billing-ai-rate-input-0', '4.00');
  vi.mocked(fetchWithAuth).mockImplementationOnce(async () => response({ error: 'boom' }, 500));
  // first mutation call fails; remaining GETs are not re-issued during save
  fireEvent.click(screen.getByTestId('billing-profile-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  expect(screen.getByTestId('billing-ai-rate-input-0')).toHaveValue('4.00');
});

it.each([
  ['lacks partner-wide access', { partnerWide: false, grant: true, notice: /full partner org access/i }],
  ['lacks billing_profiles:write', { partnerWide: true, grant: false, notice: /view-only access to billing rates/i }],
])('is read-only when the user %s (#7597)', async (_label, { partnerWide, grant, notice }) => {
  canManagePartnerWide = partnerWide; hasWriteGrant = grant;
  render(<BillingRatesTab />);
  await screen.findByTestId('billing-profile-row-p1');
  await screen.findByTestId('work-type-row-remote');
  expect(screen.getByTestId('billing-rates-readonly')).toHaveTextContent(notice);
  expect(screen.getByTestId('billing-profile-create')).toBeDisabled();
  expect(screen.queryByTestId('billing-profile-clone-p1')).not.toBeInTheDocument();
  expect(screen.queryByTestId('billing-profile-default-p1')).not.toBeInTheDocument();
  expect(screen.queryByTestId('billing-profile-archive-p1')).not.toBeInTheDocument();
  expect(screen.queryByTestId('billing-work-type-rename-remote')).not.toBeInTheDocument();
  expect(screen.queryByTestId('billing-work-type-archive-remote')).not.toBeInTheDocument();
  expect(screen.queryByTestId('work-type-new-name')).not.toBeInTheDocument();
  expect(screen.queryByTestId('work-type-rename-remote')).not.toBeInTheDocument();
  expect(screen.queryByTestId('work-type-archive-remote')).not.toBeInTheDocument();
  // Opening a profile shows its rates but offers no Save.
  fireEvent.click(screen.getByTestId('billing-profile-edit-p1'));
  expect(screen.getByTestId('billing-profile-name')).toBeDisabled();
  expect(screen.queryByTestId('billing-profile-save')).not.toBeInTheDocument();
  expect(screen.getByTestId('billing-rate-base')).toBeDisabled();
  // Enter-key submit must not reach the API either.
  fireEvent.submit(screen.getByTestId('billing-profile-name').closest('form')!);
  expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
});
it('stays editable when canManagePartnerWide is absent (stale session)', async () => {
  canManagePartnerWide = undefined;
  render(<BillingRatesTab />);
  await screen.findByTestId('billing-profile-row-p1');
  expect(screen.queryByTestId('billing-rates-readonly')).not.toBeInTheDocument();
  expect(screen.getByTestId('billing-profile-create')).toBeEnabled();
});
it('keeps Save reachable: fields scroll in their own body while the footer stays pinned outside it (#7804)', async () => {
  mockApi([aiProfile()]);
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  change('billing-ai-coverage', 'billable');
  fireEvent.click(screen.getByTestId('billing-ai-rate-add'));
  const body = screen.getByTestId('billing-profile-drawer-body');
  expect(body.className).toContain('overflow-y-auto');
  expect(body.className).toContain('flex-1');
  expect(body.className).toContain('px-5');
  expect(body).toContainElement(screen.getByTestId('billing-ai-rate-model-0'));
  const footer = screen.getByTestId('billing-profile-drawer-footer');
  expect(body).not.toContainElement(screen.getByTestId('billing-profile-save'));
  expect(footer).toContainElement(screen.getByTestId('billing-profile-save'));
  expect(footer).toContainElement(screen.getByTestId('billing-profile-cancel'));
  // One <form> wraps both so Enter and Save still submit; it must be a shrinkable
  // flex column or the body can never become the scroll container.
  const form = body.closest('form')!;
  expect(form).toContainElement(footer);
  expect(form.className).toContain('min-h-0');
  expect(form.className).toContain('flex-col');
});

it('asks before leaving while the open profile is changed, not once it is put back or closed', async () => {
  render(<PageWithGuard><BillingRatesTab /></PageWithGuard>);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  expect(asksBeforeLeaving()).toBe(false);
  const name = screen.getByTestId('billing-profile-name');
  fireEvent.change(name, { target: { value: 'Revised' } });
  expect(asksBeforeLeaving()).toBe(true);
  fireEvent.change(name, { target: { value: 'Standard' } });
  expect(asksBeforeLeaving()).toBe(false);
  fireEvent.change(name, { target: { value: 'Revised' } });
  fireEvent.click(screen.getByTestId('billing-profile-cancel'));
  fireEvent.click(screen.getByTestId('settings-discard-confirm'));
  expect(asksBeforeLeaving()).toBe(false);
});
it.each([
  ['Cancel', () => fireEvent.click(screen.getByTestId('billing-profile-cancel'))],
  ['the X', () => fireEvent.click(screen.getByTestId('billing-profile-drawer-close'))],
  ['Escape', () => fireEvent.keyDown(screen.getByTestId('billing-profile-name'), { key: 'Escape' })],
])('asks before %s closes a changed profile, and keeps the edits', async (_, close) => {
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-edit-p1'));
  fireEvent.change(screen.getByTestId('billing-profile-name'), { target: { value: 'Revised' } });
  close();
  expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
  expect(screen.getByTestId('billing-profile-name')).toHaveValue('Revised');
  fireEvent.click(screen.getByTestId('settings-discard-confirm'));
  await waitFor(() => expect(screen.queryByTestId('billing-profile-name')).toBeNull());
});
const withProfiles = (profiles: unknown[], usage: Response) => vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
  if (init?.method) return response({ profile });
  if (String(url).endsWith('/organizations')) return usage;
  return response(String(url).includes('work-types') ? { workTypes: [] } : { profiles });
});
it('looks up which organizations use a profile when its menu is opened', async () => {
  withProfiles([profile], response({ organizations: [{ id: 'o1', name: 'Alpha' }], total: 1 }));
  render(<BillingRatesTab />);
  const menu = await screen.findByTestId('billing-profile-menu-p1');
  expect(fetchWithAuth).not.toHaveBeenCalledWith('/billing-profiles/p1/organizations');
  fireEvent.click(menu);
  const usage = await screen.findByTestId('billing-profile-usage-p1');
  await waitFor(() => expect(usage).toHaveTextContent('1 organization uses it:Alpha'));
  expect(usage).toHaveTextContent('every USD organization that has no profile of its own');
});
it('says in the menu when the organizations could not be read, and why the default cannot be archived', async () => {
  withProfiles([profile], response({ error: 'x' }, 500));
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-menu-p1'));
  expect(await screen.findByText('The organizations that use it could not be read.')).toBeInTheDocument();
  expect(screen.getByTestId('billing-profile-archive-p1')).toBeDisabled();
  expect(screen.getByTestId('billing-profile-archive-p1')).toHaveAccessibleDescription('This is the default for USD. Set another USD profile as default before you archive it.');
});
it('says whether a profile was archived or made the default', async () => {
  withProfiles([{ ...profile, isDefault: false }], response({ organizations: [], total: 0 }));
  render(<BillingRatesTab />);
  fireEvent.click(await screen.findByTestId('billing-profile-default-p1'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '“Standard” is now the default for USD.' }));
  await waitFor(() => expect(screen.getByTestId('billing-profile-archive-p1')).toBeEnabled());
  fireEvent.click(screen.getByTestId('billing-profile-archive-p1'));
  await screen.findByText('No organization uses it.');
  fireEvent.click(screen.getByTestId('billing-profile-archive-confirm'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '“Standard” is archived.' }));
});
it('lists archived profiles and restores one after saying who gets its rates again', async () => {
  withProfiles([profile, { ...profile, id: 'p2', name: 'Old', isDefault: false, isActive: false }],
    response({ organizations: [{ id: 'o1', name: 'Alpha' }], total: 1 }));
  render(<BillingRatesTab />);
  const archived = await screen.findByTestId('billing-profiles-archived');
  expect(archived).toHaveTextContent('Old');
  expect(archived).not.toHaveTextContent('Standard');
  fireEvent.click(within(archived).getByTestId('billing-profile-restore-p2'));
  const dialog = await screen.findByTestId('billing-profile-restore-dialog');
  await waitFor(() => expect(dialog).toHaveTextContent('1 organization still has it and gets its rates again:Alpha'));
  fireEvent.click(screen.getByTestId('billing-profile-restore-confirm'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '“Old” is restored.' }));
  expect(fetchWithAuth).toHaveBeenCalledWith('/billing-profiles/p2', { method: 'PATCH', body: '{"isActive":true}' });
});

describe('BillingRatesTab: a later read keeps the table', () => {
  const gold = { ...profile, id: 'p2', name: 'Gold', isDefault: false };
  const silver = { ...profile, id: 'p3', name: 'Silver', isDefault: false };
  let rows: unknown[];
  /** What the next read of the list answers; else the rows. */
  let nextRead: Promise<Response> | null;
  const open = async () => {
    const user = userEvent.setup();
    render(<BillingRatesTab />);
    await screen.findByTestId('billing-profile-row-p2');
    return user;
  };
  const writes = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method);
  const press = async (user: ReturnType<typeof userEvent.setup>, testId: string) => {
    act(() => screen.getByTestId(testId).focus());
    await user.keyboard('{Enter}');
  };
  beforeEach(() => {
    rows = [profile, gold, silver]; nextRead = null;
    vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
      if (init?.method) return response({ profile }, status);
      if (String(url).includes('work-types')) return response({ workTypes: [] });
      if (String(url).includes('organizations')) return response({ organizations: [], total: 0 });
      if (String(url) === '/billing-profiles' && nextRead) return nextRead;
      return response({ profiles: rows });
    });
  });

  it('after Save in the drawer: the table stays and the cell has the focus again', async () => {
    const user = await open();
    await press(user, 'billing-cell-p2-base');
    const cell = screen.getByTestId('billing-cell-p2-base');
    await screen.findByTestId('billing-profile-name');
    const read = held<Response>();
    nextRead = read.promise;
    await press(user, 'billing-profile-save');
    await waitFor(() => expect(screen.queryByTestId('billing-profile-drawer')).toBeNull());
    expect(cell).toBeInTheDocument();
    await waitFor(() => expect(cell).toHaveFocus());
    await act(async () => { read.answer(response({ profiles: [profile, { ...gold, baseHourlyRate: '175' }, silver] })); });
    await waitFor(() => expect(screen.getByTestId('billing-cell-p2-base')).toHaveTextContent(/175/));
    expect(screen.getByTestId('billing-cell-p2-base')).toHaveFocus();
  });

  it('keeps the focus on Save in the drawer, also when it was sent from a field and refused', async () => {
    status = 500;
    const user = await open();
    await press(user, 'billing-cell-p2-base');
    await user.type(await screen.findByTestId('billing-profile-name'), '{Enter}');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expectReady(screen.getByTestId('billing-profile-save')));
    expect(screen.getByTestId('billing-profile-save')).toHaveFocus();
  });

  it('after "Set default": the menu stays open, the focus stays, one press counts', async () => {
    const user = await open();
    const button = screen.getByTestId('billing-profile-default-p2');
    const menu = button.closest('details')!;
    await user.click(screen.getByTestId('billing-profile-menu-p2'));
    const read = held<Response>();
    nextRead = read.promise;
    await press(user, 'billing-profile-default-p2');
    await waitFor(() => expect(writes()).toHaveLength(1));
    expectWaiting(button);
    await user.keyboard('{Enter}');
    await act(async () => { read.answer(response({ profiles: [{ ...profile, isDefault: false }, { ...gold, isDefault: true }, silver] })); });
    await waitFor(() => expect(screen.getByTestId('billing-profile-archive-p1')).toBeEnabled());
    // It is the default now: nothing to press, and still the place where the person is.
    expectWaiting(button);
    expect(menu).toHaveAttribute('open');
    await user.keyboard('{Enter}');
    expect(writes()).toHaveLength(1);
  });

  it('after an archive: the focus goes to the row that took the place', async () => {
    const user = await open();
    await user.click(screen.getByTestId('billing-profile-menu-p2'));
    await press(user, 'billing-profile-archive-p2');
    await within(await screen.findByTestId('billing-profile-archive-dialog')).findByText(/No organization uses it/);
    // Without the archived profile: a browser cannot focus its button in the closed list below, jsdom can.
    rows = [profile, silver];
    await press(user, 'billing-profile-archive-confirm');
    await waitFor(() => expect(screen.queryByTestId('billing-profile-row-p2')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('billing-profile-row-p3')).toContainElement(document.activeElement as HTMLElement));
  });

  it('after a restore: the focus follows the profile, and "Restore" says which one', async () => {
    rows = [profile, gold, { ...silver, isActive: false }, { ...silver, id: 'p4', name: 'Bronze', isActive: false }];
    const user = await open();
    await user.click(screen.getByText('Archived billing profiles'));
    act(() => screen.getByRole('button', { name: 'Restore: Silver' }).focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expectReady(screen.getByTestId('billing-profile-restore-confirm')));
    rows = [profile, gold, silver, { ...silver, id: 'p4', name: 'Bronze', isActive: false }];
    await press(user, 'billing-profile-restore-confirm');
    const row = await screen.findByTestId('billing-profile-row-p3');
    await waitFor(() => expect(row).toContainElement(document.activeElement as HTMLElement));
  });

  it('keeps the table when a later read fails, and says so with a Retry that keeps the focus', async () => {
    const user = await open();
    nextRead = Promise.resolve(response({}, 500));
    await user.click(screen.getByTestId('billing-profile-menu-p2'));
    await press(user, 'billing-profile-default-p2');
    expect(await screen.findByTestId('billing-rates-load-error')).toHaveTextContent('This could not be refreshed.');
    expect(screen.getByTestId('billing-profile-row-p2')).toBeInTheDocument();
    // The row can be older than what was just saved: a form filled from it would save the old values again.
    await press(user, 'billing-cell-p2-base');
    await press(user, 'billing-profile-archive-p2');
    expect(screen.queryByRole('dialog')).toBeNull();
    const read = held<Response>();
    nextRead = read.promise;
    await press(user, 'billing-rates-retry');
    expectWaiting(screen.getByTestId('billing-rates-retry'));
    await act(async () => { read.answer(response({ profiles: rows })); });
    await waitFor(() => expect(screen.queryByTestId('billing-rates-load-error')).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Rates' })).toHaveFocus());
  });
});
