import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import RegistryEditor from './RegistryEditor';
import ScheduledTasks from './ScheduledTasks';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
}));

const ID = '11111111-1111-4111-8111-111111111111';

describe('the foot of a remote tool', () => {
  it.each([
    ['Registry', <RegistryEditor deviceId={ID} deviceName="PC-1" />],
    ['Scheduled Tasks', <ScheduledTasks deviceId={ID} deviceName="PC-1" tasks={[]} />],
  ])('%s shows no raw id, and the name of the device once, in the head', (_tool, view) => {
    const { container } = render(view);
    expect(container).not.toHaveTextContent(ID);
    expect(screen.getAllByText(/PC-1/)).toHaveLength(1);
  });
});
