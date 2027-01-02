// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import PeripheralActivityLog from './PeripheralActivityLog';
import PeripheralPage from './PeripheralPage';
import PeripheralPoliciesList from './PeripheralPoliciesList';
import PeripheralPolicyForm from './PeripheralPolicyForm';

it('renders on the server, where there is no window', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<PeripheralPage />)).toContain('peripheral-tab-');
  expect(() => renderToString(<PeripheralPoliciesList />)).not.toThrow();
  expect(() => renderToString(<PeripheralActivityLog />)).not.toThrow();
  expect(() => renderToString(<PeripheralPolicyForm onClose={() => {}} />)).not.toThrow();
});
