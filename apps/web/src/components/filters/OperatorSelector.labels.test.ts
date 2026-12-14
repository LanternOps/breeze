import { describe, it, expect } from 'vitest';
import { OPERATOR_LABELS } from './OperatorSelector';

describe('OPERATOR_LABELS', () => {
  it('gives the null operators labels distinct from the array-empty operators', () => {
    expect(OPERATOR_LABELS.isNull).toBe('is null');
    expect(OPERATOR_LABELS.isNotNull).toBe('is not null');
    expect(OPERATOR_LABELS.isNull).not.toBe(OPERATOR_LABELS.isEmpty);
    expect(OPERATOR_LABELS.isNotNull).not.toBe(OPERATOR_LABELS.isNotEmpty);
  });
});
