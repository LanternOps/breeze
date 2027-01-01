import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import ComplianceTab from './ComplianceTab';
import { FeatureDirtyReporterContext, FeatureReadOnlyContext } from './featureEditing';

// useFeatureLink wraps the save/remove API calls; stub it so we can assert the
// payload the tab submits without hitting the network.
const saveMock = vi.fn(async () => ({ id: 'link-1' }));
const removeMock = vi.fn(async () => true);

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: null,
    clearError: vi.fn(),
  }),
}));

import type { FeatureTabProps } from './types';
import { fetchWithAuth } from '../../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);

const baseProps: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: undefined,
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

/** Gives every required-software rule on screen a name and "any version". */
function completeSoftwareRules() {
  screen.getAllByLabelText('Software Name').forEach((input) => fireEvent.change(input, { target: { value: 'Contoso Agent' } }));
  screen.getAllByLabelText('Operator').forEach((select) => fireEvent.change(select, { target: { value: 'any' } }));
}

describe('ComplianceTab', () => {
  beforeEach(() => {
    saveMock.mockClear();
    removeMock.mockClear();
  });

  // #5080: `featurePolicyId` means a standalone entity id (update ring,
  // backup profile, ...) — Compliance rules are inline settings (per-rule
  // remediation pickers reference scripts/software, not a policy-level
  // entity), so it must never carry the parent CONFIG policy's own id.
  it('sends featurePolicyId: null even when a parent config policy is linked', async () => {
    render(<ComplianceTab {...baseProps} linkedPolicyId="parent-1" />);

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const call = saveMock.mock.calls[0] as unknown as [unknown, { featurePolicyId: string | null }];
    expect(call[1].featurePolicyId).toBeNull();
  });

  it('has no button inside a button; Delete says which rule set and does not open it', () => {
    const items = ['Baseline', 'Extra'].map((name) => ({ name, rules: [{ type: 'disk_space_minimum', minGb: 5 }], enforcementLevel: 'warn', checkIntervalMinutes: 60 }));
    const existingLink = { id: 'link-1', featureType: 'compliance', inlineSettings: { items } } as unknown as FeatureTabProps['existingLink'];
    const { container } = render(<ComplianceTab {...baseProps} existingLink={existingLink} />);
    expect(container.querySelectorAll('button button')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Delete: Baseline' }));
    expect(screen.queryByText('Baseline')).toBeNull();
    expect(screen.getByText('Extra')).toBeInTheDocument();
  });

  // A rule set is identified by (feature link, name) across saves — the
  // evaluator's state and the compliance alert key on it — so two rule sets
  // with one name are refused. The API answers 400; the tab says so first.
  it('refuses to save two rule sets with the same name and says which name', async () => {
    const rule = { type: 'disk_space_minimum', minGb: 5 };
    const existingLink = {
      id: 'link-1',
      featureType: 'compliance',
      inlineSettings: {
        items: [
          { name: 'Baseline', rules: [rule], enforcementLevel: 'warn', checkIntervalMinutes: 60 },
          { name: 'Baseline', rules: [rule], enforcementLevel: 'warn', checkIntervalMinutes: 60 },
        ],
      },
    } as unknown as FeatureTabProps['existingLink'];
    render(<ComplianceTab {...baseProps} existingLink={existingLink} />);

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(await screen.findByText(/More than one rule set is named "Baseline"/)).toBeTruthy();
    expect(saveMock).not.toHaveBeenCalled();
  });

  // The tab's own default name must never be the duplicate: with "Compliance
  // Rule Set 1" deleted and "…2" left, a new set used to be named "…2" again.
  it('names a new rule set so it never repeats a name already in the list', async () => {
    const rule = { type: 'disk_space_minimum', minGb: 5 };
    const existingLink = {
      id: 'link-1',
      featureType: 'compliance',
      inlineSettings: {
        items: [{ name: 'Compliance Rule Set 2', rules: [rule], enforcementLevel: 'warn', checkIntervalMinutes: 60 }],
      },
    } as unknown as FeatureTabProps['existingLink'];
    render(<ComplianceTab {...baseProps} existingLink={existingLink} />);

    fireEvent.click(screen.getByRole('button', { name: /Add Compliance Rule/i }));
    completeSoftwareRules();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: { items: Array<{ name: string }> } }];
    const names = call[1].inlineSettings.items.map((i) => i.name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
  });

  // The name is copied into 200-character compliance state, alert and
  // automation-run columns; the API refuses anything longer.
  it('enforcement and remedy can be chosen with the keyboard, and the count reads as words', () => {
    render(<ComplianceTab {...baseProps} existingLink={{ id: 'link-1', featureType: 'compliance', featurePolicyId: null, inlineSettings: {
      items: [{ name: 'Baseline', rules: [{ type: 'disk_space_minimum', minGb: 5 }], enforcementLevel: 'enforce', checkIntervalMinutes: 60 }],
    } }} />);
    expect(screen.getByText('1 rule')).toBeInTheDocument();
    if (screen.queryAllByRole('radio').length === 0) fireEvent.click(screen.getByText('Baseline'));
    const radios = screen.getAllByRole('radio');
    expect(radios.length).toBeGreaterThanOrEqual(3);
    for (const radio of radios) {
      // `hidden` takes an input out of the tab order.
      expect(radio).not.toHaveClass('hidden');
      expect(radio).toHaveClass('sr-only');
      expect(radio.closest('label')!.className).toContain('has-[:focus-visible]:ring-2');
    }
  });

  it('caps the rule set name input at 200 characters', () => {
    render(<ComplianceTab {...baseProps} />);

    fireEvent.click(screen.getAllByRole('button', { name: /Add Compliance Rule/i })[0]!);

    const input = screen.getByDisplayValue(/Compliance Rule Set/) as HTMLInputElement;
    expect(input.maxLength).toBe(200);
  });

  const twoRules = {
    id: 'link-1',
    featureType: 'compliance',
    inlineSettings: {
      items: [{
        name: 'Baseline',
        rules: [{ type: 'disk_space_minimum', minGb: 5 }, { type: 'disk_space_minimum', minGb: 9 }],
        enforcementLevel: 'warn',
        checkIntervalMinutes: 60,
      }],
    },
  } as unknown as FeatureTabProps['existingLink'];

  it('expanding a rule set does not mark the feature dirty (#12469)', () => {
    const reporter = vi.fn();
    render(
      <FeatureDirtyReporterContext.Provider value={reporter}>
        <ComplianceTab {...baseProps} existingLink={twoRules} />
      </FeatureDirtyReporterContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Baseline/ }));
    expect(screen.getByDisplayValue('Baseline')).toBeTruthy();
    expect(reporter).not.toHaveBeenCalledWith(true);
  });

  it('reordering compliance rules marks the feature dirty (#12469)', () => {
    const reporter = vi.fn();
    const { container } = render(
      <FeatureDirtyReporterContext.Provider value={reporter}>
        <ComplianceTab {...baseProps} existingLink={twoRules} />
      </FeatureDirtyReporterContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Baseline/ }));
    expect(reporter).not.toHaveBeenCalledWith(true);

    const rows = container.querySelectorAll('[draggable="true"]');
    expect(rows.length).toBe(2);
    fireEvent.dragStart(rows[0]!);
    fireEvent.dragOver(rows[1]!);
    fireEvent.drop(rows[1]!);
    expect(reporter).toHaveBeenCalledWith(true);
  });

  it('a read-only viewer can read the compliance rules (#12469)', () => {
    const { container } = render(
      <FeatureReadOnlyContext.Provider value>
        <ComplianceTab {...baseProps} existingLink={twoRules} />
      </FeatureReadOnlyContext.Provider>,
    );
    // No toggle press: the rule set's details are already on screen.
    expect(screen.getByDisplayValue('Baseline')).toBeTruthy();
    expect(container.querySelectorAll('[draggable="true"]').length).toBe(2);
  });

  // Nothing carries out a "Deploy software" remedy, so it is not offered.
  type SavedRule = { type: string; remediation?: unknown };
  const savedRules = () => {
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: { items: Array<{ rules: SavedRule[] }> } }];
    return call[1].inlineSettings.items.flatMap((i) => i.rules);
  };

  it('a new required-software rule defaults to the remedy that only reports, and Deploy Software is not offered', async () => {
    render(<ComplianceTab {...baseProps} />);

    fireEvent.click(screen.getAllByRole('button', { name: /Add Compliance Rule/i })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /Add Rule/i }));
    expect(screen.queryByText(/Deploy Software/i)).toBeNull();
    expect(screen.queryByText(/Select software to deploy/i)).toBeNull();

    completeSoftwareRules();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedRules().map((r) => [r.type, r.remediation])).toEqual([
      ['required_software', { type: 'none' }],
      ['required_software', { type: 'none' }],
    ]);
  });

  describe('a stored Deploy Software remedy', () => {
    const remediation = { type: 'software_deploy', catalogId: 'cat-1', catalogName: 'Contoso Agent', versionId: 'v1' };
    const stored = {
      id: 'link-1',
      featureType: 'compliance',
      inlineSettings: {
        items: [{
          name: 'Baseline',
          rules: [{ type: 'required_software', softwareName: 'Contoso Agent', remediation }],
          enforcementLevel: 'enforce',
          checkIntervalMinutes: 60,
        }],
      },
    } as unknown as FeatureTabProps['existingLink'];

    it('says that it only reports, and is saved unchanged', async () => {
      render(<ComplianceTab {...baseProps} existingLink={stored} />);
      fireEvent.click(screen.getByRole('button', { name: /^Baseline/ }));

      const note = screen.getByTestId('compliance-remedy-unavailable');
      expect(note).toHaveTextContent('Contoso Agent');
      expect(note).toHaveTextContent('Not available yet, only reports');

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]!.remediation).toEqual(remediation);
    });

    it('is no longer offered once another remedy is chosen', async () => {
      render(<ComplianceTab {...baseProps} existingLink={stored} />);
      fireEvent.click(screen.getByRole('button', { name: /^Baseline/ }));

      fireEvent.click(screen.getByRole('radio', { name: 'None', hidden: true }));
      expect(screen.queryByTestId('compliance-remedy-unavailable')).toBeNull();
      expect(screen.queryByText(/Deploy Software/i)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]!.remediation).toEqual({ type: 'none' });
    });
  });

  describe('a stored remediation script without a name', () => {
    const remediation = { type: 'script', scriptId: 's9' };
    const open = () => {
      const existingLink = {
        id: 'link-1', featureType: 'compliance',
        inlineSettings: { items: [{ name: 'Baseline', rules: [{ type: 'disk_space_minimum', minGb: 5, remediation }], enforcementLevel: 'enforce', checkIntervalMinutes: 60 }] },
      } as unknown as FeatureTabProps['existingLink'];
      render(<ComplianceTab {...baseProps} existingLink={existingLink} />);
      fireEvent.click(screen.getByRole('button', { name: /^Baseline/ }));
    };
    const answer = (status: number, payload: unknown) =>
      fetchMock.mockResolvedValue({ ok: status < 400, status, json: async () => payload } as unknown as Response);

    it.each([
      [200, { id: 's9', name: 'Free disk space' }, 'Free disk space'],
      [404, {}, 'Stored choice, not in this list'],
      [500, {}, 'Stored choice, its name could not be read'],
    ])('with answer %i is shown as stored, never as unset, and kept', async (status, payload, text) => {
      answer(status, payload);
      open();
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.queryByText(/Select a remediation script/i)).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith('/scripts/s9');

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]!.remediation).toEqual(remediation);
    });
  });

  describe('a rule that can only fail', () => {
    const link = (rule: Record<string, unknown>) => ({
      id: 'link-1',
      featureType: 'compliance',
      inlineSettings: { items: [{ name: 'Baseline', rules: [rule], enforcementLevel: 'warn', checkIntervalMinutes: 60 }] },
    }) as unknown as FeatureTabProps['existingLink'];
    const open = (rule: Record<string, unknown>) => {
      render(<ComplianceTab {...baseProps} existingLink={link(rule)} />);
      fireEvent.click(screen.getByRole('button', { name: /^Baseline/ }));
    };
    const addNew = (type?: string) => {
      render(<ComplianceTab {...baseProps} />);
      fireEvent.click(screen.getAllByRole('button', { name: /Add Compliance Rule/i })[0]!);
      if (type) fireEvent.change(screen.getByLabelText('Rule Type'), { target: { value: type } });
    };
    const save = () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    it('saves the 10 GB it shows for a new disk space rule', async () => {
      addNew('disk_space_minimum');
      expect(screen.getByLabelText('Minimum GB')).toHaveValue(10);
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]).toMatchObject({ type: 'disk_space_minimum', minGb: 10 });
    });

    it('shows a stored disk space rule without a value as empty and asks for it', () => {
      open({ type: 'disk_space_minimum' });
      expect(screen.getByLabelText('Minimum GB')).toHaveValue(null);
      save();
      expect(saveMock).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Minimum GB')).toHaveAccessibleDescription(/enter a number/i);
    });

    it('shows the value the server reads from the older disk space field, and lets it be cleared', () => {
      open({ type: 'disk_space_minimum', diskSpaceGB: 25 });
      expect(screen.getByLabelText('Minimum GB')).toHaveValue(25);
      fireEvent.change(screen.getByLabelText('Minimum GB'), { target: { value: '' } });
      expect(screen.getByLabelText('Minimum GB')).toHaveValue(null);
    });

    it('asks a required-software rule for its version or for "any version"', async () => {
      addNew();
      fireEvent.change(screen.getByLabelText('Software Name'), { target: { value: 'Contoso Agent' } });
      save();
      expect(saveMock).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Version')).toHaveAccessibleDescription(/version, or choose .Any version./i);

      fireEvent.change(screen.getByLabelText('Operator'), { target: { value: 'any' } });
      expect(screen.getByLabelText('Version')).toBeDisabled();
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]).toMatchObject({ softwareName: 'Contoso Agent', versionOperator: 'any', softwareVersion: '' });
    });

    it('does not offer "above" a version, which the check reads as "at least"', () => {
      open({ type: 'required_software', softwareName: 'Contoso Agent' });
      const offered = [...screen.getByLabelText<HTMLSelectElement>('Operator').options].map((o) => o.value);
      expect(offered).toEqual(['any', 'eq', 'gte', 'lte']);
    });

    it('shows a stored rule without an operator as "any version", which is how it is checked', () => {
      open({ type: 'required_software', softwareName: 'Contoso Agent' });
      expect(screen.getByLabelText<HTMLSelectElement>('Operator').selectedOptions[0]!.textContent).toBe('Any version');
    });

    it.each([
      ['minimum', 'gte'],
      ['exact', 'eq'],
      ['maximum', 'lte'],
      ['GTE', 'gte'],
      // The check treats "above" as "at least": the form says what is checked.
      ['gt', 'gte'],
    ])('shows the stored operator "%s" as what it means and keeps it', async (stored, shown) => {
      open({ type: 'required_software', softwareName: 'Contoso Agent', softwareVersion: '2', versionOperator: stored });
      expect(screen.getByLabelText('Operator')).toHaveValue(shown);
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]).toMatchObject({ versionOperator: stored, softwareVersion: '2' });
    });

    it.each([
      ['prohibited_software', ['Software Name']],
      ['registry_check', ['Registry Path', 'Value Name']],
      ['config_check', ['File Path', 'Key']],
    ])('asks a %s rule for the fields it cannot do without', (type, labels) => {
      open({ type });
      save();
      expect(saveMock).not.toHaveBeenCalled();
      for (const label of labels) {
        expect(screen.getByLabelText(label)).toHaveAccessibleDescription(/fails on every device/i);
        expect(screen.getByLabelText(label)).toBeInvalid();
        fireEvent.change(screen.getByLabelText(label), { target: { value: 'x' } });
        expect(screen.getByLabelText(label)).not.toBeInvalid();
      }
      expect(screen.queryByText(/marked fields/i)).toBeNull();
    });

    it.each([
      [{ type: 'disk_space_minimum', minGb: 0 }, 0],
      [{ type: 'disk_space_minimum', minGb: null, diskSpaceGB: 20 }, 20],
      [{ type: 'disk_space_minimum', minGb: 10, diskSpaceGB: 0 }, 10],
      [{ type: 'disk_space_minimum', minGb: '20' }, 20],
    ])('shows and keeps %j, which the server can pass', async (rule, shown) => {
      open(rule);
      expect(screen.getByLabelText('Minimum GB')).toHaveValue(shown);
      fireEvent.change(screen.getByLabelText('Description (optional)'), { target: { value: 'note' } });
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]).toEqual({ ...rule, description: 'note' });
    });

    const complete = { type: 'os_version', osType: 'any' };
    const sets = (...rules: unknown[][]) => ({
      id: 'link-1',
      featureType: 'compliance',
      inlineSettings: { items: rules.map((r, i) => ({ name: `Set ${i + 1}`, rules: r, enforcementLevel: 'warn', checkIntervalMinutes: 60 })) },
    }) as unknown as FeatureTabProps['existingLink'];
    const later = () => act(() => new Promise<void>((r) => setTimeout(r, 80)));

    it('leads to the field of the rule, also far down in a folded set, at every Save', async () => {
      render(<ComplianceTab {...baseProps} existingLink={sets([complete], [complete, complete, { type: 'registry_check', registryPath: 'HKLM' }])} />);
      save();
      await later();
      const field = screen.getByLabelText('Value Name');
      expect(field).toHaveFocus();
      expect(screen.getByTestId('save-blocked-hint')).toHaveTextContent(/^Not saved: Enter a value/);
      expect(screen.getByTestId('feature-tab-error')).toHaveTextContent('Set 2');

      // Again with the focus elsewhere, and again with the set folded.
      act(() => field.blur());
      save();
      await later();
      expect(screen.getByLabelText('Value Name')).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: /^Set 2/ }));
      expect(screen.queryByLabelText('Value Name')).toBeNull();
      save();
      await later();
      expect(screen.getByLabelText('Value Name')).toHaveFocus();
      expect(saveMock).not.toHaveBeenCalled();
    });

    it('marks every folded set that has an incomplete rule, and only those', async () => {
      render(<ComplianceTab {...baseProps} existingLink={sets([{ type: 'config_check' }], [complete], [{ type: 'disk_space_minimum' }])} />);
      const header = (n: number) => screen.getByRole('button', { name: new RegExp(`^Set ${n}`) });
      expect(header(3)).not.toHaveTextContent('Incomplete');
      save();
      await later();
      expect(header(1)).toHaveTextContent('Incomplete');
      expect(header(2)).not.toHaveTextContent('Incomplete');
      expect(header(3)).toHaveTextContent('Incomplete');
    });

    it('still puts the focus on the name of a set that the person opens', async () => {
      render(<ComplianceTab {...baseProps} existingLink={sets([complete])} />);
      fireEvent.click(screen.getByRole('button', { name: /^Set 1/ }));
      await later();
      expect(screen.getByDisplayValue('Set 1')).toHaveFocus();
    });

    it('says "Not saved" once', async () => {
      render(<ComplianceTab {...baseProps} existingLink={sets([{ type: 'config_check' }])} />);
      save();
      await later();
      expect(screen.getByTestId('feature-tab-error')).not.toHaveTextContent(/not saved/i);
    });

    it('opens with an entry that is no rule, and keeps it in its place on save', async () => {
      const stored = [null, { type: 'disk_space_minimum', minGb: 5 }, null, 'x'];
      render(<ComplianceTab {...baseProps} existingLink={sets(stored)} />);
      expect(screen.getByRole('button', { name: /^Set 1/ })).toHaveTextContent(/1\s*rule(?!s)/);
      fireEvent.click(screen.getByRole('button', { name: /^Set 1/ }));
      expect(screen.getAllByLabelText('Rule Type')).toHaveLength(1);
      fireEvent.change(screen.getByLabelText('Minimum GB'), { target: { value: '7' } });
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()).toEqual([null, { type: 'disk_space_minimum', minGb: 7 }, null, 'x']);
    });

    it('does not let the last rule be deleted when only such entries would stay', () => {
      const removable = (...rules: unknown[]) => {
        const { container, unmount } = render(<ComplianceTab {...baseProps} existingLink={sets(rules)} />);
        fireEvent.click(screen.getByRole('button', { name: /^Set 1/ }));
        const enabled = !container.querySelector<HTMLButtonElement>('[draggable] > div > button:last-child')!.disabled;
        unmount();
        return enabled;
      };
      expect(removable(complete, complete)).toBe(true);
      expect(removable(null, complete)).toBe(false);
    });

    it.each([
      [{ type: 'config_file_check', name: 'x' }, 'Rule Type', 'config_file_check'],
      [{ description: 'no type' }, 'Rule Type', '–'],
      [{ type: 'os_version', osType: 'Darwin' }, 'OS Type', 'darwin'],
    ])('shows %j as it is stored, not as another choice, and keeps it', async (rule, label, shown) => {
      open(rule);
      const select = screen.getByLabelText<HTMLSelectElement>(label);
      expect(select.selectedOptions[0]!.textContent).toBe(shown);
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]).toEqual(rule);
    });

    it('gives the older script of a set to its first real rule', async () => {
      const link = sets([null, complete]);
      (link!.inlineSettings as { items: Record<string, unknown>[] }).items[0]!.remediationScriptId = 's1';
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 's1', name: 'Fix' }) } as unknown as Response);
      render(<ComplianceTab {...baseProps} existingLink={link} />);
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()).toEqual([null, { ...complete, remediation: { type: 'script', scriptId: 's1' } }]);
    });

    it('reads the name of a script once for all rules that run it', async () => {
      fetchMock.mockReset();
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 's1', name: 'Fix' }) } as unknown as Response);
      const rule = { ...complete, remediation: { type: 'script', scriptId: 's1' } };
      render(<ComplianceTab {...baseProps} existingLink={sets([rule, rule, rule])} />);
      fireEvent.click(screen.getByRole('button', { name: /^Set 1/ }));
      expect(await screen.findAllByText('Fix')).toHaveLength(3);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('opens the rule set that holds the incomplete rule', () => {
      render(<ComplianceTab {...baseProps} existingLink={link({ type: 'config_check' })} />);
      save();
      expect(screen.getByLabelText('File Path')).toBeInvalid();
      expect(screen.getByText(/marked fields/i)).toBeInTheDocument();
    });
  });
});

describe('ComplianceTab — Run Script', () => {
  const linkWith = (remediation: unknown, enforcementLevel = 'enforce') => ({
    id: 'link-1',
    featureType: 'compliance',
    inlineSettings: { items: [{
      name: 'Baseline', enforcementLevel, checkIntervalMinutes: 60,
      rules: [{ type: 'disk_space_minimum', minGb: 5, remediation }],
    }] },
  }) as unknown as FeatureTabProps['existingLink'];
  const pressSave = () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
  const PROBLEM = 'Choose a script, or choose “None”.';

  beforeEach(() => {
    saveMock.mockClear();
  });

  it('is refused without a script, with the reason beside the field', async () => {
    render(<ComplianceTab {...baseProps} existingLink={linkWith({ type: 'script', scriptId: '' })} />);
    pressSave();

    const problem = await screen.findByText(PROBLEM, { selector: '[data-field-error]' });
    expect(saveMock).not.toHaveBeenCalled();
    // Such a rule can still pass on a device, so the message does not say that it fails.
    expect(screen.getByText('A rule in “Baseline” lacks what it needs. Complete the marked fields.')).toBeVisible();
    // The set was folded: Save opened it, and the picker names the reason.
    expect(screen.getByRole('button', { name: 'Select a remediation script...' })).toHaveAccessibleDescription(PROBLEM);
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Run Script' })).toHaveFocus());
    expect(problem).toBeVisible();

    fireEvent.click(screen.getByRole('radio', { name: 'None' }));
    expect(screen.queryByText(PROBLEM)).toBeNull();
    pressSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
  });

  it('says under the picker when the script runs', () => {
    render(<ComplianceTab {...baseProps} existingLink={linkWith({ type: 'script', scriptId: 's-1', scriptName: 'Fix it' })} />);
    fireEvent.click(screen.getByText('Baseline'));
    const condition = screen.getByTestId('compliance-script-condition');
    expect(condition).toHaveTextContent('The script runs only if this rule set is on “Enforce” and a job that is switched on');
    expect(condition).toHaveTextContent('Flows and the automations of a configuration policy do not count.');

    fireEvent.click(screen.getByRole('radio', { name: 'None' }));
    expect(screen.queryByTestId('compliance-script-condition')).toBeNull();
  });

  it.each(['Prohibited Software', 'Registry Check', 'Config File Check'])(
    'does not choose Run Script for the person when the rule becomes a %s',
    (type) => {
      render(<ComplianceTab {...baseProps} existingLink={linkWith({ type: 'none' })} />);
      fireEvent.click(screen.getByText('Baseline'));
      const select = screen.getByLabelText('Rule Type') as HTMLSelectElement;
      const option = [...select.options].find((o) => o.textContent === type)!;
      fireEvent.change(select, { target: { value: option.value } });
      expect(screen.getByRole('radio', { name: 'None' })).toBeChecked();
    },
  );

  it('keeps Run Script when the person chose it before the type of the rule', () => {
    render(<ComplianceTab {...baseProps} existingLink={linkWith({ type: 'none' })} />);
    fireEvent.click(screen.getByText('Baseline'));
    fireEvent.click(screen.getByRole('radio', { name: 'Run Script' }));
    fireEvent.change(screen.getByLabelText('Rule Type'), { target: { value: 'os_version' } });
    expect(screen.getByRole('radio', { name: 'Run Script' })).toBeChecked();
  });
});
