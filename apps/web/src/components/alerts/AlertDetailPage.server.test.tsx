// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '../../lib/i18n';

vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));

import AlertDetailPage from './AlertDetailPage';

it('the server draws the placeholder of the record', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<AlertDetailPage alertId="a-1" />)).toContain('data-testid="alert-detail-loading"');
});
