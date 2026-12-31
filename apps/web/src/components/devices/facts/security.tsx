/**
 * The antivirus, firewall, encryption and password policy facts on every full
 * device list (#15690). The security pages show the same columns and filters:
 * a page is a prepared opening of the list. Column ids are the ones people
 * saved on those pages, so they never change; nor do the cells' test ids.
 */
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import {
  DEVICE_FACTS,
  deviceFactField,
  type DeviceListSecurityStatusProjection,
  type FilterFieldDefinition,
} from '@breeze/shared';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { encryptionMethodLabel } from '../../security/encryptionLabels';
import type { ListColumn } from '../../shared/list/types';
import { CountValue, NotReported, Pill, Unknown, type PillTone } from './cells';
import { pageFieldOf, pageFieldsOf } from './pageFields';
import type { DeviceFactColumns } from './types';

type Report = DeviceListSecurityStatusProjection;

/** The row's security report; null for a network or manual row, which has none. */
export function securityStatusOf(row: DeviceRow): Report | null {
  if (row.class !== 'agent') return null;
  return (row.projections?.securityStatus as Report | undefined) ?? null;
}

const ANTIVIRUS_TONE: Record<string, PillTone> = { protected: 'green', unprotected: 'red' };
const ENCRYPTION_TONE: Record<string, PillTone> = { encrypted: 'green', partial: 'amber', unencrypted: 'red' };

/** The marker beside the status of a device that is offline or updating; the status itself is its last one (#14548). */
function deviceStateLabel(t: TFunction, status: string): string | null {
  if (status === 'offline') return t('security:securityAntivirusPage.offline');
  if (status === 'updating') return t('security:securityAntivirusPage.updating');
  return null;
}

/** A value of the report: not reported without a report, unknown where the report leaves it out. */
function reportValue<V>(row: DeviceRow, testId: string, value: (report: Report) => V | null | undefined, draw: (value: V) => ReactNode): ReactNode {
  const report = securityStatusOf(row);
  if (!report?.reported) return <NotReported testId={testId} />;
  const known = value(report);
  if (known === null || known === undefined || known === 'unknown') return <Unknown testId={testId} />;
  return draw(known);
}

/** Whether something of the device is encrypted that an escrowed key is expected for: not on Linux. */
const keyExpected = (row: DeviceRow, report: Report): boolean =>
  (report.encryptionStatus === 'encrypted' || report.encryptionStatus === 'partial') && row.os !== 'linux';

function columns(t: TFunction): ListColumn<DeviceRow>[] {
  const column = (
    id: string,
    field: keyof Report,
    label: string,
    cell: ListColumn<DeviceRow>['cell'],
    align?: 'right',
  ): ListColumn<DeviceRow> => ({
    id,
    label,
    sortKey: `securityStatus.${field}`,
    // A card draws one subtitle and leaves the others out: on a general list that is the device's status.
    card: 'field',
    ...(align ? { align } : {}),
    testId: `device-col-${id}`,
    exportProjection: { projection: 'securityStatus', field },
    cell,
  });
  const yesNo = (id: string, testPrefix: string, field: 'realTimeProtection' | 'firewallEnabled' | 'passwordPolicyCompliant', label: string, yes: string, no: string) =>
    column(id, field, label, (row) => {
      const testId = `${testPrefix}-${row.id}`;
      return reportValue(row, testId, (report) => report[field], (value) => <Pill tone={value ? 'green' : 'red'} testId={testId}>{value ? yes : no}</Pill>);
    });
  const count = (field: 'localAccounts' | 'adminAccounts', testPrefix: string, label: string) =>
    column(field, field, label, (row) => {
      const testId = `${testPrefix}-${row.id}`;
      return reportValue(row, testId, (report) => report[field], (value) => <CountValue value={value} testId={testId} />);
    }, 'right');
  const on = t('factsSecurity:values.on');
  const off = t('factsSecurity:values.off');

  return [
    column('antivirusProvider', 'provider', t('factsSecurity:columns.provider'), (row) => {
      const testId = `antivirus-provider-${row.id}`;
      // The product's name is the server's; `unknown` is a failed collection (#8538).
      return reportValue(row, testId, ({ provider }) => (provider?.id === 'unknown' ? null : provider?.name), (name) => <span className="text-sm" data-testid={testId}>{name}</span>);
    }),
    column('antivirusStatus', 'antivirusStatus', t('factsSecurity:columns.antivirusStatus'), (row) => {
      const testId = `antivirus-status-${row.id}`;
      const marker = securityStatusOf(row)?.reported ? deviceStateLabel(t, row.status) : null;
      return (
        <span className="inline-flex items-center gap-1.5">
          {reportValue(row, testId, (report) => report.antivirusStatus, (status) => (
            <Pill tone={ANTIVIRUS_TONE[status] ?? 'slate'} testId={testId}>{t(/* i18n-dynamic */ `factsSecurity:values.${status}`)}</Pill>
          ))}
          {marker && <span className="text-xs text-muted-foreground" data-testid={`antivirus-device-state-${row.id}`}>{marker}</span>}
        </span>
      );
    }),
    yesNo('antivirusRealTime', 'antivirus-realtime', 'realTimeProtection', t('factsSecurity:columns.realTimeProtection'), on, off),
    column('threatsDetected', 'threatsDetected', t('factsSecurity:columns.threatsDetected'), (row) => {
      const testId = `threats-detected-${row.id}`;
      return reportValue(row, testId, (report) => report.threatsDetected, (threats) => (threats === 0
        // Stored as 0 also when a report has no count, so 0 does not say that there are none.
        ? <span className="text-sm text-muted-foreground" data-testid={testId}>{t('factsSecurity:values.noneReported')}</span>
        : <CountValue value={threats} testId={testId} warnAbove={0} />));
    }, 'right'),
    yesNo('firewallEnabled', 'firewall-enabled', 'firewallEnabled', t('factsSecurity:columns.firewallEnabled'), on, off),
    column('encryptionStatus', 'encryptionStatus', t('factsSecurity:columns.encryptionStatus'), (row) => {
      const testId = `encryption-status-${row.id}`;
      return reportValue(row, testId, (report) => report.encryptionStatus, (state) => (
        <Pill tone={ENCRYPTION_TONE[state] ?? 'slate'} testId={testId}>{t(/* i18n-dynamic */ `factsSecurity:values.${state}`)}</Pill>
      ));
    }),
    column('encryptionMethod', 'encryptionMethod', t('factsSecurity:columns.encryptionMethod'), (row) => {
      const testId = `encryption-method-${row.id}`;
      return reportValue(row, testId, (report) => report.encryptionMethod, (method) => (
        <span className="text-sm" data-testid={testId}>{encryptionMethodLabel(method, (key) => t(/* i18n-dynamic */ key, { ns: 'security' }))}</span>
      ));
    }),
    // Read from the escrowed keys, not from the report: known for every device.
    column('recoveryKeyEscrowed', 'recoveryKeyEscrowed', t('factsSecurity:columns.recoveryKeyEscrowed'), (row) => {
      const testId = `encryption-escrow-${row.id}`;
      const report = securityStatusOf(row);
      if (report?.recoveryKeyEscrowed) return <Pill tone="green" testId={testId}>{t('security:securityEncryptionPage.escrowed')}</Pill>;
      if (report && keyExpected(row, report)) return <Pill tone="red" testId={testId}>{t('security:securityEncryptionPage.missing')}</Pill>;
      return <span className="text-sm text-muted-foreground" data-testid={testId}>{t('factsSecurity:values.no')}</span>;
    }),
    yesNo('passwordPolicyCompliant', 'password-compliant', 'passwordPolicyCompliant', t('factsSecurity:columns.passwordPolicyCompliant'),
      t('security:securityPasswordPolicyPage.compliant'), t('security:securityPasswordPolicyPage.nonCompliant')),
    count('localAccounts', 'password-local', t('factsSecurity:columns.localAccounts')),
    count('adminAccounts', 'password-admin', t('factsSecurity:columns.adminAccounts')),
  ];
}

/** The yes/no facts whose column says On and Off. */
const ON_OFF: ReadonlySet<string> = new Set(['securityStatus.firewallEnabled', 'securityStatus.realTimeProtection']);

/** What the filter offers: the shared facts and the page fields, whose definition is the web's (`pageFields.ts`). */
const FILTER_FIELDS: ReadonlyArray<{ key: string; values?: readonly string[] }> = [
  ...DEVICE_FACTS.security.fields.filter(({ key }) => !pageFieldOf(key)),
  ...pageFieldsOf('security'),
];

/** Every filter field's name, and its values' names. */
const filterLabels: DeviceFactColumns['filterLabels'] = (t) =>
  Object.fromEntries(FILTER_FIELDS.map(({ key, values }) => [key, {
    label: t(/* i18n-dynamic */ `factsSecurity:fields.${key.slice(key.lastIndexOf('.') + 1)}`),
    ...(values ? { values: Object.fromEntries(values.map((value) => [value, t(/* i18n-dynamic */ `factsSecurity:values.${value}`)])) } : {}),
    ...(ON_OFF.has(key) ? { values: { true: t('factsSecurity:values.on'), false: t('factsSecurity:values.off') } } : {}),
  }]));

export const SECURITY_FACT_COLUMNS: DeviceFactColumns = {
  columns,
  defaultColumns: ['antivirusStatus', 'firewallEnabled', 'encryptionStatus', 'passwordPolicyCompliant'],
  filterLabels,
};

/**
 * One security fact as a page's own filter field, under a name of the page's,
 * with the fact's operators that every server takes. A page needs it only for
 * a field that it draws in another way than the family does.
 */
export function securityFilterField(
  key: keyof DeviceListSecurityStatusProjection,
  label: string,
  kind: 'boolean' | 'nullableBoolean' | 'count' | { values: readonly string[]; labels: Record<string, string> },
): FilterFieldDefinition {
  const fact = deviceFactField(`securityStatus.${key}`);
  const base = {
    key: `securityStatus.${key}`,
    label,
    category: 'computed' as const,
    operators: [...(pageFieldOf(`securityStatus.${key}`)?.operators ?? (fact?.operators ?? []).filter((operator) => !fact?.newOperators?.includes(operator)))],
  };
  if (typeof kind === 'object') return { ...base, type: 'enum', enumValues: [...kind.values], enumLabels: kind.labels };
  return { ...base, type: kind === 'count' ? 'number' : 'boolean' };
}
