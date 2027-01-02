import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** How long a new card ignores clicks when it replaces something the person was using. */
export const SETTLE_MS = 600;

const BUTTON = 'inline-flex items-center justify-center rounded-md px-4 py-2 text-sm font-medium';
export const PRIMARY = `${BUTTON} bg-primary text-primary-foreground hover:bg-primary/90`;
export const SECONDARY = `${BUTTON} border hover:bg-muted`;

interface Props {
  testId: string;
  /** Which of the texts of this state it shows. */
  data?: { reason?: string; variant?: string };
  title: string;
  children: ReactNode;
  /**
   * The card took the place of the Connect button or of the remote screen. The
   * second half of a double-click, or keys meant for the remote, would land on
   * the action that gets the focus.
   */
  settle?: boolean;
  /** The one with `data-main-action` gets the focus. */
  actions?: ReactNode;
}

/** One state of the page: a heading, what it means, and what to do next. */
export function StateCard({ testId, data, title, children, settle = false, actions }: Props) {
  const ref = useRef<HTMLElement>(null);
  const shownAt = useRef(0);

  useEffect(() => {
    shownAt.current = Date.now();
    ref.current?.querySelector<HTMLElement>('[data-main-action]')?.focus();
  }, []);

  const holdEarlyClick = (event: MouseEvent) => {
    if (!settle || Date.now() - shownAt.current >= SETTLE_MS) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <main className="flex min-h-dvh items-center justify-center p-4">
      <section
        ref={ref}
        data-testid={testId}
        data-reason={data?.reason}
        data-variant={data?.variant}
        onClickCapture={holdEarlyClick}
        className="w-full max-w-lg space-y-4 rounded-lg border bg-card p-6 shadow-xs"
      >
        <h1 className="text-lg font-semibold">{title}</h1>
        <div className="space-y-3 text-sm text-muted-foreground">{children}</div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </section>
    </main>
  );
}

/** A full page load, so the page being left gets `pagehide` and ends its session. */
export function BackToDevice({ deviceId, main = false }: { deviceId: string; main?: boolean }) {
  const { t } = useTranslation('remote');
  return (
    <a
      href={`/devices/${encodeURIComponent(deviceId)}`}
      data-astro-reload
      data-testid="browser-desktop-back"
      data-main-action={main || undefined}
      className={SECONDARY}
    >
      {t('browserDesktop.actions.backToDevice')}
    </a>
  );
}
