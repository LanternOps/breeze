import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { FlowPrefill } from '@/lib/flowPrefill';
import { FlowPrefillNotice } from './FlowPrefillNotice';

const choice = (type: 'devices' | 'groups', names: string[]): FlowPrefill => ({
  owner: { scope: 'organization', orgId: 'org-1' },
  script: { id: 's1', name: 'Clean temp files' },
  target: { type, items: names.map((name, i) => ({ id: `t${i}`, name })) },
  flowName: 'x',
  from: '/devices',
});
const text = () => screen.getByTestId('flow-prefill-notice').textContent;

describe('FlowPrefillNotice', () => {
  it.each([
    ['devices', ['PC-01'], 'Clean temp files on PC-01.'],
    ['devices', ['PC-01', 'PC-02'], 'Clean temp files on 2 devices.'],
    ['groups', ['Kiosks'], 'Clean temp files on Kiosks.'],
    ['groups', ['Kiosks', 'Servers'], 'Clean temp files on 2 device groups.'],
  ] as const)('names the script and what it runs on (%s %j)', (type, names, expected) => {
    render(<FlowPrefillNotice prefill={choice(type, [...names])} canSave />);
    expect(screen.getByRole('status')).toHaveTextContent(`Filled in from the run dialog: ${expected}`);
  });

  it('says what to do next, and that a run waits for an approval', () => {
    render(<FlowPrefillNotice prefill={choice('devices', ['PC-01'])} canSave />);
    expect(text()).toContain('Choose when it runs, then Save and enable. Nothing runs before that.');
    expect(text()).toContain('approve the script in advance');
  });

  it('says nothing about saving to a person who cannot save', () => {
    render(<FlowPrefillNotice prefill={choice('devices', ['PC-01', 'PC-02'])} canSave={false} />);
    expect(text()).toBe('Filled in from the run dialog: Clean temp files on 2 devices.');
  });

  it('warns about a device that moves only for a list of several devices', () => {
    const moved = 'moves to another organization';
    const { rerender } = render(<FlowPrefillNotice prefill={choice('devices', ['PC-01', 'PC-02'])} canSave />);
    expect(text()).toContain(moved);
    rerender(<FlowPrefillNotice prefill={choice('devices', ['PC-01'])} canSave />);
    expect(text()).not.toContain(moved);
    rerender(<FlowPrefillNotice prefill={choice('groups', ['Kiosks', 'Servers'])} canSave />);
    expect(text()).not.toContain(moved);
  });
});
