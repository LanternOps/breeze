import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useFeaturesStore } from '../../stores/featuresStore';
import { LoadErrorState, LoadingState } from '../shared/states';

/**
 * What a flow page draws while flows are not known to be on (`useFlowsGate`). Nothing while the
 * runtime config is first read; "not found" where it says that flows are off. A config that could
 * not be read says nothing about flows: that is a failed load, as on the flow's record page.
 * A page that shows no flow says with `offText` that flows are off.
 * Mount it inside a `StateRegion`, which keeps focus over Retry.
 */
export function FlowsUnavailable({ offText }: { offText?: string } = {}): JSX.Element | null {
  const { t } = useTranslation('flows');
  const loaded = useFeaturesStore((s) => s.loaded);
  const configOk = useFeaturesStore((s) => s.configOk);
  const reloading = useFeaturesStore((s) => s.reloading);
  if (!loaded) return null;
  if (configOk) {
    return <p className="p-4 text-sm text-muted-foreground" data-testid="flow-not-found">{offText ?? t('errors.notFound')}</p>;
  }
  if (reloading) return <LoadingState layout="block" testId="flows-config-loading" />;
  return (
    <LoadErrorState
      error={{ kind: 'error', retryable: true }}
      onRetry={() => void useFeaturesStore.getState().reload()}
      title={t('errors.loadFailed')}
      testId="flows-config-failed"
    />
  );
}
