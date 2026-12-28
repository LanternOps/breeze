import type { JSX } from 'react';
import { CheckCircle2, Clock, Loader2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { MissingValue } from '../shared/states';
import { ALL_SCOPES, PRODUCT_SCOPES } from './c2cConfigDraft';

const TONES = {
  good: { className: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400', Icon: CheckCircle2, spin: false },
  bad: { className: 'bg-red-500/15 text-red-600 dark:text-red-400', Icon: XCircle, spin: false },
  busy: { className: 'bg-blue-500/15 text-blue-600 dark:text-blue-400', Icon: Loader2, spin: true },
  waiting: { className: 'bg-amber-500/15 text-amber-600 dark:text-amber-400', Icon: Clock, spin: false },
} as const;

const STATUS_TONE: Record<string, keyof typeof TONES> = {
  active: 'good',
  completed: 'good',
  failed: 'bad',
  error: 'bad',
  revoked: 'bad',
  running: 'busy',
  syncing: 'busy',
  pending: 'waiting',
};

/** The name of a status, as the page shows it. */
export function useStatusLabel(): (status: string) => string {
  const { t } = useTranslation('common');
  return (status) => t(/* i18n-dynamic */ `longTail.c2c.C2CDashboard.status.${status.toLowerCase()}`, { defaultValue: status });
}

export function C2CStatus({ status }: { status: string }): JSX.Element {
  const label = useStatusLabel()(status);
  const known = STATUS_TONE[status.toLowerCase()];
  const tone = known ? TONES[known] : null;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${tone?.className ?? 'bg-muted text-muted-foreground'}`}
    >
      {tone && <tone.Icon className={`h-3 w-3 ${tone.spin ? 'animate-spin' : ''}`} aria-hidden="true" />} {label}
    </span>
  );
}

export function DateCell({ value }: { value: string | null }): JSX.Element {
  return value ? <>{formatDateTime(value)}</> : <MissingValue reason="notReported" />;
}

export function useProviderLabel(): (provider: string) => string {
  const { t } = useTranslation('common');
  return (provider) => {
    if (provider === 'microsoft365' || provider === 'microsoft_365') return t('longTail.c2c.C2CDashboard.providers.microsoft365');
    if (provider === 'google_workspace') return t('longTail.c2c.C2CDashboard.providers.googleWorkspace');
    return provider;
  };
}

/** What a configuration backs up, by its name. A value that the page does not know is shown as it is stored. */
export function useScopeLabel(): (scope: string) => string {
  const { t } = useTranslation('common');
  return (scope) => {
    if (PRODUCT_SCOPES[scope]) return PRODUCT_SCOPES[scope];
    return ALL_SCOPES.includes(scope) ? t(/* i18n-dynamic */ `longTail.c2c.configForm.scopes.${scope}`) : scope;
  };
}

export function formatBytes(bytes: number | null): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${formatNumber(bytes / 1024 ** exp, { maximumFractionDigits: 1 })} ${units[exp]}`;
}
