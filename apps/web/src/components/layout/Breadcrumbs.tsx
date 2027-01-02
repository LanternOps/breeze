import type { MouseEvent } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { titleWhileCut } from '../shared/titleWhileCut';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

interface BreadcrumbBase {
  href?: string;
  /** Accessible name of the link, when it says more than the label ("Back to sites"); it must contain the label. */
  linkLabel?: string;
  /** Hover text, e.g. the hostname behind a device's display name. Without one, a last part that is cut shows its own text. */
  title?: string;
  /** Extra context for assistive tech (rendered as `aria-description`). */
  description?: string;
  /**
   * Handles a plain left click instead of following `href` (e.g. soft-navigate
   * through the router). Modifier/middle clicks still open
   * `href` normally, so the crumb stays a real link.
   */
  onClick?: () => void;
}

/** A name as it stands, or for a page that has no translator (an Astro page) the key of one. */
export type BreadcrumbItem = BreadcrumbBase & ({ label: string; labelKey?: never } | { labelKey: string; label?: never });

function isPlainLeftClick(e: MouseEvent<HTMLAnchorElement>): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

interface BreadcrumbsProps {
  items: BreadcrumbItem[];
}

export default function Breadcrumbs({ items }: BreadcrumbsProps) {
  const { t } = useTranslation('common');
  if (items.length <= 1) return null;
  const labelOf = (item: BreadcrumbItem) => item.label ?? t(/* i18n-dynamic */ item.labelKey);

  return (
    <nav aria-label={t('layout.breadcrumb')} className="mb-4 min-w-0">
      <ol className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground">
        {items.map((item, index) => (
          <li
            key={index}
            className={`flex min-w-0 items-center gap-1 ${
              index === items.length - 1 ? 'max-w-[70%] shrink-0' : ''
            }`}
          >
            {index > 0 && (
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/50 shrink-0" />
            )}
            {item.href && index < items.length - 1 ? (
              <a
                href={item.href}
                title={item.title}
                aria-label={item.linkLabel}
                aria-description={item.description}
                onClick={
                  item.onClick
                    ? (e) => {
                        if (!isPlainLeftClick(e)) return;
                        e.preventDefault();
                        item.onClick?.();
                      }
                    : (e) => claimSamePageHashClick(e)
                }
                className="truncate transition-colors hover:text-foreground max-md:min-h-[32px] max-md:leading-8"
              >
                {labelOf(item)}
              </a>
            ) : (
              <span
                title={item.title}
                onPointerEnter={item.title ? undefined : titleWhileCut}
                className={index === items.length - 1 ? 'truncate text-foreground font-medium max-w-[200px]' : 'truncate'}
              >
                {labelOf(item)}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
