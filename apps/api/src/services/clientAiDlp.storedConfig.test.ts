import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The scan path re-reads a config that was fully checked when it was saved.
 * It must not depend on the pattern helper thread (here: unavailable), and a
 * stored config it cannot use must block, never silently fall back to the
 * defaults and drop the tenant's own rules.
 */

const ORG = '0a1b2c3d-1111-4222-8333-444455556666';
const RULE_ID = '0b8f8f54-1111-4222-8333-444455556666';

let applyDlp: typeof import('./clientAiDlp').applyDlp;

beforeAll(async () => {
  const proc = process as unknown as { getBuiltinModule: (id: string) => unknown };
  const real = proc.getBuiltinModule.bind(process);
  vi.spyOn(proc, 'getBuiltinModule').mockImplementation((id: string) =>
    id === 'node:worker_threads' ? undefined : real(id),
  );
  ({ applyDlp } = await import('./clientAiDlp'));
});

describe('applyDlp — stored config', () => {
  it('applies a stored custom rule without the pattern helper', async () => {
    const r = await applyDlp({
      text: 'see ticket PROJ-1234 and alice@example.com',
      dlpConfig: {
        builtins: { email: 'redact' },
        customRules: [{ id: RULE_ID, name: 'project_ref', pattern: 'PROJ-[0-9]{4}', action: 'redact' }],
      },
      orgId: ORG,
    });
    expect(r.action).toBe('allow');
    expect(r.text).toBe('see ticket [REDACTED:project_ref] and [REDACTED:email]');
  });

  it.each([
    ['an unknown field', { creditCards: 'nope' }],
    ['a pattern the static check refuses', {
      customRules: [{ id: RULE_ID, name: 'repeat', pattern: '(a)\\1', action: 'block' }],
    }],
  ])('blocks, and logs one line, when the stored config has %s', async (_label, dlpConfig) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = await applyDlp({ text: 'card 4111111111111111', dlpConfig, orgId: ORG });
      expect(r).toEqual({ action: 'block', blockReason: 'dlp_config_unusable', redactions: [] });
      expect(error.mock.calls.length + warn.mock.calls.length).toBe(1);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('still treats an absent config as the defaults', async () => {
    const r = await applyDlp({ text: 'card 4111111111111111', dlpConfig: undefined, orgId: ORG });
    expect(r.action).toBe('allow');
    expect(r.text).toContain('[REDACTED:creditCard]');
  });
});
