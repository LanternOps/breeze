import { showToast } from '../shared/Toast';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '../../lib/i18n';
import { LOCALE_STORAGE_KEY } from '../../lib/appearance';
import { fetchWithAuth } from '../../stores/auth';
import PaymentsSettingsTab, { usePaymentSettings } from './PaymentsSettingsTab';
import { PageWithGuard, asksBeforeLeaving } from '../settings/unsavedFormsFixture';
const session = vi.hoisted(() => ({ user: { canManagePartnerWide: true }, scope: 'partner' }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (select: (s: unknown) => unknown) => select({ user: session.user }) }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: session.scope } }), loginPathWithNext: () => '/login' }));
const stepUpMint = vi.hoisted(() => vi.fn());
vi.mock('../../lib/mfaStepUp', () => ({ mintStepUpGrant: stepUpMint }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const inherited = {
  autopayOffsetDays:{value:7,source:'partner'},autopayOffsetRule:{value:'later',source:'partner'},
  autopayCap:{value:{enabled:true,amount:'500.00',currency:'USD'},source:'partner'},
  achMode:{value:'ach_preferred',source:'default'},cardFeeBps:{value:0,source:'default'},
  achFeeAmount:{value:'0.00',source:'default'},feeAttested:false,
  remindersEnabled:{value:false,source:'default'},reminderBeforeDueDays:{value:3,source:'default'},
  reminderRepeatDays:{value:null,source:'default'},overdueReminderEveryDays:{value:7,source:'default'},
};
const values={autopayOffsetDays:null,autopayOffsetRule:null,autopayCapEnabled:null,
  autopayCapAmount:null,autopayCapCurrency:null,achMode:null,cardFeeBps:null,achFeeAmount:null};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(
    init?.method === 'PUT' ? { success: true } : { autopayEnabled: true, values, inherited, effective: inherited }));
});
function mount() {
  return render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab orgId="11111111-1111-4111-8111-111111111111" /></I18nextProvider>);
}
it('keeps blank distinct from explicit unlimited and submits decimal cap without floats', async () => {
  mount();
  const days = await screen.findByTestId('autopay-offset-days');
  expect(days).toHaveValue(null);
  expect(days).toHaveAttribute('placeholder', '7');
  fireEvent.change(screen.getByTestId('autopay-cap-enabled'), { target: { value: 'false' } });
  fireEvent.click(screen.getByTestId('autopay-settings-save'));
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, i]) => i?.method === 'PUT')!;
  expect(JSON.parse(call[1]!.body as string)).toEqual({ ...values, remindersEnabled: null, reminderBeforeDueDays: null, reminderRepeatDays: null, overdueReminderEveryDays: null, autopayCapEnabled: false });
});
it('requires amount and currency together and does not accept exponent money', async () => {
  mount();
  fireEvent.change(await screen.findByTestId('autopay-cap-enabled'), { target: { value: 'true' } });
  fireEvent.change(screen.getByTestId('autopay-cap-currency'), { target: { value: 'USD' } });
  fireEvent.change(screen.getByTestId('autopay-cap-amount'), { target: { value: '1e3' } });
  expect(screen.getByTestId('autopay-settings-save')).toBeDisabled();
  fireEvent.change(screen.getByTestId('autopay-cap-amount'), { target: { value: '1000.50' } });
  fireEvent.change(screen.getByTestId('autopay-cap-currency'), { target: { value: 'USD' } });
  expect(screen.getByTestId('autopay-settings-save')).not.toBeDisabled();
});
it('mounts reminders when autopay is disabled', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json(reminderView()));
  mount();
  expect(await screen.findByTestId('autopay-reminders-section')).toBeInTheDocument();
  expect(screen.queryByTestId('autopay-settings-section')).toBeNull();
});

it('submits the exact decimal string only after valid complete cap terms', async () => {
  mount();
  fireEvent.change(await screen.findByTestId('autopay-cap-enabled'), { target: { value: 'true' } });
  fireEvent.change(screen.getByTestId('autopay-cap-amount'), { target: { value: '1000.50' } });
  expect(screen.getByTestId('autopay-settings-save')).toBeDisabled();
  expect(vi.mocked(fetchWithAuth).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  fireEvent.change(screen.getByTestId('autopay-cap-currency'), { target: { value: 'USD' } });
  fireEvent.click(screen.getByTestId('autopay-settings-save'));
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(JSON.parse(call[1]!.body as string)).toEqual({ ...values, remindersEnabled: null, reminderBeforeDueDays: null, reminderRepeatDays: null, overdueReminderEveryDays: null, autopayCapEnabled: true,
    autopayCapAmount: '1000.50', autopayCapCurrency: 'USD' });
});

it.each([['1000', '1000.00'], ['1000.5', '1000.50']])('submits %s as the API decimal string %s', async (input, expected) => {
  mount();
  fireEvent.change(await screen.findByTestId('autopay-cap-enabled'), { target: { value: 'true' } });
  fireEvent.change(screen.getByTestId('autopay-cap-amount'), { target: { value: input } });
  fireEvent.change(screen.getByTestId('autopay-cap-currency'), { target: { value: 'USD' } });
  fireEvent.click(screen.getByTestId('autopay-settings-save'));
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(JSON.parse(call[1]!.body as string).autopayCapAmount).toBe(expected);
});

function deferredResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const orgB = '22222222-2222-4222-8222-222222222222';
function settingsResponse(days: number) {
  return Response.json({ autopayEnabled: true, values: { ...values, autopayOffsetDays: days }, inherited, effective: inherited });
}
it.each(['success', 'error'])('ignores obsolete organization load %s after the new organization loads', async outcome => {
  const oldRequest = deferredResponse();
  const newRequest = deferredResponse();
  vi.mocked(fetchWithAuth).mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(newRequest.promise);
  const { rerender } = mount();
  rerender(<I18nextProvider i18n={i18n}><PaymentsSettingsTab orgId={orgB} /></I18nextProvider>);
  await act(async () => { newRequest.resolve(settingsResponse(12)); });
  expect(screen.getByTestId('autopay-offset-days')).toHaveValue(12);
  await act(async () => {
    if (outcome === 'success') oldRequest.resolve(settingsResponse(3));
    else oldRequest.reject(new Error('obsolete load failed'));
  });
  expect(screen.queryByTestId('autopay-settings-error')).toBeNull();
  expect(screen.getByTestId('autopay-offset-days')).toHaveValue(12);
  // An organization Save sends a request only when a value changed.
  fireEvent.change(screen.getByTestId('autopay-ach-mode'), { target: { value: 'ach_only' } });
  fireEvent.click(screen.getByTestId('autopay-settings-save'));
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(call[0]).toBe(`/orgs/${orgB}/billing/payment-settings`);
  expect(JSON.parse(call[1]!.body as string).autopayOffsetDays).toBe(12);
});
it('keeps the new organization loading when an obsolete request completes', async () => {
  const oldRequest = deferredResponse();
  const newRequest = deferredResponse();
  vi.mocked(fetchWithAuth).mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(newRequest.promise);
  const { rerender } = mount();
  rerender(<I18nextProvider i18n={i18n}><PaymentsSettingsTab orgId={orgB} /></I18nextProvider>);
  await act(async () => { oldRequest.resolve(settingsResponse(3)); });
  expect(screen.getByTestId('autopay-settings-loading')).toBeInTheDocument();
  expect(screen.queryByTestId('autopay-settings-save')).toBeNull();
  await act(async () => { newRequest.resolve(settingsResponse(12)); });
  expect(screen.getByTestId('autopay-offset-days')).toHaveValue(12);
});
it('clears previously loaded settings while switching organizations', async () => {
  const { rerender } = mount();
  await screen.findByTestId('autopay-offset-days');
  const newRequest = deferredResponse();
  vi.mocked(fetchWithAuth).mockReturnValueOnce(newRequest.promise);
  rerender(<I18nextProvider i18n={i18n}><PaymentsSettingsTab orgId={orgB} /></I18nextProvider>);
  expect(screen.queryByTestId('autopay-settings-save')).toBeNull();
  await act(async () => { newRequest.resolve(settingsResponse(12)); });
  expect(screen.getByTestId('autopay-offset-days')).toHaveValue(12);
});

const reminderView = () => {
  const effective = {
    autopayOffsetDays: { value: 0, source: 'default' }, autopayOffsetRule: { value: 'later', source: 'default' },
    autopayCap: { value: { enabled: false }, source: 'default' }, achMode: { value: 'ach_preferred', source: 'default' },
    cardFeeBps: { value: 0, source: 'default' }, achFeeAmount: { value: '0.00', source: 'default' }, feeAttested: false,
    remindersEnabled: { value: false, source: 'default' }, reminderBeforeDueDays: { value: 3, source: 'default' },
    reminderRepeatDays: { value: null, source: 'default' }, overdueReminderEveryDays: { value: 7, source: 'default' },
  };
  return { autopayEnabled: false, effective, inherited: effective, values: {
    autopayOffsetDays: null, autopayOffsetRule: null, autopayCapEnabled: null,
    autopayCapAmount: null, autopayCapCurrency: null, achMode: null,
  } };
};
it('saves reminder-only payload when rollout is off and retains draft after failure', async () => {
  const fetch = vi.mocked(fetchWithAuth);
  fetch.mockImplementation(async (_url, init) => Response.json(init?.method === 'PUT'
    ? { error: 'Save failed' } : reminderView(), { status: init?.method === 'PUT' ? 500 : 200 }));
  const { result } = renderHook(() => usePaymentSettings());
  await waitFor(() => expect(result.current.reminders).not.toBeNull());
  act(() => result.current.setReminders({ ...result.current.reminders!, reminderBeforeDueDays: '9', remindersEnabled: 'false' }));
  await act(async () => { await expect(result.current.save()).rejects.toThrow(); });
  expect(result.current.reminders?.reminderBeforeDueDays).toBe('9');
  const call = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(JSON.parse(call[1]!.body as string)).toEqual({
    remindersEnabled: false, reminderBeforeDueDays: 9, reminderRepeatDays: null, overdueReminderEveryDays: null,
  });
});
it('does not let a late org-A load overwrite org-B and then save to B', async () => {
  let finishA!: (response: Response) => void;
  const fetch = vi.mocked(fetchWithAuth);
  fetch.mockImplementation(async url => String(url).includes('/orgs/a/')
    ? new Promise<Response>(resolve => { finishA = resolve; }) : Response.json(reminderView()));
  const { result, rerender } = renderHook(({ id }) => usePaymentSettings(id), { initialProps: { id: 'a' } });
  rerender({ id: 'b' });
  await waitFor(() => expect(result.current.reminders).not.toBeNull());
  act(() => result.current.setReminders({ ...result.current.reminders!, reminderBeforeDueDays: '8' }));
  await act(async () => { finishA(Response.json(reminderView())); });
  expect(result.current.reminders?.reminderBeforeDueDays).toBe('8');
});
it('saves blanks as null for an org then displays the inherited partner value', async () => {
  const data = reminderView();
  data.effective.reminderBeforeDueDays = { value: 5, source: 'partner' };
  data.inherited.reminderBeforeDueDays = { value: 5, source: 'partner' };
  const fetch = vi.mocked(fetchWithAuth); fetch.mockImplementation(async () => Response.json(data));
  const { result } = renderHook(() => usePaymentSettings('11111111-1111-4111-8111-111111111111'));
  await waitFor(() => expect(result.current.reminders).not.toBeNull());
  // An organization Save sends a request only when a value changed.
  act(() => result.current.setReminders({ ...result.current.reminders!, remindersEnabled: 'true' }));
  await act(async () => { expect(await result.current.save()).toBe('saved'); });
  const call = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(JSON.parse(call[1]!.body as string).reminderBeforeDueDays).toBeNull();
  expect(result.current.view?.inherited.reminderBeforeDueDays.value).toBe(5);
});

it('isolates a deferred save across A to B to A, including draft and saving state', async () => {
  const oldSave = deferredResponse();
  const currentSave = deferredResponse();
  let puts = 0;
  const fetch = vi.mocked(fetchWithAuth);
  fetch.mockImplementation(async (_url, init) => init?.method === 'PUT'
    ? (++puts === 1 ? oldSave.promise : currentSave.promise) : Response.json(reminderView()));
  const { result, rerender } = renderHook(({ id }) => usePaymentSettings(id), { initialProps: { id: 'a' } });
  await waitFor(() => expect(result.current.reminders).not.toBeNull());
  let pendingOld!: Promise<unknown>;
  act(() => result.current.setReminders({ ...result.current.reminders!, reminderBeforeDueDays: '6' }));
  act(() => { pendingOld = result.current.save(); });
  rerender({ id: 'b' });
  await waitFor(() => expect(result.current.reminders).not.toBeNull());
  rerender({ id: 'a' });
  await waitFor(() => expect(result.current.reminders).not.toBeNull());
  act(() => result.current.setReminders({ ...result.current.reminders!, reminderBeforeDueDays: '8' }));
  let pendingCurrent!: Promise<unknown>;
  act(() => { pendingCurrent = result.current.save(); });
  expect(result.current.saving).toBe(true);
  const calls = fetch.mock.calls.length;
  await act(async () => { oldSave.resolve(Response.json({ success: true })); await pendingOld; });
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(result.current.reminders?.reminderBeforeDueDays).toBe('8');
  expect(result.current.saving).toBe(true);
  await act(async () => { currentSave.resolve(Response.json({ success: true })); await pendingCurrent; });
  expect(result.current.saving).toBe(false);
});

it('preserves zero overrides and displays the inherited fee', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'PUT'
    ? { success: true } : { autopayEnabled: true, values: { ...values, cardFeeBps: null, achFeeAmount: null },
      inherited: { ...inherited, cardFeeBps: { value: 300, source: 'partner' }, achFeeAmount: { value: '2.50', source: 'partner' } },
      effective: { ...inherited, feeAttested: true } }));
  mount();
  const card = await screen.findByTestId('autopay-card-fee-bps');
  expect(card).toHaveAttribute('placeholder', '3');
  expect(screen.queryByTestId('autopay-attest-notified')).toBeNull();
  fireEvent.change(card, { target: { value: '0' } });
  fireEvent.change(screen.getByTestId('autopay-ach-fee'), { target: { value: '0.00' } });
  fireEvent.click(screen.getByTestId('autopay-settings-save'));
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, i]) => i?.method === 'PUT')!;
  expect(JSON.parse(call[1]!.body as string)).toMatchObject({ cardFeeBps: 0, achFeeAmount: '0.00' });
});
it('takes the card fee as a percentage, and says that the payment settings are saved', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'PUT'
    ? { success: true } : { autopayEnabled: true, values: { ...values, cardFeeBps: 250, achFeeAmount: null }, inherited, effective: { ...inherited, feeAttested: true } }));
  mount();
  const card = await screen.findByTestId('autopay-card-fee-bps');
  expect(screen.getByLabelText('Credit-card fee (%, 0–3)')).toBe(card);
  expect(card).toHaveValue('2.5');
  // Every step of typing 1.05 stays as typed.
  for (const typed of ['1', '1.0', '1.05']) {
    fireEvent.change(card, { target: { value: typed } });
    expect((card as HTMLInputElement).value).toBe(typed);
  }
  fireEvent.click(screen.getByTestId('autopay-settings-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Payment settings saved' }));
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, i]) => i?.method === 'PUT')!;
  expect(JSON.parse(call[1]!.body as string).cardFeeBps).toBe(105);
});
it('requires both attestation statements when either is checked', async () => {
  vi.mocked(fetchWithAuth).mockResolvedValue(Response.json({ autopayEnabled: true,
    values: { ...values, cardFeeBps: 300, achFeeAmount: '0.00' },
    inherited: { ...inherited, cardFeeBps: { value: 0, source: 'default' }, achFeeAmount: { value: '0.00', source: 'default' } },
    effective: { ...inherited, feeAttested: false } }));
  render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab /></I18nextProvider>);
  fireEvent.click(await screen.findByTestId('autopay-attest-notified'));
  expect(screen.getByTestId('autopay-settings-save')).toBeDisabled();
  fireEvent.click(screen.getByTestId('autopay-attest-cost'));
  expect(screen.getByTestId('autopay-settings-save')).not.toBeDisabled();
  expect(screen.getByTestId('autopay-fee-percent')).toHaveTextContent('3.00%');
});

it('shows clients with lower authorization after Save and requests updated authorization per client',async()=>{
 const orgId='11111111-1111-4111-8111-111111111111';let saved=false;
 const gap={orgId,orgName:'Example client',methodType:'card',authorizedCardFeeBps:0,authorizedAchFeeAmount:'0.00',cardFeeBps:300,achFeeAmount:'0.00'};
 vi.mocked(fetchWithAuth).mockImplementation(async (_url,init)=>{
  if(init?.method==='POST')return Response.json({requested:[orgId],skipped:[]});
  if(init?.method==='PUT')saved=true;
  return Response.json({autopayEnabled:true,values,inherited,effective:inherited,feeAuthorizationGaps:saved?[gap]:[]});
 });
 render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab /></I18nextProvider>);fireEvent.click(await screen.findByTestId('autopay-settings-save'));
 expect(await screen.findByTestId('autopay-fee-authorization-gaps')).toHaveTextContent('Example client');
 fireEvent.click(screen.getByTestId(`autopay-reauthorize-${orgId}`));
 await waitFor(()=>expect(vi.mocked(fetchWithAuth).mock.calls.some(([,init])=>init?.method==='POST')).toBe(true));
 const call=vi.mocked(fetchWithAuth).mock.calls.find(([,init])=>init?.method==='POST')!;
 expect(call[0]).toBe('/billing/autopay/requests');
 expect(JSON.parse(call[1]!.body as string)).toEqual({orgIds:[orgId],mode:'reauthorize'});
});
it('submits affirmative attestation only at the partner scope and clears it after saving',async()=>{
 render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab /></I18nextProvider>);
 fireEvent.click(await screen.findByTestId('autopay-attest-notified'));
 fireEvent.click(screen.getByTestId('autopay-attest-cost'));
 fireEvent.click(screen.getByTestId('autopay-settings-save'));
 await waitFor(()=>expect(vi.mocked(fetchWithAuth).mock.calls.some(([,init])=>init?.method==='PUT')).toBe(true));
 const call=vi.mocked(fetchWithAuth).mock.calls.find(([,init])=>init?.method==='PUT')!;
 expect(JSON.parse(call[1]!.body as string).feeAttestation).toEqual({acquirerAndNetworksNotified30DaysAgo:true,doesNotExceedAcceptanceCost:true});
 expect(await screen.findByTestId('autopay-attest-notified')).not.toBeChecked();
});

it('does not carry partner affirmations across organization scope changes',async()=>{
 const {result,rerender}=renderHook(({id}:{id:string|undefined})=>usePaymentSettings(id),{initialProps:{id:undefined as string|undefined}});
 await waitFor(()=>expect(result.current.view).not.toBeNull());
 act(()=>result.current.setAffirmations({notified:true,cost:true}));
 rerender({id:orgB});await waitFor(()=>expect(result.current.view).not.toBeNull());
 expect(result.current.affirmations).toEqual({notified:false,cost:false});
 rerender({id:undefined});await waitFor(()=>expect(result.current.view).not.toBeNull());
 expect(result.current.affirmations).toEqual({notified:false,cost:false});
});
it.each([
  ['autopay-reminders-before', '32', /whole days from 1 to 31/i],
  ['autopay-card-fee-bps', '3.01', /percentage from 0 to 3/i],
  ['autopay-card-fee-bps', '2.555', /at most two decimals/i],
  ['autopay-card-fee-bps', '1,2,3', /percentage from 0 to 3/i],
  ['autopay-card-fee-bps', 'abc', /percentage from 0 to 3/i],
  ['autopay-ach-fee', '25.01', /from 0\.00 to 25\.00/i],
  ['autopay-offset-days', '61', /days from 0 to 60/i],
])('says at the field %s what is wrong with it, and nowhere else', async (field, value, message) => {
  mount();
  const input = await screen.findByTestId(field);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.change(input, { target: { value } });
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getByTestId(`${field}-error`)).toHaveTextContent(message);
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(input).toHaveAccessibleDescription(message);
  expect(screen.getByTestId('autopay-settings-save')).toBeDisabled();
});
it('names the amount and the currency of a limit separately', async () => {
  mount();
  fireEvent.change(await screen.findByTestId('autopay-cap-enabled'), { target: { value: 'true' } });
  fireEvent.change(screen.getByTestId('autopay-cap-amount'), { target: { value: '10.00' } });
  expect(screen.queryByTestId('autopay-cap-amount-error')).toBeNull();
  expect(screen.getByTestId('autopay-cap-currency-error')).toHaveTextContent(/three-letter/i);
  fireEvent.change(screen.getByTestId('autopay-cap-currency'), { target: { value: 'usd' } });
  expect(screen.queryByRole('alert')).toBeNull();
});
it('asks for both fee statements or neither, at the statements', async () => {
  render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab /></I18nextProvider>);
  fireEvent.click(await screen.findByTestId('autopay-attest-notified'));
  expect(screen.getByTestId('autopay-attest-error')).toHaveTextContent(/both statements, or neither/i);
  fireEvent.click(screen.getByTestId('autopay-attest-cost'));
  expect(screen.queryByTestId('autopay-attest-error')).toBeNull();
});
it.each(['25.01','-0.01','1e1','1.001','01.00'])('disables Save for invalid ACH fee %s',async value=>{
 mount();fireEvent.change(await screen.findByTestId('autopay-ach-fee'),{target:{value}});
 expect(screen.getByTestId('autopay-settings-save')).toBeDisabled();
});

describe('fee attestation and authorization display (#7897)', () => {
  const partnerView = (extra: Record<string, unknown>) => ({ autopayEnabled: true, values, inherited,
    effective: { ...inherited, feeAttested: true }, ...extra });
  function mountPartner(view: Record<string, unknown>) {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json(view));
    return render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab /></I18nextProvider>);
  }
  it('shows the attestation on file with who and when, and what re-attesting does', async () => {
    mountPartner(partnerView({ feeAttestation: { attestedAt: '2026-10-05T12:00:00.000Z', attestedByName: 'Pat Partner' } }));
    const onFile = await screen.findByTestId('autopay-fee-attestation');
    expect(onFile).toHaveTextContent('Pat Partner');
    expect(onFile).toHaveTextContent(/Oct 5, 2026/);
    expect(onFile).not.toHaveTextContent('2026-10-05T');
    expect(screen.getByTestId('autopay-fee-reattest-help')).toHaveTextContent(/replac/i);
    expect(screen.queryByTestId('autopay-fee-inactive')).toBeNull();
  });
  it('still shows the attestation date when the attesting user is no longer readable', async () => {
    mountPartner(partnerView({ feeAttestation: { attestedAt: '2026-10-05T12:00:00.000Z', attestedByName: null } }));
    expect(await screen.findByTestId('autopay-fee-attestation')).toHaveTextContent(/Oct 5, 2026/);
  });
  it('shows no attestation record when none is on file', async () => {
    mountPartner({ ...partnerView({ feeAttestation: null }), effective: { ...inherited, feeAttested: false } });
    expect(await screen.findByTestId('autopay-fee-inactive')).toBeInTheDocument();
    expect(screen.queryByTestId('autopay-fee-attestation')).toBeNull();
    expect(screen.queryByTestId('autopay-fee-reattest-help')).toBeNull();
  });
  it('shows a missing consent as no authorization on file, distinct from a real zero', async () => {
    const gap = { orgName: 'No consent', methodType: 'card', authorizedCardFeeBps: null, authorizedAchFeeAmount: null, cardFeeBps: 300, achFeeAmount: '0.00' };
    mountPartner(partnerView({ feeAuthorizationGaps: [
      { ...gap, orgId: '11111111-1111-4111-8111-111111111111' },
      { ...gap, orgId: '22222222-2222-4222-8222-222222222222', orgName: 'Bank none', methodType: 'us_bank_account', achFeeAmount: '1.00' },
      { ...gap, orgId: '33333333-3333-4333-8333-333333333333', orgName: 'Real zero', authorizedCardFeeBps: 0, authorizedAchFeeAmount: '0.00' },
    ] }));
    // No authorization on file is its own group: those clients cannot be charged at all.
    const missing = within(await screen.findByTestId('autopay-fee-authorization-missing')).getAllByRole('listitem');
    expect(missing).toHaveLength(2);
    expect(missing[0]).toHaveTextContent('No consent');
    expect(missing[0]).not.toHaveTextContent('0%;');
    expect(missing[1]).toHaveTextContent('Bank none');
    expect(missing[1]).not.toHaveTextContent('USD null');
    const lower = within(screen.getByTestId('autopay-fee-authorization-gaps')).getAllByRole('listitem');
    expect(lower).toHaveLength(1);
    expect(lower[0]).toHaveTextContent('Real zero');
    expect(lower[0]).toHaveTextContent('Authorized: 0%; configured: 3%');
  });
  it('lists a client whose accepted cap is narrower, showing only the cap when the fee matches (2a-1)', async () => {
    const orgId = '44444444-4444-4444-8444-444444444444';
    const capped = { orgId, orgName: 'Capped client', methodType: 'card', authorizedCardFeeBps: 300, authorizedAchFeeAmount: '0.00',
      cardFeeBps: 300, achFeeAmount: '0.00', capGap: { authorized: { enabled: true, amount: '100.00', currency: 'USD' },
        configured: { enabled: true, amount: '500.00', currency: 'USD' } } };
    mountPartner(partnerView({ feeAuthorizationGaps: [capped,
      { ...capped, orgId: '55555555-5555-4555-8555-555555555555', orgName: 'Cap removed', capGap: { ...capped.capGap, configured: { enabled: false } } }] }));
    const group = await screen.findByTestId('autopay-fee-authorization-gaps');
    expect(group).toHaveTextContent('lower authorized terms: 2');
    const [first, second] = within(group).getAllByRole('listitem');
    expect(first).toHaveTextContent('Capped client');
    expect(first).toHaveTextContent('Authorized limit: USD 100.00; configured: USD 500.00');
    expect(first).not.toHaveTextContent('%');
    expect(second).toHaveTextContent('Authorized limit: USD 100.00; configured: no limit');
    expect(within(group).getByTestId(`autopay-reauthorize-${orgId}`)).toBeInTheDocument();
  });
  it('labels the no-authorization group and offers to request authorization', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    mountPartner(partnerView({ feeAuthorizationGaps: [{ orgId, orgName: 'No consent', methodType: 'card',
      authorizedCardFeeBps: null, authorizedAchFeeAmount: null, cardFeeBps: 0, achFeeAmount: '0.00' }] }));
    const group = await screen.findByTestId('autopay-fee-authorization-missing');
    expect(group).toHaveTextContent('No authorization on file: 1');
    expect(group).toHaveTextContent("can't charge");
    expect(within(group).getByTestId(`autopay-reauthorize-${orgId}`)).toHaveTextContent('Request authorization');
    expect(screen.queryByTestId('autopay-fee-authorization-gaps')).toBeNull();
  });
  it('words the no-authorization group for the one client on an organization page', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json(partnerView({ feeAuthorizationGaps: [{
      orgId: '11111111-1111-4111-8111-111111111111', orgName: 'Example client', methodType: 'card',
      authorizedCardFeeBps: null, authorizedAchFeeAmount: null, cardFeeBps: 0, achFeeAmount: '0.00' }] })));
    mount();
    const group = await screen.findByTestId('autopay-fee-authorization-missing');
    expect(group).toHaveTextContent('This organization has no authorization on file');
    expect(group).not.toHaveTextContent('Example client');
  });
  it('points the org page to where card fees are affirmed instead of statements below', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ ...partnerView({}), effective: { ...inherited, feeAttested: false } }));
    mount();
    const inactive = await screen.findByTestId('autopay-fee-inactive');
    expect(inactive).not.toHaveTextContent('below');
    expect(inactive).toHaveTextContent('Payments tab of the partner Billing settings');
    cleanup();
    mountPartner({ ...partnerView({}), effective: { ...inherited, feeAttested: false } });
    expect(await screen.findByTestId('autopay-fee-inactive')).toHaveTextContent('both statements below');
  });
  it('hides the lower-authorization block when no client has a lower authorization', async () => {
    mountPartner(partnerView({ feeAuthorizationGaps: [] }));
    await screen.findByTestId('autopay-fees');
    expect(screen.queryByTestId('autopay-fee-authorization-gaps')).toBeNull();
  });
  it('words the lower-authorization block for the one client on an organization page', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json(partnerView({ feeAuthorizationGaps: [{
      orgId: '11111111-1111-4111-8111-111111111111', orgName: 'Example client', methodType: 'card',
      authorizedCardFeeBps: 100, authorizedAchFeeAmount: '0.00', cardFeeBps: 300, achFeeAmount: '0.00' }] })));
    mount();
    const block = await screen.findByTestId('autopay-fee-authorization-gaps');
    expect(block).toHaveTextContent('This organization has not authorized the configured terms');
    expect(block).not.toHaveTextContent('Clients with lower authorized terms');
  });
  it('explains blank and zero fees for the scope being edited', async () => {
    mountPartner(partnerView({}));
    const fees = await screen.findByTestId('autopay-fees');
    expect(screen.getByTestId('autopay-fee-blank-help')).toHaveTextContent('Blank uses the Breeze default (no fee). To exempt one organization');
    expect(fees).not.toHaveTextContent('zero exempts this customer');
    cleanup();
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json(partnerView({})));
    mount();
    await screen.findByTestId('autopay-fees');
    expect(screen.getByTestId('autopay-fee-blank-help')).toHaveTextContent('Blank uses the partner default. Enter 0 to exempt this organization.');
  });
});

describe('automatic payment controls at narrow widths (#7897)', () => {
  it('lets both fieldsets shrink below their content width and renders the bank paragraph once', async () => {
    mount();
    const fields = await screen.findByTestId('autopay-settings-fields');
    // A fieldset defaults to min-inline-size: min-content, so long select options widen the page.
    expect(fields).toHaveClass('min-w-0');
    expect(screen.getByTestId('autopay-fees')).toHaveClass('min-w-0');
    for (const id of ['autopay-offset-rule', 'autopay-cap-enabled', 'autopay-ach-mode']) {
      expect(screen.getByTestId(id)).toHaveClass('w-full');
    }
    expect(screen.getAllByText(i18n.t('billing:autopay.achRisk'))).toHaveLength(1);
  });
  it('captions an explicit choice as an override, not as inherited', async () => {
    mount();
    const select = await screen.findByTestId('autopay-cap-enabled');
    const caption = () => select.parentElement!.querySelector('[data-testid="autopay-cap-enabled-caption"]')!;
    expect(caption()).toHaveTextContent('Inherits from Partner default');
    fireEvent.change(select, { target: { value: 'false' } });
    expect(caption()).toHaveTextContent('Overrides Partner default (Limit enabled)');
    expect(caption()).not.toHaveTextContent('inherited from');
  });
});

it('partner settings save asks for a second-factor confirmation and resubmits the same values with the grant', async () => {
  stepUpMint.mockResolvedValue('grant-s');
  const fetch = vi.mocked(fetchWithAuth);
  fetch.mockImplementation(async (url, init) => {
    if (url === '/users/me') return Response.json({ mfaEnabled: true, mfaMethod: 'totp' });
    if (url === '/auth/passkeys') return Response.json([]);
    if (init?.method === 'PUT') {
      const { stepUpGrant, ...settings } = JSON.parse(init.body as string);
      return stepUpGrant ? Response.json({ success: true }) : Response.json({ error: 'Step-up required', code: 'STEP_UP_REQUIRED',
        stepUp: { operation: 'partner_payment_settings_update', resource: { partnerId: 'p1', settings } } }, { status: 403 });
    }
    return Response.json({ autopayEnabled: true, values, inherited, effective: inherited });
  });
  render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab /></I18nextProvider>);
  fireEvent.click(await screen.findByTestId('autopay-settings-save'));
  fireEvent.change(await screen.findByTestId('billing-stepup-code'), { target: { value: '333444' } });
  fireEvent.click(screen.getByTestId('billing-stepup-confirm'));
  await waitFor(() => expect(fetch.mock.calls.filter(([, i]) => i?.method === 'PUT')).toHaveLength(2));
  const [first, second] = fetch.mock.calls.filter(([, i]) => i?.method === 'PUT').map(([url, i]) => [url, JSON.parse(i!.body as string)] as const);
  expect(first![0]).toBe('/partner/billing/payment-settings');
  expect(second![1]).toEqual({ ...first![1], stepUpGrant: 'grant-s' });
  expect(stepUpMint).toHaveBeenCalledWith({ operation: 'partner_payment_settings_update',
    resource: { partnerId: 'p1', settings: first![1] }, reauth: { method: 'totp', code: '333444' } });
  await waitFor(() => expect(screen.queryByTestId('billing-stepup')).toBeNull());
});

describe('organization Save sends a request only when a value changed', () => {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const loaded = { autopayEnabled: true, values: { ...values, cardFeeBps: 150, autopayCapEnabled: true, autopayCapAmount: '500.00', autopayCapCurrency: 'USD' },
    inherited, effective: { ...inherited, remindersEnabled: { value: true, source: 'org' } } };
  beforeEach(() => {
    vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'PUT' ? { success: true } : loaded));
  });
  const putCount = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'PUT').length;
  it('returns unchanged without a request for an untouched draft, or one edited back', async () => {
    const { result } = renderHook(() => usePaymentSettings(orgId));
    await waitFor(() => expect(result.current.reminders).not.toBeNull());
    await act(async () => { expect(await result.current.save()).toBe('unchanged'); });
    act(() => result.current.setValues({ cardFeeBps: 300 }));
    act(() => result.current.setValues({ cardFeeBps: 150 }));
    await act(async () => { expect(await result.current.save()).toBe('unchanged'); });
    expect(putCount()).toBe(0);
  });
  it.each([
    ['a fee', (r: any) => r.setValues({ cardFeeBps: 300 })],
    ['the cap', (r: any) => r.setValues({ autopayCapAmount: '5000.00' })],
    ['a reminder', (r: any) => r.setReminders({ ...r.reminders, remindersEnabled: 'false' })],
  ])('sends the PUT when %s changed', async (_case, change) => {
    const { result } = renderHook(() => usePaymentSettings(orgId));
    await waitFor(() => expect(result.current.reminders).not.toBeNull());
    act(() => change(result.current));
    await act(async () => { expect(await result.current.save()).toBe('saved'); });
    expect(putCount()).toBe(1);
  });
  it('still sends an untouched partner draft (the partner tab has its own Save)', async () => {
    const { result } = renderHook(() => usePaymentSettings());
    await waitFor(() => expect(result.current.reminders).not.toBeNull());
    await act(async () => { expect(await result.current.save()).toBe('saved'); });
    expect(putCount()).toBe(1);
  });
});

it('asks before leaving while a payment setting is changed, and not once it is put back', async () => {
  render(<PageWithGuard><PaymentsSettingsTab /></PageWithGuard>);
  const days = await screen.findByTestId('autopay-offset-days');
  expect(asksBeforeLeaving()).toBe(false);
  fireEvent.change(days, { target: { value: '9' } });
  expect(asksBeforeLeaving()).toBe(true);
  fireEvent.change(days, { target: { value: '' } });
  expect(asksBeforeLeaving()).toBe(false);
});

describe('the card fee', () => {
  /** Settings that keep what is saved, with an inherited fee of 3 %. */
  const stored = (cardFeeBps: number | null) => {
    let current: Record<string, unknown> = { ...values, cardFeeBps };
    vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => {
      if (init?.method === 'PUT') {
        current = { ...current, cardFeeBps: JSON.parse(init.body as string).cardFeeBps };
        return Response.json({ success: true });
      }
      return Response.json({ autopayEnabled: true, values: current,
        inherited: { ...inherited, cardFeeBps: { value: 300, source: 'partner' } }, effective: { ...inherited, feeAttested: true } });
    });
  };
  const show = (orgId?: string) => render(<PageWithGuard><PaymentsSettingsTab orgId={orgId} /></PageWithGuard>);
  const field = () => screen.findByTestId('autopay-card-fee-bps');
  const caption = async () => (await field()).parentElement!.textContent;
  const sent = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, i]) => i?.method === 'PUT')
    .map(([, i]) => JSON.parse(i!.body as string).cardFeeBps);
  const save = async () => {
    const before = vi.mocked(fetchWithAuth).mock.calls.length;
    fireEvent.click(screen.getByTestId('autopay-settings-save'));
    // The save, and the read after it.
    await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls).toHaveLength(before + 2));
    await waitFor(() => expect(screen.getByTestId('autopay-settings-save')).toBeEnabled());
  };

  it.each([['the partner', undefined], ['an organization', orgB]])('shows a stored 0 of %s as its own value, which can be cleared', async (_who, orgId) => {
    stored(0);
    show(orgId);
    expect(await field()).toHaveValue('0');
    expect(await caption()).toMatch(/Overrides/);
    fireEvent.change(await field(), { target: { value: '' } });
    expect(await caption()).toMatch(/Inherits/);
    await save();
    expect(sent()).toEqual([null]);
    expect(await field()).toHaveValue('');
  });

  it.each([['the partner', undefined], ['an organization', orgB]])('still shows 0 for %s after it was typed and saved', async (_who, orgId) => {
    stored(null);
    show(orgId);
    fireEvent.change(await field(), { target: { value: '0' } });
    await save();
    expect(await field()).toHaveValue('0');
    expect(await caption()).toMatch(/Overrides/);
  });

  it('takes a decimal comma, and keeps it as typed', async () => {
    stored(null);
    show();
    expect(await field()).toHaveAttribute('inputmode', 'decimal');
    for (const typed of ['1', '1,', '1,0', '1,05']) {
      fireEvent.change(await field(), { target: { value: typed } });
      expect(await field()).toHaveValue(typed);
      expect(screen.queryByTestId('autopay-card-fee-bps-error')).toBeNull();
    }
    await save();
    expect(sent()).toEqual([105]);
  });

  it('keeps text that is no number, and asks before the page is left with it', async () => {
    stored(null);
    show();
    fireEvent.change(await field(), { target: { value: 'abc' } });
    expect(await field()).toHaveValue('abc');
    expect(asksBeforeLeaving()).toBe(true);
    expect(screen.getByTestId('autopay-fee-percent')).toHaveTextContent('—');
  });

  it('writes percentages the way the formatting language does', async () => {
    stored(250);
    // The language of numbers is a preference of its own, not the language of the page.
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    try {
      show();
      expect(await screen.findByTestId('autopay-fee-percent')).toHaveTextContent('2,50 %');
    } finally { localStorage.removeItem(LOCALE_STORAGE_KEY); }
  });
});

describe('the partner page for a person with only some of the organizations', () => {
  const gap = { orgId: 'o-7', orgName: 'Northwind', cardFeeBps: 300, achFeeAmount: '1.00', authorizedCardFeeBps: null, authorizedAchFeeAmount: null, capGap: null };
  const draw = async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ autopayEnabled: true, values, inherited, effective: inherited, feeAuthorizationGaps: [gap] }));
    render(<I18nextProvider i18n={i18n}><PaymentsSettingsTab /></I18nextProvider>);
    await screen.findByTestId('autopay-settings-section');
  };
  it('shows the values, says that they are only read, and offers no Save', async () => {
    session.user = { canManagePartnerWide: false };
    await draw();
    expect(screen.getByTestId('settings-read-only')).toBeInTheDocument();
    expect(screen.queryByTestId('autopay-settings-save')).toBeNull();
    expect(screen.getByTestId('autopay-offset-days')).toBeDisabled();
    session.user = { canManagePartnerWide: true };
  });
  it('the name of a customer without an authorization opens the organization', async () => {
    await draw();
    expect(screen.getByTestId('autopay-settings-save')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Northwind' })).toHaveAttribute('href', expect.stringContaining('/organizations/o-7'));
  });
});
