import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import AssignmentPreview from './AssignmentPreview';

describe('AssignmentPreview', () => {
  it('groups the digits of a large number of devices', () => {
    render(
      <AssignmentPreview
        rowKey="r1"
        preview={{ state: 'ready', count: 1284, href: '/devices', inOrganization: null, evaluating: false, admitted: null }}
      />,
    );
    expect(screen.getByTestId('applies-to-row-count-r1')).toHaveTextContent('1,284 devices you can see');
  });
});
