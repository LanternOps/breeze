import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  GENERIC_TOOL_ERROR_MESSAGE,
  looksLikeInternalErrorDetail,
  sanitizeThrownToolError,
  scrubErrorFieldsDeep,
  scrubErrorText,
  toolErrorResult,
} from './aiToolErrors';
import { thrown } from './aiToolsNetworkMonitoringShared';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE, TenantInactiveCommandRefusedError } from './tenantWorkEligibility';

/**
 * The exact payload reported in #2603 — a Drizzle/postgres.js "Failed query"
 * error carrying the full column list, streamed into the chat as a tool result.
 */
const RAW_DRIZZLE_ERROR =
  'Failed query: select "org_id", "baseline_id", "name", "benchmark_version", "level", ' +
  '"is_active", "os_type", "device_id", "hostname", "status", "os_type", "checked_at", ' +
  '"score" from (select "cis_baseline_results"."id" ... ) "ranked_cis_tool_results" where "rn" = $1';

describe('aiToolErrors', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('looksLikeInternalErrorDetail', () => {
    it.each([
      ['drizzle failed query', RAW_DRIZZLE_ERROR],
      ['ambiguous column', 'column reference "os_type" is ambiguous'],
      ['missing relation', 'relation "cis_baselines" does not exist'],
      ['unique violation', 'duplicate key value violates unique constraint "devices_pkey"'],
      ['fk violation', 'insert or update violates foreign key constraint "fk_org"'],
      // Postgres 18's RESTRICT refusal text (#11624), also when relayed mid-sentence.
      ['pg18 restrict violation', 'update or delete on table "pam_signer_groups" violates RESTRICT setting of foreign key constraint "pam_rules_match_signer_group_fk" on table "pam_rules"'],
      ['pg18 restrict violation, relayed', 'Delete failed: violates RESTRICT setting of foreign key constraint "fk_x" on table "y" (retry later)'],
      ['rls violation', 'new row violates row-level security policy for table "devices"'],
      ['sqlstate with context', 'SQLSTATE 23503 raised during insert'],
      ['error code with context', 'pg error code 42703 while planning'],
      ['alphanumeric sqlstate, no context needed', 'query aborted: 22P02'],
      ['network', 'connect ECONNREFUSED 10.1.2.3:5432'],
      ['dns', 'getaddrinfo ENOTFOUND db.internal.example'],
      ['stack trace', 'Boom\n    at Object.handler (/app/dist/index.js:12:3)'],
      ['module path', 'Cannot find module /home/app/node_modules/pg/lib/index.js'],
    ])('flags %s', (_label, text) => {
      expect(looksLikeInternalErrorDetail(text)).toBe(true);
    });

    it('flags any over-long message regardless of pattern', () => {
      expect(looksLikeInternalErrorDetail('x'.repeat(400))).toBe(true);
    });

    it('does not flag short author-written messages', () => {
      for (const safe of [
        'Device not found or access denied',
        'No CIS compliance data available yet',
        'checkIds must include at least one check id',
        'Access denied to this organization',
      ]) {
        expect(looksLikeInternalErrorDetail(safe)).toBe(false);
      }
    });

    /**
     * False-positive guard. Breeze is an RMM: managed-device filesystem paths and
     * arbitrary numbers are ORDINARY DOMAIN DATA, not infrastructure leakage.
     * Genericizing these would silently degrade what the model can reason about.
     */
    it.each([
      ['managed-device path', 'Backup path /var/lib/mysql is not readable on this device'],
      ['home path', 'Scan skipped /home/user/Downloads (permission set by policy)'],
      ['opt path', 'Agent installed at /opt/breeze-agent needs an upgrade'],
      ['5-digit number in the old 42xxx range', 'Upload exceeds the limit of 42000 bytes'],
      ['5-digit number in the old 23xxx range', 'Agent reported 23456 pending events'],
      ['domain use of "column"', 'Report column "hostname" is not valid'],
      ['device offline phrasing', 'Connection failed - device is offline'],
    ])('does not flag RMM domain text: %s', (_label, text) => {
      expect(looksLikeInternalErrorDetail(text)).toBe(false);
      expect(scrubErrorText(text)).toBe(text);
    });
  });

  describe('scrubErrorText', () => {
    it('replaces a raw driver error with the generic message', () => {
      const scrubbed = scrubErrorText(RAW_DRIZZLE_ERROR);
      expect(scrubbed).toBe(GENERIC_TOOL_ERROR_MESSAGE);
      // The regression that matters: no SQL or column names survive.
      expect(scrubbed).not.toContain('select');
      expect(scrubbed).not.toContain('benchmark_version');
      expect(scrubbed).not.toContain('org_id');
    });

    it('preserves author-written tool errors so the model keeps useful signal', () => {
      expect(scrubErrorText('Device not found or access denied')).toBe(
        'Device not found or access denied',
      );
    });

    it('passes through empty/non-string input unchanged', () => {
      expect(scrubErrorText('')).toBe('');
    });

    describe('returned-error logging and long validation errors (#7825)', () => {
      const KINDS = Array.from({ length: 18 }, (_, i) => `metric_kind_${i}`).join('|');
      // ~311 chars: the shape of the zod enum issue seen in production.
      const LONG_ZOD = `definition.kind: Invalid option: expected one of ${KINDS}`;

      it('logs the full original, with tool name, whenever it genericizes a driver error', () => {
        const spy = vi.mocked(console.error);
        scrubErrorText(RAW_DRIZZLE_ERROR, { toolName: 'manage_x' });
        expect(spy).toHaveBeenCalledTimes(1);
        const line = (spy.mock.calls[0] ?? []).join(' ');
        expect(line).toContain('manage_x');
        expect(line).toContain('benchmark_version');
      });

      it('redacts secrets in the logged original', () => {
        const spy = vi.mocked(console.error);
        scrubErrorText('Failed query: select "a" from t where password=hunter2hunter2', {
          toolName: 'manage_x',
        });
        expect(JSON.stringify(spy.mock.calls)).not.toContain('hunter2hunter2');
      });

      it('keeps a >300-char pattern-free validation error useful and does not log', () => {
        expect(LONG_ZOD.length).toBeGreaterThan(300);
        expect(scrubErrorText(LONG_ZOD, { toolName: 'manage_x' })).toBe(LONG_ZOD);
        expect(console.error).not.toHaveBeenCalled();
      });

      it('truncates (not genericizes) a huge pattern-free error and logs the full text', () => {
        const huge = 'Invalid option: ' + 'abcdefgh '.repeat(200);
        const out = scrubErrorText(huge, { toolName: 'manage_x' });
        expect(out).not.toBe(GENERIC_TOOL_ERROR_MESSAGE);
        expect(out.startsWith('Invalid option: abcdefgh')).toBe(true);
        expect(out.length).toBeLessThan(huge.length);
        expect(out).toMatch(/truncated/i);
        expect(console.error).toHaveBeenCalledTimes(1);
      });

      it('still genericizes a long error that matches an internal pattern, and logs it', () => {
        const long = `${'x'.repeat(400)} relation "secret_tbl" does not exist`;
        expect(scrubErrorText(long, { toolName: 'manage_x' })).toBe(GENERIC_TOOL_ERROR_MESSAGE);
        expect(console.error).toHaveBeenCalledTimes(1);
      });

      it('bounds the size of the logged original', () => {
        scrubErrorText(`relation "t" does not exist ${'z'.repeat(20000)}`, { toolName: 'manage_x' });
        expect((vi.mocked(console.error).mock.calls[0] ?? []).join(' ').length).toBeLessThan(5000);
      });

      it('propagates tool context through scrubErrorFieldsDeep', () => {
        scrubErrorFieldsDeep({ error: RAW_DRIZZLE_ERROR }, 0, false, { toolName: 'manage_y' });
        expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('manage_y');
      });
    });
  });

  describe('scrubErrorFieldsDeep', () => {
    it('scrubs error-ish keys at any depth without touching data fields', () => {
      const payload = {
        count: 2,
        hostname: 'select-server-01',
        results: [
          { deviceId: 'd1', error: RAW_DRIZZLE_ERROR },
          { deviceId: 'd2', queueError: 'relation "jobs" does not exist' },
        ],
        nested: { deep: { scheduleWarning: RAW_DRIZZLE_ERROR } },
        warning: 'Partial results returned',
      };

      const out = scrubErrorFieldsDeep(payload) as typeof payload;

      expect(out.count).toBe(2);
      // A data field that merely contains the word "select" must survive.
      expect(out.hostname).toBe('select-server-01');
      expect(out.results[0]!.error).toBe(GENERIC_TOOL_ERROR_MESSAGE);
      expect(out.results[1]!.queueError).toBe(GENERIC_TOOL_ERROR_MESSAGE);
      expect(out.nested.deep.scheduleWarning).toBe(GENERIC_TOOL_ERROR_MESSAGE);
      // Short author-written warning is preserved.
      expect(out.warning).toBe('Partial results returned');

      expect(JSON.stringify(out)).not.toContain('benchmark_version');
    });

    /**
     * The error context must be INHERITED by everything under an error-ish key.
     * Matching only the key directly adjacent to the string missed all three of
     * these shapes, because the inner keys are UUIDs or array indices — and
     * `errors[deviceId] = err.message` is exactly how the bulk agent-management
     * tools report per-device failures.
     */
    describe('inherits error context into nested containers', () => {
      it('scrubs a Record<deviceId, string> under `errors`', () => {
        const out = scrubErrorFieldsDeep({
          queued: 0,
          errors: { 'a1b2c3d4-0000-4000-8000-000000000001': RAW_DRIZZLE_ERROR },
        }) as { queued: number; errors: Record<string, string> };

        expect(out.queued).toBe(0);
        expect(out.errors['a1b2c3d4-0000-4000-8000-000000000001']).toBe(
          GENERIC_TOOL_ERROR_MESSAGE,
        );
        expect(JSON.stringify(out)).not.toContain('benchmark_version');
      });

      it('scrubs an array of error strings', () => {
        const out = scrubErrorFieldsDeep({ errors: [RAW_DRIZZLE_ERROR, 'Device offline'] }) as {
          errors: string[];
        };
        expect(out.errors[0]).toBe(GENERIC_TOOL_ERROR_MESSAGE);
        // Short author-written entries inside the same array still survive.
        expect(out.errors[1]).toBe('Device offline');
      });

      it('scrubs `errorMessage` and snake_case `*_error` keys', () => {
        const out = scrubErrorFieldsDeep({
          errorMessage: RAW_DRIZZLE_ERROR,
          db_error: 'relation "devices" does not exist',
        }) as Record<string, string>;
        expect(out.errorMessage).toBe(GENERIC_TOOL_ERROR_MESSAGE);
        expect(out.db_error).toBe(GENERIC_TOOL_ERROR_MESSAGE);
      });
    });

    it('does not rebuild non-plain objects (Date survives intact)', () => {
      const when = new Date('2026-01-01T00:00:00.000Z');
      const out = scrubErrorFieldsDeep({ checkedAt: when }) as { checkedAt: Date };
      expect(out.checkedAt).toBeInstanceOf(Date);
      expect(out.checkedAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    it('handles null, primitives and arrays safely', () => {
      expect(scrubErrorFieldsDeep(null)).toBeNull();
      expect(scrubErrorFieldsDeep(42)).toBe(42);
      expect(scrubErrorFieldsDeep(['a', { error: RAW_DRIZZLE_ERROR }])).toEqual([
        'a',
        { error: GENERIC_TOOL_ERROR_MESSAGE },
      ]);
    });
  });

  describe('sanitizeThrownToolError', () => {
    it('genericizes a thrown driver error and logs the full detail server-side', () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const out = sanitizeThrownToolError('get_cis_compliance', new Error(RAW_DRIZZLE_ERROR));

      expect(out).toBe(GENERIC_TOOL_ERROR_MESSAGE);
      expect(out).not.toContain('os_type');

      // Full error still reaches the logs — that is where it belongs.
      const logged = spy.mock.calls.flat().join(' ');
      expect(logged).toContain('get_cis_compliance');
      expect(logged).toContain('Failed query');
    });

    it('fails closed for an unrecognized error rather than passing it through', () => {
      expect(sanitizeThrownToolError('t', new Error('something oddly specific'))).toBe(
        GENERIC_TOOL_ERROR_MESSAGE,
      );
    });

    it('preserves allowlisted timeout messages, which are app-constructed', () => {
      const msg = 'Tool execution timed out after 30000ms: get_cis_compliance';
      expect(sanitizeThrownToolError('get_cis_compliance', new Error(msg))).toBe(msg);
    });

    it('preserves the cursor-rejection messages so a paging client can recover (#3329)', () => {
      expect(sanitizeThrownToolError('search_logs', new Error('Invalid cursor format.')))
        .toBe('Invalid cursor format.');
      expect(sanitizeThrownToolError('search_logs', new Error('Invalid cursor payload.')))
        .toBe('Invalid cursor payload.');
    });

    it('does not let the cursor allowlist smuggle driver detail through', () => {
      // Anchored pattern: anything appended to the literal falls back to generic.
      expect(sanitizeThrownToolError(
        'search_logs',
        new Error('Invalid cursor payload. relation "device_event_logs" does not exist'),
      )).toBe(GENERIC_TOOL_ERROR_MESSAGE);
    });

    it('handles non-Error throws', () => {
      expect(sanitizeThrownToolError('t', 'a bare string')).toBe(GENERIC_TOOL_ERROR_MESSAGE);
      expect(sanitizeThrownToolError('t', undefined)).toBe(GENERIC_TOOL_ERROR_MESSAGE);
    });
  });

  describe('toolErrorResult', () => {
    it('produces the {"error": ...} shape with a sanitized message', () => {
      const raw = toolErrorResult('get_cis_compliance', new Error(RAW_DRIZZLE_ERROR));
      expect(JSON.parse(raw)).toEqual({ error: GENERIC_TOOL_ERROR_MESSAGE });
      expect(raw).not.toContain('benchmark_version');
    });
  });
});

describe('a command refused because the device organization or partner is not active', () => {
  const refusal = () => new TenantInactiveCommandRefusedError('d-1', 'collect_software');

  it('reaches the model as its own failure with the plain message, not the generic one', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(sanitizeThrownToolError('manage_device_software', refusal())).toBe(TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE);
      expect(JSON.parse(toolErrorResult('manage_device_software', refusal()))).toEqual({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        code: 'TENANT_INACTIVE',
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('is reported the same way by the shared domain-tool error helper', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(JSON.parse(thrown('manage_device_software', refusal()))).toEqual({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        code: 'TENANT_INACTIVE',
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not let another error with the same text through', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(sanitizeThrownToolError('t', new Error(TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE))).toBe(GENERIC_TOOL_ERROR_MESSAGE);
  });
});
