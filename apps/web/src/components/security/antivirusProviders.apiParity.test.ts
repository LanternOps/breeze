import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ANTIVIRUS_PROVIDERS } from './antivirusProviders';

// The provider filter's values are the API's provider catalog
// (`providerCatalog`, whose ids the `securityStatus.provider` filter field
// accepts and nothing else). Importing the API module here would drag in its
// DB layer, so it is read as source, as `filters/filterFields.apiParity.test.ts` does.
function apiCatalog(): Array<{ id: string; name: string }> {
  const source = readFileSync(resolve(__dirname, '../../../../api/src/routes/security/schemas.ts'), 'utf8');
  const block = source.match(/export const providerCatalog = \{([\s\S]*?)\n\} as const;/);
  expect(block).not.toBeNull();
  const entries = [...block![1]!.matchAll(/\{\s*id:\s*'([^']+)',\s*name:\s*'([^']+)'/g)].map((m) => ({ id: m[1]!, name: m[2]! }));
  // Every entry was parsed: one the regex skipped would drop out silently.
  expect(entries.length).toBe(block![1]!.match(/\bid:\s*'/g)!.length);
  return entries;
}

describe('antivirus provider filter mirrors the API provider catalog', () => {
  it('lists the same ids, in the same order, with the same names', () => {
    const api = apiCatalog();
    expect(api.length).toBeGreaterThan(10);
    expect(ANTIVIRUS_PROVIDERS).toEqual(api);
  });
});
