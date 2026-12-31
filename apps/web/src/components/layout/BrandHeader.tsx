import { sanitizeImageSrc } from '../../lib/safeImageSrc';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

interface BrandHeaderProps {
  /** Partner logo. Sanitized before render; falls back to the Breeze mark when null, unsafe or unreachable. */
  logoUrl: string | null;
  /** Partner name. Falls back to "Breeze" when null/empty. */
  name: string | null;
  /** The partner is not known yet: draw a placeholder, not the Breeze name that would then change. */
  pending?: boolean;
}

/** A logo at least this much wider than tall carries the name itself. */
const WORDMARK_RATIO = 1.6;

type LogoShape = 'loading' | 'mark' | 'wordmark' | 'failed';

const BREEZE_SVG = (
  <svg width="18" height="18" viewBox="0 0 64 64" fill="none" className="text-primary">
    <path
      d="M12 22C12 22 20 22 28 22C36 22 40 16 48 16C52 16 54 18 54 20C54 22 52 24 48 24C44 24 42 22 42 22"
      stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
    />
    <path
      d="M8 34C8 34 18 34 30 34C42 34 46 28 52 28C55 28 57 30 57 32C57 34 55 36 52 36C48 36 46 34 46 34"
      stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
    />
    <path
      d="M14 46C14 46 22 46 32 46C40 46 44 40 50 40C53 40 55 42 55 44C55 46 53 48 50 48C46 48 44 46 44 46"
      stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
    />
  </svg>
);

/**
 * The top of the open menu. A wide logo takes the whole row in place of the
 * name; a square one sits beside it. The icon rail has no room for either.
 */
export default function BrandHeader({ logoUrl, name, pending = false }: BrandHeaderProps) {
  const { t } = useTranslation('common');
  const src = sanitizeImageSrc(logoUrl);
  const label = name?.trim() || 'Breeze';
  // Kept with its URL, so a new logo is measured again.
  const [measured, setMeasured] = useState<{ src: string; shape: LogoShape } | null>(null);
  const shape: LogoShape = measured !== null && measured.src === src ? measured.shape : 'loading';
  const showLogo = src !== null && shape !== 'failed';
  const waiting = pending || (showLogo && shape === 'loading');

  return (
    <div className="relative flex min-w-0 flex-1 items-center gap-2">
      {showLogo && (
        <img
          key={src}
          src={src}
          alt={t('layout.logoAlt', { brand: label })}
          title={label}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            setMeasured({ src, shape: naturalWidth >= naturalHeight * WORDMARK_RATIO ? 'wordmark' : 'mark' });
          }}
          onError={() => setMeasured({ src, shape: 'failed' })}
          className={cn(
            'object-contain',
            shape === 'loading' && 'pointer-events-none absolute h-7 w-7 opacity-0',
            shape === 'mark' && 'h-7 w-7 shrink-0 rounded-md',
            shape === 'wordmark' && 'h-8 w-auto min-w-0 max-w-full object-left',
            // Logos are made for white paper (quotes, invoices): keep them on it in dark mode.
            shape !== 'loading' && 'dark:rounded-md dark:bg-white dark:p-1',
          )}
        />
      )}
      {waiting && (
        <div data-testid="brand-placeholder" aria-hidden="true" className="flex items-center gap-2">
          <div className="h-7 w-7 rounded-md bg-muted" />
          <div className="h-3.5 w-24 rounded-sm bg-muted" />
        </div>
      )}
      {!waiting && !showLogo && (
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/15">{BREEZE_SVG}</div>
      )}
      {!waiting && !(showLogo && shape === 'wordmark') && (
        <span title={label} className="min-w-0 truncate text-base font-semibold tracking-[-0.01em] text-foreground">{label}</span>
      )}
    </div>
  );
}
