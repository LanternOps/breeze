import { describe, expect, it } from 'vitest';
import type { AssistLiveEnd } from '../lib/assistLiveSession';
import en from './en/tickets.json';
import de from './de-DE/tickets.json';
import es from './es-419/tickets.json';
import fr from './fr-FR/tickets.json';
import frCA from './fr-CA/tickets.json';
import itIT from './it-IT/tickets.json';
import pt from './pt-BR/tickets.json';
import tr from './tr-TR/tickets.json';

const VALUES = {
  not_found: true,
  forbidden: true,
  not_assist_ticket: true,
  ticket_closed: true,
  presence_taken: true,
  unavailable: true,
  connection: true,
  away: true,
  presence_moved: true,
  scope_changed: true,
  ticket_merged: true,
  ticket_continued: true,
} satisfies Record<AssistLiveEnd, true>;

const locales = { en, 'de-DE': de, 'es-419': es, 'fr-FR': fr, 'fr-CA': frCA, 'it-IT': itIT, 'pt-BR': pt, 'tr-TR': tr };

describe.each(Object.entries(locales))('%s live session end messages', (_, tickets) => {
  it.each(Object.keys(VALUES))('has a non-empty message for %s', (value) => {
    const ended: Record<string, string> = tickets.ticketWorkbench.assistLive.ended;
    expect(ended[value]).toMatch(/\S/);
  });
});
