"use client";
import { CONFIDENCE_OPTIONS, calibrationMessage, type CalibrationEntry, type Confidence } from "@/lib/learning";

export function ConfidencePicker({ value, onChange, disabled }: {
  value: Confidence | null;
  onChange: (value: Confidence) => void;
  disabled?: boolean;
}) {
  return (
    <div className="confidence-picker">
      <span>Before you check — how sure are you?</span>
      <div role="radiogroup" aria-label="Confidence">
        {CONFIDENCE_OPTIONS.map((option) => (
          <button key={option.value} type="button" role="radio" aria-checked={value === option.value}
            className={value === option.value ? "is-active" : ""} disabled={disabled}
            onClick={() => onChange(option.value)}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function CalibrationSummary({ entries }: { entries: CalibrationEntry[] }) {
  const message = calibrationMessage(entries);
  if (!message) return null;
  return <div className="calibration-summary" role="status"><strong>Confidence check</strong><span>{message}</span></div>;
}
