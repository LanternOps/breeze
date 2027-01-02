import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { sourceFilesOf } from '../../testUtils/fixedColours';
import { contrastOf } from '../../testUtils/themeContrast';
import { Switch } from './Switch';

describe('Switch', () => {
  it('Switch renders role=switch with aria-checked and calls onToggle; disabled does not', () => {
    const onToggle = vi.fn();
    const { rerender } = render(<Switch checked onToggle={onToggle} testId="sw" ariaLabel="Enable thing" />);

    const sw = screen.getByRole('switch', { name: 'Enable thing' });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    expect(sw).toHaveAttribute('data-testid', 'sw');
    fireEvent.click(sw);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<Switch checked={false} onToggle={onToggle} testId="sw" ariaLabel="Enable thing" />);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('switch'));
    expect(onToggle).toHaveBeenCalledTimes(2);

    const onDisabledToggle = vi.fn();
    rerender(<Switch checked={false} onToggle={onDisabledToggle} testId="sw" ariaLabel="Enable thing" disabled />);
    const disabledSw = screen.getByRole('switch');
    expect(disabledSw).toBeDisabled();
    fireEvent.click(disabledSw);
    expect(onDisabledToggle).not.toHaveBeenCalled();
  });

  it('a switch that is off for now keeps the focus, says so, and a press does nothing', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const { rerender } = render(<Switch checked onToggle={onToggle} ariaLabel="Night mode" />);
    const box = screen.getByRole('switch', { name: 'Night mode' });
    expect(box).not.toHaveAttribute('aria-disabled');
    await user.tab();
    expect(box).toHaveFocus();

    rerender(<Switch checked onToggle={onToggle} ariaLabel="Night mode" ariaDisabled />);
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(box).toHaveClass('cursor-not-allowed', 'opacity-50');
    await user.keyboard('{Enter} ');
    await user.click(box);
    expect(onToggle).not.toHaveBeenCalled();

    box.blur();
    await user.tab();
    expect(box).toHaveFocus();
  });

  it('takes its name and its hint from the page, and shows where the keyboard is', () => {
    render(
      <>
        <span id="name">Share the page</span>
        <span id="hint">For everybody</span>
        <Switch checked onToggle={() => {}} labelledBy="name" describedBy="hint" ariaLabel="not this" className="opacity-100" />
      </>,
    );
    const box = screen.getByRole('switch', { name: 'Share the page' });
    expect(box).toHaveAccessibleDescription('For everybody');
    expect(box).not.toHaveAttribute('aria-label');
    expect(box).toHaveClass('focus-visible:ring-2', 'shrink-0', 'h-6', 'w-11', 'opacity-100');
  });

  it.each(['primary', 'danger'] as const)('the knob is seen on its track in both themes, on and off: %s', (tone) => {
    for (const checked of [true, false]) {
      const { unmount } = render(<Switch checked={checked} onToggle={() => {}} ariaLabel="x" tone={tone} />);
      const box = screen.getByRole('switch');
      const knob = box.firstElementChild!;
      for (const theme of ['light', 'dark'] as const) {
        expect(contrastOf(theme, knob.className, [box.className]), `${theme}, checked ${checked}`).toBeGreaterThanOrEqual(3);
      }
      unmount();
    }
  });

  it('only "danger" is red', () => {
    const { rerender } = render(<Switch checked onToggle={() => {}} ariaLabel="x" />);
    expect(screen.getByRole('switch')).toHaveClass('bg-primary');
    rerender(<Switch checked onToggle={() => {}} ariaLabel="x" tone="danger" />);
    expect(screen.getByRole('switch')).toHaveClass('bg-destructive');
  });

  /** Files that still draw a switch of their own. Only ever take one out. */
  const OWN_SWITCH = [
    'configurationPolicies/featureTabs/MonitorsTab.tsx',
    'configurationPolicies/featureTabs/PatchTab.tsx',
    'configurationPolicies/featureTabs/RemoteAccessTab.tsx',
    'peripherals/PeripheralPolicyForm.tsx',
    'settings/AiAgentSchedulesSection.tsx',
  ];
  it('no other file draws a switch by hand', () => {
    const components = join(import.meta.dirname, '..');
    expect(sourceFilesOf(components).filter((file) =>
      file !== 'shared/Switch.tsx' && /\bh-6 w-11\b/.test(readFileSync(join(components, file), 'utf8')))).toEqual(OWN_SWITCH);
  });
});
