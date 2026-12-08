import { useEffect, useRef, useState } from 'react';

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

const INT_RE = /^-?\d+$/;
const DEC_RE = /^-?(?:\d+\.?\d*|\.\d+)$/;

/**
 * Controlled numeric text input that always lets you backspace completely to empty,
 * type decimals freely without mid-typing snaps, rejects non-numeric junk, and
 * normalizes/clamps on blur.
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
  const lastEmittedRef = useRef<number>(value);

  useEffect(() => {
    if (!focused) {
      lastEmittedRef.current = value;
      setText(format(value));
    } else if (Math.abs(value - lastEmittedRef.current) > 1e-6) {
      // Genuine external update (e.g. 3D gizmo drag) while input happens to be focused
      lastEmittedRef.current = value;
      setText(format(value));
    }
  }, [value, focused, decimals, integer]);

  const parseStrict = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    if (integer) {
      if (!INT_RE.test(trimmed)) return null;
      const n = Number.parseInt(trimmed, 10);
      return Number.isFinite(n) ? n : null;
    }
    if (!DEC_RE.test(trimmed)) return null;
    const n = Number.parseFloat(trimmed);
    return Number.isFinite(n) ? n : null;
  };

  return (
    <input
      type="text"
      inputMode={integer ? 'numeric' : 'decimal'}
      placeholder={placeholder}
      value={text}
      style={accentColor ? { borderLeft: `4px solid ${accentColor}` } : undefined}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const parsed = parseStrict(raw);
        if (parsed === null) return;
        if (min !== undefined && parsed < min) return;
        if (max !== undefined && parsed > max) return;
        lastEmittedRef.current = parsed;
        onChange(parsed);
      }}
      onBlur={() => {
        setFocused(false);
        const parsed = parseStrict(text);
        if (parsed === null) {
          setText(format(value));
          return;
        }
        let clamped = parsed;
        if (min !== undefined) clamped = Math.max(min, clamped);
        if (max !== undefined) clamped = Math.min(max, clamped);
        lastEmittedRef.current = clamped;
        if (clamped !== value) onChange(clamped);
        setText(format(clamped));
      }}
    />
  );
}
