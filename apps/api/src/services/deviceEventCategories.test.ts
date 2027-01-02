import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandTypes } from './commandTypes';
import { DEVICE_EVENT_CATEGORIES as AI_TOOL_CATEGORIES } from './aiToolSchemasDeviceOps';
import {
  CATEGORY_ALIASES,
  DEVICE_EVENT_CATEGORY_TABLE,
  categoryOfAction,
  resolveEventCategory,
  startsToRead,
} from './deviceEventCategories';

const SRC = path.resolve(__dirname, '..');

/**
 * The action codes that the code writes: dotted literals given to `action:`, also
 * as the two sides of a condition. A part that is filled in at run time reads `x`.
 */
function writtenActions(): string[] {
  const found = new Set<string>();
  for (const file of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file) || file.includes('__tests__')) continue;
    const source = readFileSync(path.join(SRC, file), 'utf8');
    for (const [, value] of source.matchAll(/\b(?:action|auditAction)\s*:\s*([^,;\n]{0,80}['"`][a-z0-9_]+\.[^,;\n]*)/g)) {
      for (const [, code] of value!.matchAll(/['"`]([a-z0-9_]+(?:\.(?:[A-Za-z0-9_]|\$\{[^}]*\})+)+)['"`]/g)) {
        found.add(code!.replace(/\$\{[^}]*\}/g, 'x'));
      }
    }
  }
  return [...found].sort();
}

/** As the SQL of the feed's filter reads it. */
function filterFinds(category: string, action: string): boolean {
  const { any, none } = startsToRead(category as never);
  const starts = (start: string) => action.startsWith(start);
  return (any === null || any.some(starts)) && !none.some(starts);
}

const firstWord = (text: string) => text.split(/[._]/)[0]!;
// commandQueue.ts writes the type of a command into its code.
const commands = Object.values(CommandTypes).map((type) => `agent.command.${type}`);
const actions = [...writtenActions(), ...commands];

describe('the categories of device activity', () => {
  it('reads the codes from the source', () => {
    expect(actions.length).toBeGreaterThan(800);
    expect(actions).toEqual(expect.arrayContaining(['device.patch.install.queue', 'maintenance_window.create', 'config_policy.assign']));
  });

  it.each([
    ['device.patch.install.queue', 'patch'],
    ['device.patch.rollback.queue', 'patch'],
    ['agent.command.install_patches', 'patch'],
    ['agent.command.patch_scan', 'patch'],
    ['agent.command.verify_packages', 'patch'],
    ['agent.command.repair_package', 'patch'],
    ['agent.command.backup_run', 'backup'],
    ['agent.command.mssql_restore', 'backup'],
    ['agent.command.bare_metal_rebuild', 'backup'],
    ['agent.command.hyperv_checkpoint', 'agent'],
    ['agent.command.reboot', 'agent'],
    ['update_ring.update', 'patch'],
    ['device.software.uninstall.queue', 'software'],
    ['agent.command.software_uninstall', 'software'],
    ['software_policy.remediate', 'software'],
    ['software.deployment.create', 'deployment'],
    ['device.maintenance.enable', 'maintenance'],
    ['maintenance_window.create', 'maintenance'],
    ['maintenance_occurrence.start', 'maintenance'],
    ['config_policy.assign', 'policy'],
    ['monitor.check.queue', 'monitoring'],
    ['monitoring.snmp.update', 'monitoring'],
    ['agent.command.script', 'script'],
    ['agent.command.result.submit', 'agent'],
    ['device.update', 'device'],
    ['admin.device.approve', 'device'],
    ['user.update', 'system'],
  ])('%s is called %s', (action, category) => {
    expect(categoryOfAction(action)).toBe(category);
  });

  it('a filter finds exactly the rows that carry its name', () => {
    const codes = [...actions, ...DEVICE_EVENT_CATEGORY_TABLE.flatMap(({ starts }) => starts.map((start) => `${start}x`))];
    const wrong = codes.flatMap((action) => DEVICE_EVENT_CATEGORY_TABLE
      .filter(({ category }) => filterFinds(category, action) !== (categoryOfAction(action) === category))
      .map(({ category }) => `${category}: ${action}`));
    expect(wrong).toEqual([]);
  });

  it('no code that begins like a known one is left without a category', () => {
    const known = new Set(DEVICE_EVENT_CATEGORY_TABLE.flatMap(({ starts }) => starts.map(firstWord)));
    // These begin a start of the table that is meant for a few codes only.
    for (const word of ['admin', 'config', 'mobile', 'hyperv', 'mssql', 'update', 'network']) known.delete(word);
    const without = actions.filter((action) => known.has(firstWord(action)) && categoryOfAction(action) === 'system');
    expect(without, 'add the start of these codes to DEVICE_EVENT_CATEGORY_TABLE').toEqual([]);
  });

  it('a code about a device names its subject: no patch, software or maintenance row is called "Device" or "Agent"', () => {
    const subjects = new Map(DEVICE_EVENT_CATEGORY_TABLE
      .filter(({ category }) => !['device', 'agent', 'system'].includes(category))
      .map(({ category }) => [category as string, category]));
    const wrong = actions.filter((action) => {
      const [area, subject] = action.replace(/^agent\.command\./, 'agent.').split('.');
      return (area === 'device' || area === 'agent') && subjects.has(firstWord(subject!))
        && categoryOfAction(action) !== subjects.get(firstWord(subject!));
    });
    expect(wrong).toEqual([]);
  });

  it('every start stands once', () => {
    const starts = DEVICE_EVENT_CATEGORY_TABLE.flatMap((row) => row.starts);
    expect(new Set(starts).size).toBe(starts.length);
  });

  it('reads the older names as the same category, and no others', () => {
    expect(resolveEventCategory('config_policy')).toBe('policy');
    expect(resolveEventCategory('monitor')).toBe('monitoring');
    for (const { category } of DEVICE_EVENT_CATEGORY_TABLE) expect(resolveEventCategory(category)).toBe(category);
    for (const unknown of ['', 'nope', 'constructor', 'toString']) expect(resolveEventCategory(unknown)).toBeNull();
    expect(Object.keys(CATEGORY_ALIASES)).toEqual(['config_policy', 'monitor']);
  });

  it('the AI tool offers the same categories', () => {
    expect([...AI_TOOL_CATEGORIES].sort()).toEqual(DEVICE_EVENT_CATEGORY_TABLE.map((row) => row.category).sort());
  });
});
