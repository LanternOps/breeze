/** Help is a page in a frame: a press into it does not reach Breeze, only the focus goes there. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (orig) => ({
  ...(await orig<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ notifications: [], data: [] }) })),
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn(), unsubscribe: vi.fn() }) }));

import NotificationCenter from './NotificationCenter';
import { Bell } from 'lucide-react';
import RailSectionFlyout from './RailSectionFlyout';
import { WispPopover } from '../wisp/WispPopover';

const pressIntoHelp = () => act(async () => {
  screen.getByTitle('Help').focus();
  window.dispatchEvent(new Event('blur'));
  await new Promise((done) => { setTimeout(done, 5); });
});

const PANELS: [string, RegExp, React.ReactNode][] = [
  ['the notifications', /notifications/i, <NotificationCenter />],
  ['a section of the narrow menu', /security/i, <RailSectionFlyout sectionId="security" label="Security" icon={Bell} active={false} renderLinks={() => <a href="/security">Overview</a>} />],
  ['a panel of Wisp', /spend/i, <WispPopover label="Spend" trigger="Spend" triggerClassName="" panelClassName="">Today</WispPopover>],
];

describe('a press into Help closes', () => {
  beforeEach(() => { localStorage.clear(); });
  it.each(PANELS)('%s', async (_what, name, panel) => {
    render(<>{panel}<iframe title="Help" /></>);
    const button = screen.getAllByRole('button', { name })[0]!;
    // Without the focus on the button: Safari gives it none.
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    await pressIntoHelp();
    await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'false'));
  });
});
