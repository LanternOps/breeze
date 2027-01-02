import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ModeChoice from './ModeChoice';

function setup(overrides: Partial<Parameters<typeof ModeChoice>[0]> = {}) {
  const onChange = vi.fn();
  const onActAckChange = vi.fn();
  const props = {
    mode: 'shadow' as const,
    onChange,
    kind: 'triage' as const,
    actSupported: true,
    enteringActMode: false,
    actAck: false,
    onActAckChange,
    actKeysWillBeOmitted: false,
    ...overrides,
  };
  render(<ModeChoice {...props} />);
  return { onChange, onActAckChange };
}

describe('ModeChoice (Task 13, #5051 — extracted from AiAgentForm)', () => {
  it('renders the three-option radiogroup and reports a click as onChange', () => {
    const { onChange } = setup();
    expect(screen.getByTestId('ai-agent-mode-shadow')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));
    expect(onChange).toHaveBeenCalledWith('act');
  });

  it('disables the act card and explains why when actSupported is false', () => {
    setup({ actSupported: false });
    expect(screen.getByTestId('ai-agent-mode-act')).toBeDisabled();
    expect(screen.getByTestId('ai-agent-mode-act-unavailable')).toBeInTheDocument();
  });

  it('shows the act warning only in act mode, and the acknowledgement only when entering it', () => {
    const { rerender } = render(
      <ModeChoice mode="shadow" onChange={vi.fn()} kind="triage" actSupported enteringActMode={false} actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted={false} />,
    );
    expect(screen.queryByTestId('ai-agent-act-warning')).toBeNull();

    rerender(
      <ModeChoice mode="act" onChange={vi.fn()} kind="triage" actSupported enteringActMode={false} actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted={false} />,
    );
    expect(screen.getByTestId('ai-agent-act-warning')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-act-ack')).toBeNull();

    rerender(
      <ModeChoice mode="act" onChange={vi.fn()} kind="triage" actSupported enteringActMode actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted={false} />,
    );
    expect(screen.getByTestId('ai-agent-act-ack')).not.toBeChecked();
  });

  it.each(['triage', 'designer'] as const)('marks the acknowledgement of a %s agent as missing only when asked to, and not once it is given', (kind) => {
    const box = (props: { ackMissing?: boolean; actAck: boolean }) => (
      <ModeChoice mode="act" onChange={vi.fn()} kind={kind} actSupported enteringActMode onActAckChange={vi.fn()} actKeysWillBeOmitted={false} {...props} />
    );
    const { rerender } = render(box({ actAck: false }));
    expect(screen.getByTestId('ai-agent-act-ack')).not.toHaveAttribute('aria-invalid');
    rerender(box({ actAck: false, ackMissing: true }));
    expect(screen.getByTestId('ai-agent-act-ack')).toHaveAttribute('aria-invalid', 'true');
    rerender(box({ actAck: true, ackMissing: true }));
    expect(screen.getByTestId('ai-agent-act-ack')).not.toHaveAttribute('aria-invalid');
  });

  it('resets the acknowledgement (onActAckChange(false)) when leaving act mode', () => {
    const { onActAckChange, onChange } = setup({ mode: 'act', actAck: true });
    fireEvent.click(screen.getByTestId('ai-agent-mode-shadow'));
    expect(onActAckChange).toHaveBeenCalledWith(false);
    expect(onChange).toHaveBeenCalledWith('shadow');
  });

  it('does not touch the acknowledgement when entering act mode', () => {
    const { onActAckChange } = setup({ mode: 'off' });
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));
    expect(onActAckChange).not.toHaveBeenCalled();
  });

  it('mounts the act-keys status region unconditionally, gating only its text', () => {
    const { rerender } = render(
      <ModeChoice mode="shadow" onChange={vi.fn()} kind="triage" actSupported enteringActMode={false} actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted={false} />,
    );
    expect(screen.getByTestId('ai-agent-act-keys-cleared')).toHaveTextContent('');

    rerender(
      <ModeChoice mode="shadow" onChange={vi.fn()} kind="triage" actSupported enteringActMode={false} actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted />,
    );
    expect(screen.getByTestId('ai-agent-act-keys-cleared').textContent).not.toBe('');
  });

  it('moves the roving tab stop and selection with arrow keys, wrapping at both ends', () => {
    const { onChange } = setup({ mode: 'off' });
    const offCard = screen.getByTestId('ai-agent-mode-off');
    fireEvent.keyDown(offCard, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenCalledWith('act'); // wraps backward from the first option
  });

  it('falls back the roving tab stop to the first enabled option when the checked option is itself disabled', () => {
    setup({ mode: 'act', actSupported: false });
    expect(screen.getByTestId('ai-agent-mode-off')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('tabindex', '-1');
  });

  // Moved from AiAgentForm.test.tsx (Task 10, #5051 review): this asserts the
  // component's own layout, not anything specific to the drawer that used to
  // be the only place it was tested through — the guided create flow's
  // PurposeStep renders the identical control.
  it('top-aligns the option cards so the three labels share a baseline', () => {
    // A <button>'s content box is vertically centred by the UA stylesheet, so
    // three cards of unequal height put their labels on three different lines.
    setup();
    for (const mode of ['off', 'shadow', 'act']) {
      const card = screen.getByTestId(`ai-agent-mode-${mode}`);
      expect(card.className).toContain('flex-col');
      expect(card.className).toContain('items-start');
    }
  });

  // #6202: shadow mode still mints real, executable approval cards — an
  // operator misread "shadow" as "observe only" and approved three cards
  // expecting a dry run. The card must say up front that approving runs it.
  it('shows a shadow-mode approval notice only in shadow mode, not off/act', () => {
    const { rerender } = render(
      <ModeChoice mode="off" onChange={vi.fn()} kind="triage" actSupported enteringActMode={false} actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted={false} />,
    );
    expect(screen.queryByTestId('ai-agent-shadow-info')).toBeNull();

    rerender(
      <ModeChoice mode="shadow" onChange={vi.fn()} kind="triage" actSupported enteringActMode={false} actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted={false} />,
    );
    expect(screen.getByTestId('ai-agent-shadow-info')).toHaveTextContent(
      'Proposals land in Action approvals; approving one runs it for real, not a dry run.',
    );

    rerender(
      <ModeChoice mode="act" onChange={vi.fn()} kind="triage" actSupported enteringActMode={false} actAck={false} onActAckChange={vi.fn()} actKeysWillBeOmitted={false} />,
    );
    expect(screen.queryByTestId('ai-agent-shadow-info')).toBeNull();
  });

  // Fleet Designer (W01) — the designer kind is read-only and produces no
  // intents, so `allowedModesForKind('designer')` excludes `shadow`: there is
  // nothing to shadow.
  // #6214: a greyed-out Shadow card read as broken ("shadow is disabled, it
  // doesn't work off, and there's no way to turn it on") — the kind-excluded
  // mode is not offered at all, and act is labelled for what it is.
  it('hides shadow entirely and labels act as On for a designer kind', () => {
    setup({ kind: 'designer', mode: 'off', actSupported: true });
    expect(screen.queryByTestId('ai-agent-mode-shadow')).toBeNull();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    const act = screen.getByTestId('ai-agent-mode-act');
    expect(act).not.toBeDisabled();
    expect(act).toHaveTextContent('On');
    expect(act).toHaveTextContent('Never changes a device');
    expect(screen.queryByTestId('ai-agent-mode-act-unavailable')).toBeNull();
  });

  it('replaces the act warning with the designer note (keeping the acknowledgement) for a designer in act', () => {
    const { onActAckChange } = setup({ kind: 'designer', mode: 'act', enteringActMode: true });
    expect(screen.queryByTestId('ai-agent-act-warning')).toBeNull();
    expect(screen.getByTestId('ai-agent-designer-act-note')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    expect(onActAckChange).toHaveBeenCalledWith(true);
  });

  it('still greys out act (tenant ineligible) for a designer rather than hiding it', () => {
    setup({ kind: 'designer', mode: 'off', actSupported: false });
    expect(screen.getByTestId('ai-agent-mode-act')).toBeDisabled();
    expect(screen.getByTestId('ai-agent-mode-act-unavailable')).toBeInTheDocument();
  });

  it('arrow keys never land on a disabled act card when it is the only other designer option', () => {
    const { onChange } = setup({ kind: 'designer', mode: 'off', actSupported: false });
    fireEvent.keyDown(screen.getByTestId('ai-agent-mode-off'), { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('arrow keys step across only the two offered designer modes', () => {
    const { onChange } = setup({ kind: 'designer', mode: 'off' });
    fireEvent.keyDown(screen.getByTestId('ai-agent-mode-off'), { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('act');
  });
});
