import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PartnerGroupEvaluationStatus } from './PartnerGroupDetails';

describe('partner group evaluation', () => {
  it('pluralizes one unevaluated organization and handles missing evaluation time', () => {
    const { rerender } = render(<PartnerGroupEvaluationStatus groupId="g" evaluation={{ state: 'partial', failedOrgs: 1, evaluatedAt: '2026-10-29T12:00:00Z' }} />);
    expect(screen.getByTestId('group-evaluation-g')).toHaveTextContent('1 org not evaluated');
    rerender(<PartnerGroupEvaluationStatus groupId="g" evaluation={{ state: 'current', failedOrgs: 0, evaluatedAt: null }} />);
    expect(screen.getByTestId('group-evaluation-g')).toHaveTextContent('Not evaluated yet');
  });
});
