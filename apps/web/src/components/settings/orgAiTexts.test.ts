import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const settings = (locale: string) => JSON.parse(readFileSync(resolve(__dirname, `../../locales/${locale}/settings.json`), 'utf8'));

describe.each(['en', 'de-DE', 'es-419', 'fr-FR', 'fr-CA', 'it-IT', 'pt-BR', 'tr-TR'])('the AI tab of an organization in %s', (locale) => {
  const { aiUsagePage, partnerAiBudgets, aiModels } = settings(locale);

  it('says "default" once in the choice that follows the default', () => {
    const choice = aiUsagePage.defaultValue.replace('{{value}}', aiUsagePage.perStepDefault);
    expect(choice.match(/\(/g)).toHaveLength(1);
    expect(aiUsagePage.perStepDefault).toBe(partnerAiBudgets.modes.perStep);
  });

  it('says what the locked choice about paying does, not that the choice itself is forbidden', () => {
    expect(aiModels.org.noCrossFunding).not.toMatch(/fail ?over/i);
    expect(aiModels.org.crossFundingLocked).toContain(':');
  });
});
