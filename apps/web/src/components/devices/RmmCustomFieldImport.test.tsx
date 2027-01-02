import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

type MockCommitSummary = { created: unknown[]; errors: unknown[] };

vi.mock('./CustomFieldDefinitionImportStep', async () => {
  const { useUnsavedForm } = await import('../settings/unsavedForms');
  return { default: function MockDefinitionsStep({
    onSkipToValues,
    onCommitted,
    onBusyChange,
  }: {
    onSkipToValues?: () => void;
    onCommitted?: (summary: MockCommitSummary) => void;
    onBusyChange?: (busy: boolean) => void;
  }) {
    const [typed, setTyped] = useState('');
    useUnsavedForm(typed !== '');
    return (
    <div data-testid="mock-definitions-step">
      <input data-testid="mock-name" value={typed} onChange={(e) => setTyped(e.target.value)} />
      <button type="button" data-testid="mock-importing" onClick={() => onBusyChange?.(true)}>importing</button>
      <button type="button" data-testid="mock-imported" onClick={() => onBusyChange?.(false)}>imported</button>
      <button type="button" data-testid="mock-skip-to-values" onClick={onSkipToValues}>
        skip
      </button>
      <button
        type="button"
        data-testid="mock-commit-success"
        onClick={() => onCommitted?.({ created: [{ id: 'def-1' }], errors: [] })}
      >
        commit success
      </button>
      <button
        type="button"
        data-testid="mock-commit-all-refused"
        onClick={() => onCommitted?.({ created: [], errors: [{ code: 'type-conflict' }] })}
      >
        commit all-refused
      </button>
    </div>
    );
  } };
});

vi.mock('./CustomFieldValueImportStep', async () => {
  const { useUnsavedForm } = await import('../settings/unsavedForms');
  return { default: function MockValuesStep() {
    const [mapping, setMapping] = useState('');
    useUnsavedForm(mapping !== '');
    return <div data-testid="mock-values-step"><input data-testid="mock-mapping" value={mapping} onChange={(e) => setMapping(e.target.value)} /></div>;
  } };
});

const limit = vi.hoisted(() => ({ now: 'none' }));
vi.mock('../../lib/siteLimit', () => ({ useSiteLimit: () => limit.now }));

import RmmCustomFieldImport from './RmmCustomFieldImport';

beforeEach(() => {
  limit.now = 'none';
  window.location.hash = '';
});

afterEach(() => {
  window.location.hash = '';
});

describe('RmmCustomFieldImport', () => {
  it('a person limited to some sites cannot create fields, is told why, and goes on to the values from the chosen source', () => {
    limit.now = 'limited';
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    expect(screen.queryByTestId('mock-definitions-step')).toBeNull();
    expect(screen.getByTestId('rmm-import-definitions-locked')).toHaveTextContent('Values for a field that does not exist are left out.');
    fireEvent.change(screen.getByTestId('rmm-import-source'), { target: { value: 'ninjaone' } });
    fireEvent.click(screen.getByTestId('rmm-import-to-values'));
    expect(screen.getByTestId('mock-values-step')).toBeInTheDocument();
    expect(window.location.hash).toBe('#import-values');
  });

  it('typed field definitions go with their question when the limit becomes known, and closing asks nothing', async () => {
    const onClose = vi.fn();
    const { rerender } = render(<RmmCustomFieldImport organizationId="org-1" onClose={onClose} />);
    fireEvent.change(screen.getByTestId('mock-name'), { target: { value: 'typed' } });
    fireEvent.click(screen.getByTestId('rmm-import-close'));
    expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
    limit.now = 'limited';
    rerender(<RmmCustomFieldImport organizationId="org-1" onClose={onClose} />);
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('rmm-import-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('opens on the definitions step by default', () => {
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    expect(screen.getByTestId('mock-definitions-step')).toBeInTheDocument();
  });

  it('picks up an existing #import-values hash on mount', () => {
    window.location.hash = 'import-values';
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    expect(screen.getByTestId('mock-values-step')).toBeInTheDocument();
  });

  it('writes the hash, never a query param, when advancing steps', () => {
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('mock-skip-to-values'));
    expect(window.location.hash).toBe('#import-values');
    expect(window.location.search).toBe('');
    expect(screen.getByTestId('mock-values-step')).toBeInTheDocument();
  });

  it('calls onClose from the close button', () => {
    const onClose = vi.fn();
    render(<RmmCustomFieldImport organizationId="org-1" onClose={onClose} />);
    fireEvent.click(screen.getByTestId('rmm-import-close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('advances to the values step after a definitions commit that created something', () => {
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('mock-commit-success'));
    expect(screen.getByTestId('mock-values-step')).toBeInTheDocument();
    expect(window.location.hash).toBe('#import-values');
  });

  it('stays on the definitions step when every row was refused, so the operator can fix the file', () => {
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('mock-commit-all-refused'));
    expect(screen.getByTestId('mock-definitions-step')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-values-step')).toBeNull();
  });
});

describe('the import window', () => {
  const type = (testId: string) => fireEvent.change(screen.getByTestId(testId), { target: { value: 'Asset owner' } });
  const question = () => screen.queryByTestId('settings-discard-dialog');

  it('takes the focus, closes with Escape and gives the focus back', async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Import</button>
          {open && <RmmCustomFieldImport organizationId="org-1" onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<Page />);
    const opener = screen.getByRole('button', { name: 'Import' });
    opener.focus();
    fireEvent.click(opener);
    const window_ = screen.getByRole('dialog', { name: 'Import from another RMM' });
    await waitFor(() => expect(window_).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it.each(['Escape', 'the X'])('asks before %s throws away what was typed', (way) => {
    const onClose = vi.fn();
    render(<RmmCustomFieldImport organizationId="org-1" onClose={onClose} />);
    type('mock-name');
    if (way === 'Escape') fireEvent.keyDown(screen.getByTestId('mock-name'), { key: 'Escape' });
    else fireEvent.click(screen.getByTestId('rmm-import-close'));
    expect(question()).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('mock-name')).toHaveValue('Asset owner');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks before going back to the first step loses the mapping', () => {
    window.location.hash = 'import-values';
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    type('mock-mapping');
    fireEvent.click(screen.getByTestId('rmm-import-back-to-definitions'));
    expect(question()).toBeInTheDocument();
    expect(screen.getByTestId('mock-mapping')).toHaveValue('Asset owner');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(screen.getByTestId('mock-definitions-step')).toBeInTheDocument();
  });

  it('asks before the Back button of the browser loses what was typed', async () => {
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('mock-skip-to-values'));
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    type('mock-mapping');
    await act(async () => { window.history.back(); await new Promise((done) => setTimeout(done, 50)); });
    expect(question()).toBeInTheDocument();
    expect(screen.getByTestId('mock-mapping')).toHaveValue('Asset owner');
  });

  it('does not ask when an import leads on to the next step', async () => {
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    type('mock-name');
    fireEvent.click(screen.getByTestId('mock-commit-success'));
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.getByTestId('mock-values-step')).toBeInTheDocument();
    expect(question()).toBeNull();
  });

  it('asks on a later way forward by the browser too', async () => {
    const settle = (act_: () => void) => act(async () => { act_(); await new Promise((done) => setTimeout(done, 50)); });
    render(<RmmCustomFieldImport organizationId="org-1" onClose={vi.fn()} />);
    await settle(() => fireEvent.click(screen.getByTestId('mock-commit-success')));
    await settle(() => window.history.back());
    type('mock-name');
    await settle(() => window.history.forward());
    expect(question()).toBeInTheDocument();
    expect(screen.getByTestId('mock-name')).toHaveValue('Asset owner');
  });

  it('stays open while an import is written', () => {
    const onClose = vi.fn();
    render(<RmmCustomFieldImport organizationId="org-1" onClose={onClose} />);
    fireEvent.click(screen.getByTestId('mock-importing'));
    fireEvent.keyDown(screen.getByTestId('mock-name'), { key: 'Escape' });
    expect(screen.getByTestId('rmm-import-close')).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('mock-imported'));
    fireEvent.keyDown(screen.getByTestId('mock-name'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
