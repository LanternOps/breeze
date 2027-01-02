import { useTranslation } from 'react-i18next';
import TimezoneSelect from '@/components/shared/TimezoneSelect';
import type { DateFormat, TimeFormat, SupportedLocale } from '@breeze/shared';
import '@/lib/i18n';
import FieldLabel from './partnerSettings/FieldLabel';
import InheritanceLine from './partnerSettings/InheritanceLine';
import { useFormLocked } from './partnerSettings/formLock';

const DATE_FORMATS: { value: DateFormat; labelKey: string }[] = [
  { value: 'MM/DD/YYYY', labelKey: 'us' },
  { value: 'DD/MM/YYYY', labelKey: 'international' },
  { value: 'YYYY-MM-DD', labelKey: 'iso' }
];

type PartnerRegionalTabProps = {
  timezone: string;
  /** `undefined` is "not set" for these three. */
  dateFormat: DateFormat | undefined;
  timeFormat: TimeFormat | undefined;
  language: SupportedLocale | undefined;
  onTimezoneChange: (value: string) => void;
  onDateFormatChange: (value: DateFormat | undefined) => void;
  onTimeFormatChange: (value: TimeFormat | undefined) => void;
  onLanguageChange: (value: SupportedLocale | undefined) => void;
};

export default function PartnerRegionalTab({
  timezone,
  dateFormat,
  timeFormat,
  language,
  onTimezoneChange,
  onDateFormatChange,
  onTimeFormatChange,
  onLanguageChange,
}: PartnerRegionalTabProps) {
  const { t } = useTranslation('settings');
  const locked = useFormLocked();

  return (
    <>
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <p className="mb-6 max-w-prose text-sm text-muted-foreground">
          {t('partner.regional.description')}
        </p>
        <div className="grid gap-6 sm:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="partner-timezone" className="text-sm font-medium">{t('partner.regional.timezone')}</label>
            {/* The shared zone list has no `disabled` of its own. */}
            <fieldset disabled={locked} className="contents">
              <TimezoneSelect
                id="partner-timezone"
                label={t('partner.regional.timezone')}
                value={timezone}
                onChange={onTimezoneChange}
                testId="partner-timezone"
              />
            </fieldset>
          </div>
          <div className="space-y-2">
            <FieldLabel htmlFor="partner-date-format" fieldId="regional.dateFormat">{t('partner.regional.dateFormat')}</FieldLabel>
            <select id="partner-date-format" aria-describedby="partner-date-format-scope" value={dateFormat ?? ''} disabled={locked}
              onChange={e => onDateFormatChange((e.target.value || undefined) as DateFormat | undefined)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm">
              <option value="">{t('partner.regional.notSet')}</option>
              {DATE_FORMATS.map(fmt => <option key={fmt.value} value={fmt.value}>{fmt.value} ({t(/* i18n-dynamic */ `partner.regional.dateFormats.${fmt.labelKey}`)})</option>)}
            </select>
            <p id="partner-date-format-scope" className="text-xs text-muted-foreground">{t('partner.regional.formatScope')}</p>
            <InheritanceLine fieldId="regional.dateFormat" />
          </div>
          <div className="space-y-2">
            <FieldLabel id="partner-time-format-label" fieldId="regional.timeFormat">{t('partner.regional.timeFormat')}</FieldLabel>
            <div role="radiogroup" aria-labelledby="partner-time-format-label" aria-describedby="partner-time-format-scope" className="flex flex-wrap gap-4">
              <label className="flex items-center gap-2">
                <input type="radio" name="timeFormat" checked={timeFormat === undefined} disabled={locked}
                  onChange={() => onTimeFormatChange(undefined)} className="h-4 w-4" />
                <span className="text-sm">{t('partner.regional.notSet')}</span>
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="timeFormat" checked={timeFormat === '12h'} disabled={locked}
                  onChange={() => onTimeFormatChange('12h')} className="h-4 w-4" />
                <span className="text-sm">{t('partner.regional.twelveHour')}</span>
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="timeFormat" checked={timeFormat === '24h'} disabled={locked}
                  onChange={() => onTimeFormatChange('24h')} className="h-4 w-4" />
                <span className="text-sm">{t('partner.regional.twentyFourHour')}</span>
              </label>
            </div>
            <p id="partner-time-format-scope" className="text-xs text-muted-foreground">{t('partner.regional.formatScope')}</p>
            <InheritanceLine fieldId="regional.timeFormat" />
          </div>
          <div className="space-y-2">
            <label htmlFor="partner-language" className="text-sm font-medium">{t('partner.regional.language')}</label>
            <select id="partner-language" value={language ?? ''} disabled={locked}
              onChange={e => onLanguageChange((e.target.value || undefined) as SupportedLocale | undefined)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm">
              <option value="">{t('partner.regional.notSet')}</option>
              <option value="en">{t('language.englishLabel')}</option>
              <option value="pt-BR">{t('language.ptBRLabel')}</option>
              <option value="es-419">{t('language.es419Label')}</option>
              <option value="fr-FR">{t('language.frFRLabel')}</option>
              <option value="fr-CA">{t('language.frCALabel')}</option>
              <option value="de-DE">{t('language.deDELabel')}</option>
              <option value="it-IT">{t('language.itITLabel')}</option>
              <option value="tr-TR">{t('language.trTRLabel')}</option>
            </select>
            <p className="text-xs text-muted-foreground">{t('partner.regional.languageDescription')}</p>
          </div>
        </div>
      </section>
    </>
  );
}
