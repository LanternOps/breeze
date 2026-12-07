import { describe, expect, it } from 'vitest';

import { COPY_LABELS_EN, formatDetailsForCopy, formatLocalMinute, type CopyFacts } from './copyDetails';

const restart = new Date(2026, 11, 1, 8, 14).toISOString();

const FULL: CopyFacts = {
  name: 'DANA-LT-042',
  account: { username: 'dlopez', realName: 'Dana Lopez' },
  ipAddresses: ['10.0.4.23'],
  system: 'Windows 11 23H2',
  model: 'HP EliteBook 840 G9',
  serial: '5CG1234XYZ',
  lastRestart: restart,
  assistVersion: '0.130.0',
};

describe('formatDetailsForCopy', () => {
  it('formatDetailsForCopy omits unknown lines and matches the fixed format', () => {
    expect(formatDetailsForCopy(FULL, COPY_LABELS_EN)).toBe(
      [
        'Computer: DANA-LT-042',
        'Signed in: Dana Lopez (dlopez)',
        'IP: 10.0.4.23',
        'System: Windows 11 23H2',
        'Model: HP EliteBook 840 G9',
        'Serial: 5CG1234XYZ',
        'Last restart: 2026-12-01 08:14',
        'Assist version: 0.130.0',
      ].join('\n'),
    );

    expect(
      formatDetailsForCopy(
        {
          ...FULL,
          account: { username: 'dlopez', realName: null },
          ipAddresses: [],
          model: null,
          serial: null,
          lastRestart: null,
          assistVersion: null,
        },
        COPY_LABELS_EN,
      ),
    ).toBe(['Computer: DANA-LT-042', 'Signed in: dlopez', 'System: Windows 11 23H2'].join('\n'));
  });

  it('lists every address on the IP line', () => {
    const text = formatDetailsForCopy({ ...FULL, ipAddresses: ['10.0.4.23', '2001:db8::5'] }, COPY_LABELS_EN);
    expect(text).toContain('IP: 10.0.4.23, 2001:db8::5');
  });

  it('copies only the facts it is given: never a token, an id or the server address', () => {
    // The facts type has no slot for them; a caller that spreads extra keys
    // still gets only the fixed lines.
    const extra = { ...FULL, token: 'brz_secret', agent_id: 'agent-1', api_url: 'https://api.example.test' } as CopyFacts;
    const text = formatDetailsForCopy(extra, COPY_LABELS_EN);
    expect(text).not.toMatch(/brz_|agent-1|api\.example/);
    expect(text.split('\n')).toHaveLength(8);
  });

  it('uses the labels it is given', () => {
    const text = formatDetailsForCopy(FULL, { ...COPY_LABELS_EN, computer: 'Computer-DE' });
    expect(text.startsWith('Computer-DE: DANA-LT-042')).toBe(true);
  });
});

describe('formatLocalMinute', () => {
  it('renders an RFC 3339 time as local YYYY-MM-DD HH:MM, or null', () => {
    expect(formatLocalMinute(restart)).toBe('2026-12-01 08:14');
    expect(formatLocalMinute('not a date')).toBeNull();
    expect(formatLocalMinute(null)).toBeNull();
  });
});
