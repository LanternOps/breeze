/** A command in the list of activities has the words of the card of queued actions (#14905). */
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import type { SupportedLocale } from '@breeze/shared';
import { useActivityTitle } from './activityTitle';
import { useQueuedActionName } from './queuedActionName';

afterEach(async () => { await act(async () => { await applyLocale('en'); }); });

const queued = (type: string) => ({ action: 'device.command.queue', message: 'x', resource: { type: 'device_command', name: type } });

it.each<[SupportedLocale, string, string]>([
  ['en', 'Run script', 'Update agent'],
  ['de-DE', 'Skript ausführen', 'Agent aktualisieren'],
])('names the command, not its code, in %s', async (locale, script, update) => {
  await act(async () => { await applyLocale(locale); });
  const title = renderHook(() => useActivityTitle()).result.current;
  const name = renderHook(() => useQueuedActionName()).result.current;
  expect(title(queued('script'))).toMatch(new RegExp(` — ${script}$`));
  expect(title(queued('update'))).toMatch(new RegExp(` — ${update}$`));
  expect(title(queued('script')).endsWith(name('script'))).toBe(true);
});

it('leaves the name of any other thing as it is, also when it reads like a code', () => {
  const title = renderHook(() => useActivityTitle()).result.current;
  expect(title({ action: 'script.run', resource: { type: 'script', name: 'update' } })).toBe('Ran script — update');
  expect(title({ action: 'device.command.queue', resource: { type: 'device_command', name: null } })).toBe('Queued a command');
  expect(title({ action: 'device.update', resource: { type: 'device', name: 'HOST-1' } })).toBe('Updated device');
});
