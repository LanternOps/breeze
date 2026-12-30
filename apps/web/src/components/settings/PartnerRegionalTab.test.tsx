import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PartnerRegionalTab from './PartnerRegionalTab';
import '../../lib/i18n';

describe('PartnerRegionalTab', () => {
  it('says beside date and time format that report PDFs and the emails that send reports follow them', () => {
    render(<PartnerRegionalTab timezone="UTC" dateFormat={undefined} timeFormat={undefined} language={undefined}
      onTimezoneChange={vi.fn()} onDateFormatChange={vi.fn()} onTimeFormatChange={vi.fn()} onLanguageChange={vi.fn()} />);
    const words = 'Used in report PDFs and in the emails that send reports.';
    expect(screen.getByLabelText('Date Format')).toHaveAccessibleDescription(words);
    expect(screen.getByRole('radiogroup', { name: 'Time Format' })).toHaveAccessibleDescription(words);
  });
});
