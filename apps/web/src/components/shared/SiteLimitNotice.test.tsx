import { render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import SiteLimitNotice from './SiteLimitNotice';

it('says what the person can do here, why no more, and who can', () => {
  render(<SiteLimitNotice about="peripheralPolicies" />);
  expect(screen.getByRole('status')).toHaveTextContent(
    'Your access is limited to some sites. Peripheral policies hold for the whole organization, so you can view them but not change them. Somebody whose access is not limited to sites can change them.',
  );
});

it('names the thing of the page', () => {
  render(<SiteLimitNotice about="alertDelivery" />);
  expect(screen.getByTestId('site-limit-notice')).toHaveTextContent('You can still change the routing rules of your sites.');
});

it('can be drawn on the server', () => {
  expect(renderToString(<SiteLimitNotice about="customFields" />)).toContain('Custom fields hold for the whole organization');
});
