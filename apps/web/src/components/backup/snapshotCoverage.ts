import type { TFunction } from 'i18next';

export function isIncomplete(snapshot: { coverageKind?: string | null }): boolean {
  return snapshot.coverageKind === 'seed_checkpoint';
}

export function recoveryOptionLabel(t: TFunction, snapshot: { coverageKind?: string | null }, label: string): string {
  return isIncomplete(snapshot) ? `${t('backup:seedRestore.partial')} — ${label}` : label;
}
