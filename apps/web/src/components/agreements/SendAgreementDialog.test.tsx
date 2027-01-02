import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));

const templatesApi = vi.hoisted(() => ({ listContractTemplates: vi.fn(), getContractTemplate: vi.fn() }));
vi.mock('../../lib/api/contractTemplates', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contractTemplates')>();
  return { ...orig, ...templatesApi };
});

const contractsApi = vi.hoisted(() => ({ listContracts: vi.fn(), getContract: vi.fn() }));
vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contracts')>();
  return { ...orig, ...contractsApi };
});

const api = vi.hoisted(() => ({
  getAgreementRequestDefaults: vi.fn(),
  createAgreementRequest: vi.fn(),
  updateAgreementRequest: vi.fn(),
  deleteAgreementRequest: vi.fn(),
  previewAgreementRequest: vi.fn(),
  sendAgreementRequest: vi.fn(),
  getAgreementRequest: vi.fn(),
}));
vi.mock('../../lib/api/agreementRequests', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/agreementRequests')>();
  return { ...orig, ...api };
});

import SendAgreementDialog from './SendAgreementDialog';
import { AGREEMENT_EMAIL_REASONS } from '../../lib/api/agreementRequests';
import enBilling from '../../locales/en/billing.json';
import { leavingAsks } from '@/__tests__/leavingAsks';

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: status < 400 ? 'OK' : 'Error', json: async () => payload }) as unknown as Response;

const TEMPLATE = {
  id: 't-1', name: 'MSA', status: 'active', ownerScope: 'partner', orgId: null, partnerId: 'p-1',
  latestVersion: { id: 'v-1', templateId: 't-1', versionNumber: 3, status: 'published', declaredVariables: [] },
};
const preview = (over: Record<string, unknown> = {}) => ({
  sourceType: 'authored', html: '<p>Hello Acme</p>', unresolved: [], templateName: 'MSA', versionNumber: 3, ...over,
});
const sendResult = (over: Record<string, unknown> = {}) => ({
  request: { id: 'r-1' }, emailed: true, link: 'https://x/sign', recipients: ['billing@acme.test'], ...over,
});

function renderDialog(props: Partial<React.ComponentProps<typeof SendAgreementDialog>> = {}) {
  const onSent = vi.fn();
  const onClose = vi.fn();
  render(<SendAgreementDialog open onClose={onClose} onSent={onSent} lockedOrgId="org-1" {...props} />);
  return { onSent, onClose };
}

async function fillAndCreate() {
  const select = await screen.findByTestId('agreements-send-template');
  await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
  fireEvent.change(select, { target: { value: 't-1' } });
  fireEvent.click(screen.getByTestId('agreements-send-create'));
}

/** Each way to close the window. */
const WAYS_TO_CLOSE: [string, () => void][] = [
  ['Cancel', () => { fireEvent.click(screen.getByTestId('agreements-send-cancel')); }],
  ['Escape', () => { fireEvent.keyDown(document.querySelector('[role="dialog"]')!, { key: 'Escape' }); }],
  ['a click beside the window', () => { fireEvent.click(document.querySelector('.dialog-backdrop')!); }],
];

/** Cancel, and "yes" to the question whether what was filled in may go. */
async function cancelAndDiscard() {
  fireEvent.click(screen.getByTestId('agreements-send-cancel'));
  fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
}

describe('SendAgreementDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuth.mockImplementation(async (path: string) => {
      if (path === '/orgs/organizations/org-1') return resp({ billingContact: { email: 'billing@acme.test' } });
      return resp({ data: [{ id: 'org-1', name: 'Acme' }] });
    });
    templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [TEMPLATE] }));
    contractsApi.listContracts.mockResolvedValue(resp({ data: [] }));
    api.createAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1' } }, 201));
    api.previewAgreementRequest.mockResolvedValue(resp({ data: preview() }));
    api.updateAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1' } }));
    api.deleteAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1' } }));
    api.sendAgreementRequest.mockResolvedValue(resp({ data: sendResult() }));
    api.getAgreementRequestDefaults.mockResolvedValue(resp({ data: { defaultExpiryDays: 30, autoReminder: null } }));
  });

  describe('a refused field gets the focus, and its reason is tied to it', () => {
    async function pressContinue(user: ReturnType<typeof userEvent.setup>) {
      screen.getByTestId('agreements-send-create').focus();
      await user.keyboard('{Enter}');
    }
    async function open() {
      renderDialog();
      const select = await screen.findByTestId('agreements-send-template');
      await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
      fireEvent.change(select, { target: { value: 't-1' } });
      await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
      await waitFor(() => expect(screen.getByTestId('agreements-send-expiry')).not.toHaveValue(''));
    }

    it('the recipients', async () => {
      const user = userEvent.setup();
      await open();
      const field = screen.getByTestId('agreements-send-recipients');
      // The region is there first, so that the reason is read out when it comes.
      const region = screen.getByTestId('agreements-send-recipients-alert');
      expect(region).toBeEmptyDOMElement();
      expect(region).toHaveAttribute('role', 'alert');
      await user.clear(field);
      await user.type(field, 'one@example.com, wrong');
      await pressContinue(user);
      expect(document.activeElement).toBe(field);
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(field).toHaveAccessibleDescription(/wrong/);
      expect(field).toHaveAccessibleName('Recipients');
      expect(region).toHaveTextContent(/wrong/);
      expect(api.createAgreementRequest).not.toHaveBeenCalled();
      // Not read out again at each key.
      await user.type(field, 'x');
      expect(region).toBeEmptyDOMElement();
      await user.clear(field);
      await user.type(field, 'one@example.com');
      expect(field).not.toHaveAttribute('aria-invalid');
      expect(screen.queryByTestId('agreements-send-recipients-error')).toBeNull();
    });

    it('the expiry, when the recipients are right', async () => {
      const user = userEvent.setup();
      await open();
      const field = screen.getByTestId('agreements-send-expiry');
      fireEvent.change(field, { target: { value: '2020-01-01' } });
      await pressContinue(user);
      expect(document.activeElement).toBe(field);
      expect(field).toHaveAccessibleDescription(/future/i);
      expect(screen.getByTestId('agreements-send-expiry-alert')).toHaveTextContent(/future/i);
      expect(screen.getByTestId('agreements-send-recipients')).not.toHaveAttribute('aria-invalid');
    });

    it('both are wrong: the first one, and both say why', async () => {
      const user = userEvent.setup();
      await open();
      await user.clear(screen.getByTestId('agreements-send-recipients'));
      fireEvent.change(screen.getByTestId('agreements-send-expiry'), { target: { value: '2020-01-01' } });
      await pressContinue(user);
      expect(document.activeElement).toBe(screen.getByTestId('agreements-send-recipients'));
      expect(screen.getByTestId('agreements-send-recipients')).toHaveAccessibleDescription(/at least one recipient/i);
      expect(screen.getByTestId('agreements-send-expiry')).toHaveAccessibleDescription(/future/i);
    });

    it('a contact that arrives after the refusal takes the reason away', async () => {
      let contact: (r: Response) => void = () => {};
      fetchWithAuth.mockImplementation((path: string) => (path === '/orgs/organizations/org-1'
        ? new Promise<Response>((r) => { contact = r; }) : Promise.resolve(resp({ data: [{ id: 'org-1', name: 'Example org' }] }))));
      renderDialog();
      await fillAndCreate();
      const region = screen.getByTestId('agreements-send-recipients-alert');
      expect(region).not.toBeEmptyDOMElement();
      contact(resp({ billingContact: { email: 'billing@example.com' } }));
      await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@example.com'));
      expect(region).toBeEmptyDOMElement();
    });

    it('a request that failed leaves the focus on its button; a draft never puts it on Send', async () => {
      api.createAgreementRequest.mockResolvedValueOnce(resp({ error: 'no' }, 500));
      const user = userEvent.setup();
      await open();
      const create = screen.getByTestId('agreements-send-create');
      await pressContinue(user);
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      await waitFor(() => expect(create).not.toHaveAttribute('aria-disabled'));
      expect(create).toBeEnabled();
      expect(document.activeElement).toBe(create);
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.getByTestId('agreements-send-submit')).toBeEnabled());
      expect(document.activeElement).not.toBe(screen.getByTestId('agreements-send-submit'));
      await user.keyboard('{Enter}');
      expect(api.sendAgreementRequest).not.toHaveBeenCalled();
    });

    it('Send keeps the focus while it is sent, and goes out once', async () => {
      let answer: (r: Response) => void = () => {};
      api.sendAgreementRequest.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
      const user = userEvent.setup();
      await open();
      await pressContinue(user);
      const send = await screen.findByTestId('agreements-send-submit');
      await waitFor(() => expect(send).toBeEnabled());
      send.focus();
      await user.keyboard('{Enter}{Enter}');
      expect(send).toHaveAttribute('aria-disabled', 'true');
      expect(send).toBeEnabled();
      expect(api.sendAgreementRequest).toHaveBeenCalledTimes(1);
      answer(resp({ error: 'no' }, 422));
      await waitFor(() => expect(send).not.toHaveAttribute('aria-disabled'));
      expect(document.activeElement).toBe(send);
    });
  });

  describe('a template whose newest version is a draft', () => {
    const version = (templateId: string, versionNumber: number, status: string) => ({
      id: `${templateId}-v${versionNumber}`, templateId, versionNumber, status, declaredVariables: [],
    });
    const template = (id: string, name: string, latestVersion: unknown, over: Record<string, unknown> = {}) => ({
      ...TEMPLATE, id, name, latestVersion, ...over,
    });
    const DPA = template('t-2', 'DPA', version('t-2', 5, 'draft'));
    const NDA = template('t-3', 'NDA', version('t-3', 1, 'draft'));
    const detail = (tpl: { id: string }, ...versions: unknown[]) => resp({ data: { ...tpl, latestVersion: undefined, versions } });
    const offered = () => Array.from(screen.getByTestId<HTMLSelectElement>('agreements-send-template').options).map((o) => o.text).slice(1);

    it('is offered with its published version, and the sender sees that number', async () => {
      templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [TEMPLATE, DPA] }));
      // Newest first, as the server gives them.
      templatesApi.getContractTemplate.mockResolvedValue(
        detail(DPA, version('t-2', 5, 'draft'), version('t-2', 4, 'published'), version('t-2', 3, 'published')));
      renderDialog();
      await waitFor(() => expect(offered()).toEqual(['MSA — v3', 'DPA — v4']));
      expect(templatesApi.getContractTemplate.mock.calls).toEqual([['t-2']]);
      expect(screen.queryByTestId('agreements-send-templates-unpublished')).toBeNull();
      fireEvent.change(screen.getByTestId('agreements-send-template'), { target: { value: 't-2' } });
      await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).not.toHaveValue(''));
      fireEvent.click(screen.getByTestId('agreements-send-create'));
      await waitFor(() => expect(api.createAgreementRequest).toHaveBeenCalledWith(expect.objectContaining({ templateId: 't-2' })));
      expect(await screen.findByText(/DPA — v4/)).toBeInTheDocument();
    });

    it('a server that names the published version is not asked for each template', async () => {
      templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [
        { ...TEMPLATE, latestPublishedVersion: TEMPLATE.latestVersion },
        { ...DPA, latestPublishedVersion: version('t-2', 4, 'published') },
        template('t-4', 'SLA', version('t-4', 2, 'draft'), { latestPublishedVersion: null }),
      ] }));
      renderDialog();
      await waitFor(() => expect(offered()).toEqual(['MSA — v3', 'DPA — v4']));
      expect(screen.getByTestId('agreements-send-templates-unpublished')).toHaveTextContent(/^1 template /);
      expect(screen.queryByTestId('agreements-send-templates-error')).toBeNull();
      expect(templatesApi.getContractTemplate).not.toHaveBeenCalled();
    });

    it('with nothing published it is not offered, and the field says why', async () => {
      const MORE_DRAFTS = template('t-4', 'SLA', version('t-4', 2, 'draft'));
      templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [TEMPLATE, NDA] }));
      const { unmount } = render(<SendAgreementDialog open onClose={vi.fn()} onSent={vi.fn()} lockedOrgId="org-1" />);
      const reason = await screen.findByTestId('agreements-send-templates-unpublished');
      expect(reason).toHaveTextContent('1 template has no published version. It can be sent once it is published.');
      expect(screen.getByTestId('agreements-send-template')).toHaveAccessibleDescription(reason.textContent!);
      expect(screen.getByTestId('agreements-send-template')).toHaveAccessibleName('Agreement template');
      expect(offered()).toEqual(['MSA — v3']);
      // A first version cannot have a published one before it.
      expect(templatesApi.getContractTemplate).not.toHaveBeenCalled();
      unmount();

      // The last one has no version at all.
      templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [NDA, MORE_DRAFTS, template('t-6', 'New', null)] }));
      templatesApi.getContractTemplate.mockResolvedValue(detail(MORE_DRAFTS, version('t-4', 2, 'draft'), version('t-4', 1, 'draft')));
      renderDialog();
      await waitFor(() => expect(screen.getByTestId('agreements-send-templates-unpublished'))
        .toHaveTextContent('3 templates have no published version. They can be sent once they are published.'));
      expect(offered()).toEqual([]);
    });

    it('says nothing about a template of another organization, and nothing before one is chosen', async () => {
      const FOREIGN = template('t-5', 'Other', version('t-5', 2, 'draft'), { ownerScope: 'organization', orgId: 'org-2', partnerId: null });
      templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [TEMPLATE, NDA, FOREIGN] }));
      renderDialog({ lockedOrgId: undefined });
      await waitFor(() => expect(screen.getByTestId<HTMLSelectElement>('agreements-send-org').options).toHaveLength(2));
      await waitFor(() => expect(templatesApi.listContractTemplates).toHaveBeenCalled());
      expect(screen.queryByTestId('agreements-send-templates-unpublished')).toBeNull();
      fireEvent.change(screen.getByTestId('agreements-send-org'), { target: { value: 'org-1' } });
      expect(await screen.findByTestId('agreements-send-templates-unpublished')).toHaveTextContent(/^1 template /);
      expect(templatesApi.getContractTemplate).not.toHaveBeenCalled();
    });

    it.each([
      ['an error', () => Promise.resolve(resp({ error: 'no' }, 500))],
      ['no answer', () => Promise.reject(new Error('offline'))],
    ])('%s to the read of its versions: the others stay, and the field does not call it a draft', async (_name, answer) => {
      templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [TEMPLATE, DPA] }));
      templatesApi.getContractTemplate.mockImplementation(answer);
      renderDialog();
      expect(await screen.findByTestId('agreements-send-templates-error')).toBeInTheDocument();
      expect(offered()).toEqual(['MSA — v3']);
      expect(screen.queryByTestId('agreements-send-templates-unpublished')).toBeNull();
    });

    it('a late answer leaves the choice made meanwhile alone', async () => {
      let answer: (r: Response) => void = () => {};
      templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [TEMPLATE, DPA] }));
      templatesApi.getContractTemplate.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
      renderDialog();
      await waitFor(() => expect(offered()).toEqual(['MSA — v3']));
      fireEvent.change(screen.getByTestId('agreements-send-template'), { target: { value: 't-1' } });
      answer(detail(DPA, version('t-2', 5, 'draft'), version('t-2', 4, 'published')));
      await waitFor(() => expect(offered()).toEqual(['MSA — v3', 'DPA — v4']));
      expect(screen.getByTestId('agreements-send-template')).toHaveValue('t-1');
    });
  });

  describe('#9075 W4a: expiry pre-filled from the partner default', () => {
    const inDays = (days: number) => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    it("pre-fills now + the partner's default days and says where it came from, plus the reminder cadence", async () => {
      api.getAgreementRequestDefaults.mockResolvedValue(resp({ data: { defaultExpiryDays: 14, autoReminder: { intervalDays: 3, maxReminders: 2 } } }));
      renderDialog();
      await waitFor(() => expect(screen.getByTestId('agreements-send-expiry')).toHaveValue(inDays(14)));
      expect(api.getAgreementRequestDefaults).toHaveBeenCalledWith('org-1');
      expect(screen.getByTestId('agreements-send-expiry-default')).toHaveTextContent('14 days');
      expect(screen.getByTestId('agreements-send-auto-reminder')).toHaveTextContent(/every 3 days, up to 2/);
    });

    it('reminders off → no reminder line', async () => {
      api.getAgreementRequestDefaults.mockResolvedValue(resp({ data: { defaultExpiryDays: 7, autoReminder: null } }));
      renderDialog();
      await waitFor(() => expect(screen.getByTestId('agreements-send-expiry')).toHaveValue(inDays(7)));
      expect(screen.queryByTestId('agreements-send-auto-reminder')).not.toBeInTheDocument();
    });

    it('never clobbers an expiry the tech picked before the default arrived', async () => {
      let release: (r: Response) => void = () => {};
      api.getAgreementRequestDefaults.mockImplementation(() => new Promise<Response>((r) => { release = r; }));
      renderDialog();
      fireEvent.change(await screen.findByTestId('agreements-send-expiry'), { target: { value: '2099-01-15' } });
      release(resp({ data: { defaultExpiryDays: 14, autoReminder: null } }));
      await waitFor(() => expect(screen.getByTestId('agreements-send-expiry-default')).toBeInTheDocument());
      expect(screen.getByTestId('agreements-send-expiry')).toHaveValue('2099-01-15');
    });

    it('#10294: the date stays blank until the partner default is known — never a built-in +30 that then jumps', async () => {
      let release: (r: Response) => void = () => {};
      api.getAgreementRequestDefaults.mockImplementation(() => new Promise<Response>((r) => { release = r; }));
      renderDialog();
      const expiry = await screen.findByTestId('agreements-send-expiry');
      expect(expiry).toHaveValue('');
      expect(screen.getByTestId('agreements-send-expiry-blank')).toHaveTextContent(/blank/i);
      release(resp({ data: { defaultExpiryDays: 14, autoReminder: null } }));
      await waitFor(() => expect(screen.getByTestId('agreements-send-expiry')).toHaveValue(inDays(14)));
      expect(screen.queryByTestId('agreements-send-expiry-blank')).not.toBeInTheDocument();
    });

    it('#10294: with no organization picked yet the date is blank (the default is resolved per org)', async () => {
      render(<SendAgreementDialog open onClose={vi.fn()} onSent={vi.fn()} />);
      expect(await screen.findByTestId('agreements-send-expiry')).toHaveValue('');
      expect(api.getAgreementRequestDefaults).not.toHaveBeenCalled();
    });

    it('a failed defaults read leaves the date blank (the server applies the default) and SAYS so', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      api.getAgreementRequestDefaults.mockResolvedValue(resp({ error: 'nope' }, 500));
      renderDialog();
      expect(await screen.findByTestId('agreements-send-expiry-default-unavailable')).toHaveTextContent(/blank/i);
      expect(screen.getByTestId('agreements-send-expiry')).toHaveValue('');
      expect(screen.queryByTestId('agreements-send-expiry-default')).not.toBeInTheDocument();
      expect(screen.queryByTestId('agreements-send-expiry-blank')).not.toBeInTheDocument();
      await fillAndCreate();
      await waitFor(() => expect(api.createAgreementRequest).toHaveBeenCalled());
      expect(api.createAgreementRequest.mock.calls[0]![0].expiresAt).toBeUndefined();
      warn.mockRestore();
    });
  });

  it('#10294: the Label field says it is internal and customers see the template name', async () => {
    renderDialog();
    expect(await screen.findByTestId('agreements-send-label-hint')).toHaveTextContent(enBilling.agreements.send.labelHint);
    expect(enBilling.agreements.send.labelHint).toMatch(/customers/i);
  });

  describe('#9075 W4a: switching org', () => {

    it("switching org drops the previous org's hint until the new defaults arrive", async () => {
      api.getAgreementRequestDefaults.mockImplementation(async (orgId: string) => (orgId === 'org-1'
        ? resp({ data: { defaultExpiryDays: 14, autoReminder: { intervalDays: 3, maxReminders: 2 } } })
        : new Promise<Response>(() => {})));
      fetchWithAuth.mockImplementation(async (path: string) => {
        if (path.startsWith('/orgs/organizations/org-')) return resp({ billingContact: null });
        return resp({ data: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] });
      });
      render(<SendAgreementDialog open onClose={vi.fn()} onSent={vi.fn()} />);
      const org = await screen.findByTestId('agreements-send-org');
      await waitFor(() => expect(org.querySelectorAll('option').length).toBeGreaterThan(2));
      fireEvent.change(org, { target: { value: 'org-1' } });
      expect(await screen.findByTestId('agreements-send-auto-reminder')).toBeInTheDocument();
      fireEvent.change(org, { target: { value: 'org-2' } });
      await waitFor(() => expect(screen.queryByTestId('agreements-send-auto-reminder')).not.toBeInTheDocument());
      expect(screen.queryByTestId('agreements-send-expiry-default')).not.toBeInTheDocument();
    });
  });

  it('locks the org and prefills recipients from the org billing contact', async () => {
    renderDialog();
    const org = await screen.findByTestId('agreements-send-org');
    expect(org).toBeDisabled();
    expect(org).toHaveValue('org-1');
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
  });

  describe('when another organization is chosen', () => {
    const choose = async (contactOfSecond: () => Promise<Response>) => {
      fetchWithAuth.mockImplementation(async (path: string) => {
        if (path === '/orgs/organizations/org-1') return resp({ billingContact: { email: 'billing@acme.test' } });
        if (path === '/orgs/organizations/org-2') return contactOfSecond();
        return resp({ data: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] });
      });
      renderDialog({ lockedOrgId: undefined });
      const orgs = screen.getByTestId('agreements-send-org');
      await waitFor(() => expect(orgs.querySelectorAll('option').length).toBeGreaterThan(2));
      fireEvent.change(orgs, { target: { value: 'org-1' } });
      await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
      return orgs;
    };

    it("the first one's billing contact goes at once, before the answer for the new one", async () => {
      let release!: (r: Response) => void;
      const orgs = await choose(() => new Promise((resolve) => { release = resolve; }));
      fireEvent.change(orgs, { target: { value: 'org-2' } });
      expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('');
      release(resp({ billingContact: { email: 'office@globex.test' } }));
      await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('office@globex.test'));
    });

    it('it does not come back when the new one cannot be read', async () => {
      const orgs = await choose(async () => resp({}, 500));
      fireEvent.change(orgs, { target: { value: 'org-2' } });
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/organizations/org-2'));
      expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('');
    });

    it('an address that somebody typed stays', async () => {
      const orgs = await choose(async () => resp({ billingContact: { email: 'office@globex.test' } }));
      fireEvent.change(screen.getByTestId('agreements-send-recipients'), { target: { value: 'ceo@acme.test' } });
      fireEvent.change(orgs, { target: { value: 'org-2' } });
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/organizations/org-2'));
      expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('ceo@acme.test');
    });
  });

  it('does not clobber recipients the tech already typed', async () => {
    let release: (r: Response) => void = () => {};
    fetchWithAuth.mockImplementation((path: string) =>
      path === '/orgs/organizations/org-1'
        ? new Promise<Response>((r) => { release = r; })
        : Promise.resolve(resp({ data: [{ id: 'org-1', name: 'Acme' }] })));
    renderDialog();
    fireEvent.change(await screen.findByTestId('agreements-send-recipients'), { target: { value: 'typed@acme.test' } });
    release(resp({ billingContact: { email: 'billing@acme.test' } }));
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('typed@acme.test');
  });

  it('creates a draft with the form values, previews it, and sends with an emailed toast', async () => {
    const { onSent } = renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    fireEvent.change(screen.getByTestId('agreements-send-recipients'), { target: { value: 'a@acme.test, b@acme.test\na@acme.test' } });
    fireEvent.change(screen.getByTestId('agreements-send-cover'), { target: { value: 'Please sign' } });
    fireEvent.change(screen.getByTestId('agreements-send-label'), { target: { value: 'Renewal' } });
    fireEvent.change(screen.getByTestId('agreements-send-expiry'), { target: { value: '2099-01-15' } });
    await fillAndCreate();

    await waitFor(() => expect(api.createAgreementRequest).toHaveBeenCalled());
    const input = api.createAgreementRequest.mock.calls[0]![0];
    expect(input).toMatchObject({
      orgId: 'org-1', templateId: 't-1', recipients: ['a@acme.test', 'b@acme.test'],
      coverMessage: 'Please sign', label: 'Renewal',
    });
    // END of the picked local day, as an instant.
    expect(new Date(input.expiresAt).getTime()).toBe(new Date(2099, 0, 15, 23, 59, 59, 999).getTime());
    expect(api.previewAgreementRequest).toHaveBeenCalledWith('r-1');
    expect(await screen.findByTestId('agreements-send-preview')).toHaveTextContent('Hello Acme');

    fireEvent.click(screen.getByTestId('agreements-send-submit'));
    await waitFor(() => expect(api.sendAgreementRequest).toHaveBeenCalledWith('r-1'));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Agreement sent to 1 recipient' }));
    // A sent draft is not discarded.
    expect(api.deleteAgreementRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['no_email_service', /email isn’t configured/],
    ['no_recipients', /no recipients to email/],
    ['send_failed', /failed to deliver/],
  ])('warns (not success) when the email did not go out: %s', async (reason, text) => {
    api.sendAgreementRequest.mockResolvedValue(resp({ data: sendResult({ emailed: false, emailReason: reason }) }));
    const { onSent } = renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();
    fireEvent.click(await screen.findByTestId('agreements-send-submit'));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(text) }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('blocks Send while variables are unresolved until the PATCH + re-preview clears them', async () => {
    api.previewAgreementRequest
      .mockResolvedValueOnce(resp({ data: preview({ unresolved: ['custom.po', 'custom.term'] }) }))
      .mockResolvedValueOnce(resp({ data: preview({ unresolved: [] }) }));
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();

    await screen.findByTestId('agreements-send-unresolved');
    expect(screen.getByTestId('agreements-send-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('agreements-send-var-custom.po'), { target: { value: 'PO-9' } });
    fireEvent.change(screen.getByTestId('agreements-send-var-custom.term'), { target: { value: '12 months' } });
    fireEvent.click(screen.getByTestId('agreements-send-update-preview'));

    await waitFor(() =>
      expect(api.updateAgreementRequest).toHaveBeenCalledWith('r-1', {
        variableValues: { 'custom.po': 'PO-9', 'custom.term': '12 months' },
      }));
    await waitFor(() => expect(screen.queryByTestId('agreements-send-unresolved')).not.toBeInTheDocument());
    expect(screen.getByTestId('agreements-send-submit')).toBeEnabled();
    // No success toast for the intermediate PATCH / create.
    expect(showToast).not.toHaveBeenCalled();
  });

  it('deletes the draft when cancelled after it was created', async () => {
    const { onClose } = renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();
    await screen.findByTestId('agreements-send-preview');
    await cancelAndDiscard();
    await waitFor(() => expect(api.deleteAgreementRequest).toHaveBeenCalledWith('r-1'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('holds the page while it is open only: the text stays in it until it opens again', async () => {
    const props = { onClose: vi.fn(), onSent: vi.fn(), lockedOrgId: 'org-1' };
    const { rerender } = render(<SendAgreementDialog open {...props} />);
    fireEvent.change(await screen.findByTestId('agreements-send-cover'), { target: { value: 'Please sign' } });
    expect(leavingAsks()).toBe(true);
    rerender(<SendAgreementDialog open={false} {...props} />);
    expect(leavingAsks()).toBe(false);
  });

  it('just closes (no DELETE) when cancelled before a draft exists', async () => {
    const { onClose } = renderDialog();
    fireEvent.click(await screen.findByTestId('agreements-send-cancel'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.deleteAgreementRequest).not.toHaveBeenCalled();
  });

  describe.each(WAYS_TO_CLOSE)('closing with %s', (_way, close) => {
    it('asks before a typed message goes, and keeps it at "Cancel"', async () => {
      const { onClose } = renderDialog();
      fireEvent.change(await screen.findByTestId('agreements-send-cover'), { target: { value: 'Dear customer' } });
      close();
      expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard unsaved changes?' })).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
      expect(screen.getByTestId('agreements-send-cover')).toHaveValue('Dear customer');
      close();
      fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    it('asks nothing when only what Breeze filled in stands there', async () => {
      const { onClose } = renderDialog();
      await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
      await waitFor(() => expect(screen.getByTestId('agreements-send-expiry')).not.toHaveValue(''));
      close();
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    });

    it('asks before a draft is deleted, and deletes it only after "yes"', async () => {
      renderDialog();
      await fillAndCreate();
      await screen.findByTestId('agreements-send-preview');
      close();
      const yes = await screen.findByTestId('settings-discard-confirm');
      expect(api.deleteAgreementRequest).not.toHaveBeenCalled();
      fireEvent.click(yes);
      await waitFor(() => expect(api.deleteAgreementRequest).toHaveBeenCalledWith('r-1'));
    });
  });

  it.each([
    ['recipient', 'agreements-send-recipients', 'boss@acme.test'],
    ['expiry date', 'agreements-send-expiry', '2099-01-15'],
    ['label', 'agreements-send-label', 'Renewal'],
  ])('asks before a changed %s goes', async (_field, testId, value) => {
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await waitFor(() => expect(screen.getByTestId('agreements-send-expiry')).not.toHaveValue(''));
    fireEvent.change(screen.getByTestId(testId), { target: { value } });
    fireEvent.click(screen.getByTestId('agreements-send-cancel'));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
  });

  it('names what is still missing while a button is off (F9)', async () => {
    renderDialog({ lockedOrgId: undefined });
    const create = await screen.findByTestId('agreements-send-create');
    const hint = screen.getByTestId('agreements-send-missing');
    expect(hint).toHaveTextContent('Still needed: Organization and Agreement template');
    expect(create).toHaveAccessibleDescription(hint.textContent!);
  });

  it('names the values that Send still waits for (F9)', async () => {
    api.previewAgreementRequest.mockResolvedValue(resp({ data: preview({ unresolved: ['governing_state', 'term'] }) }));
    renderDialog();
    await fillAndCreate();
    const send = await screen.findByTestId('agreements-send-submit');
    await waitFor(() => expect(send).toHaveAccessibleDescription('Still needed: governing_state and term'));
  });

  it('offers every contract of the organization, not only the first page (F1)', async () => {
    const page = (from: number, n: number) => resp({ data: Array.from({ length: n }, (_, i) => ({ id: `ct-${from + i}`, name: `Contract ${from + i}` })) });
    contractsApi.listContracts.mockImplementation(async (q: { cursor?: string }) => (q.cursor === 'ct-99' ? page(100, 2) : page(0, 100)));
    renderDialog();
    expect(await screen.findByRole('option', { name: 'Contract 101' })).toBeInTheDocument();
  });

  it('requires at least one valid recipient before creating a draft', async () => {
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    fireEvent.change(screen.getByTestId('agreements-send-recipients'), { target: { value: '' } });
    await fillAndCreate();
    expect(await screen.findByTestId('agreements-send-recipients-error')).toHaveTextContent(/at least one recipient/i);
    expect(api.createAgreementRequest).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('agreements-send-recipients'), { target: { value: 'not-an-email' } });
    expect(screen.getByTestId('agreements-send-recipients-error')).toHaveTextContent('not-an-email');
    fireEvent.click(screen.getByTestId('agreements-send-create'));
    expect(api.createAgreementRequest).not.toHaveBeenCalled();
  });

  it('rejects more than 50 recipients', async () => {
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    const many = Array.from({ length: 51 }, (_, i) => `u${i}@acme.test`).join(',');
    fireEvent.change(screen.getByTestId('agreements-send-recipients'), { target: { value: many } });
    await fillAndCreate();
    expect(await screen.findByTestId('agreements-send-recipients-error')).toHaveTextContent(/At most 50/);
    expect(api.createAgreementRequest).not.toHaveBeenCalled();
  });

  it('shows an uploaded-document note instead of HTML for an uploaded template', async () => {
    api.previewAgreementRequest.mockResolvedValue(resp({ data: preview({ sourceType: 'uploaded', html: null }) }));
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();
    expect(await screen.findByTestId('agreements-send-preview')).toHaveTextContent(/uploaded document/i);
  });

  it('resolves the org and locks the contract when only a contract is given', async () => {
    contractsApi.getContract.mockResolvedValue(resp({ data: { contract: { id: 'ct-1', name: 'Acme MSA', orgId: 'org-1' } } }));
    renderDialog({ lockedOrgId: undefined, lockedContractId: 'ct-1' });
    const contract = await screen.findByTestId('agreements-send-contract');
    expect(contract).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('agreements-send-org')).toHaveValue('org-1'));
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();
    await waitFor(() => expect(api.createAgreementRequest).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'ct-1', orgId: 'org-1' })));
  });

  it('a refused preview shows the server reason (e.g. an organization-scope sender) and keeps Send disabled', async () => {
    api.previewAgreementRequest.mockResolvedValue(resp({
      error: "The sending partner's details are not available to this account — send the agreement from a partner account",
      code: 'SELLER_UNAVAILABLE',
    }, 422));
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();
    expect(await screen.findByTestId('agreements-send-preview-error')).toHaveTextContent(/send the agreement from a partner account/);
    expect(screen.getByTestId('agreements-send-submit')).toBeDisabled();
  });

  it('a past expiry date says why instead of silently refusing to create the draft', async () => {
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    fireEvent.change(screen.getByTestId('agreements-send-expiry'), { target: { value: '2001-01-01' } });
    await fillAndCreate();
    expect(await screen.findByTestId('agreements-send-expiry-error')).toHaveTextContent(/future/i);
    expect(api.createAgreementRequest).not.toHaveBeenCalled();
  });
  async function toPreview() {
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();
    await screen.findByTestId('agreements-send-preview');
  }

  it.each([
    ['a 422', () => api.sendAgreementRequest.mockResolvedValue(resp({ error: 'Template unpublished' }, 422))],
    ['an HTTP 200 {success:false}', () => api.sendAgreementRequest.mockResolvedValue(resp({ success: false, error: 'nope' }))],
  ])('a failed send (%s) keeps the dialog open, keeps the draft, and re-enables Send', async (_n, arrange) => {
    arrange();
    const { onSent, onClose } = renderDialog();
    await toPreview();
    fireEvent.click(screen.getByTestId('agreements-send-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(screen.getByTestId('agreements-send-submit')).toBeEnabled());
    expect(onSent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(api.deleteAgreementRequest).not.toHaveBeenCalled();
    expect(screen.getByTestId('agreements-send-dialog')).toBeInTheDocument();
  });

  describe('when no answer came', () => {
    const unknown = () => waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));

    it('to creating the draft: leaves for the list, which shows whether it exists', async () => {
      api.createAgreementRequest.mockRejectedValue(new TypeError('Failed to fetch'));
      const { onSent } = renderDialog();
      await fillAndCreate();
      await unknown();
      expect(onSent).toHaveBeenCalledTimes(1);
      expect(api.createAgreementRequest).toHaveBeenCalledTimes(1);
    });

    it('to saving the values: reads the preview again', async () => {
      api.previewAgreementRequest.mockResolvedValue(resp({ data: preview({ unresolved: ['fee'] }) }));
      renderDialog();
      await fillAndCreate();
      const update = await screen.findByTestId('agreements-send-update-preview');
      api.updateAgreementRequest.mockRejectedValue(new TypeError('Failed to fetch'));
      fireEvent.click(update);
      await unknown();
      await waitFor(() => expect(api.previewAgreementRequest).toHaveBeenCalledTimes(2));
      expect(api.updateAgreementRequest).toHaveBeenCalledTimes(1);
    });

    describe('to sending', () => {
      const lost = async () => {
        api.sendAgreementRequest.mockRejectedValue(new TypeError('Failed to fetch'));
        const fns = renderDialog();
        await toPreview();
        fireEvent.click(screen.getByTestId('agreements-send-submit'));
        await unknown();
        await waitFor(() => expect(api.getAgreementRequest).toHaveBeenCalledTimes(1));
        expect(api.getAgreementRequest).toHaveBeenCalledWith('r-1');
        return fns;
      };

      it.each([['sent', 'pending'], ['viewed', 'pending'], ['signed', 'signed'], ['declined', 'closed']])('reads that request and leaves for the list that holds it when the server says %s', async (status, view) => {
        api.getAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1', status } }));
        const { onSent } = await lost();
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        expect(onSent).toHaveBeenCalledWith(view);
        expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringMatching(/was sent/i) }));
        expect(api.sendAgreementRequest).toHaveBeenCalledTimes(1);
        expect(api.deleteAgreementRequest).not.toHaveBeenCalled();
      });

      it('says that it is still a draft, and another press sends the same request', async () => {
        api.getAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1', status: 'draft' } }));
        const { onSent } = await lost();
        expect(await screen.findByTestId('agreements-send-still-draft')).toHaveTextContent(/still .* draft/i);
        expect(onSent).not.toHaveBeenCalled();
        api.sendAgreementRequest.mockResolvedValue(resp({ data: sendResult() }));
        await waitFor(() => expect(screen.getByTestId('agreements-send-submit')).toBeEnabled());
        fireEvent.click(screen.getByTestId('agreements-send-submit'));
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        expect(api.sendAgreementRequest.mock.calls).toEqual([['r-1'], ['r-1']]);
        expect(api.createAgreementRequest).toHaveBeenCalledTimes(1);
      });

      it('keeps the same draft when that read fails too, and checks again on request', async () => {
        api.getAgreementRequest.mockRejectedValue(new TypeError('Failed to fetch'));
        const { onSent } = await lost();
        expect(await screen.findByTestId('agreements-send-unknown')).toHaveTextContent(/not known whether .* sent/i);
        expect(onSent).not.toHaveBeenCalled();
        api.getAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1', status: 'sent' } }));
        fireEvent.click(await screen.findByTestId('agreements-send-check'));
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        expect(api.getAgreementRequest.mock.calls).toEqual([['r-1'], ['r-1']]);
        expect(api.sendAgreementRequest).toHaveBeenCalledTimes(1);
      });

      it('closes without deleting while the result is not known', async () => {
        api.getAgreementRequest.mockResolvedValue(resp({ error: 'boom' }, 500));
        const { onSent, onClose } = await lost();
        await screen.findByTestId('agreements-send-unknown');
        fireEvent.click(screen.getByTestId('agreements-send-cancel'));
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        expect(onClose).not.toHaveBeenCalled();
        expect(api.deleteAgreementRequest).not.toHaveBeenCalled();
      });

      it('says that it is still a draft when the server refuses the next press for another reason', async () => {
        api.getAgreementRequest.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await lost();
        await screen.findByTestId('agreements-send-unknown');
        api.sendAgreementRequest.mockResolvedValue(resp({ error: 'Template is archived', code: 'TEMPLATE_ARCHIVED' }, 422));
        api.getAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1', status: 'draft' } }));
        await waitFor(() => expect(screen.getByTestId('agreements-send-submit')).toBeEnabled());
        fireEvent.click(screen.getByTestId('agreements-send-submit'));
        expect(await screen.findByTestId('agreements-send-still-draft')).toBeInTheDocument();
        expect(screen.queryByTestId('agreements-send-unknown')).toBeNull();
      });

      it('shows the list when the draft can no longer be discarded, because the send had worked after all', async () => {
        api.getAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1', status: 'draft' } }));
        const { onSent, onClose } = await lost();
        await screen.findByTestId('agreements-send-still-draft');
        api.deleteAgreementRequest.mockResolvedValue(resp({ error: 'Only a draft can be deleted', code: 'INVALID_STATE' }, 409));
        await waitFor(() => expect(screen.getByTestId('agreements-send-cancel')).toBeEnabled());
        await cancelAndDiscard();
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        expect(onClose).not.toHaveBeenCalled();
      });

      it('reads the request again when the server refuses a second send of it', async () => {
        api.getAgreementRequest.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const { onSent } = await lost();
        await screen.findByTestId('agreements-send-unknown');
        api.sendAgreementRequest.mockResolvedValue(resp({ error: 'This agreement request was already sent', code: 'INVALID_STATE' }, 409));
        api.getAgreementRequest.mockResolvedValue(resp({ data: { id: 'r-1', status: 'sent' } }));
        await waitFor(() => expect(screen.getByTestId('agreements-send-submit')).toBeEnabled());
        fireEvent.click(screen.getByTestId('agreements-send-submit'));
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        expect(api.sendAgreementRequest.mock.calls).toEqual([['r-1'], ['r-1']]);
      });
    });

    it('to discarding the draft: leaves for the list, which shows whether it is still there', async () => {
      const { onSent, onClose } = renderDialog();
      await fillAndCreate();
      api.deleteAgreementRequest.mockRejectedValue(new TypeError('Failed to fetch'));
      await screen.findByTestId('agreements-send-preview');
      await cancelAndDiscard();
      await unknown();
      expect(onSent).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
      expect(api.deleteAgreementRequest).toHaveBeenCalledTimes(1);
    });
  });

  it('a second rapid click on Send calls sendAgreementRequest once', async () => {
    let release: (r: Response) => void = () => {};
    api.sendAgreementRequest.mockImplementation(() => new Promise<Response>((r) => { release = r; }));
    const { onSent } = renderDialog();
    await toPreview();
    const btn = screen.getByTestId('agreements-send-submit');
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(api.sendAgreementRequest).toHaveBeenCalledTimes(1);
    release(resp({ data: sendResult() }));
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
  });

  it('cancel when it is not known whether the draft was deleted (500 without a code) closes and shows the list', async () => {
    api.deleteAgreementRequest.mockResolvedValue(resp({ error: 'Internal Server Error' }, 500));
    const { onClose, onSent } = renderDialog();
    await toPreview();
    await cancelAndDiscard();
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('cancel when the draft DELETE is refused toasts the discard error and still closes', async () => {
    api.deleteAgreementRequest.mockResolvedValue(resp({ code: 'DELETE_REFUSED' }, 500));
    const { onClose } = renderDialog();
    await toPreview();
    await cancelAndDiscard();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringMatching(/still listed under Awaiting signature/),
    }));
  });

  it('cancel when the draft DELETE returns 404 (already gone) is a clean close with no error toast', async () => {
    api.deleteAgreementRequest.mockResolvedValue(resp({ error: 'Not found' }, 404));
    const { onClose } = renderDialog();
    await toPreview();
    await cancelAndDiscard();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(showToast).not.toHaveBeenCalled();
  });

  it('an unknown emailReason falls back to the send_failed copy', async () => {
    api.sendAgreementRequest.mockResolvedValue(resp({ data: sendResult({ emailed: false, emailReason: 'smtp_exploded' }) }));
    const { onSent } = renderDialog();
    await toPreview();
    fireEvent.click(screen.getByTestId('agreements-send-submit'));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: enBilling.agreements.send.notEmailed.send_failed,
    }));
  });

  it('every emailReason enum value has an agreements.send.notEmailed.<reason> key in en', () => {
    expect(AGREEMENT_EMAIL_REASONS?.length).toBeGreaterThan(0);
    for (const reason of AGREEMENT_EMAIL_REASONS) {
      expect(enBilling.agreements.send.notEmailed, reason).toHaveProperty(reason);
    }
  });

  it('a 401 on the billing-contact prefill redirects to login', async () => {
    fetchWithAuth.mockImplementation(async (path: string) =>
      path === '/orgs/organizations/org-1' ? resp({}, 401) : resp({ data: [{ id: 'org-1', name: 'Acme' }] }));
    renderDialog();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
  });

  it('logs (console.warn) when the billing-contact prefill throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchWithAuth.mockImplementation(async (path: string) => {
      if (path === '/orgs/organizations/org-1') throw new Error('network');
      return resp({ data: [{ id: 'org-1', name: 'Acme' }] });
    });
    renderDialog();
    await waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();
  });

  it('logs (console.error) when the preview request throws and still shows the preview error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    api.previewAgreementRequest.mockRejectedValue(new Error('network'));
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('agreements-send-recipients')).toHaveValue('billing@acme.test'));
    await fillAndCreate();
    await screen.findByTestId('agreements-send-preview-error');
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('shows no contract of the organization before while those of the new one are read', async () => {
    fetchWithAuth.mockResolvedValue(resp({ data: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] }));
    let answer: (r: Response) => void = () => {};
    contractsApi.listContracts.mockImplementation((q: { orgId?: string }) => (q.orgId === 'org-1'
      ? Promise.resolve(resp({ data: [{ id: 'ct-1', name: 'Acme MSA' }] }))
      : new Promise<Response>((r) => { answer = r; })));
    render(<SendAgreementDialog open onClose={vi.fn()} onSent={vi.fn()} />);
    const org = await screen.findByTestId('agreements-send-org');
    await screen.findByRole('option', { name: 'Globex' });
    fireEvent.change(org, { target: { value: 'org-1' } });
    await screen.findByRole('option', { name: 'Acme MSA' });
    fireEvent.change(org, { target: { value: 'org-2' } });
    expect(screen.queryByRole('option', { name: 'Acme MSA' })).toBeNull();
    const picker = screen.getByTestId('agreements-send-contract');
    expect(picker).toHaveTextContent(/loading/i);
    expect(picker).toBeDisabled();
    answer(resp({ data: [{ id: 'ct-2', name: 'Globex MSA' }] }));
    expect(await screen.findByRole('option', { name: 'Globex MSA' })).toBeInTheDocument();
    expect(picker).toBeEnabled();
    expect(picker).not.toHaveTextContent(/loading/i);
  });
});
