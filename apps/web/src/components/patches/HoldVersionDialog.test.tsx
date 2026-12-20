import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import HoldVersionDialog from './HoldVersionDialog';

const fill = (pkg: string, version: string, note = '') => {
  fireEvent.change(screen.getByTestId('hold-version-package'), { target: { value: pkg } });
  fireEvent.change(screen.getByTestId('hold-version-version'), { target: { value: version } });
  if (note) fireEvent.change(screen.getByTestId('hold-version-note'), { target: { value: note } });
};

describe('HoldVersionDialog', () => {
  it('submits the trimmed package, version and note', () => {
    const onSubmit = vi.fn();
    render(<HoldVersionDialog open busy={false} onClose={vi.fn()} onSubmit={onSubmit} />);
    fill(' Git.Git ', ' 2.50.0 ', ' bad ');
    fireEvent.click(screen.getByTestId('hold-version-submit'));
    expect(onSubmit).toHaveBeenCalledWith({ packageId: 'Git.Git', version: '2.50.0', note: 'bad' });
  });

  it('omits an empty note', () => {
    const onSubmit = vi.fn();
    render(<HoldVersionDialog open busy={false} onClose={vi.fn()} onSubmit={onSubmit} />);
    fill('Git.Git', '2.50.0');
    fireEvent.click(screen.getByTestId('hold-version-submit'));
    expect(onSubmit).toHaveBeenCalledWith({ packageId: 'Git.Git', version: '2.50.0', note: undefined });
  });

  it.each([
    ['an empty version', 'Git.Git', '', 'hold-version-version-error'],
    ['a version with a space', 'Git.Git', '1.0 beta', 'hold-version-version-error'],
    ['a version with a leading dash', 'Git.Git', '-1.0', 'hold-version-version-error'],
    ['an empty package id', '', '1.0', 'hold-version-package-error'],
    ['a package id with a space', 'a b', '1.0', 'hold-version-package-error'],
  ])('refuses %s without calling onSubmit', (_l, pkg, version, errorId) => {
    const onSubmit = vi.fn();
    render(<HoldVersionDialog open busy={false} onClose={vi.fn()} onSubmit={onSubmit} />);
    fill(pkg, version);
    fireEvent.click(screen.getByTestId('hold-version-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId(errorId)).toBeTruthy();
  });

  it('caps the note at 200 characters', () => {
    render(<HoldVersionDialog open busy={false} onClose={vi.fn()} onSubmit={vi.fn()} />);
    expect(screen.getByTestId('hold-version-note')).toHaveAttribute('maxlength', '200');
  });

  it('disables submit while busy', () => {
    render(<HoldVersionDialog open busy onClose={vi.fn()} onSubmit={vi.fn()} />);
    expect(screen.getByTestId('hold-version-submit')).toBeDisabled();
  });

  it('says what the hold does', () => {
    render(<HoldVersionDialog open busy={false} onClose={vi.fn()} onSubmit={vi.fn()} />);
    expect(screen.getByTestId('hold-version-explain').textContent).toMatch(/every organization/i);
  });
});
