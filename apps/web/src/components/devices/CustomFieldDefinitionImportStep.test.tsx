import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const state = vi.hoisted(() => ({
  canManagePartnerWide: undefined as boolean | undefined,
  isPartnerScope: false,
  defaultOwnerScope: 'organization' as 'organization' | 'partner',
}));

const fetchWithAuthMock = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
  useAuthStore: (selector: (s: { user: { canManagePartnerWide?: boolean } }) => unknown) =>
    selector({ user: { canManagePartnerWide: state.canManagePartnerWide } }),
}));

vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({
    isPartnerScope: state.isPartnerScope,
    defaultOwnerScope: state.defaultOwnerScope,
  }),
}));

const showToastMock = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToastMock(...a) }));

import CustomFieldDefinitionImportStep from './CustomFieldDefinitionImportStep';
import { chooseFileByKeyboard, csvFile, loadHiddenClass } from '../shared/form/fileFieldTestKit';
import type { AnnotatedDefinitionRow } from './CustomFieldDefinitionImportStep';

const ORG_ID = '11111111-1111-4111-8111-111111111111';

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

async function uploadCsv(csv: string) {
  const file = new File([csv], 'fields.csv', { type: 'text/csv' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
  fireEvent.change(screen.getByTestId('cf-def-file-input'), { target: { files: [file] } });
  await waitFor(() => expect(screen.getByTestId('cf-def-preview')).toBeInTheDocument());
}

function mockPreview(rows: Partial<AnnotatedDefinitionRow>[]) {
  fetchWithAuthMock.mockImplementationOnce(() =>
    jsonResponse({
      rows: rows.map((r, i) => ({
        index: i,
        fieldKey: 'udf7',
        name: 'udf7',
        type: 'text',
        ownerScope: 'organization',
        organizationId: ORG_ID,
        annotation: 'create',
        existingId: null,
        existingType: null,
        ...r,
      })),
    }),
  );
}

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  showToastMock.mockReset();
  state.canManagePartnerWide = undefined;
  state.isPartnerScope = false;
  state.defaultOwnerScope = 'organization';
});

describe('CustomFieldDefinitionImportStep', () => {
  it('pre-fills each name from sourceLabel so 30 slots are renamed in one grid', async () => {
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot,Label\nudf7,\nudf8,\n');
    expect(screen.getByTestId('cf-def-name-udf7')).toHaveValue('udf7');
    expect(screen.getByTestId('cf-def-source-label-udf7')).toHaveTextContent('udf7');
  });

  it('defaults every field to text so an operator who changes nothing still lands values', async () => {
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    expect(screen.getByTestId('cf-def-type-udf7')).toHaveValue('text');
  });

  it('labels the Type options with the translated type names, not raw enum values', async () => {
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    const labels = Array.from(screen.getByTestId('cf-def-type-udf7').querySelectorAll('option')).map((o) => o.textContent);
    expect(labels).toEqual(['Text', 'Number', 'Yes/No', 'Dropdown', 'Date']);
  });

  it('hides the partner-wide owner option from a user who cannot manage it', async () => {
    state.isPartnerScope = true;
    state.canManagePartnerWide = false;
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    expect(screen.queryByTestId('cf-def-owner-partner')).toBeNull();
  });

  it('defaults ownerScope from useDefaultOwnerScope, not from a local copy of the rule', async () => {
    state.isPartnerScope = true;
    state.canManagePartnerWide = true;
    state.defaultOwnerScope = 'partner';
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    expect(screen.getByTestId('cf-def-owner-partner')).toBeChecked();
  });

  it('sends the preview POST through runAction (fetchWithAuth), naming the selected source', async () => {
    mockPreview([{ index: 0, fieldKey: 'udf7', annotation: 'create' }]);
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const [url, init] = fetchWithAuthMock.mock.calls[0]!;
    expect(url).toBe('/custom-fields/import/preview');
    expect((init as { method: string }).method).toBe('POST');
    const body = JSON.parse((init as { body: string }).body) as { externalSystem: string };
    expect(body.externalSystem).toBe('datto_rmm');
  });

  it('derives a valid fieldKey even from a source label that starts with a digit or is all punctuation', async () => {
    mockPreview([
      { index: 0, fieldKey: 'f_2nd_monitor', name: '2nd Monitor', annotation: 'create' },
      { index: 1, fieldKey: 'f_untitled', name: '###', annotation: 'create' },
    ]);
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\n2nd Monitor\n###\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const [, init] = fetchWithAuthMock.mock.calls[0]!;
    const body = JSON.parse((init as { body: string }).body) as { rows: Array<{ fieldKey: string }> };
    for (const row of body.rows) {
      expect(row.fieldKey).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('splits camelCase source labels into underscore keys (#9679)', async () => {
    mockPreview([{ index: 0, fieldKey: 'backup_plan', name: 'backupPlan' }]);
    render(<CustomFieldDefinitionImportStep source="csv" organizationId={ORG_ID} />);
    await uploadCsv('Key\nbackupPlan\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const [, init] = fetchWithAuthMock.mock.calls[0]!;
    const body = JSON.parse((init as { body: string }).body) as { rows: Array<{ fieldKey: string }> };
    expect(body.rows[0]!.fieldKey).toBe('backup_plan');
  });

  it('guesses each row type from a Type column and keeps the per-row override (#9679)', async () => {
    render(<CustomFieldDefinitionImportStep source="csv" organizationId={ORG_ID} />);
    await uploadCsv('Key,Type\nseats,Number\nactive,Checkbox\nnotes,String\n');
    expect(screen.getByTestId('cf-def-type-seats')).toHaveValue('number');
    expect(screen.getByTestId('cf-def-type-active')).toHaveValue('boolean');
    expect(screen.getByTestId('cf-def-type-notes')).toHaveValue('text');
    fireEvent.change(screen.getByTestId('cf-def-type-seats'), { target: { value: 'date' } });
    expect(screen.getByTestId('cf-def-type-seats')).toHaveValue('date');
  });

  it('surfaces a type-conflict row and excludes it from the commit selection', async () => {
    mockPreview([{ index: 0, fieldKey: 'udf7', annotation: 'type-conflict', existingType: 'text' }]);
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot,Type\nudf7,date\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await waitFor(() => expect(screen.getByTestId('cf-def-annotation-type-conflict')).toBeInTheDocument());
    expect(screen.getByTestId('cf-def-row-0')).toHaveAttribute('aria-disabled', 'true');
  });

  it('names a row whose options cannot be saved, with the reason, and leaves it out', async () => {
    mockPreview([{ index: 0, fieldKey: 'udf7', annotation: 'invalid-options', conflictReason: 'The minimum cannot be larger than the maximum' }]);
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    expect(await screen.findByTestId('cf-def-annotation-invalid-options')).toHaveTextContent('Options cannot be saved');
    expect(screen.getByTestId('cf-def-row-0')).toHaveTextContent('The minimum cannot be larger than the maximum');
    expect(screen.getByTestId('cf-def-row-0')).toHaveAttribute('aria-disabled', 'true');
  });

  it('is skippable when the definitions already exist', async () => {
    mockPreview([{ index: 0, fieldKey: 'udf7', annotation: 'already-exists', existingId: 'def-1', existingType: 'text' }]);
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await waitFor(() => expect(screen.getByTestId('cf-def-skip-to-values')).toBeInTheDocument());
  });

  it('commits through runAction and reports the created count', async () => {
    mockPreview([{ index: 0, fieldKey: 'udf7', annotation: 'create' }]);
    fetchWithAuthMock.mockImplementationOnce(() =>
      jsonResponse({
        created: [{ index: 0, definitionId: 'def-9', fieldKey: 'udf7', ownerScope: 'organization', organizationId: ORG_ID }],
        skipped: [],
        errors: [],
      }),
    );
    const onCommitted = vi.fn();
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} onCommitted={onCommitted} />);
    await uploadCsv('UDF Slot\nudf7\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await waitFor(() => screen.getByTestId('cf-def-commit'));
    fireEvent.click(screen.getByTestId('cf-def-commit'));
    await waitFor(() => expect(onCommitted).toHaveBeenCalled());
    const summary = onCommitted.mock.calls[0]![0];
    expect(summary.created).toHaveLength(1);
  });

  it('surfaces an all-refused commit as an error, not neutral status text', async () => {
    mockPreview([{ index: 0, fieldKey: 'udf7', annotation: 'create' }]);
    fetchWithAuthMock.mockImplementationOnce(() =>
      jsonResponse({
        created: [],
        skipped: [],
        errors: [{ index: 0, fieldKey: 'udf7', error: 'Key already used on the other scope', code: 'key-shadowed' }],
      }),
    );
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await uploadCsv('UDF Slot\nudf7\n');
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await waitFor(() => screen.getByTestId('cf-def-commit'));
    fireEvent.click(screen.getByTestId('cf-def-commit'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('cf-def-summary')).toHaveClass('text-destructive');
    expect(screen.getByTestId('cf-def-errors')).toHaveTextContent('Key already used on the other scope');
  });
});

describe('CustomFieldDefinitionImportStep without a mouse', () => {
  let unload: () => void;
  beforeEach(() => {
    unload = loadHiddenClass();
    fetchWithAuthMock.mockImplementation(() => jsonResponse({ data: [] }));
  });
  afterEach(() => unload());

  it('a file is chosen with the keyboard, and its name is read out', async () => {
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    await chooseFileByKeyboard('cf-def-file-input', csvFile('hostname,udf1\nPC-1,x\n', 'export.csv'));
    expect(await screen.findByTestId('cf-def-preview')).toBeInTheDocument();
    expect(screen.getByText('export.csv').closest('[role="status"]')).toHaveTextContent('Chosen file: export.csv');
  });

  it('takes a dropped file, and refuses one that is no CSV beside the field', async () => {
    render(<CustomFieldDefinitionImportStep source="datto_rmm" organizationId={ORG_ID} />);
    const drop = (file: File) => fireEvent.drop(screen.getByTestId('cf-def-dropzone'), { dataTransfer: { files: [file] } });
    drop(csvFile('PK', 'export.xlsx'));
    expect(await screen.findByTestId('cf-def-file-error')).toHaveTextContent('export.xlsx');
    expect(screen.queryByTestId('cf-def-preview')).toBeNull();
    drop(csvFile('hostname,udf1\nPC-1,x\n', 'export.csv'));
    expect(await screen.findByTestId('cf-def-preview')).toBeInTheDocument();
  });
});
