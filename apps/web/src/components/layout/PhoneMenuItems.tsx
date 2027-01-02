import { BookOpen, Sparkles, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAiStore } from '../../stores/aiStore';
import { useHelpStore } from '../../stores/helpStore';
import { requestDockFocus } from './dockFocus';

const ITEM = 'flex min-h-9 w-full items-center gap-3 rounded-md px-3 py-2 text-sm transition hover:bg-muted';

interface PhoneMenuItemsProps {
  canUseAi: boolean;
  /** Closes the menu and gives the focus to its button, before the tool opens: the tool gives it back there. */
  onChosen: () => void;
  /** Opens the choice of theme and density; given while its button is not in the header. */
  onTheme?: () => void;
}

/**
 * What the header of a phone has no room for beside a running timer: Breeze AI and
 * Help, and the theme while a reply is carried. A button and its item are never both there.
 */
export default function PhoneMenuItems({ canUseAi, onChosen, onTheme }: PhoneMenuItemsProps) {
  const { t } = useTranslation('common');
  const { isOpen: isAiOpen, toggle: toggleAi } = useAiStore();
  const { isOpen: isHelpOpen, toggle: toggleHelp } = useHelpStore();

  return (
    <div className="border-t p-1">
      {canUseAi && (
        <button
          type="button"
          data-testid="account-menu-ai"
          aria-pressed={isAiOpen}
          className={ITEM}
          onClick={() => {
            onChosen();
            toggleAi();
            // The dock takes the focus for Help by itself, but for the chat only when
            // asked. Where the page has the same conversation, the chat does not open.
            if (useAiStore.getState().isOpen) requestDockFocus();
          }}
        >
          <Sparkles className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <span>{t('layout.header.ai')}</span>
        </button>
      )}
      <button
        type="button"
        data-testid="account-menu-help"
        aria-pressed={isHelpOpen}
        className={ITEM}
        onClick={() => {
          onChosen();
          toggleHelp();
        }}
      >
        <BookOpen className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <span>{t('layout.header.help')}</span>
      </button>
      {onTheme && (
        <button
          type="button"
          data-testid="account-menu-theme"
          aria-haspopup="true"
          className={ITEM}
          onClick={() => {
            onChosen();
            onTheme();
          }}
        >
          <Sun className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <span>{t('layout.header.theme')}</span>
        </button>
      )}
    </div>
  );
}
