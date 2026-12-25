import { useTranslation } from 'react-i18next';
import type { FeatureKey } from '@breeze/shared';
import MaturityBadge from '../shared/MaturityBadge';

type Source = 'all' | 'microsoft' | 'apple' | 'linux' | 'third_party';

const labelKeys: Record<Source, string> = {
  all: 'sourceFilterChips.sources.all',
  microsoft: 'sourceFilterChips.sources.microsoft',
  apple: 'sourceFilterChips.sources.apple',
  linux: 'sourceFilterChips.sources.linux',
  third_party: 'sourceFilterChips.sources.thirdParty',
};

const sourceFeature: Partial<Record<Source, FeatureKey>> = {
  apple: 'patching_macos',
  linux: 'patching_linux',
};

const order: Source[] = ['all', 'microsoft', 'apple', 'linux', 'third_party'];

interface Props {
  /** Null while the counts are not known: a chip then shows its name alone. */
  counts: Record<string, number> | null;
  value: Source;
  onChange: (next: Source) => void;
}

export default function SourceFilterChips({ counts, value, onChange }: Props) {
  const { t } = useTranslation('patches');
  const total = counts === null
    ? 0
    : (counts.microsoft ?? 0) +
      (counts.apple ?? 0) +
      (counts.linux ?? 0) +
      (counts.third_party ?? 0) +
      (counts.custom ?? 0);

  return (
    <div className="flex flex-wrap gap-2 mb-3" data-testid="patches-source-chips">
      {order.map((source) => {
        const count = source === 'all' ? total : counts?.[source] ?? 0;
        const active = value === source;
        const feature = sourceFeature[source];
        return (
          <button
            key={source}
            data-testid={`patches-filter-${source}`}
            onClick={() => onChange(source)}
            className={`px-3 py-1 rounded-full text-sm border transition-colors ${
              active
                ? 'bg-blue-600 text-white border-blue-600'
                : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
            }`}
          >
            {t(/* i18n-dynamic */ labelKeys[source])}{' '}
            {counts !== null && (
              <span data-testid={`patches-count-${source}`} className="ml-1 opacity-80">
                {count}
              </span>
            )}
            {feature && <MaturityBadge feature={feature} className="ml-1.5 border-amber-300 bg-amber-100 text-amber-900" />}
          </button>
        );
      })}
    </div>
  );
}
