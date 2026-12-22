import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ComplianceTab from './ComplianceTab';
import { FeatureDirtyReporterContext, FeatureReadOnlyContext } from './featureEditing';

// useFeatureLink wraps the save/remove API calls; stub it so we can assert the
// payload the tab submits without hitting the network.
const saveMock = vi.fn(async () => ({ id: 'link-1' }));
const removeMock = vi.fn(async () => true);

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

const baseProps: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: undefined,
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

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
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: { items: Array<{ name: string }> } }];
    const names = call[1].inlineSettings.items.map((i) => i.name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
  });

  // The name is copied into 200-character compliance state, alert and
  // automation-run columns; the API refuses anything longer.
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
    fireEvent.click(screen.getByRole('button', { name: /Baseline/ }));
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
    fireEvent.click(screen.getByRole('button', { name: /Baseline/ }));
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
      fireEvent.click(screen.getByRole('button', { name: /Baseline/ }));

      const note = screen.getByTestId('compliance-remedy-unavailable');
      expect(note).toHaveTextContent('Contoso Agent');
      expect(note).toHaveTextContent('Not available yet, only reports');

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]!.remediation).toEqual(remediation);
    });

    it('is no longer offered once another remedy is chosen', async () => {
      render(<ComplianceTab {...baseProps} existingLink={stored} />);
      fireEvent.click(screen.getByRole('button', { name: /Baseline/ }));

      fireEvent.click(screen.getByRole('radio', { name: 'None', hidden: true }));
      expect(screen.queryByTestId('compliance-remedy-unavailable')).toBeNull();
      expect(screen.queryByText(/Deploy Software/i)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(savedRules()[0]!.remediation).toEqual({ type: 'none' });
    });
  });
});
