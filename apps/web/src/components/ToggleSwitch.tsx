interface ToggleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  onLabel?: string;
  offLabel?: string;
  tone?: 'accent' | 'success' | 'warn' | 'opaque';
  offTone?: 'muted' | 'success' | 'accent' | 'passthrough';
  compact?: boolean;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

export function ToggleSwitch({
  checked,
  onChange,
  label,
  onLabel = 'On',
  offLabel = 'Off',
  tone = 'accent',
  offTone = 'muted',
  compact = false,
  disabled = false,
  title,
  ariaLabel,
}: ToggleSwitchProps) {
  const effectiveAriaLabel =
    ariaLabel ??
    (label
      ? `${label}: ${checked ? onLabel : offLabel}`
      : `${offLabel} / ${onLabel}: ${checked ? onLabel : offLabel}`);

  const buttonEl = (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={effectiveAriaLabel}
      title={title}
      disabled={disabled}
      className={`can-toggle tone-${tone} off-tone-${offTone}${compact ? ' compact' : ''}${checked ? ' checked' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="can-toggle-thumb" aria-hidden="true" />
      <span className="can-toggle-opt opt-off">{offLabel}</span>
      <span className="can-toggle-opt opt-on">{onLabel}</span>
    </button>
  );

  if (!label) return buttonEl;

  return (
    <span className={`toggle-control${compact ? ' compact' : ''}`} title={title}>
      <span className="toggle-prefix" onClick={() => !disabled && onChange(!checked)}>
        {label}
      </span>
      {buttonEl}
    </span>
  );
}
