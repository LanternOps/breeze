import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// A status filter with two equal entries cannot be used: "Pending" and
// "On hold" need two words in every language, and so do their buttons.

const root = join(process.cwd(), 'src/locales');
const locales = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
type Statuses = { status: Record<string, string> };
const read = (locale: string) => JSON.parse(readFileSync(join(root, locale, 'tickets.json'), 'utf8'));

describe.each(locales)('ticket statuses in %s', (locale) => {
  const tickets = read(locale);

  it.each(['ticketQueueList', 'ticketFeed', 'ticketsPage', 'ticketWorkbench'])('%s names Pending and On hold differently', (block) => {
    const { status } = tickets[block] as Statuses;
    expect(status.pending).toBeTruthy();
    expect(status.on_hold).toBeTruthy();
    expect(status.on_hold).not.toBe(status.pending);
  });

  it('the SLA texts name them differently', () => {
    const { pending, onHold } = tickets.slaTimers.status;
    expect(pending).toBeTruthy();
    expect(onHold).toBeTruthy();
    expect(onHold).not.toBe(pending);
  });

  it('the buttons that set them read differently', () => {
    const { setPending, putOnHold } = tickets.ticketWorkbench.pending;
    expect(putOnHold).toBeTruthy();
    expect(putOnHold).not.toBe(setPending);
  });
});
