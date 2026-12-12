import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  formatNumericInput,
  parseNumericInput,
  shouldSyncNumericInputValue,
} from '@smartlytze/contracts';

interface NumberInputProps {
  value: number;
  onChange: (val: number) => void;
  min?: number;
  max?: number;
  decimals?: number;
  integer?: boolean;
  accentColor?: string;
  placeholder?: string;
  style?: CSSProperties;
  className?: string;
  title?: string;
  ariaLabel?: string;
}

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
  decimals = 3,
  integer = false,
  accentColor,
  placeholder,
  style,
  className,
  title,
  ariaLabel,
}: NumberInputProps) {
  const format = (n: number) => formatNumericInput(n, decimals, integer);

  const [text, setText] = useState(() => format(value));
  const [focused, setFocused] = useState(false);
  const lastEmittedRef = useRef<number>(value);
  const prevValueRef = useRef<number>(value);

  useEffect(() => {
    const needsSync = shouldSyncNumericInputValue(
      value,
      prevValueRef.current,
      lastEmittedRef.current,
      focused,
      decimals,
    );
    prevValueRef.current = value;
    if (needsSync) {
      lastEmittedRef.current = value;
      setText(format(value));
    }
  }, [value, focused, decimals, integer]);

  const mergedStyle: CSSProperties | undefined =
    accentColor || style
      ? {
          ...style,
          ...(accentColor ? { borderLeft: `4px solid ${accentColor}` } : {}),
        }
      : undefined;

  return (
    <input
      type="text"
      inputMode={integer ? 'numeric' : 'decimal'}
      placeholder={placeholder}
      className={className}
      title={title}
      aria-label={ariaLabel}
      value={text}
      style={mergedStyle}
      onFocus={() => setFocused(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        }
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const parsed = parseNumericInput(raw, integer);
        if (parsed === null) return;
        if (min !== undefined && parsed < min) return;
        if (max !== undefined && parsed > max) return;
        lastEmittedRef.current = parsed;
        onChange(parsed);
      }}
      onBlur={() => {
        setFocused(false);
        const parsed = parseNumericInput(text, integer);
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
