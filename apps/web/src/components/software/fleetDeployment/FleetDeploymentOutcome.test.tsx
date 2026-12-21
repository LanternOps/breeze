import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/EntityLink', () => ({
  EntityLink: ({ kind, id, name }: { kind: string; id: string; name: string }) => (
    <a data-testid={`${kind}-record-link`} href={`/${kind}/${id}`}>{name}</a>
  ),
}));

import FleetDeploymentOutcome from './FleetDeploymentOutcome';

const org = (orgId: string, outcome: 'created' | 'existing' | 'failed' | 'not_created', message?: string) => ({
  orgId,
  orgName: `Org ${orgId}`,
  outcome,
  deploymentIds: outcome === 'not_created' ? [] : [`d-${orgId}`],
  deviceCount: 2,
  ...(message ? { message } : {}),
});

const noop = () => undefined;

describe('FleetDeploymentOutcome', () => {
  it('renders one row per organization with a link and the four outcome labels', () => {
    render(
      <FleetDeploymentOutcome
        organizations={[org('a', 'created'), org('b', 'existing'), org('c', 'failed', 'push failed'), org('d', 'not_created')]}
        onRetry={noop}
        onViewRequest={noop}
        onStartNew={noop}
      />,
    );
    expect(screen.getAllByTestId('org-record-link')).toHaveLength(4);
    expect(screen.getByTestId('deployment-fleet-outcome-kind-a')).toHaveTextContent('Created');
    expect(screen.getByTestId('deployment-fleet-outcome-kind-b')).toHaveTextContent('Already created');
    expect(screen.getByTestId('deployment-fleet-outcome-kind-c')).toHaveTextContent('Created, push failed');
    expect(screen.getByTestId('deployment-fleet-outcome-kind-d')).toHaveTextContent('Not created');
    expect(screen.getByTestId('deployment-fleet-outcome-org-c')).toHaveTextContent('push failed');
  });

  it('shows the retry button only when some organization is not created', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <FleetDeploymentOutcome organizations={[org('a', 'created'), org('d', 'not_created')]} onRetry={onRetry} onViewRequest={noop} onStartNew={noop} />,
    );
    fireEvent.click(screen.getByTestId('deployment-fleet-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<FleetDeploymentOutcome organizations={[org('a', 'created')]} onRetry={onRetry} onViewRequest={noop} onStartNew={noop} />);
    expect(screen.queryByTestId('deployment-fleet-retry')).not.toBeInTheDocument();
  });

  it('disables the retry while a resend is in flight and offers no view link when nothing was created', () => {
    render(
      <FleetDeploymentOutcome organizations={[org('d', 'not_created')]} retrying onRetry={noop} onViewRequest={noop} onStartNew={noop} />,
    );
    expect(screen.getByTestId('deployment-fleet-retry')).toBeDisabled();
    expect(screen.queryByTestId('deployment-fleet-view-request')).not.toBeInTheDocument();
    expect(screen.getByRole('heading')).toHaveTextContent('No organization got a deployment');
  });

  it('reports a request with at least one deployment as a request, with a view link', () => {
    const onViewRequest = vi.fn();
    render(<FleetDeploymentOutcome organizations={[org('a', 'created'), org('d', 'not_created')]} onRetry={noop} onViewRequest={onViewRequest} onStartNew={noop} />);
    expect(screen.getByRole('heading')).toHaveTextContent('Fleet deployment request');
    fireEvent.click(screen.getByTestId('deployment-fleet-view-request'));
    expect(onViewRequest).toHaveBeenCalledTimes(1);
  });

  it('links the software policy hint to software policies', () => {
    render(<FleetDeploymentOutcome organizations={[org('a', 'created')]} onRetry={noop} onViewRequest={noop} onStartNew={noop} />);
    expect(screen.getByTestId('deployment-fleet-policy-link')).toHaveAttribute('href', '/software#policies');
  });
});
