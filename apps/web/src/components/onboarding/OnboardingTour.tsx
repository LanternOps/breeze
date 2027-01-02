import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useShortcutKeys } from '../../lib/keyboard/shortcutKeys';

interface TourStep {
  target: string; // CSS selector for the target element
  titleKey: string;
  descriptionKey: string;
  /** The shortcut that the description names, after the modifier. */
  keys?: string;
  position: 'bottom' | 'right' | 'left';
}

const TOUR_STEPS: TourStep[] = [
  {
    target: '[data-tour="sidebar-nav"]',
    titleKey: 'longTail.onboarding.OnboardingTour.steps.navigate.title',
    descriptionKey: 'longTail.onboarding.OnboardingTour.steps.navigate.description',
    position: 'right'
  },
  {
    target: '[data-tour="search"]',
    titleKey: 'longTail.onboarding.OnboardingTour.steps.search.title',
    descriptionKey: 'longTail.onboarding.OnboardingTour.steps.search.description',
    keys: 'K',
    position: 'bottom'
  },
  {
    target: '[data-tour="org-switcher"]',
    titleKey: 'longTail.onboarding.OnboardingTour.steps.switchOrgs.title',
    descriptionKey: 'longTail.onboarding.OnboardingTour.steps.switchOrgs.description',
    position: 'bottom'
  },
  {
    target: '[data-tour="ai-assistant"]',
    titleKey: 'longTail.onboarding.OnboardingTour.steps.aiHelp.title',
    descriptionKey: 'longTail.onboarding.OnboardingTour.steps.aiHelp.description',
    keys: 'Shift+A',
    position: 'bottom'
  }
];

/**
 * The left edge of the card (`w-72`, 18rem) from the point at its target. It stays
 * 8px inside the window on both sides: under the account button of a phone it would
 * reach over the right edge, and "Got it" with it.
 */
function cardLeft(point: number, position: TourStep['position']): string {
  const shift = { bottom: ' - 9rem', right: '', left: ' - 18rem' }[position];
  return `clamp(8px, ${point}px${shift}, 100vw - (18rem + 8px))`;
}

const TOUR_STORAGE_KEY = 'breeze-onboarding-complete';

/** What a step points at, or undefined when it is not drawn: a phone has no side menu. */
const drawnTarget = (step: TourStep): Element | undefined =>
  [...document.querySelectorAll(step.target)].find((target) => target.getClientRects().length > 0);
const drawnAfter = (index: number): number[] =>
  TOUR_STEPS.flatMap((step, i) => (i > index && drawnTarget(step) ? [i] : []));

export default function OnboardingTour() {
  const { t } = useTranslation('common');
  const shortcutKeys = useShortcutKeys();
  const [currentStep, setCurrentStep] = useState(-1); // -1 = not started
  /** Where the card is, and which of the steps that are shown it is; null until the first target is found. */
  const [card, setCard] = useState<{ top: number; left: number; number: number; total: number } | null>(null);
  const shownSteps = useRef(new Set<number>());
  const tooltipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Don't show if already completed
    try {
      if (localStorage.getItem(TOUR_STORAGE_KEY)) return;
    } catch { return; }

    // Delay start to let the page fully render
    const timer = setTimeout(() => setCurrentStep(0), 1500);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (currentStep < 0 || currentStep >= TOUR_STEPS.length) return;

    // Dismiss the tour on any pointer interaction outside the tooltip card.
    // The backdrop is pointer-events-none so the underlying page stays
    // interactive; this listener ensures the first such interaction also
    // ends (and persists the dismissal of) the tour.
    const handleOutsidePointer = (e: MouseEvent) => {
      if (!tooltipRef.current) return; // no card yet: nobody has seen the tour
      if (tooltipRef.current?.contains(e.target as Node)) return;
      handleDismiss();
    };
    document.addEventListener('mousedown', handleOutsidePointer, true);

    const step = TOUR_STEPS[currentStep];
    let cancelled = false;

    const positionTooltip = (target: Element) => {
      const rect = target.getBoundingClientRect();
      const pos = { top: 0, left: 0 };

      switch (step.position) {
        case 'bottom':
          pos.top = rect.bottom + 8;
          pos.left = rect.left + rect.width / 2;
          break;
        case 'right':
          pos.top = rect.top + rect.height / 2;
          pos.left = rect.right + 8;
          break;
        case 'left':
          pos.top = rect.top + rect.height / 2;
          pos.left = rect.left - 8;
          break;
      }

      shownSteps.current.add(currentStep);
      const number = shownSteps.current.size;
      setCard({ ...pos, number, total: number + drawnAfter(currentStep).length });
      target.classList.add('tour-highlight');
    };

    const target = drawnTarget(step);
    if (target) {
      positionTooltip(target);
      // An island can draw its target after this card: then there is one more step.
      const recount = setTimeout(() => {
        setCard((now) => now && { ...now, total: now.number + drawnAfter(currentStep).length });
      }, 500);
      return () => {
        clearTimeout(recount);
        document.removeEventListener('mousedown', handleOutsidePointer, true);
        target.classList.remove('tour-highlight');
      };
    }

    // Target not drawn — retry once after 500ms (async-loaded islands)
    const retryTimer = setTimeout(() => {
      if (cancelled) return;
      const retryTarget = drawnTarget(step);
      if (retryTarget) {
        positionTooltip(retryTarget);
      } else if (currentStep < TOUR_STEPS.length - 1) {
        // Still not drawn, skip this step
        setCurrentStep(currentStep + 1);
      } else {
        handleDismiss();
      }
    }, 500);

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      document.removeEventListener('mousedown', handleOutsidePointer, true);
      // Clean up highlight from retry target if it was found
      document.querySelectorAll(step.target).forEach((el) => el.classList.remove('tour-highlight'));
    };
  }, [currentStep]);

  const handleNext = () => {
    const following = drawnAfter(currentStep)[0];
    if (following === undefined || card?.number === card?.total) handleDismiss();
    else setCurrentStep(following);
  };

  const handleDismiss = () => {
    setCurrentStep(-1);
    try {
      localStorage.setItem(TOUR_STORAGE_KEY, 'true');
    } catch { /* ignore */ }
    // Clean up any remaining highlights
    document.querySelectorAll('.tour-highlight').forEach(el =>
      el.classList.remove('tour-highlight')
    );
  };

  if (currentStep < 0 || currentStep >= TOUR_STEPS.length || !card) return null;

  const step = TOUR_STEPS[currentStep];
  const isLast = card.number === card.total;

  return (
    <>
      {/* Subtle backdrop — non-blocking so the page beneath stays interactive.
          Any mousedown outside the tooltip dismisses the tour (see effect above). */}
      <div className="pointer-events-none fixed inset-0 z-60 bg-background/40" />

      {/* Tooltip */}
      <div
        ref={tooltipRef}
        data-testid="onboarding-tour-card"
        className="fixed z-61 w-72 max-w-[calc(100vw-16px)] rounded-lg border bg-card p-4 shadow-xl"
        style={{
          top: card.top,
          left: cardLeft(card.left, step.position),
          transform: step.position === 'bottom' ? undefined : 'translateY(-50%)'
        }}
      >
        <div className="flex items-start justify-between mb-2">
          <h4 className="text-sm font-semibold text-foreground">{t(/* i18n-dynamic */ step.titleKey)}</h4>
          <button
            onClick={handleDismiss}
            className="rounded p-0.5 text-muted-foreground hover:text-foreground transition-colors"
            title={t('longTail.onboarding.OnboardingTour.skipTour')}
            aria-label={t('longTail.onboarding.OnboardingTour.skipTour')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <p className="text-xs text-muted-foreground leading-relaxed mb-3">{t(/* i18n-dynamic */ step.descriptionKey, { keys: step.keys && shortcutKeys(step.keys) })}</p>
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground/70">
            {t('longTail.onboarding.OnboardingTour.progress', { current: card.number, total: card.total })}
          </span>
          <button
            onClick={handleNext}
            className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            {isLast ? t('longTail.onboarding.OnboardingTour.gotIt') : t('common:actions.next')}
          </button>
        </div>
      </div>
    </>
  );
}
