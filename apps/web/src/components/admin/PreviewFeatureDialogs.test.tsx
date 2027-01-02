import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PREVIEW_REASON_MAX_LENGTH } from '@breeze/shared';
import '../../lib/i18n';
import { SwitchOffPreviewDialog, SwitchOnPreviewDialog } from './PreviewFeatureDialogs';

const feature = {
  name: 'Asset circuits',
  description: 'WAN circuits on devices and network assets, with provider and served sites.',
};

function confirmButton() {
  return screen.getByTestId('preview-dialog-confirm');
}

describe('SwitchOnPreviewDialog', () => {
  it('says what the feature is and that it is an unsupported preview, as a warning', () => {
    render(
      <SwitchOnPreviewDialog open feature={feature} partnerName="Acme MSP" onClose={vi.fn()} onConfirm={vi.fn()} />,
    );
    const body = screen.getByTestId('preview-dialog-body');
    expect(body.textContent).toContain('Asset circuits');
    expect(body.textContent).toContain(feature.description);
    expect(body.textContent).toContain('Acme MSP');
    expect(body.textContent).toContain('Unsupported preview: it may not work and may change');
    expect(confirmButton().className).toContain('bg-warning');
  });

  it('keeps Confirm disabled until the trimmed reason has 10 characters, then sends the trimmed reason', () => {
    const onConfirm = vi.fn();
    render(
      <SwitchOnPreviewDialog open feature={feature} partnerName="Acme MSP" onClose={vi.fn()} onConfirm={onConfirm} />,
    );
    const reason = screen.getByTestId('preview-dialog-reason');
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');

    // Nine characters after trimming: still disabled, and a press does nothing.
    fireEvent.change(reason, { target: { value: '   123456789   ' } });
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(reason, { target: { value: '  Lab tenant  ' } });
    expect(confirmButton().getAttribute('aria-disabled')).toBe('false');
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith('Lab tenant');
  });

  it('caps the reason at the server maximum', () => {
    render(
      <SwitchOnPreviewDialog open feature={feature} partnerName="Acme MSP" onClose={vi.fn()} onConfirm={vi.fn()} />,
    );
    expect(screen.getByTestId('preview-dialog-reason').getAttribute('maxlength')).toBe(String(PREVIEW_REASON_MAX_LENGTH));
  });

  it('starts with an empty reason each time it opens', () => {
    const props = { feature, partnerName: 'Acme MSP', onClose: vi.fn(), onConfirm: vi.fn() };
    const { rerender } = render(<SwitchOnPreviewDialog open {...props} />);
    fireEvent.change(screen.getByTestId('preview-dialog-reason'), { target: { value: 'Lab tenant for circuits' } });
    rerender(<SwitchOnPreviewDialog open={false} {...props} />);
    rerender(<SwitchOnPreviewDialog open {...props} />);
    expect((screen.getByTestId('preview-dialog-reason') as HTMLTextAreaElement).value).toBe('');
  });
});

describe('SwitchOffPreviewDialog', () => {
  it('is destructive and says the data is kept and running work finishes', () => {
    render(
      <SwitchOffPreviewDialog open feature={feature} partnerName="Acme MSP" onClose={vi.fn()} onConfirm={vi.fn()} />,
    );
    const body = screen.getByTestId('preview-dialog-body');
    expect(body.textContent).toContain(
      'The feature disappears for this partner. Its data is kept, and work already running finishes.',
    );
    expect(body.textContent).toContain('Acme MSP');
    expect(confirmButton().className).toContain('bg-destructive');
  });

  it('also requires a reason of 10 characters before Confirm', () => {
    const onConfirm = vi.fn();
    render(
      <SwitchOffPreviewDialog open feature={feature} partnerName="Acme MSP" onClose={vi.fn()} onConfirm={onConfirm} />,
    );
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    fireEvent.change(screen.getByTestId('preview-dialog-reason'), { target: { value: 'Lab finished early' } });
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith('Lab finished early');
  });
});

describe('Preview feature window, with something typed', () => {
  const ways: Array<[string, () => void]> = [
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('preview-dialog-reason'), { key: 'Escape' })],
    ['a click beside the window', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
  ];

  it.each(ways)('%s asks before the text is lost, and No keeps it', async (_way, close) => {
    const onClose = vi.fn();
    render(<SwitchOffPreviewDialog open feature={feature} partnerName="Acme MSP" onClose={onClose} onConfirm={vi.fn()} />);
    fireEvent.change(screen.getByTestId('preview-dialog-reason'), { target: { value: 'Lab finished' } });
    close();
    const question = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(screen.getByTestId('preview-dialog-reason')).toHaveValue('Lab finished');
    close();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(ways)('%s closes at once when nothing was typed', async (_way, close) => {
    const onClose = vi.fn();
    render(<SwitchOffPreviewDialog open feature={feature} partnerName="Acme MSP" onClose={onClose} onConfirm={vi.fn()} />);
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });
});
