import { describe, expect, it } from 'vitest';
import { previewRemediation } from './softwarePolicyRollout';

const agent = { catalogId: '4a537ffe-3775-4380-bb13-55c8a378b16f', name: 'Agent' };
const installedAgent = { ...agent, version: '1.0', vendor: null };

function armed(
  id: string,
  mode: 'allowlist' | 'blocklist',
  ...software: { name: string; catalogId?: string }[]
) {
  return {
    id,
    name: id,
    priority: 1,
    mode,
    rules: { software },
    enforceMode: true,
    remediationOptions: { autoInstall: true, autoUninstall: true },
  };
}

describe('additive software policy remediation preview', () => {
  it('reports an uninstall avoided by the union of strict allowlists', () => {
    const legacy = armed('legacy', 'allowlist', { name: 'Browser' });
    const additional = armed('additional', 'allowlist', agent);
    expect(previewRemediation([legacy], [legacy, additional], [installedAgent])).toEqual([
      { name: 'Agent', verb: 'uninstall', change: 'removed' },
    ]);
  });

  it('reports the avoided uninstall of a managed agent even without additional customer policies', () => {
    const strict = armed('legacy', 'allowlist', { name: 'Browser' });
    const managed = armed('generated', 'allowlist', agent);
    expect(previewRemediation([strict], [strict], [installedAgent], managed)).toEqual([
      { name: 'Agent', verb: 'uninstall', change: 'removed' },
    ]);
  });

  it('reports a new armed uninstall and a missing install suppressed by an explicit block', () => {
    const allow = armed('allow', 'allowlist', agent, { name: 'Bundled' });
    const block = armed('block', 'blocklist', { name: 'Agent' }, { name: 'Bundled' });
    expect(previewRemediation(
      [allow], [allow, block], [{ name: 'Bundled', version: '1.0', catalogId: null, vendor: null }],
    )).toEqual([
      { name: 'Agent', verb: 'install', change: 'removed' },
      { name: 'Bundled', verb: 'uninstall', change: 'added' },
    ]);
  });
});

it('reports when an already-effective blocklist begins vetoing the parallel managed install', () => {
  const block = armed('explicit block', 'blocklist', { name: 'Agent' });
  const generated = armed('managed agent', 'allowlist', agent);
  expect(previewRemediation([block], [block], [], generated)).toEqual([
    { name: 'Agent', verb: 'install', change: 'removed' },
  ]);
});
