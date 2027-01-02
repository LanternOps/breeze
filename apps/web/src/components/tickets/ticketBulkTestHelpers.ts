import { fireEvent, screen } from '@testing-library/react';
import type { BulkField } from './ticketBulkChange';

/** Choose a field in the bulk bar, then its value. */
export function chooseBulk(field: BulkField, value: string): void {
  fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: field } });
  fireEvent.change(screen.getByTestId('tickets-bulk-value'), { target: { value } });
}
