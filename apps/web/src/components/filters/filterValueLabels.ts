/**
 * The words a filter value reads as (#14387): one place for the chips, the
 * value pickers and the group cards, so none of them shows a raw value
 * ("online", "macos", "yes"). A field's fixed values read as the labels the
 * rest of the app uses for them (the Devices list's Status and OS, the device
 * role, function and warranty labels); a yes/no value reads as Yes or No,
 * whether it is held as true/false or as the texts the server also reads.
 *
 * `filterValueLabels.test.ts` walks every field with fixed values in the
 * catalog (`filterFields.ts`), so a value added there without a label fails.
 */
import { DEVICE_FUNCTION_LABELS, type FilterFieldDefinition } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { fieldBaseKey } from './fieldBaseKey';

/** Proper nouns, the same in every language: the Devices list's OS labels. */
export const OS_TYPE_LABELS: Readonly<Record<string, string>> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

/** Processor architectures: identifiers, the same in every language. */
const ARCHITECTURE_LABELS: Readonly<Record<string, string>> = { x64: 'x64', x86: 'x86', arm64: 'ARM64' };

/** A key's text in the current language, or undefined when the catalog has no such key. */
const translated = (key: string): string | undefined => (i18n.exists(key) ? i18n.t(/* i18n-dynamic */ key) : undefined);

const own = (table: Readonly<Record<string, string>>, value: string): string | undefined =>
  Object.hasOwn(table, value) ? table[value] : undefined;

/**
 * The label of one of a catalog field's fixed values, by field key. Only a
 * value the field lists is looked up (`enumValues`), so a stray value never
 * reads as an unrelated catalog entry.
 */
const FIXED_VALUE_LABELS: Readonly<Record<string, (value: string) => string | undefined>> = {
  status: (v) => translated(`devices:deviceList.statuses.full.${v}`),
  osType: (v) => own(OS_TYPE_LABELS, v),
  architecture: (v) => own(ARCHITECTURE_LABELS, v),
  deviceRole: (v) => translated(`devices:deviceList.roles.${v}`),
  deviceFunction: (v) => own(DEVICE_FUNCTION_LABELS, v),
  workloadRuntimes: (v) => translated(`devices:workloads.runtimes.${v}`),
  watchdogStatus: (v) => translated(v === 'offline' ? 'devices:deviceList.statuses.full.offline' : `common:filters.value.watchdogStatus.${v}`),
  'hardware.health': (v) => translated(`devices:hardwareHealth.${v}`),
  'warranty.status': (v) => translated(`devices:deviceWarrantyCard.status.${v === 'subscription_active' ? 'appleCareSubscription' : v}`),
};

/** Whether the catalog field's fixed value has a label of its own (the sweep test asks this). */
export function hasFixedValueLabel(field: FilterFieldDefinition, value: string): boolean {
  return Boolean(field.enumValues?.includes(value) && FIXED_VALUE_LABELS[fieldBaseKey(field)]?.(value));
}

/** The texts that mean yes or no on a yes/no field, besides true and false (QuickAddChips stores 'yes'). */
const YES_TEXTS: readonly unknown[] = [true, 'true', 'yes'];
const NO_TEXTS: readonly unknown[] = [false, 'false', 'no'];

/** true / false for a yes/no value held in any of the forms the server reads; null for anything else. */
export function yesNoValue(value: unknown): boolean | null {
  if (YES_TEXTS.includes(value)) return true;
  if (NO_TEXTS.includes(value)) return false;
  return null;
}

/** "Yes" / "No", translated. */
export function yesNoLabel(yes: boolean): string {
  return yes ? i18n.t('common:labels.yes') : i18n.t('common:labels.no');
}

/** snake_case / camelCase to Title Case: the last resort for a value no label covers. */
export function titleCaseValue(value: string): string {
  return value
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * How one value of a field reads. A field's own labels (`enumLabels`, a
 * page's columns, the group picker, On and Off of a yes/no fact) come first; then the catalog's labels
 * for its fixed values; then Yes / No on a yes/no field. Anything else is
 * returned as it is (free text, a hostname), or `null` when `fallback` is
 * 'none' so the caller can choose (an unknown group id, a Title-Cased enum).
 */
export function filterValueLabel(field: FilterFieldDefinition | undefined, value: unknown): string;
export function filterValueLabel(field: FilterFieldDefinition | undefined, value: unknown, fallback: 'none'): string | null;
export function filterValueLabel(field: FilterFieldDefinition | undefined, value: unknown, fallback: 'raw' | 'none' = 'raw'): string | null {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (field?.enumLabels && Object.hasOwn(field.enumLabels, text)) return field.enumLabels[text];
  if (field && hasFixedValueLabel(field, text)) return FIXED_VALUE_LABELS[fieldBaseKey(field)]!(text)!;
  if (field?.type === 'boolean') {
    const yes = yesNoValue(value);
    if (yes !== null) return field.enumLabels?.[String(yes)] ?? yesNoLabel(yes);
  }
  return fallback === 'none' ? null : text;
}
