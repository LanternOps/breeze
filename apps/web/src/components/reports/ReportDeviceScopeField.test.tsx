import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const selector = vi.hoisted(() => ({ props: null as Record<string, any> | null }));
vi.mock('../filters/DeviceTargetSelector', () => ({
  DeviceTargetSelector: (props: Record<string, any>) => {
    selector.props = props;
    return (
      <div data-testid="target-selector">
        <button data-testid="pick-groups" onClick={() => props.onChange({ type: 'groups', groupIds: ['g-1', 'g-2'] })} />
        <button data-testid="pick-all" onClick={() => props.onChange({ type: 'all' })} />
      </div>
    );
  },
}));

import { ReportDeviceScopeField, reportTypeHasGroupScope } from './ReportDeviceScopeField';

describe('ReportDeviceScopeField (#13138)', () => {
  beforeEach(() => {
    selector.props = null;
  });

  it('renders DeviceTargetSelector with modes all and groups, no execution notice, orgId passed', () => {
    render(<ReportDeviceScopeField orgId="org-1" series={false} value={[]} onChange={vi.fn()} reportType="device_inventory" />);
    expect(screen.getByTestId('report-device-scope')).toBeTruthy();
    expect(selector.props?.modes).toEqual(['all', 'groups']);
    expect(selector.props?.executionTarget).toBe(false);
    expect(selector.props?.orgId).toBe('org-1');
    expect(selector.props?.groupOwnerScope).toBe('organization');
  });

  it('series mode lists partner groups only', () => {
    render(<ReportDeviceScopeField orgId="org-1" series value={['g-1']} onChange={vi.fn()} reportType="compliance" />);
    expect(selector.props?.groupOwnerScope).toBe('partner');
    expect(selector.props?.value).toEqual({ type: 'groups', groupIds: ['g-1'] });
  });

  it('choosing groups emits groupIds; All devices emits []', async () => {
    const onChange = vi.fn();
    render(<ReportDeviceScopeField orgId="org-1" series={false} value={[]} onChange={onChange} reportType="software_inventory" />);
    await userEvent.click(screen.getByTestId('pick-groups'));
    expect(onChange).toHaveBeenLastCalledWith(['g-1', 'g-2']);
    await userEvent.click(screen.getByTestId('pick-all'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('renders nothing for a type without group scope', () => {
    const { container } = render(<ReportDeviceScopeField orgId="org-1" series={false} value={[]} onChange={vi.fn()} reportType="alert_summary" />);
    expect(container.innerHTML).toBe('');
    expect(reportTypeHasGroupScope('alert_summary')).toBe(false);
    expect(reportTypeHasGroupScope('compliance')).toBe(true);
  });
});
