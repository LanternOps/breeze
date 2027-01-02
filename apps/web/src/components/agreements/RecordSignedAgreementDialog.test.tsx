import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));

const templatesApi = vi.hoisted(() => ({ listContractTemplates: vi.fn() }));
vi.mock('../../lib/api/contractTemplates', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contractTemplates')>();
  return { ...orig, ...templatesApi };
});

const contractsApi = vi.hoisted(() => ({ listContracts: vi.fn(), getContract: vi.fn() }));
vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contracts')>();
  return { ...orig, ...contractsApi };
});

const requestsApi = vi.hoisted(() => ({ recordSignedAgreement: vi.fn() }));
vi.mock('../../lib/api/agreementRequests', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/agreementRequests')>();
  return { ...orig, ...requestsApi };
});

import RecordSignedAgreementDialog from './RecordSignedAgreementDialog';
import { leavingAsks } from '@/__tests__/leavingAsks';

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: status < 400 ? 'OK' : 'Error', json: async () => payload }) as unknown as Response;

const TEMPLATE = {
  id: 't-1',
  name: 'MSA',
  status: 'active',
  ownerScope: 'partner',
  orgId: null,
  partnerId: 'p-1',
  latestVersion: { id: 'v-1', templateId: 't-1', versionNumber: 3, status: 'published', declaredVariables: [] },
};

function renderDialog(props: Partial<React.ComponentProps<typeof RecordSignedAgreementDialog>> = {}) {
  const onRecorded = vi.fn();
  render(
    <RecordSignedAgreementDialog open onClose={vi.fn()} lockedOrgId="org-1" onRecorded={onRecorded} onResultUnknown={vi.fn()} {...props} />,
  );
  return { onRecorded };
}

async function pickTemplate() {
  const select = await screen.findByTestId('agreements-record-template');
  await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
  fireEvent.change(select, { target: { value: 't-1' } });
}

function fill() {
  fireEvent.change(screen.getByTestId('agreements-record-reference'), { target: { value: 'PO 4471' } });
  fireEvent.change(screen.getByTestId('agreements-record-signer-name'), { target: { value: 'Dana Buyer' } });
}

describe('RecordSignedAgreementDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuth.mockResolvedValue(resp({ data: [{ id: 'org-1', name: 'Acme' }] }));
    templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [TEMPLATE] }));
    contractsApi.listContracts.mockResolvedValue(resp({ data: [] }));
    requestsApi.recordSignedAgreement.mockResolvedValue(
      resp({ data: { request: { id: 'r-1' }, signedAgreementId: 'sa-1', contentSha256: 'a'.repeat(64) } }, 201),
    );
  });

  it('keeps submit disabled until template, reference and signer are set', async () => {
    renderDialog();
    const submit = await screen.findByTestId('agreements-record-submit');
    expect(submit).toBeDisabled();
    await pickTemplate();
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByTestId('agreements-record-reference'), { target: { value: 'PO 4471' } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByTestId('agreements-record-signer-name'), { target: { value: 'Dana Buyer' } });
    expect(submit).toBeEnabled();
  });

  it('keeps the template when the same organization is chosen again, among many', async () => {
    fetchWithAuth.mockResolvedValue(resp({ data: Array.from({ length: 20 }, (_, i) => ({ id: `org-${i}`, name: `Customer ${i}` })) }));
    renderDialog({ lockedOrgId: undefined });
    await waitFor(() => expect(screen.getByTestId('agreements-record-org').tagName).toBe('DIV'));
    const field = screen.getByLabelText('Organization');
    fireEvent.click(field);
    fireEvent.click(screen.getByTestId('agreements-record-org-option-org-7'));
    await pickTemplate();
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.keyDown(screen.getByTestId('agreements-record-org-search'), { key: 'Enter' });
    expect(field).toHaveTextContent('Customer 7');
    expect(screen.getByTestId('agreements-record-template')).toHaveValue('t-1');
    // Another one does empty it.
    fireEvent.click(field);
    fireEvent.click(screen.getByTestId('agreements-record-org-option-org-8'));
    expect(screen.getByTestId('agreements-record-template')).toHaveValue('');
  });

  it('names what is still missing while the button is off (F9)', async () => {
    renderDialog();
    const submit = await screen.findByTestId('agreements-record-submit');
    await pickTemplate();
    const hint = screen.getByTestId('agreements-record-missing');
    expect(hint).toHaveTextContent('Still needed: Reference and Who agreed');
    expect(submit).toHaveAccessibleDescription(hint.textContent!);
    fireEvent.change(screen.getByTestId('agreements-record-signed-at'), { target: { value: '' } });
    expect(hint).toHaveTextContent('Date signed');
    fireEvent.change(screen.getByTestId('agreements-record-signed-at'), { target: { value: '2026-01-02' } });
    fill();
    expect(screen.queryByTestId('agreements-record-missing')).toBeNull();
    expect(submit).toBeEnabled();
  });

  it('says that the result is not known when no answer came, and tells the page to read again (F9)', async () => {
    requestsApi.recordSignedAgreement.mockRejectedValue(new TypeError('Failed to fetch'));
    const onResultUnknown = vi.fn();
    const { onRecorded } = renderDialog({ onResultUnknown });
    await pickTemplate();
    fill();
    fireEvent.click(screen.getByTestId('agreements-record-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
    expect(onResultUnknown).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(onRecorded).not.toHaveBeenCalled();
    expect(requestsApi.recordSignedAgreement).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ['Cancel', () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); }],
    ['Escape', () => { fireEvent.keyDown(document.querySelector('[role="dialog"]')!, { key: 'Escape' }); }],
    ['a click beside the window', () => { fireEvent.click(document.querySelector('.dialog-backdrop')!); }],
  ] as [string, () => void][])('closing with %s', (_way, close) => {
    it('asks before the typed reference goes, and closes after "yes"', async () => {
      const onClose = vi.fn();
      renderDialog({ onClose });
      fireEvent.change(await screen.findByTestId('agreements-record-reference'), { target: { value: 'PO 4471' } });
      close();
      const yes = await screen.findByTestId('settings-discard-confirm');
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('agreements-record-reference')).toHaveValue('PO 4471');
      fireEvent.click(yes);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('asks nothing when nothing was filled in, also with a fixed contract', async () => {
      contractsApi.getContract.mockResolvedValue(resp({ data: { contract: { id: 'c-1', orgId: 'org-1', name: 'Managed' } } }));
      const onClose = vi.fn();
      renderDialog({ onClose, lockedContractId: 'c-1' });
      await screen.findByRole('option', { name: 'Managed' });
      close();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    });
  });

  it.each([
    ['the signer', 'agreements-record-signer-name', 'Dana Buyer'],
    ['the date', 'agreements-record-signed-at', '2026-01-02'],
    ['the method', 'agreements-record-method', 'email'],
  ])('asks before a change of %s goes', async (_field, testId, value) => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    fireEvent.change(await screen.findByTestId(testId), { target: { value } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks nothing about a method that was set back to the one the form opened with', async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    const method = (await screen.findByTestId('agreements-record-method')) as HTMLSelectElement;
    const first = method.value;
    fireEvent.change(method, { target: { value: 'email' } });
    fireEvent.change(method, { target: { value: first } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  it('holds the page while it is open only: the text stays in it until it opens again', async () => {
    const props = { onClose: vi.fn(), lockedOrgId: 'org-1', onRecorded: vi.fn(), onResultUnknown: vi.fn() };
    const { rerender } = render(<RecordSignedAgreementDialog open {...props} />);
    fireEvent.change(await screen.findByTestId('agreements-record-reference'), { target: { value: 'PO 4471' } });
    expect(leavingAsks()).toBe(true);
    rerender(<RecordSignedAgreementDialog open={false} {...props} />);
    expect(leavingAsks()).toBe(false);
  });

  it('asks before an attached signed copy goes', async () => {
    renderDialog();
    fireEvent.change(await screen.findByTestId('agreements-record-file'), { target: { files: [new File(['%PDF'], 'msa.pdf', { type: 'application/pdf' })] } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
  });

  it('offers every contract of the organization, not only the first page (F1)', async () => {
    const page = (from: number, n: number) => resp({ data: Array.from({ length: n }, (_, i) => ({ id: `ct-${from + i}`, name: `Contract ${from + i}` })) });
    contractsApi.listContracts.mockImplementation(async (q: { cursor?: string }) => (q.cursor === 'ct-99' ? page(100, 2) : page(0, 100)));
    renderDialog();
    expect(await screen.findByRole('option', { name: 'Contract 101' })).toBeInTheDocument();
  });

  it('switches the method to signed_document when a file is attached', async () => {
    renderDialog();
    const method = (await screen.findByTestId('agreements-record-method')) as HTMLSelectElement;
    expect(method.value).toBe('verbal');
    const file = new File(['%PDF'], 'msa.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByTestId('agreements-record-file'), { target: { files: [file] } });
    expect(method.value).toBe('signed_document');
  });

  it('reverts the auto-picked method when the file is removed', async () => {
    renderDialog();
    const method = (await screen.findByTestId('agreements-record-method')) as HTMLSelectElement;
    const input = screen.getByTestId('agreements-record-file');
    fireEvent.change(input, { target: { files: [new File(['%PDF'], 'msa.pdf', { type: 'application/pdf' })] } });
    expect(method.value).toBe('signed_document');
    fireEvent.change(input, { target: { files: [] } });
    expect(method.value).toBe('verbal');
  });

  it('says so when the org\'s contracts fail to load (instead of an empty "no contracts" list)', async () => {
    contractsApi.listContracts.mockResolvedValue(resp({ error: 'boom' }, 500));
    renderDialog();
    expect(await screen.findByTestId('agreements-record-contracts-error')).toBeInTheDocument();
  });

  it('says so when organizations fail to load', async () => {
    fetchWithAuth.mockResolvedValue(resp({ error: 'boom' }, 500));
    renderDialog({ lockedOrgId: undefined });
    expect(await screen.findByTestId('agreements-record-orgs-error')).toBeInTheDocument();
  });

  it('contract-only embed: a failed contract lookup is shown, not a silently disabled form', async () => {
    contractsApi.getContract.mockResolvedValue(resp({ error: 'boom' }, 500));
    renderDialog({ lockedOrgId: undefined, lockedContractId: 'c-1' });
    expect(await screen.findByTestId('agreements-record-contract-error')).toBeInTheDocument();
    expect(screen.getByTestId('agreements-record-submit')).toBeDisabled();
  });

  it('locked org + locked contract: the contract field shows its name, not its id', async () => {
    const CONTRACT_ID = '5b0f3a52-8c1e-4d7a-9a3b-0c6d2f1e7b44';
    contractsApi.getContract.mockResolvedValue(
      resp({ data: { contract: { id: CONTRACT_ID, orgId: 'org-1', name: 'G4 Monthly active' } } }),
    );
    renderDialog({ lockedOrgId: 'org-1', lockedContractId: CONTRACT_ID });
    const select = (await screen.findByTestId('agreements-record-contract')) as HTMLSelectElement;
    await waitFor(() => expect(select.selectedOptions[0]?.textContent).toBe('G4 Monthly active'));
    expect(select.value).toBe(CONTRACT_ID);
    expect(select.textContent).not.toContain(CONTRACT_ID);
  });

  it('does not override a method the user already chose', async () => {
    renderDialog();
    const method = (await screen.findByTestId('agreements-record-method')) as HTMLSelectElement;
    fireEvent.change(method, { target: { value: 'purchase_order' } });
    const file = new File(['%PDF'], 'po.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByTestId('agreements-record-file'), { target: { files: [file] } });
    expect(method.value).toBe('purchase_order');
  });

  it('submits the pinned version and calls onRecorded with the new signed agreement id', async () => {
    const { onRecorded } = renderDialog();
    await pickTemplate();
    fill();
    fireEvent.click(screen.getByTestId('agreements-record-submit'));
    await waitFor(() => expect(onRecorded).toHaveBeenCalledWith('sa-1'));
    const sent = requestsApi.recordSignedAgreement.mock.calls[0]![0];
    expect(sent).toMatchObject({
      orgId: 'org-1',
      templateVersionId: 'v-1',
      reference: 'PO 4471',
      signerName: 'Dana Buyer',
      method: 'verbal',
    });
    expect(sent.signedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The picked calendar day rides along as the effective date (the tech's
    // own timezone), never derived server-side from signedAt's UTC day.
    const picked = (screen.getByTestId('agreements-record-signed-at') as HTMLInputElement).value;
    expect(picked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sent.effectiveDate).toBe(picked);
  });

  it('quote-only auto variable without a signed copy: says to attach one and blocks submit (#9296)', async () => {
    templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [{
      ...TEMPLATE,
      latestVersion: { ...TEMPLATE.latestVersion, declaredVariables: [
        { name: 'client.name', kind: 'auto' },
        { name: 'quote.number', kind: 'auto' },
      ] },
    }] }));
    renderDialog();
    await pickTemplate();
    fill();
    const notice = await screen.findByTestId('agreements-record-needs-signed-copy');
    expect(notice).toHaveTextContent('quote.number');
    expect(notice).not.toHaveTextContent('client.name');
    expect(notice).toHaveTextContent(/attach the signed copy/i);
    // Nothing the tech could type would fix it — the server never takes a value for an auto variable.
    expect(screen.queryByTestId('agreements-record-var-quote.number')).toBeNull();
    expect(screen.getByTestId('agreements-record-file')).toBeRequired();
    expect(screen.getByTestId('agreements-record-submit')).toBeDisabled();

    // Attaching the signed copy is the way through: it is filed verbatim, nothing is rendered.
    const file = new File(['%PDF'], 'msa.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByTestId('agreements-record-file'), { target: { files: [file] } });
    expect(screen.queryByTestId('agreements-record-needs-signed-copy')).toBeNull();
    expect(screen.getByTestId('agreements-record-submit')).toBeEnabled();
    fireEvent.click(screen.getByTestId('agreements-record-submit'));
    await waitFor(() => expect(requestsApi.recordSignedAgreement).toHaveBeenCalledTimes(1));
    expect(requestsApi.recordSignedAgreement.mock.calls[0]![0]).toMatchObject({ file, variableValues: {} });
  });

  it('a template with only quote-less auto variables needs no signed copy', async () => {
    templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [{
      ...TEMPLATE,
      latestVersion: { ...TEMPLATE.latestVersion, declaredVariables: [
        { name: 'client.name', kind: 'auto' }, { name: 'dates.effective', kind: 'auto' },
      ] },
    }] }));
    renderDialog();
    await pickTemplate();
    fill();
    expect(screen.queryByTestId('agreements-record-needs-signed-copy')).toBeNull();
    expect(screen.getByTestId('agreements-record-file')).not.toBeRequired();
    expect(screen.getByTestId('agreements-record-submit')).toBeEnabled();
  });

  it('a 422 naming an AUTO variable says to attach a signed copy, not "provide a value" (#9296)', async () => {
    // The dialog's pre-check missed it (e.g. the server's resolver moved on):
    // there is still no input to offer, so the toast must point at the way through.
    templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [{
      ...TEMPLATE,
      latestVersion: { ...TEMPLATE.latestVersion, declaredVariables: [{ name: 'client.address', kind: 'auto' }] },
    }] }));
    requestsApi.recordSignedAgreement.mockResolvedValue(
      resp({ error: 'Agreement variables unresolved: client.address', code: 'AGREEMENT_VARIABLES_UNRESOLVED' }, 422),
    );
    renderDialog();
    await pickTemplate();
    fill();
    fireEvent.click(screen.getByTestId('agreements-record-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    const message = (showToast.mock.calls.at(-1)![0] as { message: string }).message;
    expect(message).toMatch(/attach the signed copy/i);
    expect(message).not.toMatch(/provide a value/i);
    expect(screen.queryByTestId('agreements-record-var-client.address')).toBeNull();
    expect(await screen.findByTestId('agreements-record-needs-signed-copy')).toHaveTextContent('client.address');
    expect(screen.getByTestId('agreements-record-submit')).toBeDisabled();
  });

  it('renders the variables a 422 AGREEMENT_VARIABLES_UNRESOLVED names as required fields', async () => {
    requestsApi.recordSignedAgreement.mockResolvedValue(
      resp({ error: 'Agreement variables unresolved: custom.po', code: 'AGREEMENT_VARIABLES_UNRESOLVED' }, 422),
    );
    const { onRecorded } = renderDialog();
    await pickTemplate();
    fill();
    fireEvent.click(screen.getByTestId('agreements-record-submit'));
    const field = await screen.findByTestId('agreements-record-var-custom.po');
    expect(field).toBeRequired();
    expect(onRecorded).not.toHaveBeenCalled();
    // Required and empty -> cannot resubmit until the value is provided.
    expect(screen.getByTestId('agreements-record-submit')).toBeDisabled();
  });

  it('drops fields a 422 named for a previous template when the template changes', async () => {
    templatesApi.listContractTemplates.mockResolvedValue(resp({ data: [
      TEMPLATE,
      { ...TEMPLATE, id: 't-2', name: 'NDA', latestVersion: { ...TEMPLATE.latestVersion, id: 'v-2', templateId: 't-2' } },
    ] }));
    requestsApi.recordSignedAgreement.mockResolvedValue(
      resp({ error: 'Agreement variables unresolved: custom.po', code: 'AGREEMENT_VARIABLES_UNRESOLVED' }, 422),
    );
    renderDialog();
    await pickTemplate();
    fill();
    fireEvent.click(screen.getByTestId('agreements-record-submit'));
    await screen.findByTestId('agreements-record-var-custom.po');
    fireEvent.change(screen.getByTestId('agreements-record-template'), { target: { value: 't-2' } });
    expect(screen.queryByTestId('agreements-record-var-custom.po')).toBeNull();
    expect(screen.getByTestId('agreements-record-submit')).toBeEnabled();
  });

  it('shows no contract of the organization before while those of the new one are read', async () => {
    fetchWithAuth.mockResolvedValue(resp({ data: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] }));
    let answer: (r: Response) => void = () => {};
    contractsApi.listContracts.mockImplementation((q: { orgId?: string }) => (q.orgId === 'org-1'
      ? Promise.resolve(resp({ data: [{ id: 'ct-1', name: 'Acme MSA' }] }))
      : new Promise<Response>((r) => { answer = r; })));
    render(<RecordSignedAgreementDialog open onClose={vi.fn()} onRecorded={vi.fn()} onResultUnknown={vi.fn()} />);
    const org = await screen.findByTestId('agreements-record-org');
    await screen.findByRole('option', { name: 'Globex' });
    fireEvent.change(org, { target: { value: 'org-1' } });
    await screen.findByRole('option', { name: 'Acme MSA' });
    fireEvent.change(org, { target: { value: 'org-2' } });
    expect(screen.queryByRole('option', { name: 'Acme MSA' })).toBeNull();
    const picker = screen.getByTestId('agreements-record-contract');
    expect(picker).toHaveTextContent(/loading/i);
    expect(picker).toBeDisabled();
    answer(resp({ data: [{ id: 'ct-2', name: 'Globex MSA' }] }));
    expect(await screen.findByRole('option', { name: 'Globex MSA' })).toBeInTheDocument();
    expect(picker).toBeEnabled();
    expect(picker).not.toHaveTextContent(/loading/i);
  });

  describe('a template whose newest version is a draft', () => {
    const version = (versionNumber: number, status: string, declaredVariables: unknown[] = []) =>
      ({ id: `v-${versionNumber}`, templateId: 't-1', versionNumber, status, declaredVariables });
    const list = (...templates: unknown[]) => templatesApi.listContractTemplates.mockResolvedValue(resp({ data: templates }));
    const offered = () => Array.from(screen.getByTestId<HTMLSelectElement>('agreements-record-template').options).map((o) => o.text).slice(1);

    it('is recorded with its published version: its number, its variables and its id', async () => {
      list({
        ...TEMPLATE,
        latestVersion: version(5, 'draft', [{ name: 'custom.new', kind: 'manual', label: 'Of the draft' }]),
        latestPublishedVersion: version(4, 'published', [{ name: 'custom.po', kind: 'manual', label: 'Purchase order' }]),
      });
      renderDialog();
      await pickTemplate();
      expect(offered()).toEqual(['MSA — v4']);
      fill();
      expect(screen.queryByLabelText('Of the draft')).toBeNull();
      fireEvent.change(screen.getByLabelText('Purchase order'), { target: { value: '4471' } });
      fireEvent.click(screen.getByTestId('agreements-record-submit'));
      await waitFor(() => expect(requestsApi.recordSignedAgreement).toHaveBeenCalledWith(expect.objectContaining({
        templateVersionId: 'v-4', variableValues: { 'custom.po': '4471' },
      })));
    });

    it('is not offered when nothing is published, or when an older server does not say', async () => {
      list(
        { ...TEMPLATE, id: 't-2', name: 'NDA', latestVersion: version(2, 'draft'), latestPublishedVersion: null },
        { ...TEMPLATE, id: 't-3', name: 'DPA', latestVersion: version(2, 'draft') },
        TEMPLATE,
      );
      renderDialog();
      await pickTemplate();
      expect(offered()).toEqual(['MSA — v3']);
    });
  });
});
