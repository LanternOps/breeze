import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ERROR_CODES } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';
import { FleetRequestError, previewFleetRequest, type FleetRequestBody } from '../../../lib/api/softwareDeploymentRequests';
import { MAX_FLEET_DEPLOYMENT_DEVICES } from './fleetErrorMessage';

/** Several groups are ticked one after the other: only the last choice is asked about. */
const ASK_AFTER_MS = 300;

/**
 * Under the choice of groups: says at once when they hold more devices than one
 * request takes, not only at the review. The server counts, as for the review:
 * the sizes shown at the groups count a device of two groups twice. Any other
 * answer, a failed one too, is left to the review.
 */
export function FleetTargetsLimit({ body }: { body: FleetRequestBody | null }) {
  const { t } = useTranslation('policies');
  const [over, setOver] = useState<{ groups: string; count: number } | null>(null);
  const latest = useRef(body);
  latest.current = body;
  const groups = body?.partnerGroupIds.join() ?? '';

  useEffect(() => {
    if (!groups) return;
    let live = true;
    const timer = setTimeout(() => {
      if (!latest.current) return;
      previewFleetRequest(latest.current).catch((err: unknown) => {
        if (!live || !(err instanceof FleetRequestError) || err.code !== ERROR_CODES.FLEET_DEPLOYMENT_TOO_MANY_DEVICES || err.count === undefined) return;
        setOver({ groups, count: err.count });
      });
    }, ASK_AFTER_MS);
    return () => {
      live = false;
      setOver(null);
      clearTimeout(timer);
    };
  }, [groups]);

  return (
    // Always there, so that the text is read out when it appears. A long list of groups does
    // not push it out of view: it stays above the wizard's bar with Next.
    <div role="status" className="sticky bottom-[3.25rem] z-10 rounded-md bg-background">
      {over !== null && over.groups === groups && (
        <p data-testid="deployment-fleet-over-limit" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {t('software.fleetDeployment.targetsOverLimit', { count: over.count, formatted: formatNumber(over.count), max: formatNumber(MAX_FLEET_DEPLOYMENT_DEVICES) })}
        </p>
      )}
    </div>
  );
}
