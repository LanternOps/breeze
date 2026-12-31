import { describe, expect, it } from 'vitest';
import { expectReadable, QUEUE_BASES } from '../../testUtils/themeContrast';
import { ACTION_BADGE_CLASS } from './auditPresentation';

const RAW_PALETTE =
  /-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d/;

// That every action code draws this one class string is pinned on the table
// itself, in AuditLogViewer.test.tsx.
describe('ACTION_BADGE_CLASS (#15916)', () => {
  it('is built from theme tokens only', () => {
    expect(ACTION_BADGE_CLASS).not.toMatch(RAW_PALETTE);
    expect(ACTION_BADGE_CLASS).not.toContain('dark:');
  });

  it('is readable in both themes, also in a hovered or selected row', () => {
    expectReadable('audit action badge', ACTION_BADGE_CLASS, [], QUEUE_BASES);
  });
});
