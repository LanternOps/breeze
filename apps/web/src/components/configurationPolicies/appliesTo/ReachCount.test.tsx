import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { deviceCountPhrase } from '../page/ReachLine';
import ReachCount from './ReachCount';

it.each([[1284, false, '1,284 devices'], [1284, true, 'At least 1,284 devices'], [1, false, '1 device']])('%s devices, partial %s', (direct, partial, text) => {
  render(<ReachCount reach={{ direct, throughChildren: 0, partial } as never} count="direct" testId="reach" />);
  expect(screen.getByTestId('reach')).toHaveTextContent(new RegExp(`^${text}$`));
  expect(deviceCountPhrase(direct, partial).toLowerCase()).toBe(text.toLowerCase());
});
