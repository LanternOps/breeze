import '@/lib/i18n';
import { act } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';

import RebootPromptPreview, { type RebootPromptPreviewSettings } from './RebootPromptPreview';

const settings: RebootPromptPreviewSettings = {
  rebootDelayMinutes: 15, rebootAllowDeferral: false, rebootMaxDeferrals: 3, rebootDeferralMinutes: 60,
  rebootPromptTitle: null, rebootPromptBody: null, rebootPromptButton: null,
};
const NOW = Date.UTC(2026, 9, 27, 10, 0, 0);

// #12735: the server formats the example time in its own zone, the browser in the user's.
// Hydrating one over the other must not throw the policy editor's server HTML away.
it('hydrates without a mismatch when the server and browser time zones differ', async () => {
  const container = document.createElement('div');
  container.innerHTML = renderToString(<RebootPromptPreview settings={settings} locale="en-US" timeZone="UTC" now={NOW} />);
  const recoverable: unknown[] = [];
  await act(async () => {
    hydrateRoot(container, <RebootPromptPreview settings={settings} locale="en-US" timeZone="Asia/Tokyo" now={NOW} />,
      { onRecoverableError: (error) => recoverable.push(error) });
  });
  expect(recoverable).toEqual([]);
  expect(container.querySelector('[data-testid="reboot-preview-consequence"]')).toHaveTextContent('7:15 PM');
});
