import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('mounts one persistent dock island for all dashboard tools', () => {
  const source = readFileSync(join(__dirname, 'DashboardLayout.astro'), 'utf8');
  expect(source.match(/<DockShell client:load transition:persist \/>/g) ?? []).toHaveLength(1);
  expect(source).not.toMatch(/<(AiChatSidebar|HelpPanel)\b/);
});
