import '../../lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AlertAiVerdictSummaryDto } from '@breeze/shared';
import { expectReadable, QUEUE_BASES } from '../../testUtils/themeContrast';
import AlertVerdictBadge from './AlertVerdictBadge';

const KINDS: AlertAiVerdictSummaryDto['classification'][] = ['actionable', 'transient_self_healed', 'recurring_pattern', 'duplicate_of_group', 'needs_human'];
const verdict = (classification: AlertAiVerdictSummaryDto['classification']): AlertAiVerdictSummaryDto => ({
  id: 'verdict-1', classification, confidence: 0.61, rationale: 'Made up.', patternKind: null,
  feedback: 'down', feedbackBy: 'user-2', feedbackByName: 'Test Colleague', suggestedIntentId: null, createdAt: '2026-12-01T00:00:00Z',
});

describe('the AI verdict on an alert', () => {
  it.each(KINDS)('%s: every word can be read, in a row and on a card', (kind) => {
    render(<AlertVerdictBadge compact verdict={verdict(kind)} onFeedback={vi.fn()} />);
    const badge = screen.getByTestId('alert-verdict-badge');
    expectReadable(kind, badge.className, [], QUEUE_BASES);
    // The words inherit that colour: nothing between them and the badge fades it.
    for (const inner of badge.querySelectorAll('span, button')) expect(inner.className).not.toMatch(/(^|\s)opacity-/);
    expect(badge.className).not.toMatch(/text-\[1[01]px\]/);
  });

  it('shows which vote was given by more than its place', () => {
    render(<AlertVerdictBadge verdict={verdict('needs_human')} onFeedback={vi.fn()} />);
    const [up, down] = ['up', 'down'].map((vote) => screen.getByTestId(`alert-verdict-feedback-${vote}`));
    expect(down!.className).not.toBe(up!.className);
    expect(screen.getByRole('button', { name: 'This verdict was not helpful' })).toBe(down);
  });
});
