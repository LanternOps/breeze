import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REMEDIATION_TRIGGER_KINDS } from '@breeze/shared';

// The device activity feed labels a run by its trigger kind and falls back to
// the raw kind when a locale has no label (DeviceActivityFeed.tsx). Every kind
// the API can stamp needs a label in every locale. `wisp_assessment` (#12956)
// is named here too: it reaches this branch's shared types with the API part.
const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const;
const KINDS = [...new Set<string>([...REMEDIATION_TRIGGER_KINDS, 'wisp_assessment'])];

const triggers = (locale: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(__dirname, locale, 'devices.json'), 'utf8')).deviceActivityFeed.trigger;

describe('device activity feed trigger labels', () => {
  it.each(LOCALES)('%s labels every trigger kind', (locale) => {
    const labels = triggers(locale);
    for (const kind of KINDS) {
      expect(typeof labels[kind], `${locale}: deviceActivityFeed.trigger.${kind}`).toBe('string');
      expect((labels[kind] as string).trim(), `${locale}: deviceActivityFeed.trigger.${kind}`).not.toBe('');
      expect(labels[kind], `${locale}: deviceActivityFeed.trigger.${kind} is the raw kind`).not.toBe(kind);
    }
  });
});
