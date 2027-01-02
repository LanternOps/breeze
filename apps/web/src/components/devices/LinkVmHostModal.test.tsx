import { applyLocale } from '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import LinkVmHostModal from './LinkVmHostModal';
import type { Device } from './deviceTypes';

const mk = (id: string, hostname: string): Device => ({
  id,
  hostname,
  os: 'windows',
  osVersion: '2022',
  status: 'online',
  cpuPercent: 0,
  ramPercent: 0,
  lastSeen: '2026-01-01T00:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org',
  siteId: 'site-1',
  siteName: 'Site',
  agentVersion: '1.0.0',
  tags: [],
});

describe('LinkVmHostModal (#2308)', () => {
  const devices = [mk('dev-a', 'hv-01'), mk('dev-b', 'vm-web'), mk('dev-c', 'vm-db')];

  it('disables confirm until a host is picked, then confirms with the picked id', () => {
    const onConfirm = vi.fn();
    render(
      <LinkVmHostModal isOpen devices={devices} onConfirm={onConfirm} onClose={() => {}} />,
    );

    const confirm = screen.getByTestId('vm-host-confirm');
    expect(confirm).toBeDisabled();

    fireEvent.click(screen.getByTestId('vm-host-option-dev-a').querySelector('input')!);
    expect(confirm).not.toBeDisabled();

    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith('dev-a');
  });

  it('lists every selected device as a host option', () => {
    render(
      <LinkVmHostModal isOpen devices={devices} onConfirm={() => {}} onClose={() => {}} />,
    );
    for (const d of devices) {
      expect(screen.getByTestId(`vm-host-option-${d.id}`)).toBeInTheDocument();
    }
  });

  it('cancel closes without confirming', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <LinkVmHostModal isOpen devices={devices} onConfirm={onConfirm} onClose={onClose} />,
    );
    fireEvent.click(screen.getByTestId('vm-host-cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

it('stays open on Escape while its request is under way', async () => {
  const onClose = vi.fn();
  const view = (busy: boolean) => (
    <LinkVmHostModal isOpen devices={[mk('h', 'host'), mk('g', 'guest')]} busy={busy} onConfirm={vi.fn()} onClose={onClose} />
  );
  const { rerender } = render(view(false));
  await userEvent.click(screen.getByTestId('vm-host-option-h'));
  await userEvent.click(screen.getByTestId('vm-host-confirm'));
  rerender(view(true));
  await userEvent.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
});

describe('the words of the window', () => {
  afterEach(async () => { await act(() => applyLocale('en')); });

  it('speaks the language that is applied after it was drawn', async () => {
    const view = (busy: boolean) => (
      <LinkVmHostModal isOpen busy={busy} devices={[mk('h', 'host'), mk('a', 'guest-a'), mk('b', 'guest-b')]} onConfirm={vi.fn()} onClose={vi.fn()} />
    );
    const { rerender } = render(view(false));
    expect(screen.getByRole('heading')).toHaveTextContent('Link as VM host + guests');
    expect(screen.getByTestId('vm-host-modal')).toHaveTextContent('The other 2 devices become guest VMs nested under it in the device list');
    await act(async () => { await applyLocale('de-DE'); });
    expect(screen.getByRole('dialog', { name: 'Als VM-Host + Gäste verknüpfen' })).toBeInTheDocument();
    expect(screen.getByRole('heading')).toHaveTextContent('Als VM-Host + Gäste verknüpfen');
    expect(screen.getByTestId('vm-host-modal')).toHaveTextContent('Die anderen 2 Geräte werden zu Gast-VMs');
    expect(screen.getByTestId('vm-host-cancel')).toHaveTextContent('Abbrechen');
    expect(screen.getByTestId('vm-host-confirm')).toHaveTextContent('Geräte verknüpfen');
    rerender(view(true));
    expect(screen.getByTestId('vm-host-confirm')).toHaveTextContent('Wird verknüpft…');
  });

  it('has a sentence of its own for one guest', () => {
    render(<LinkVmHostModal isOpen devices={[mk('h', 'host'), mk('a', 'guest-a')]} onConfirm={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('vm-host-modal')).toHaveTextContent('The other device becomes a guest VM nested under it');
  });
});
