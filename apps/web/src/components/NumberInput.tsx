import { useEffect, useState } from 'react';

interface NumberInputProps {
  value: number;
  onChange: (val: number) => void;
  min?: number;
  max?: number;
  decimals?: number;
  integer?: boolean;
  accentColor?: string;
  placeholder?: string;
}

/**
 * Controlled numeric text input that always lets you backspace completely to empty,
 * type decimals freely, and only normalizes back to the last valid value on blur.
 */
export function NumberInput({
  value,
  onChange,
  min,
  max,
  decimals = 4,
  integer = false,
  accentColor,
  placeholder,
}: NumberInputProps) {
  const format = (n: number) =>
    integer ? String(Math.round(n)) : String(Number(n.toFixed(decimals)));

  const [text, setText] = useState(() => format(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setText(format(value));
    } else {
      const parsed = parseFloat(text);
      if (Number.isFinite(parsed) && Math.abs(parsed - value) > 1e-6) {
        // External update (e.g. 3D drag gizmo) while unfocused or synced
        setText(format(value));
      }
    }
  }, [value, focused]);

  return (
    <input
      type="text"
      inputMode={integer ? 'numeric' : 'decimal'}
      placeholder={placeholder}
      value={text}
      style={
        accentColor
          ? { borderLeft: `4px solid ${accentColor}` }
          : undefined
      }
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        if (raw.trim() === '' || raw === '-' || raw === '.' || raw === '-.') {
          return;
        }
        const parsed = integer ? parseInt(raw, 10) : parseFloat(raw);
        if (!Number.isFinite(parsed)) return;
        if (min !== undefined && parsed < min) return;
        if (max !== undefined && parsed > max) return;
        onChange(parsed);
      }}
      onBlur={() => {
        setFocused(false);
        const parsed = integer ? parseInt(text, 10) : parseFloat(text);
        if (!Number.isFinite(parsed)) {
          setText(format(value));
          return;
        }
        let clamped = parsed;
        if (min !== undefined) clamped = Math.max(min, clamped);
        if (max !== undefined) clamped = Math.min(max, clamped);
        if (clamped !== value) onChange(clamped);
        setText(format(clamped));
      }}
    />
  );
}
