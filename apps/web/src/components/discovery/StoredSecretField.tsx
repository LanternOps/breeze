import { useEffect, useRef, type JSX } from 'react';
import { useTranslation } from 'react-i18next';

const INPUT = 'mt-2 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const BUTTON = 'text-xs font-medium text-primary hover:underline';

/** Null: what is stored is kept. False: it is removed on save. A string: what was typed. */
export type StoredSecret = string | null | false;

type StoredSecretFieldProps = {
  id: string;
  label: string;
  /** The page never has the value of a stored secret, so it cannot show one. */
  value: StoredSecret;
  onChange(value: StoredSecret): void;
  /** What is stored, in words. Absent when nothing is. */
  stored?: string;
  /** Offers Remove. Leave it out where the login does not work without the secret. */
  removable?: boolean;
  /** One secret per line, in place of a single hidden one. */
  multiline?: boolean;
  help?: string;
  /** What the button that keeps the stored secret says, in place of "Keep what is stored". */
  keepLabel?: string;
  /** Why the save is held at this field. */
  error?: string;
  testId: string;
};

/** A secret that is stored: said to be there, and replaced or removed only on purpose. */
export default function StoredSecretField({
  id, label, value, onChange, stored, removable = false, multiline = false, help, keepLabel, error, testId,
}: StoredSecretFieldProps): JSX.Element {
  const { t } = useTranslation('discovery');
  // Each of these buttons goes away with its press: the keyboard goes on to what took its place.
  const root = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const press = (next: StoredSecret) => {
    pressed.current = true;
    onChange(next);
  };
  const typing = typeof value === 'string';
  const mode = typing ? 'typing' : value === null ? 'kept' : 'removed';
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    root.current?.querySelector<HTMLElement>(typing ? 'input, textarea' : 'button')?.focus();
  }, [mode, typing]);
  const keepButton = (
    <button type="button" className={BUTTON} onClick={() => press(null)} data-testid={`${testId}-keep`}>
      {keepLabel ?? t('discoveryProfileForm.secret.keep')}
    </button>
  );
  if (value === false) {
    return (
      <div ref={root} role="group" aria-labelledby={`${id}-label`}>
        <p id={`${id}-label`} className="text-sm font-medium">{label}</p>
        <div className="mt-2 flex min-h-10 flex-wrap items-center gap-3 text-sm">
          <span data-testid={`${testId}-removed`}>{t('discoveryProfileForm.secret.willBeRemoved')}</span>
          {keepButton}
        </div>
        {error && <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-destructive">{error}</p>}
      </div>
    );
  }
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
            <button type="button" className={BUTTON} onClick={() => press(false)} data-testid={`${testId}-remove`}>
              {t('discoveryProfileForm.secret.remove')}
            </button>
          )}
        </div>
      </div>
    );
  }
  const described = {
    'aria-invalid': Boolean(error),
    'aria-describedby': error ? `${id}-error` : undefined,
  };
  const border = error ? 'border-destructive' : '';
  return (
    <div ref={root}>
      <label className="text-sm font-medium" htmlFor={id}>{label}</label>
      {multiline ? (
        <textarea id={id} rows={2} value={value} onChange={(event) => onChange(event.target.value)} className={`${INPUT} ${border} py-2`} {...described} />
      ) : (
        <input id={id} type="password" value={value} onChange={(event) => onChange(event.target.value)} className={`${INPUT} ${border} h-10`} {...described} />
      )}
      {help && <p className="mt-1 text-xs text-muted-foreground">{help}</p>}
      {error && <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-destructive">{error}</p>}
      {stored && <p className="mt-1 text-xs">{keepButton}</p>}
    </div>
  );
}
