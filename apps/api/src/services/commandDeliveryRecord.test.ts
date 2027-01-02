import { describe, expect, it } from 'vitest';

import { parseAgentSessionHeader } from './commandDeliveryRecord';

// The records and markers are Redis scripts: __tests__/integration/commandDeliveryRecord.integration.test.ts.
const ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

describe('parseAgentSessionHeader (#14621)', () => {
  it('one UUID, in lower case', () => {
    expect(parseAgentSessionHeader(ID)).toBe(ID);
    expect(parseAgentSessionHeader(ID.toUpperCase())).toBe(ID);
  });

  it.each([undefined, '', ' ', 'x', ID.replaceAll('-', ''), `{${ID}}`, ` ${ID}`, `${ID}\n`, `${ID}, ${ID}`, `${ID}:closed`])(
    '%j is treated as absent', (value) => { expect(parseAgentSessionHeader(value)).toBeNull(); });
});
