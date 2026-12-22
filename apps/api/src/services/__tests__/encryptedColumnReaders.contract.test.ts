import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

import { encryptedColumnRegistry } from '../encryptedColumnRegistry';
import { callsPerFunction, readSource, topLevelSegments } from './sourceCensus';

/**
 * A bound (v3) value opens only for a reader that passes the column binding.
 * Each column-bound registry row therefore states whether EVERY reader of the
 * column passes it (`readersPassBinding`); the rotation walker upgrades a
 * column's unbound values only when it does. This contract keeps the
 * statement true: every read that passes no binding is listed here with the
 * columns it reads, and exactly those columns say `readersPassBinding: false`.
 *
 * A read passes the binding when it is `decryptForColumn(...)` or a
 * `decryptSecret(...)` call whose arguments name an `aad`. Everything else is
 * an unbound read and is counted here per top-level function.
 *
 * What it does not see: an existing unbound helper (one listed below) given a
 * new caller in its own file, for a column marked `readersPassBinding: true`,
 * changes no count here; nor does a new use of a listed helper through a
 * caller one level further out. When you read a registered column through an
 * existing helper, check that column's statement by hand.
 */

type Location = string; // 'table.column'

/** Every unbound read, its exact call count, and the registered columns it reads. */
const UNBOUND_READS: Record<string, { calls: number; reads: Location[]; note?: string }> = {
  'apps/api/src/jobs/huntressSync.ts#syncIntegrationById': { calls: 1, reads: ['huntress_integrations.api_key_encrypted'] },
  'apps/api/src/services/accounting/accountingConnectionService.ts#decryptNullable': {
    calls: 1,
    reads: ['accounting_connections.realm_id_encrypted', 'accounting_connections.access_token_encrypted', 'accounting_connections.refresh_token_encrypted'],
  },
  'apps/api/src/services/accounting/accountingConnectionService.ts#backfillRealmFingerprints': { calls: 1, reads: ['accounting_connections.realm_id_encrypted'] },
  'apps/api/src/services/accounting/accountingTenantSelectionStore.ts#decryptOrNull': {
    calls: 1,
    reads: ['accounting_connections.access_token_encrypted', 'accounting_connections.refresh_token_encrypted'],
  },
  'apps/api/src/services/accounting/accountingTokens.ts#decryptRowRefreshToken': { calls: 1, reads: ['accounting_connections.refresh_token_encrypted'] },
  'apps/api/src/services/accounting/accountingTokens.ts#freshAccessTokenFromRow': { calls: 1, reads: ['accounting_connections.access_token_encrypted'] },
  'apps/api/src/services/partnerStripeClient.ts#liveClient': { calls: 1, reads: ['stripe_connect_accounts.api_key'] },
  'apps/api/src/services/stripeSessionRevocation.ts#resolveRevocationClient': { calls: 1, reads: ['stripe_connect_accounts.api_key'] },
  'apps/api/src/services/stripeCredentialArchive.ts#getSupersededStripeCredential': { calls: 1, reads: ['stripe_connect_credentials.api_key'] },
  'apps/api/src/services/secretCrypto.ts#reencryptSecret': {
    calls: 1,
    reads: [],
    note: 'forwards its caller\'s options, binding included; its callers are the seal census',
  },
  'apps/api/src/services/snmpSecrets.ts#decryptSnmpSecret': {
    calls: 1,
    reads: [],
    note: 'unbound only when called without its binding argument; every call passes one (checked below)',
  },
};

/**
 * Exported functions that open a value handed to them by their caller without
 * a binding unless the caller supplies one. Every call of each must pass its
 * binding argument (the given position, 0-based).
 */
const GENERIC_DECRYPTORS: Record<string, { bindingArgument: number }> = {
  'apps/api/src/services/snmpSecrets.ts#decryptSnmpSecret': { bindingArgument: 1 },
  'apps/api/src/services/secretCrypto.ts#reencryptSecret': { bindingArgument: 1 },
};

function topLevelArguments(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of args) {
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else current += ch;
  }
  if (current.trim()) out.push(current);
  return out.map((a) => a.trim()).filter(Boolean);
}

const isUnboundRead = (args: string) => !/\baad\b/.test(args);

describe('every reader of a column marked readersPassBinding passes the binding', () => {
  it('every unbound read is listed with its exact call count', () => {
    const census = callsPerFunction(['decryptSecret'], isUnboundRead);
    const expected = Object.fromEntries(Object.entries(UNBOUND_READS).map(([site, r]) => [site, r.calls]));
    expect(census).toEqual(expected);
  });

  it('every column-bound registry row states readersPassBinding, and always-bound rows say true', () => {
    const problems = encryptedColumnRegistry
      .filter((spec) => spec.aadBinding !== 'row' && !spec.ownKey)
      .flatMap((spec) => {
        const loc = `${spec.table}.${spec.column}`;
        if (typeof spec.readersPassBinding !== 'boolean') return [`${loc}: readersPassBinding not stated`];
        if (spec.alwaysAad && !spec.readersPassBinding) return [`${loc}: alwaysAad requires readersPassBinding: true`];
        return [];
      });
    expect(problems).toEqual([]);
  });

  it('exactly the columns an unbound read reads say readersPassBinding: false', () => {
    const readUnbound = [...new Set(Object.values(UNBOUND_READS).flatMap((r) => r.reads))].sort();
    const markedFalse = encryptedColumnRegistry
      .filter((spec) => spec.readersPassBinding === false)
      .map((spec) => `${spec.table}.${spec.column}`)
      .sort();
    expect(markedFalse).toEqual(readUnbound);
    const registered = new Set(encryptedColumnRegistry.map((s) => `${s.table}.${s.column}`));
    expect(readUnbound.filter((l) => !registered.has(l))).toEqual([]);
  });

  it('every exported function that opens a caller-supplied value without a binding is a listed generic decryptor', () => {
    const generic: string[] = [];
    for (const site of Object.keys(UNBOUND_READS)) {
      const [file, fn] = site.split('#') as [string, string];
      const segment = topLevelSegments(readSource(file)).find((s) => s.name === fn);
      if (!segment?.exported) continue;
      const params = (segment.text.match(new RegExp(`${fn}\\s*\\(([^)]*)\\)`))?.[1] ?? '')
        .split(',').map((p) => p.trim().split(/[:=?\s]/)[0]!).filter(Boolean);
      const call = segment.text.match(/(?<![\w.$])decryptSecret\(\s*(\w+)/);
      if (call && params.includes(call[1]!)) generic.push(site);
    }
    expect(generic.sort()).toEqual(Object.keys(GENERIC_DECRYPTORS).sort());
  });

  it('every call of a generic decryptor passes its binding argument', () => {
    const missing = Object.entries(GENERIC_DECRYPTORS).flatMap(([site, { bindingArgument }]) => {
      const name = site.split('#')[1]!;
      const census = callsPerFunction([name], (args) => topLevelArguments(args).length <= bindingArgument);
      return Object.entries(census).map(([caller, n]) => `${caller}: ${n} call(s) of ${name} without a binding`);
    });
    expect(missing).toEqual([]);
  });
});
