import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import ApprovalDeviceList from './ApprovalDeviceList';

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const device = (n: number) => ({ id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`, displayName: `Front desk ${n}`, hostname: `host-${n}` });

describe('ApprovalDeviceList', () => {
  it('sets the names as running text, so that no comma stands alone at the start of a line', () => {
    render(<ApprovalDeviceList testId="list" list={{ total: 2, orgName: null, devices: [device(1), device(2)], unnamed: 0 } as never} />);
    const first = screen.getByRole('link', { name: 'Front desk 1' });
    expect(first).toHaveClass('inline');
    expect(first).not.toHaveClass('inline-flex');
    expect(first.className).toContain('[&>span]:inline!');
    expect(first.parentElement).toHaveTextContent('Front desk 1, Front desk 2');
  });
});
