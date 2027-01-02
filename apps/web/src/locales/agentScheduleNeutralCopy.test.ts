import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// The section "Schedules" of an AI agent serves every kind of agent, so its
// general sentences do not name the sweep that only some of them can have.
const SWEEP: Record<string, RegExp> = {
  en: /sweep/i,
  'de-DE': /sweep/i,
  'es-419': /barrido/i,
  'fr-CA': /balayage/i,
  'fr-FR': /balayage/i,
  'it-IT': /scansion/i,
  'pt-BR': /varredura/i,
  'tr-TR': /tarama/i,
};

it.each(Object.entries(SWEEP))('%s: the sentences on schedules name no kind of schedule', (locale, sweep) => {
  const { schedules } = JSON.parse(readFileSync(join(process.cwd(), 'src/locales', locale, 'settings.json'), 'utf8')).aiAgentsPage;
  // The pattern is the word this language uses for a sweep.
  expect(JSON.stringify(schedules)).toMatch(sweep);
  for (const key of ['description', 'partnerOnly', 'loadFailed', 'empty', 'tightenOnly', 'lastRun']) expect(schedules[key], key).not.toMatch(sweep);
  expect(schedules.errors.agentNotPartnerWide).not.toMatch(sweep);
});
