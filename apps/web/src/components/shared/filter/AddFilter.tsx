import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Search } from 'lucide-react';
import type { FilterFieldDefinition } from '@breeze/shared';
import { useClickOutside } from '../../../hooks/useClickOutside';
import { fieldCategoryHeading, groupFieldsByCategory } from '../../filters/FieldSelector';

export interface AddFilterProps {
  fields: readonly FilterFieldDefinition[];
  onSelect(field: FilterFieldDefinition): void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** In a drawer the fields open in the flow, where a popover would be cut off. */
  inline?: boolean;
  testId: string;
}

/** "Add filter": the fields that may be added, by category, with a search. */
export function AddFilter({ fields, onSelect, triggerRef, inline = false, testId }: AddFilterProps) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const ownTriggerRef = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? ownTriggerRef;
  const searchRef = useRef<HTMLInputElement>(null);

  const close = () => {
    setOpen(false);
    setQuery('');
  };
  useClickOutside(open && !inline, rootRef, close);
  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  const groups = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matching = needle
      ? fields.filter((f) => f.label.toLocaleLowerCase().includes(needle) || f.key.toLocaleLowerCase().includes(needle))
      : fields;
    return groupFieldsByCategory(matching);
  }, [fields, query]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    // Only this list closes, not a drawer around it.
    event.preventDefault();
    event.stopPropagation();
    close();
    trigger.current?.focus();
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        data-testid={`${testId}-add`}
        className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed px-2.5 text-xs transition-colors hover:border-solid hover:bg-muted hover:text-foreground ${
          inline ? 'min-h-10' : 'min-h-6'
        } ${open ? 'border-solid bg-muted text-foreground' : 'text-muted-foreground'}`}
      >
        <Plus className="h-3 w-3" aria-hidden="true" />
        {t('filterBar.addFilter')}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t('filterBar.addFilter')}
          onKeyDown={onKeyDown}
          data-testid={`${testId}-fields`}
          className={`rounded-md border bg-popover ${inline ? 'mt-2' : 'absolute right-0 top-full z-30 mt-1 w-80 shadow-lg'}`}
        >
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('filters.searchFields')}
              aria-label={t('filters.searchFields')}
              data-testid={`${testId}-fields-search`}
              className="min-w-0 flex-1 bg-transparent text-sm outline-hidden"
            />
          </div>
          <div className="max-h-72 overflow-y-auto p-2">
            {groups.length === 0 && <p className="px-2 py-4 text-center text-sm text-muted-foreground">{t('filters.noFields')}</p>}
            {groups.map(([category, members]) => {
              const heading = fieldCategoryHeading(category, members);
              return (
                <section key={category} aria-label={heading} className="mb-2">
                  <p className="px-2 pb-1 text-xs font-semibold text-muted-foreground">{heading}</p>
                  <ul>
                    {members.map((field) => (
                      <li key={field.key}>
                        <button
                          type="button"
                          onClick={() => {
                            close();
                            onSelect(field);
                          }}
                          title={field.description}
                          data-testid={`${testId}-field-${field.key}`}
                          className={`w-full rounded px-2 py-1 text-left text-sm hover:bg-muted ${inline ? 'min-h-10' : ''}`}
                        >
                          {field.label}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
