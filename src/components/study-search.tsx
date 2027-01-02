"use client";

import { Search, X } from "lucide-react";
import { countLabel } from "@/lib/plural";

/**
 * One search pattern for every Stage 5 list screen: a labelled
 * 44px+ field, a clear button that only appears with text, and a
 * polite result count so filtering is announced, not silent.
 * Recognition over recall — the same control, in the same place,
 * on quizzes, courses, textbook chapters and groups.
 */
export function StudySearch({
  label,
  placeholder,
  value,
  onChange,
  resultCount,
  totalCount,
  noun,
  pluralNoun,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
  resultCount: number;
  totalCount: number;
  noun: string;
  pluralNoun?: string;
}) {
  const searching = value.trim().length > 0;
  return (
    <div className="study-search-wrap">
      <label className="study-search">
        <Search size={16} aria-hidden="true" />
        <input
          type="search"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          aria-label={label}
          autoComplete="off"
        />
        {searching && (
          <button type="button" className="study-search-clear" onClick={() => onChange("")} aria-label={`Clear ${label.toLowerCase()}`}>
            <X size={15} />
          </button>
        )}
      </label>
      <p className="study-search-count" role="status" aria-live="polite">
        {searching
          ? `${countLabel(resultCount, noun, pluralNoun)} of ${totalCount} match “${value.trim()}”`
          : countLabel(totalCount, noun, pluralNoun)}
      </p>
    </div>
  );
}

/** Shared loading skeleton: named, busy, and still under reduced motion. */
export function SectionLoading({ label }: { label: string }) {
  return (
    <div className="section-loading" role="status" aria-busy="true" aria-label={label}>
      <span className="section-loading-label">{label}</span>
      <span className="section-loading-bars" aria-hidden="true"><i /><i /><i /></span>
    </div>
  );
}
