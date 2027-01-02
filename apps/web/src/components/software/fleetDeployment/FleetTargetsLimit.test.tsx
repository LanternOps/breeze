import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetRequestBody } from '../../../lib/api/softwareDeploymentRequests';

const preview = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api/softwareDeploymentRequests', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/api/softwareDeploymentRequests')>()),
  previewFleetRequest: preview,
}));

import { FleetRequestError } from '../../../lib/api/softwareDeploymentRequests';
import { FleetTargetsLimit } from './FleetTargetsLimit';

const body = (...partnerGroupIds: string[]) => ({ name: 'x', softwareVersionId: 'v1', deploymentType: 'install', partnerGroupIds, scheduleType: 'immediate' }) as FleetRequestBody;
const tooMany = (count: number) => new FleetRequestError('too many', 400, { code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES', count, warnings: [], fromServer: true });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const said = () => screen.queryByTestId('deployment-fleet-over-limit');

beforeEach(() => { vi.useFakeTimers(); preview.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe('FleetTargetsLimit', () => {
  it('says the number and the limit as soon as the groups hold too many, in a region that was there before', async () => {
    preview.mockRejectedValue(tooMany(5000));
    render(<FleetTargetsLimit body={body('g1')} />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    await wait(400);
    expect(region).toHaveTextContent('The chosen groups hold 5,000 devices together; one request reaches at most 500. Choose fewer or smaller groups.');
  });

  it('goes as soon as the choice changes, and an answer for the former choice says nothing', async () => {
    preview.mockRejectedValueOnce(tooMany(5000));
    const view = render(<FleetTargetsLimit body={body('g1')} />);
    await wait(400);
    expect(said()).not.toBeNull();
    let refuse!: (err: unknown) => void;
    preview.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    view.rerender(<FleetTargetsLimit body={body('g2')} />);
    expect(said()).toBeNull();
    await wait(400);
    preview.mockResolvedValue({ deviceCount: 3, warnings: [], organizations: [] });
    view.rerender(<FleetTargetsLimit body={body('g3')} />);
    refuse(tooMany(700));
    await wait(400);
    expect(said()).toBeNull();
  });

  it('does not say an old number again when the same groups are chosen once more', async () => {
    preview.mockRejectedValueOnce(tooMany(5000)).mockResolvedValue({ deviceCount: 3, warnings: [], organizations: [] });
    const view = render(<FleetTargetsLimit body={body('g1', 'g2')} />);
    await wait(400);
    expect(said()).not.toBeNull();
    view.rerender(<FleetTargetsLimit body={body('g1')} />);
    await wait(400);
    view.rerender(<FleetTargetsLimit body={body('g1', 'g2')} />);
    await wait(400);
    expect(said()).toBeNull();
  });

  it('asks once for several groups ticked quickly, and not without a choice', async () => {
    preview.mockResolvedValue({ deviceCount: 3, warnings: [], organizations: [] });
    const view = render(<FleetTargetsLimit body={null} />);
    await wait(400);
    expect(preview).not.toHaveBeenCalled();
    view.rerender(<FleetTargetsLimit body={body('g1')} />);
    await wait(100);
    view.rerender(<FleetTargetsLimit body={body('g1', 'g2')} />);
    await wait(400);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls[0]![0]).toMatchObject({ partnerGroupIds: ['g1', 'g2'] });
  });

  it('leaves a failed answer to the review', async () => {
    preview.mockRejectedValue(new Error('offline'));
    render(<FleetTargetsLimit body={body('g1')} />);
    await wait(400);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });
});
