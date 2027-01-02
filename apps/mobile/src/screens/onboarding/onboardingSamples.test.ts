import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// No React Native test runtime here (vitest.config.ts), so the shipped source is read.
it('the sample alerts give the organization its own place, as the row has one', () => {
  const source = readFileSync(join(__dirname, 'OnboardingScreen.tsx'), 'utf8');
  const samples = [...source.matchAll(/deviceName: '([^']*)',\s*(?:organizationName: '([^']*)')?/g)];
  expect(samples.map(([, device, organization]) => [device, organization])).toEqual([
    ['PRINT-01', 'Acme Corp'],
    ['BACKUP-03', 'Acme Corp'],
  ]);
});
