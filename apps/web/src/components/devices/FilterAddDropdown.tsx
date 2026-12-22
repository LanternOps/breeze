// "+ Add filter" popover. Lists all V2_FILTER_FIELDS grouped by category,
// with a search-as-you-type box at top. Calls onSelect(field) when user picks.
import type { ReactNode } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { fieldCategoryLabel } from './filterFields';
import { useFilterFieldLookup } from './pageFilterFields';
import { useListCustomFieldDefinitions } from './useListCustomFieldDefinitions';
import { useClickOutside } from '../../hooks/useClickOutside';

export interface FilterAddDropdownProps {
  onSelect: (field: FilterFieldDefinition) => void;
  // Custom trigger renderer. Receives the open state + a toggle so callers can
  // present a differently-labeled button (e.g. the Devices toolbar's "More")
  // while reusing the same field-picker popover. Defaults to the dashed
  // "+ Add filter" pill used inside FilterChipBar.
  renderTrigger?: (args: { open: boolean; toggle: () => void }) => ReactNode;
  // Which edge the popover aligns to. Default 'left'; pass 'right' when the
  // trigger sits near the right edge (the Devices toolbar) so the 320px menu
  // doesn't spill off-screen.
  align?: 'left' | 'right';
  // Optional footer action to create a new device group. Shown only when
  // provided. The caller opens the shared DeviceGroupFormDialog (#13184 W3b),
  // the one create form for groups (an inline form here once made empty
  // static groups with no org owner, #9865).
  onCreateGroup?: () => void;
  // Field keys left out of the picker (an organization's Devices tab has no
  // Organization field: every row is that organization's).
  hiddenFields?: readonly string[];
}

export function FilterAddDropdown({ onSelect, renderTrigger, align = 'left', onCreateGroup, hiddenFields }: FilterAddDropdownProps) {
  const { t } = useTranslation('devices');
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useClickOutside(open, containerRef, () => setOpen(false));

  // Escape closes only this popover (not an enclosing drawer) and hands focus
  // back to the trigger, which `renderTrigger` does not expose a ref for.
  const onPopoverKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    setQ('');
    containerRef.current?.querySelector<HTMLElement>('button')?.focus();
  };

  // Subscribed (not just read) so the field list re-renders once #6594's
  // GET /custom-fields resolves — getAllFilterFields() itself reads a plain
  // module cache with no signal of its own, so useMemo needs a reactive
  // dependency to know when to recompute.
  const customFieldCount = useListCustomFieldDefinitions().length;
  const fieldLookup = useFilterFieldLookup();
  const hiddenKey = (hiddenFields ?? []).join('\u0000');
  const groups = useMemo(() => {
    const hidden = new Set(hiddenFields ?? []);
    const allFields = fieldLookup.all().filter((f) => !hidden.has(f.key));
    const lcq = q.toLowerCase().trim();
    const filtered = lcq
      ? allFields.filter(f =>
          f.label.toLowerCase().includes(lcq) ||
          f.key.toLowerCase().includes(lcq))
      : allFields;
    const byCat = new Map<string, FilterFieldDefinition[]>();
    for (const f of filtered) {
      const list = byCat.get(f.category) ?? [];
      list.push(f);
      byCat.set(f.category, list);
    }
    return Array.from(byCat.entries());
  }, [q, customFieldCount, hiddenKey, fieldLookup]);

  return (
    <div className="relative inline-block" ref={containerRef}>
      {renderTrigger ? (
        renderTrigger({ open, toggle: () => setOpen(o => !o) })
      ) : (
        <button
          type="button"
          data-testid="filter-add-button"
          onClick={() => setOpen(o => !o)}
          className="inline-flex items-center gap-1.5 rounded-full border border-dashed px-3 py-1 text-sm text-muted-foreground hover:bg-muted"
        >
          <Plus className="h-3.5 w-3.5" />
          {t('filterAddDropdown.addFilter')}
        </button>
      )}

      {open && (
        <div className={`absolute top-9 z-30 w-80 rounded-md border bg-popover shadow-lg ${align === 'right' ? 'right-0' : 'left-0'}`} role="dialog" onKeyDown={onPopoverKeyDown}>
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <Search className="h-4 w-4 text-muted-foreground" />
            <input
              ref={inputRef}
              type="text"
              data-testid="filter-add-search"
              placeholder={t('filterAddDropdown.searchPlaceholder')}
              value={q}
              onChange={e => setQ(e.target.value)}
              className="flex-1 bg-transparent text-sm outline-hidden"
            />
          </div>
          <div className="max-h-72 overflow-y-auto p-2">
            {groups.length === 0 && (
              <div className="px-2 py-4 text-center text-sm text-muted-foreground">{t('filterAddDropdown.noMatchingFields')}</div>
            )}
            {groups.map(([cat, fields]) => (
              <div key={cat} className="mb-2">
                <div className="px-2 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t(/* i18n-dynamic */ `filterAddDropdown.categories.${cat}`, { defaultValue: fieldCategoryLabel(cat) })}
                </div>
                <ul>
                  {fields.map(f => (
                    <li key={f.key}>
                      <button
                        type="button"
                        data-testid={`filter-add-field-${f.key}`}
                        onClick={() => {
                          onSelect(f);
                          setOpen(false);
                          setQ('');
                        }}
                        className="w-full rounded px-2 py-1 text-left text-sm hover:bg-muted"
                      >
                        {fieldLookup.translatesLabel(f.key)
                          ? t(/* i18n-dynamic */ `filterAddDropdown.fields.${f.key}`, { defaultValue: f.label })
                          : f.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          {onCreateGroup && (
            <button
              type="button"
              data-testid="filter-add-new-group"
              onClick={() => {
                setOpen(false);
                setQ('');
                onCreateGroup();
              }}
              className="flex w-full items-center gap-2 border-t px-3 py-2 text-left text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              {t('filterAddDropdown.newGroup')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
