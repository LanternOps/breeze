import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, within } from '@testing-library/react';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
// Fixture tool ownership: no shipped manifest lists a tool yet; the rule under
// test is that the AI governance tables drop a hidden feature's tools.
vi.mock('@breeze/shared/featureOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared/featureOwnership')>();
  return {
    ...actual,
    AI_TOOL_FEATURE: new Map([
      ['trigger_c2c_sync', 'c2c_backup'],
      ['manage_c2c_configs', 'c2c_backup'],
    ]),
  };
});

import { TierOverviewMatrix } from './TierOverviewMatrix';
import { RateLimitStatus } from './RateLimitStatus';
import { useFeaturesStore } from '../../stores/featuresStore';
import { formatToolName } from '../../lib/utils';

// Rendered in an expanded tier (2 and 3); tier 1 starts collapsed.
const FIXTURE_ROWS = [formatToolName('trigger_c2c_sync'), formatToolName('manage_c2c_configs (create/update/delete)')];

const toolNames = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('p > span.font-medium')).map((el) => el.textContent ?? '');

beforeEach(() => {
  fetchWithAuth.mockReset();
  useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
});

describe('AI governance tables — hidden features', () => {
  it('the tier matrix leaves out a hidden feature\'s tools, including action-qualified entries', () => {
    const { container } = render(<TierOverviewMatrix />);
    const names = toolNames(container);
    for (const row of FIXTURE_ROWS) expect(names).not.toContain(row);
    expect(names).toContain('Run Script');
  });

  it('the tier matrix lists them once the server previews the feature', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    const { container } = render(<TierOverviewMatrix />);
    for (const row of FIXTURE_ROWS) expect(toolNames(container)).toContain(row);
  });

  it('the rate-limit table leaves out a hidden feature\'s tools', async () => {
    fetchWithAuth.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        orgId: 'org-1',
        multiplier: 1,
        limits: [
          { toolName: 'run_script', baseLimit: 5, limit: 5, windowSeconds: 300 },
          { toolName: 'trigger_c2c_sync', baseLimit: 2, limit: 2, windowSeconds: 600 },
        ],
      }),
    } as unknown as Response);
    const { container } = render(<RateLimitStatus />);
    await within(container).findByTestId('rate-limit-row-run_script');
    expect(within(container).queryByTestId('rate-limit-row-trigger_c2c_sync')).toBeNull();
  });
});
