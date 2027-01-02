import { describe, it } from 'vitest';
import { expectReadable, QUEUE_BASES } from '../../testUtils/themeContrast';
import { approvalBadge, statusBadge } from './CisRemediationRow';

// The texts kept their dark colour on the dark page (contrast 1.4 to 2.4).
describe('the marks of a CIS remediation are readable in light and dark', () => {
  it.each(Object.entries(statusBadge))('status %s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
  it.each(Object.entries(approvalBadge))('approval %s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
});
