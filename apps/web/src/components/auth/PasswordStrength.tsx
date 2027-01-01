import { useTranslation } from 'react-i18next';
import { PASSWORD_RULES, meetsPasswordRule } from '@/lib/passwordRule';

interface PasswordStrengthProps {
  password: string;
}

const LEVEL_COLORS = [
  'bg-muted',
  'bg-destructive',
  'bg-warning',
  'bg-primary',
  'bg-success',
] as const;

function strengthScore(password: string): number {
  if (password.length === 0) return 0;
  // A password that the server refuses is never better than weak.
  if (!meetsPasswordRule(password)) return 1;
  let score = 3;
  if (/[^A-Za-z0-9]/.test(password)) score++;
  if (password.length >= 12) score = Math.min(4, score + 1);
  return Math.min(4, score);
}

export default function PasswordStrength({ password }: PasswordStrengthProps) {
  const { t } = useTranslation('auth');
  const levels = [
    t('passwordStrength.levels.tooShort', { defaultValue: 'Too short' }),
    t('passwordStrength.levels.weak', { defaultValue: 'Weak' }),
    t('passwordStrength.levels.fair', { defaultValue: 'Fair' }),
    t('passwordStrength.levels.good', { defaultValue: 'Good' }),
    t('passwordStrength.levels.strong', { defaultValue: 'Strong' }),
  ];
  const score = strengthScore(password);
  const level = levels[score];
  return (
    <div className="space-y-2">
      <div
        className="flex gap-1"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={4}
        aria-valuenow={score}
        aria-valuetext={level}
      >
        {[1, 2, 3, 4].map((segment) => (
          <span
            key={segment}
            className={`h-1.5 flex-1 rounded-full transition-colors ${
              segment <= score && password ? LEVEL_COLORS[score] : 'bg-muted'
            }`}
          />
        ))}
      </div>
      <ul className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        {PASSWORD_RULES.map((rule) => {
          const passed = rule.test(password);
          return (
            <li
              key={rule.key}
              className={`flex items-center gap-1.5 transition-colors ${
                passed ? 'text-success' : 'text-muted-foreground'
              }`}
            >
              <span aria-hidden="true" className="font-mono leading-none">
                {passed ? '✓' : '·'}
              </span>
              <span>{t(/* i18n-dynamic */ `passwordStrength.rules.${rule.key}`)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
