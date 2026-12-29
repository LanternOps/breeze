/**
 * Feature maturity registry: session-aware tools (M365, Google Workspace) run through
 * makeSessionAwareHandler, not executeTool. A hidden feature's tool must be refused there too,
 * before the approval gate and the provider call, and logged server-side.
 *
 * Fixture index: no hidden feature owns a session-aware tool today.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __test__ } from './aiAgentSdkTools';
import { _setAiToolFeatureIndexForTest } from './aiToolEnvGates';

const { makeSessionAwareHandler } = __test__;

const TOOL = 'm365_disable_user';
const fakeAuth = {
  scope: 'organization',
  orgId: 'org-1',
  accessibleOrgIds: ['org-1'],
  partnerId: 'partner-1',
  user: { id: 'user-1' },
} as never;
const fakeSession = { breezeSessionId: 'sess-1', auth: fakeAuth } as never;

function build() {
  const provider = vi.fn(async () => 'ok');
  const preToolUse = vi.fn(async () => ({ allowed: true as const }));
  const handler = makeSessionAwareHandler(TOOL, () => fakeAuth, () => fakeSession, provider, preToolUse, vi.fn());
  return { handler, provider, preToolUse };
}

beforeEach(() => {
  _setAiToolFeatureIndexForTest(new Map([[TOOL, 'asset_circuits']]));
});
afterEach(() => {
  _setAiToolFeatureIndexForTest(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('makeSessionAwareHandler and a hidden feature', () => {
  it('refuses as an unknown tool before the approval gate and the provider, and logs why', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handler, provider, preToolUse } = build();
    const result = (await handler({ userId: 'u' })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ error: `Unknown tool: ${TOOL}` });
    expect(preToolUse).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`[featureMaturity] refused ${TOOL}: asset_circuits is hidden`));
  });

  it('reaches the approval gate when the feature is previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const { handler, preToolUse } = build();
    await handler({ userId: 'u' }).catch(() => undefined);
    expect(preToolUse).toHaveBeenCalledTimes(1);
  });
});
