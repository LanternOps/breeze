/**
 * The search of a device's Activities finds an entry by the words the list
 * shows for it, not only by its stored action code.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({ wheres: [] as unknown[] }));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      const chain: any = {
        from: () => chain,
        leftJoin: () => chain,
        where: (where: unknown) => {
          state.wheres.push(where);
          return { orderBy: () => ({ limit: async () => [] }) };
        },
      };
      return chain;
    }),
  },
}));

import { actionsNamed, queryDeviceEventFeed } from './deviceEventFeed';

const DEVICE = { id: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222' };
const search = async (text: string) => {
  state.wheres = [];
  await queryDeviceEventFeed(DEVICE, { page: 1, limit: 10, includeAutomated: false, withTotal: false, search: text });
  return state.wheres.map((where) => new PgDialect().sqlToQuery(sql`${where as SQL}`));
};
/** The English names that the web page shows (`useActivityTitle`). */
const shown: Record<string, string> = JSON.parse(
  readFileSync(resolve(__dirname, '../../../web/src/locales/en/admin.json'), 'utf8'),
).audit.actions;

beforeEach(() => { state.wheres = []; });

describe('actionsNamed', () => {
  it.each(['Updated device', 'updated DEVICE', 'device updated', '  Updated   device '])('finds the change of a device by "%s"', (text) => {
    expect(actionsNamed(text)).toContain('device.update');
  });

  it('asks for every word, and finds nothing by words that no name has', () => {
    expect(actionsNamed('Updated device')).not.toContain('device.restore');
    expect(actionsNamed('updated nonsense')).toEqual([]);
    expect(actionsNamed(' — ')).toEqual([]);
    expect(actionsNamed('%')).toEqual([]);
  });

  it('reads a word from its start, so the opposite is not found', () => {
    expect(actionsNamed('remov dev')).toContain('device.delete');
    expect(actionsNamed('moved device')).not.toContain('device.delete');
  });

  // A name of the list that changes here or there is found missing by this.
  it('finds every entry that a device has by the name the page shows', () => {
    const ofDevice = Object.entries(shown).filter(([action]) =>
      !action.includes('*') && /^(session_|screen_access_|(agent|device|remote\.session|terminal\.session|admin\.device|script|software|deployment|patch|alert|maintenance_occurrence|config_policy|backup\.job|ai\.script|automation\.run|monitor\.check|discovery\.scan|audit\.entry)\.)/.test(action));
    expect(ofDevice.length).toBeGreaterThan(100);
    expect(ofDevice.filter(([action, name]) => !actionsNamed(name).includes(action))).toEqual([]);
  });
});

describe('the names of queued commands', () => {
  const names = Object.entries(JSON.parse(
    readFileSync(resolve(__dirname, '../../../web/src/locales/en/admin.json'), 'utf8'),
  ).audit.commands as Record<string, string>);

  it('finds each by the name the page shows, with and without "Queued command"', () => {
    expect(names.length).toBeGreaterThan(60);
    expect(names.filter(([type, name]) => ![name, `Queued command: ${name}`].every((text) => actionsNamed(text).includes(`agent.command.${type}`)))).toEqual([]);
  });
});

describe('the search of the device feed', () => {
  it('takes the named actions beside the code and the name of the thing, in both arms, also for what a correction corrects', async () => {
    const arms = await search('Updated device');
    expect(arms).toHaveLength(2);
    for (const { sql: text, params } of arms) {
      expect(text).toMatch(/"audit_logs"\."action" in \(/);
      expect(text).toMatch(/"audit_logs"\."details"->>'correctsAction' in \(/);
      expect(text).toMatch(/"audit_logs"\."resource_name" ilike/);
      expect(params).toContain('device.update');
      expect(params).toContain('%Updated device%');
    }
  });

  it('takes the actions that a page names in its language, of those it knows', async () => {
    state.wheres = [];
    await queryDeviceEventFeed(DEVICE, {
      page: 1, limit: 10, includeAutomated: false, withTotal: false, search: 'Gerät zz', searchActions: ['device.update', 'no.such_action'],
    });
    const arms = state.wheres.map((where) => new PgDialect().sqlToQuery(sql`${where as SQL}`));
    expect(arms).toHaveLength(2);
    for (const { sql: text, params } of arms) {
      expect(text).toMatch(/"audit_logs"\."action" in \(/);
      expect(params).toContain('device.update');
      expect(params).not.toContain('no.such_action');
    }
  });

  it('finds a device command by the words the page shows for its type, in English and in another language', async () => {
    const english = await search('Run script');
    state.wheres = [];
    await queryDeviceEventFeed(DEVICE, {
      page: 1, limit: 10, includeAutomated: false, withTotal: false, search: 'Skript ausführen', searchActions: ['agent.command.script'],
    });
    const german = state.wheres.map((where) => new PgDialect().sqlToQuery(sql`${where as SQL}`));
    expect([english.length, german.length]).toEqual([2, 2]);
    for (const { sql: text, params } of [...english, ...german]) {
      expect(text).toMatch(/"audit_logs"\."resource_type" = \$\d+ and "audit_logs"\."resource_name" in \(/);
      expect(params).toEqual(expect.arrayContaining(['device_command', 'script']));
    }
  });

  it('leaves a search that names no action as it was', async () => {
    for (const { sql: text } of await search('PC-1 zz')) expect(text).not.toMatch(/ in \(/);
  });

  it('finds a queued command of any type by its words', async () => {
    for (const { sql: text, params } of await search('Queued command: Restart service')) {
      expect(text).toMatch(/"audit_logs"\."action" LIKE/);
      expect(params).toEqual(expect.arrayContaining(['agent.command.%', '%restart%', '%service%']));
    }
  });
});
