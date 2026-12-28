import type { FilterFieldDefinition } from '@breeze/shared';

/** The key a field's editor, starting value and labels are looked up by; the condition keeps `field.key`. */
export const fieldBaseKey = (field: FilterFieldDefinition): string => field.baseKey ?? field.key;
