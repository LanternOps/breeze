import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const words = (language: string, file: string) => JSON.parse(readFileSync(join(__dirname, language, `${file}.json`), 'utf8'));

describe('the notices of a lost answer', () => {
  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])('%s: call Retry what the button is called', (language) => {
    const { actions, lostAnswer } = words(language, 'common');
    const { lost } = words(language, 'devices').maintenanceModeDialog;
    for (const line of [lostAnswer.absent, words(language, 'settings').usersPage.lostInvite.absent, lost.absent, lost.absentMany, words(language, 'ai').scriptProposal.lostSaveAbsent]) {
      expect(line).toContain(actions.retry);
    }
  });
});
