import { useEffect, useRef, type JSX } from 'react';
import { useTranslation } from 'react-i18next';

const INPUT = 'mt-2 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const BUTTON = 'text-xs font-medium text-primary hover:underline';

type StoredSecretFieldProps = {
  id: string;
  label: string;
  /** Null: the stored secret is kept. The page never has its value, so it cannot show one. */
  value: string | null;
  onChange(value: string | null): void;
  /** What is stored, in words. Absent when nothing is. */
  stored?: string;
  /** Offers Remove. Leave it out where the login does not work without the secret. */
  removable?: boolean;
  /** One secret per line, in place of a single hidden one. */
  multiline?: boolean;
  help?: string;
  testId: string;
};

/** A secret that is stored: said to be there, and replaced or removed only on purpose. */
export default function StoredSecretField({
  id, label, value, onChange, stored, removable = false, multiline = false, help, testId,
}: StoredSecretFieldProps): JSX.Element {
  const { t } = useTranslation('discovery');
  // Each of these buttons goes away with its press: the keyboard goes on to what took its place.
  const root = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const press = (next: string | null) => {
    pressed.current = true;
    onChange(next);
  };
  const kept = value === null;
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    root.current?.querySelector<HTMLElement>(kept ? 'button' : 'input, textarea')?.focus();
  }, [kept]);
  if (value === null) {
    return (
      <div ref={root} role="group" aria-labelledby={`${id}-label`}>
        <p id={`${id}-label`} className="text-sm font-medium">{label}</p>
        <div className="mt-2 flex min-h-10 flex-wrap items-center gap-3 text-sm">
          <span data-testid={`${testId}-stored`}>{stored}</span>
          <button type="button" className={BUTTON} onClick={() => press('')} data-testid={`${testId}-replace`}>
            {t('discoveryProfileForm.secret.replace')}
          </button>
          {removable && (
            <button type="button" className={BUTTON} onClick={() => press('')} data-testid={`${testId}-remove`}>
              {t('discoveryProfileForm.secret.remove')}
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div ref={root}>
      <label className="text-sm font-medium" htmlFor={id}>{label}</label>
      {multiline ? (
        <textarea id={id} rows={2} value={value} onChange={(event) => onChange(event.target.value)} className={`${INPUT} py-2`} />
      ) : (
        <input id={id} type="password" value={value} onChange={(event) => onChange(event.target.value)} className={`${INPUT} h-10`} />
      )}
      {help && <p className="mt-1 text-xs text-muted-foreground">{help}</p>}
      {stored && (
        <p className="mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
          {removable && value.trim() === '' && <span>{t('discoveryProfileForm.secret.willBeRemoved')}</span>}
          <button type="button" className={BUTTON} onClick={() => press(null)} data-testid={`${testId}-keep`}>
            {t('discoveryProfileForm.secret.keep')}
          </button>
        </p>
      )}
    </div>
  );
}
