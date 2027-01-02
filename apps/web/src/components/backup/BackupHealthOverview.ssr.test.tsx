// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import BackupHealthOverview from './BackupHealthOverview';

describe('Backup health on the server', () => {
  it('draws without a window: the address is read after the first render', () => {
    expect(typeof window).toBe('undefined');
    expect(renderToString(<BackupHealthOverview orgId="org-1" />)).toContain('backup-health-filter-health');
  });
});
