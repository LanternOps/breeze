import { Globe, Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { ActionMenuItem } from '@/components/shared/ActionMenu';
import type { ConnectMenu } from './connectMenuModel';

/** A pick from the menu. */
export type ConnectChoice = { kind: 'builtin' } | { kind: 'provider'; id: string } | { kind: 'browser' };

/** The split button's menu (#10922) in words. */
export function useConnectMenuItems({ items }: ConnectMenu, onChoose: (choice: ConnectChoice) => void): ActionMenuItem[] {
  const { t } = useTranslation('remote');
  return items.map((item): ActionMenuItem => {
    if (item.kind === 'provider') {
      const { id, label, kind } = item.tool;
      return {
        id: `tool-${id}`,
        label,
        description: kind === 'web' ? t('connectDesktopButton.split.opensInBrowser') : undefined,
        onSelect: () => onChoose({ kind: 'provider', id }),
        disabled: item.disabled,
        testId: `connect-desktop-tool-${id}`,
      };
    }
    if (item.kind === 'builtin') {
      return {
        id: 'builtin',
        label: t('connectDesktopButton.split.builtInViewer'),
        onSelect: () => onChoose({ kind: 'builtin' }),
        separatorBefore: item.separatorBefore,
        disabled: item.disabled,
        testId: 'connect-desktop-tool-builtin',
      };
    }
    return {
      id: 'browser',
      label: t('connectDesktopButton.split.openInBrowser'),
      hint: item.unsupported ? t('connectDesktopButton.split.openInBrowserUnsupported') : undefined,
      onSelect: () => onChoose({ kind: 'browser' }),
      disabled: item.disabled,
      testId: 'connect-desktop-tool-browser',
    };
  });
}

interface CompactProps {
  menu: ConnectMenu;
  iconOnly?: boolean;
  /** Not inside a menu: a button of its own, which Tab reaches. */
  standalone?: boolean;
  onChoose: (choice: ConnectChoice) => void;
}

/** The same choice for the buttons without a menu: one more entry under or beside the main one. */
export function CompactConnectItems({ menu, iconOnly = false, standalone = iconOnly, onChoose }: CompactProps) {
  const { t } = useTranslation('remote');
  return menu.compactItems.map((item) => {
    const browser = item.kind === 'browser';
    const label = browser ? t('connectDesktopButton.split.openInBrowser') : t('connectDesktopButton.split.builtInViewer');
    const reason = item.kind === 'browser' && item.unsupported ? t('connectDesktopButton.split.openInBrowserUnsupported') : undefined;
    const Icon = browser ? Globe : Monitor;
    return (
      <button
        key={item.kind}
        type="button"
        role={standalone ? undefined : 'menuitem'}
        tabIndex={standalone ? undefined : -1}
        data-testid={`connect-desktop-tool-${item.kind}`}
        aria-label={iconOnly ? label : undefined}
        aria-disabled={item.disabled || undefined}
        title={reason ?? (iconOnly ? label : undefined)}
        // The second click of a double click would open a second tab. By keyboard, detail is 0.
        onClick={(event) => { if (!item.disabled && !(browser && event.detail > 1)) onChoose({ kind: item.kind }); }}
        className={`${iconOnly ? 'flex h-8 w-8 items-center justify-center rounded-md transition' : 'flex w-full items-center gap-2 px-4 py-2 text-left text-sm'} hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
      >
        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
        {!iconOnly && label}
      </button>
    );
  });
}
