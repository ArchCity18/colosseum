"use client";

import { useCallback, useEffect, useState } from "react";
import { GraduationCap } from "lucide-react";
import {
  PROGRAMMES,
  isProgrammeId,
  isTechnicalProgramme,
  type ProgrammeSelection,
} from "@/lib/programme";
import { readWorkspace, writeWorkspace, WORKSPACE_EVENT } from "@/lib/local-workspace";

/**
 * The student's degree programme, stored in the account-scoped browser
 * workspace alongside decks/quizzes (no database migration). Shared by
 * Settings, the PDF study-set form, and the study assistant so the
 * choice is made once and seen everywhere.
 */
export function useProgramme(): [ProgrammeSelection | null, (next: ProgrammeSelection | null) => void] {
  const [programme, setProgramme] = useState<ProgrammeSelection | null>(null);

  useEffect(() => {
    const sync = () => setProgramme(readWorkspace().programme ?? null);
    sync();
    window.addEventListener(WORKSPACE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(WORKSPACE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const update = useCallback((next: ProgrammeSelection | null) => {
    const workspace = readWorkspace();
    writeWorkspace({ ...workspace, programme: next ?? undefined });
    setProgramme(next);
  }, []);

  return [programme, update];
}

export function ProgrammeSelect({
  compact = false,
  showWhenSet = true,
}: {
  compact?: boolean;
  /** Compact discoverability selectors hide once a programme is chosen. */
  showWhenSet?: boolean;
}) {
  const [programme, update] = useProgramme();
  const [customDraft, setCustomDraft] = useState<string | null>(null);
  const customLabel = customDraft ?? programme?.customLabel ?? "";

  if (compact && programme && !showWhenSet) return null;

  const technical = isTechnicalProgramme(programme);

  return (
    <div className={`programme-select${compact ? " programme-select-compact" : ""}`}>
      <label className="programme-select-field">
        <span>
          <GraduationCap size={15} /> Your programme
          {compact && !programme ? " — so coding answers come in IDE format" : ""}
        </span>
        <select
          aria-label="Your degree programme"
          value={programme?.id ?? ""}
          onChange={(event) => {
            const value = event.target.value;
            if (!value) update(null);
            else if (isProgrammeId(value)) {
              update({ id: value, customLabel: value === "other" ? customLabel || undefined : undefined });
            }
          }}
        >
          <option value="">Select your programme…</option>
          {PROGRAMMES.map((option) => (
            <option key={option.id} value={option.id}>{option.label}</option>
          ))}
        </select>
      </label>
      {programme?.id === "other" && (
        <label className="programme-select-field">
          <span>Programme name</span>
          <input
            value={customLabel}
            maxLength={120}
            placeholder="e.g. Data Science"
            onChange={(event) => setCustomDraft(event.target.value)}
            onBlur={() => update({ id: "other", customLabel: customLabel.trim() || undefined })}
          />
        </label>
      )}
      {!compact && (
        <p className="form-footnote">
          {programme
            ? technical
              ? "Coding questions will be answered like an IDE: runnable code in an editor panel with line numbers and a copy button, explanation underneath."
              : "Answers keep the plain study style. Any code that does appear still renders in an editor panel."
            : "Tell Colosseum what you study. Computer Science, IT, and engineering students get coding answers in IDE format — editor panel, line numbers, copy button."}
        </p>
      )}
    </div>
  );
}
