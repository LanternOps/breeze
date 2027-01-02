import { Switch } from '../../shared/Switch';

/**
 * The toggle-switch control, reserved for settings that save the moment they
 * change (spec §3.1). A boolean the header Save sends is a checkbox instead.
 */
export default function AutosaveSwitch({
  checked,
  onChange,
  disabled,
  labelledBy,
  describedBy,
  label,
  testId,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  labelledBy?: string;
  describedBy?: string;
  /** Accessible name when there is no visible label to point `labelledBy` at. */
  label?: string;
  testId?: string;
  className?: string;
}) {
  return (
    <Switch
      checked={checked}
      labelledBy={labelledBy}
      describedBy={describedBy}
      ariaLabel={label}
      disabled={disabled}
      onToggle={() => onChange(!checked)}
      testId={testId}
      className={className}
    />
  );
}
