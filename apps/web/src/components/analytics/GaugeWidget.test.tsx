import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';
import GaugeWidget from './GaugeWidget';

describe('GaugeWidget', () => {
  it.each([
    ['good', 50],
    ['warning', 75],
    ['critical', 95],
  ])('the figure can be read when the state is %s', (status, value) => {
    render(<GaugeWidget title="Memory" value={value} thresholds={{ warning: 70, critical: 90 }} />);
    expect(screen.getByTestId('analytics-gauge')).toHaveAttribute('data-status', status);
    expectReadable(status, screen.getByText(`${value}%`).className, [], PANE_BASES);
  });
});
