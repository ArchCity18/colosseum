"use client";

import { ChangeEvent, FormEvent, KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { LogicalOperationKeys, operationSignature } from "@/lib/idempotency-client";
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  FileUp,
  Plus,
  Settings2,
  ShieldCheck,
  Trash2,
  TrendingDown,
  TrendingUp,
  Upload,
  X,
} from "lucide-react";
import {
  AcademicSettings,
  CourseStatus,
  DEFAULT_ACADEMIC_SETTINGS,
  evaluateAcademicRecords,
  GRADING_SCHEMES,
  isTargetFeasible,
  projectCgpa,
  requiredFutureGpa,
  resolveGradePoints,
} from "@/lib/academic";
import { LocalResult, newId } from "@/lib/local-workspace";
import {
  Bar,
  BarChart,
  LabelList,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

type Props = {
  results: LocalResult[];
  settings: AcademicSettings;
  onChange: (results: LocalResult[], settings: AcademicSettings) => void;
  onCreateTask: (title: string, course: string) => void;
};

type Tab = "Overview" | "My results" | "Performance" | "Predictions" | "Improvement plan" | "Settings";
type ExtractedRow = {
  term: string;
  code: string;
  course: string;
  credits: number;
  grade: string;
  points: number;
  confidence: "high" | "medium" | "low";
};
type ScenarioCourse = { id: string; name: string; credits: number; points: number | null };

const tabs: Tab[] = ["Overview", "My results", "Performance", "Predictions", "Improvement plan", "Settings"];
const statuses: CourseStatus[] = ["completed", "repeated", "resit", "withdrawn", "incomplete"];

function formatDelta(value: number | null) {
  if (value === null) return "Not enough terms to compare";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)} from the previous term`;
}

function createScenarioCourse(): ScenarioCourse {
  return { id: newId(), name: "", credits: 3, points: null };
}

/* Stage 3: every number says where it came from. Recorded = saved in
   Colosseum (never school-verified), entered = typed/reviewed by the
   student, calculated = arithmetic on entered values, projected =
   a hypothetical future under stated assumptions. */
type Provenance = "recorded" | "entered" | "calculated" | "projected";
const PROVENANCE_LABEL: Record<Provenance, string> = {
  recorded: "Recorded in Colosseum",
  entered: "Entered by you",
  calculated: "Calculated",
  projected: "Projected — hypothetical",
};
function ProvenanceTag({ kind }: { kind: Provenance }) {
  return <span className={`ai-source-tag ai-source-${kind}`}>{PROVENANCE_LABEL[kind]}</span>;
}
function tabId(item: Tab) { return `ai-tab-${item.toLowerCase().replaceAll(" ", "-")}`; }
function panelId(item: Tab) { return `ai-panel-${item.toLowerCase().replaceAll(" ", "-")}`; }

export function AcademicIntelligence({ results, settings, onChange, onCreateTask }: Props) {
  const [tab, setTab] = useState<Tab>("Overview");
  const [showManual, setShowManual] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [extracting, setExtracting] = useState(false);
  const operationKeys = useRef(new LogicalOperationKeys());
  const [file, setFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState("");
  const [extracted, setExtracted] = useState<ExtractedRow[]>([]);
  const [extractNote, setExtractNote] = useState("");
  const [selectedTerm, setSelectedTerm] = useState("");
  const [target, setTarget] = useState("");
  const [remainingCredits, setRemainingCredits] = useState("");
  const [scenario, setScenario] = useState<ScenarioCourse[]>([]);
  const [customGradeRows, setCustomGradeRows] = useState<Array<{ label: string; points: number }>>(() => settings.customGrades ?? []);
  const [accountResults, setAccountResults] = useState<LocalResult[]>([]);
  const [accountStatus, setAccountStatus] = useState<"loading" | "ready" | "error">("loading");
  const [accountMessage, setAccountMessage] = useState("");
  const [savingToAccount, setSavingToAccount] = useState(false);
  const [resultSearch, setResultSearch] = useState("");

  async function loadAccountRecords(signal?: AbortSignal) {
    try {
      const response = await fetch("/api/academic-records", { signal, cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(String(payload.error || "Could not load account records."));
      setAccountResults(Array.isArray(payload.records) ? payload.records as LocalResult[] : []);
      setAccountStatus("ready");
      setAccountMessage("");
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      setAccountStatus("error");
      setAccountMessage(
        typeof navigator !== "undefined" && !navigator.onLine
          ? "You're offline — showing your synced workspace results from this device. Account records refresh when you're back online."
          : reason instanceof Error ? reason.message : "Could not load account records.",
      );
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => void loadAccountRecords(controller.signal), 0);
    return () => { window.clearTimeout(timeoutId); controller.abort(); };
  }, []);

  const combinedResults = useMemo(() => {
    const localIds = new Set(results.map((item) => item.id));
    return [...results, ...accountResults.filter((item) => !localIds.has(item.id))];
  }, [results, accountResults]);
  const report = useMemo(() => evaluateAcademicRecords(combinedResults, settings), [combinedResults, settings]);
  const targetValue = target ? Number(target) : settings.targetCgpa;
  const required = report.cgpa !== null && targetValue !== null && remainingCredits
    ? requiredFutureGpa(report.cgpa, report.totalCredits, Number(remainingCredits), targetValue)
    : null;
  const feasible = required === null ? null : isTargetFeasible(required, settings.scaleMax);
  const scenarioCredits = scenario.reduce((sum, item) => sum + (Number(item.credits) || 0), 0);
  const scenarioQuality = scenario.reduce((sum, item) => sum + (Number(item.credits) || 0) * (item.points ?? 0), 0);
  const scenarioReady = scenario.length > 0 && scenario.every((item) => item.name.trim() && item.credits > 0 && item.points !== null && item.points >= 0 && item.points <= settings.scaleMax);
  const futureGpa = scenarioReady && scenarioCredits > 0 ? scenarioQuality / scenarioCredits : null;
  const projectedCgpa = report.cgpa !== null && futureGpa !== null
    ? projectCgpa(report.cgpa, report.totalCredits, futureGpa, scenarioCredits)
    : null;
  const terms = report.terms;
  const selectedSummary = terms.find((term) => term.term === selectedTerm) ?? terms.at(-1) ?? null;

  function updateSettings(patch: Partial<AcademicSettings>) {
    onChange(results, { ...settings, ...patch });
  }

  async function saveToAccount() {
    if (!results.length) {
      setAccountMessage("Add or review a result before saving it to your account.");
      return;
    }
    setSavingToAccount(true);
    setAccountMessage("");
    const evaluated = new Map(report.evaluatedCourses.map((item) => [item.id, item]));
    try {
      const response = await fetch("/api/academic-records", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ records: results.map((record) => ({
          id: record.id,
          term: record.term,
          code: record.code ?? "",
          course: record.course,
          credits: record.credits,
          grade: record.grade,
          points: record.points,
          status: record.status ?? "completed",
          included: evaluated.get(record.id)?.includedInGpa ?? true,
          createdAt: record.createdAt,
        })) }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(String(payload.error || "Could not save results to your account."));
      await loadAccountRecords();
      setNotice(`${payload.count ?? 0} result${payload.count === 1 ? "" : "s"} saved to your private account. Your school has not verified them.`);
    } catch (reason) {
      setAccountMessage(reason instanceof Error ? reason.message : "Could not save results to your account.");
    } finally {
      setSavingToAccount(false);
    }
  }

  function addManual(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const course = String(form.get("course") || "").trim();
    const term = String(form.get("term") || "").trim();
    const code = String(form.get("code") || "").trim();
    const grade = String(form.get("grade") || "").trim();
    const credits = Number(form.get("credits"));
    const pointField = String(form.get("points") || "").trim();
    const points = pointField ? Number(pointField) : resolveGradePoints(grade, settings);
    const status = String(form.get("status") || "completed") as CourseStatus;
    if (!course || !term || !Number.isFinite(credits) || credits <= 0 || points === null || !Number.isFinite(points) || points < 0 || points > settings.scaleMax) {
      setError(`Add a course, term, valid credits, and either a recognized grade or grade points from 0 to ${settings.scaleMax}.`);
      return;
    }
    const duplicate = combinedResults.some((item) =>
      item.term.trim().toLowerCase() === term.toLowerCase() &&
      ((code && item.code?.trim().toLowerCase() === code.toLowerCase()) ||
        item.course.trim().toLowerCase() === course.toLowerCase())
    );
    if (duplicate && !window.confirm(`"${course}" already exists in ${term}. Add it anyway? (Useful for a repeat attempt.)`)) return;
    const result: LocalResult = {
      id: newId(), course, term, code, credits, grade, points, status,
      verified: false, source: "manual", createdAt: new Date().toISOString(),
    };
    onChange([...results, result], settings);
    setError("");
    setNotice("Saved as a personal entry. It has not been checked against an official record.");
    setShowManual(false);
    event.currentTarget.reset();
  }

  function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0] ?? null;
    event.target.value = "";
    setError("");
    setExtracted([]);
    if (!selected) return;
    if (selected.size > 15 * 1024 * 1024) {
      setError("Transcript files can be up to 15 MB.");
      return;
    }
    setFile(selected);
  }

  async function extractTranscript(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setExtracting(true);
    setError("");
    setExtracted([]);
    try {
      const form = new FormData();
      if (file) form.set("file", file);
      if (pastedText.trim()) form.set("text", pastedText.trim());
      form.set("defaultTerm", settings.currentSemester);
      form.set("scaleMax", String(settings.scaleMax));
      const operation = operationSignature([
        "academic-extract",
        file ? [file.name, file.size, file.lastModified] : null,
        pastedText.trim(), settings.currentSemester, settings.scaleMax,
      ]);
      const response = await fetch("/api/academic-extract", { method: "POST", headers: { "Idempotency-Key": operationKeys.current.keyFor(operation) }, body: form });
      operationKeys.current.responseReceived(operation);
      const payload = await response.json();
      if (!response.ok) throw new Error(String(payload.error || "Could not read those results."));
      setExtracted(Array.isArray(payload.rows) ? payload.rows : []);
      setExtractNote(String(payload.note || "Review each extracted field before saving."));
      if (!payload.rows?.length) setError("No course rows were found. Try a clearer transcript, paste the details, or enter results manually.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Transcript reading failed. Try again or enter results manually.");
    } finally {
      setExtracting(false);
    }
  }

  function updateExtracted(index: number, patch: Partial<ExtractedRow>) {
    setExtracted((current) => current.map((row, position) => position === index ? { ...row, ...patch } : row));
  }

  function confirmExtracted() {
    const valid = extracted.filter((row) => row.course.trim() && row.term.trim() && row.credits > 0 && row.points >= 0 && row.points <= settings.scaleMax);
    if (valid.length !== extracted.length) {
      setError(`Check every row. Course, term, credits, and points up to ${settings.scaleMax} are required.`);
      return;
    }
    const confirmedAt = new Date().toISOString();
    const newResults: LocalResult[] = valid.map((row) => ({
      id: newId(), term: row.term.trim(), code: row.code.trim(), course: row.course.trim(),
      credits: Number(row.credits), grade: row.grade.trim(), points: Number(row.points),
      status: "completed", verified: true, source: "transcript", createdAt: confirmedAt,
    }));
    onChange([...results, ...newResults], settings);
    setExtracted([]);
    setFile(null);
    setPastedText("");
    setShowImport(false);
    setError("");
    setNotice(`${newResults.length} transcript entr${newResults.length === 1 ? "y" : "ies"} saved after your review. Your school has not verified them.`);
  }

  function patchResult(id: string, patch: Partial<LocalResult>) {
    onChange(results.map((item) => item.id === id ? { ...item, ...patch } : item), settings);
  }

  function removeResult(id: string) {
    if (!window.confirm("Remove this academic result? The deletion syncs to your other devices.")) return;
    onChange(results.filter((item) => item.id !== id), settings);
  }

  async function removeAccountResult(id: string) {
    if (!window.confirm("Remove this course result from your private account?")) return;
    try {
      const response = await fetch("/api/academic-records", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [id] }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(String(payload.error || "Could not remove this account result."));
      await loadAccountRecords();
      setNotice("The account result was removed.");
    } catch (reason) {
      setAccountMessage(reason instanceof Error ? reason.message : "Could not remove this account result.");
    }
  }

  function addScenario() {
    setScenario((current) => [...current, createScenarioCourse()]);
  }

  function updateScenario(id: string, patch: Partial<ScenarioCourse>) {
    setScenario((current) => current.map((course) => course.id === id ? { ...course, ...patch } : course));
  }

  function exportCsv() {
    const header = "Term,Code,Course,Credits,Grade,Points,Status,Source";
    const escape = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`;
    const rows = combinedResults.map((item) =>
      [item.term, item.code ?? "", item.course, item.credits, item.grade, item.points, item.status ?? "completed", item.source ?? "manual"].map(escape).join(",")
    );
    const blob = new Blob([[header, ...rows].join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "colosseum-academic-results.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  const includedCourses = report.evaluatedCourses.filter((course) => course.includedInGpa);
  const gradeDistribution = includedCourses.reduce<Record<string, number>>((counts, course) => {
    const label = course.grade.trim().toUpperCase() || "—";
    counts[label] = (counts[label] ?? 0) + 1;
    return counts;
  }, {});
  const strongest = includedCourses.length ? [...includedCourses].sort((a, b) => b.points - a.points)[0] : null;
  const weakest = includedCourses.length ? [...includedCourses].sort((a, b) => a.points - b.points)[0] : null;
  const searchTerm = resultSearch.trim().toLowerCase();
  const visibleTerms = searchTerm
    ? terms.map((term) => ({ ...term, courses: term.courses.filter((course) => `${course.course} ${course.code ?? ""} ${term.term}`.toLowerCase().includes(searchTerm)) })).filter((term) => term.courses.length > 0)
    : terms;

  return (
    <div className="ai-workspace">
      <details className="ai-privacy-note"><summary><ShieldCheck size={16}/> How your academic data is handled</summary><span>Workspace results sync to your account between devices; saving them to your private account record is a separate step. Transcript extraction sends the selected file or pasted text to Google Gemini through Colosseum. Google may retain API prompts for abuse monitoring; data use for product improvement depends on whether the API project is on free or paid service. Redact your name, student ID, and other details you don’t need extracted. “Reviewed” means you checked an entry; it does not mean your school verified it.</span></details>
      <div className="ai-account-sync" role="status">
        <div><strong>{accountStatus === "loading" ? "Checking your private account record…" : accountStatus === "error" ? "Account record unavailable" : `${accountResults.length} result${accountResults.length === 1 ? "" : "s"} saved to your account`}</strong><small>{accountStatus === "error" ? accountMessage : "Workspace results sync between your devices. Account records are private to your signed-in account."}</small></div>
        <button className="button button-secondary" onClick={saveToAccount} disabled={savingToAccount || accountStatus !== "ready" || results.length === 0}>{savingToAccount ? "Saving…" : "Save workspace results to account record"}</button>
      </div>
      {notice && <div className="ai-alert ai-alert-success" role="status"><Check size={15}/><span>{notice}</span><button onClick={() => setNotice("")} aria-label="Dismiss"><X size={15}/></button></div>}
      {error && <div className="ai-alert ai-alert-error" role="alert"><ShieldCheck size={15}/><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss"><X size={15}/></button></div>}

      <div className="ai-tabs" data-guide="academic-tabs" role="tablist" aria-label="Academic intelligence sections" onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        const index = tabs.indexOf(tab);
        const next = event.key === "ArrowRight" ? tabs[(index + 1) % tabs.length]
          : event.key === "ArrowLeft" ? tabs[(index - 1 + tabs.length) % tabs.length]
          : event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[tabs.length - 1] : null;
        if (next) { event.preventDefault(); setTab(next); document.getElementById(tabId(next))?.focus(); }
      }}>
        {tabs.map((item) => <button key={item} id={tabId(item)} role="tab" aria-selected={tab === item} aria-controls={panelId(item)} tabIndex={tab === item ? 0 : -1} className={tab === item ? "is-active" : ""} onClick={() => setTab(item)}>{item}</button>)}
      </div>

      {tab === "Overview" && <section className="ai-panel" role="tabpanel" id={panelId("Overview")} aria-labelledby={tabId("Overview")}>
        <div className="ai-panel-heading"><div><span className="panel-kicker">YOUR ACADEMIC RECORD</span><h2>Where things stand</h2><p>Summary first. Detail is below, only when you want it. Nothing here is an official university result.</p></div><button className="button button-secondary" onClick={() => { setShowManual(true); setShowImport(false); setTab("My results"); }}><Plus size={15}/> Add a result</button></div>
        {report.cgpa === null ? <div className="ai-empty"><div className="ai-empty-mark"><BookOpen size={19}/></div><div><strong>No course results yet</strong><p>Add a result yourself, or upload a transcript and review the extracted rows before saving.</p></div><div className="ai-empty-actions"><button className="button button-primary" onClick={() => { setShowImport(true); setTab("My results"); }}><Upload size={14}/> Review a transcript</button><button className="button button-secondary" onClick={() => { setShowManual(true); setTab("My results"); }}>Enter manually</button></div></div> : <>
          <div className="ai-summary-hero" data-guide="academic-metrics">
            <div className="ai-summary-main">
              <div className="ai-summary-label"><span>Calculated CGPA</span><ProvenanceTag kind="calculated"/></div>
              <strong className="ai-summary-value">{report.cgpa.toFixed(2)}<small> / {settings.scaleMax}</small></strong>
              <p>From {report.totalCredits} included credits you entered across {terms.length} recorded term{terms.length === 1 ? "" : "s"}. Your school has not verified these entries.</p>
            </div>
            <div className="ai-summary-target">
              <div className="ai-summary-label"><span>Your target</span><ProvenanceTag kind="entered"/></div>
              {settings.targetCgpa === null ? <>
                <strong className="ai-summary-target-value">No target set</strong>
                <p>A target is optional. Set one only if it helps you plan — you can change or remove it any time.</p>
                <button className="button button-primary" onClick={() => setTab("Settings")}>Set a target</button>
              </> : <>
                <strong className="ai-summary-target-value">{settings.targetCgpa.toFixed(2)}<small> / {settings.scaleMax}</small></strong>
                <p>{report.cgpa >= settings.targetCgpa
                  ? "Your calculated CGPA is at or above the target you entered. Keeping the same pace in future terms would hold it there — that is arithmetic, not a guarantee."
                  : `${(settings.targetCgpa - report.cgpa).toFixed(2)} points below the target you entered. Future terms move a CGPA gradually, because every counted credit so far stays in the average.`}</p>
                <button className="button button-primary" onClick={() => setTab("Predictions")}>Test a what-if <ArrowRight size={14}/></button>
              </>}
            </div>
          </div>
          <div className="ai-scale" role="img" aria-label={`Scale from 0 to ${settings.scaleMax}. Calculated CGPA ${report.cgpa.toFixed(2)}${settings.targetCgpa !== null ? `, entered target ${settings.targetCgpa.toFixed(2)}` : ", no target entered"}.`}>
            <div className="ai-scale-track">
              <span className="ai-scale-fill" style={{ width: `${Math.min(100, (report.cgpa / settings.scaleMax) * 100)}%` }} />
              {settings.targetCgpa !== null && <span className="ai-scale-target" style={{ left: `${Math.min(100, (settings.targetCgpa / settings.scaleMax) * 100)}%` }} aria-hidden="true" />}
            </div>
            <div className="ai-scale-labels" aria-hidden="true">
              <span>0</span>
              <span>Calculated CGPA {report.cgpa.toFixed(2)}{settings.targetCgpa !== null ? ` · ◆ target ${settings.targetCgpa.toFixed(2)}` : ""}</span>
              <span>{settings.scaleMax}</span>
            </div>
          </div>
          <div className="ai-metric-grid ai-metric-grid-supporting">
            <article><span>Credits completed</span><strong>{report.totalCredits}</strong><small>Included in the calculation. Withdrawn/incomplete courses are left out.</small><ProvenanceTag kind="recorded"/></article>
            <article><span>Latest term GPA</span><strong>{terms.at(-1)?.termGpa?.toFixed(2) ?? "—"}</strong><small>{terms.at(-1)?.term ?? "No graded term"} — one term only, so it moves more than your CGPA.</small><ProvenanceTag kind="calculated"/></article>
            <article><span>Trajectory</span><strong className={`ai-direction ai-${report.direction}`}>{report.direction === "improving" ? <><TrendingUp size={17}/> Higher than last term</> : report.direction === "declining" ? <><TrendingDown size={17}/> Lower than last term</> : report.direction === "steady" ? "About the same" : "One term so far"}</strong><small>{formatDelta(report.latestTermDelta)}. This describes entered results; it does not predict the next term.</small><ProvenanceTag kind="calculated"/></article>
          </div>
          <p className="ai-evidence-summary"><strong>What this means:</strong> {report.direction === "insufficient_data" ? `You have ${report.totalCredits} credits in ${terms.length} recorded term${terms.length === 1 ? "" : "s"}. Add another completed term to compare performance over time.` : `Your latest recorded term ${report.direction === "improving" ? "rose" : report.direction === "declining" ? "was lower" : "was close"} by ${Math.abs(report.latestTermDelta ?? 0).toFixed(2)} GPA points compared with the previous term. One term is a small sample — look at the pattern across terms in Performance before drawing conclusions.`}</p>
          <details className="ai-breakdown ai-detail"><summary>Course and classification detail</summary><div>
            <p>Grade counts and extremes below come from the results you entered. The classification band is calculated here — your university decides your official classification.</p>
            <div className="ai-grade-distribution">
              {Object.entries(gradeDistribution).sort((a, b) => b[1] - a[1]).map(([grade, count]) => (
                <span key={grade}>{grade} × {count}</span>
              ))}
              {strongest && <span>Highest entered points: {strongest.course} ({strongest.points.toFixed(2)})</span>}
              {weakest && weakest.id !== strongest?.id && <span>Lowest entered points: {weakest.course} ({weakest.points.toFixed(2)}) — a useful place to review foundations, nothing more.</span>}
            </div>
            <div className="ai-grade-distribution">
              {report.classification && <span>Calculated band so far: {report.classification} ({(settings.classificationBasis ?? "cgpa") === "fgpa" ? "FGPA basis" : "CGPA basis"}) — not official</span>}
              {report.levels.map((level) => <span key={level.level}>Level {level.level}: {level.gpa?.toFixed(2) ?? "—"} (weight {level.weight})</span>)}
              {report.fgpaCompleted !== null && <span>FGPA (completed levels): {report.fgpaCompleted.toFixed(2)}</span>}
              {report.fgpaRequiredAverage !== null && <span>Projected: averaging {report.fgpaRequiredAverage.toFixed(2)} across the remaining levels would reach a 3.60 FGPA, if the 1:1:2:2 weighting applies to you. Hypothetical, not guaranteed.</span>}
            </div>
          </div></details>
          <details className="ai-breakdown ai-detail"><summary>What “recorded”, “entered”, “calculated” and “projected” mean</summary><div>
            <ul className="ai-provenance-list">
              <li><ProvenanceTag kind="recorded"/> Saved in your Colosseum workspace or private account record. Your school has not verified it.</li>
              <li><ProvenanceTag kind="entered"/> A value you typed, or reviewed after transcript extraction, including your target.</li>
              <li><ProvenanceTag kind="calculated"/> Arithmetic Colosseum does on entered values, using your grading settings.</li>
              <li><ProvenanceTag kind="projected"/> A what-if under assumptions you choose. It is never a guaranteed or official outcome.</li>
            </ul>
          </div></details>
          <details className="ai-breakdown"><summary>How your GPA is calculated</summary><div><p><strong>GPA = total quality points ÷ included credit hours.</strong> Quality points are credits × grade points for each included course.</p><div className="ai-equation">{report.evaluatedCourses.filter((course) => course.includedInGpa).slice(0, 5).map((course) => <span key={course.id}>{course.course}: {course.credits} × {course.points.toFixed(2)} = {course.qualityPoints.toFixed(2)}</span>)}<strong>{report.totalQualityPoints.toFixed(2)} quality points ÷ {report.totalCredits} credits = {report.cgpa.toFixed(2)}</strong></div><small>Withdrawn and incomplete courses are excluded. Repeat treatment follows your setting. Confirm the rules used by your institution.</small></div></details>
          <div className="ai-two-column"><article className="ai-subpanel"><div className="ai-subpanel-heading"><h3>Semester snapshot</h3><button className="text-button" onClick={() => setTab("Performance")}>View performance <ArrowRight size={13}/></button></div>{terms.slice(-4).reverse().map((term) => <div className="ai-term-row" key={term.term}><div><strong>{term.term}</strong><small>{term.termCredits} credits · {term.termQualityPoints.toFixed(1)} quality points</small></div><b>{term.termGpa?.toFixed(2) ?? "—"}</b></div>)}</article><article className="ai-subpanel"><div className="ai-subpanel-heading"><h3>One practical next step</h3><button className="text-button" onClick={() => setTab("Improvement plan")}>See suggestions <ArrowRight size={13}/></button></div>{report.recommendations.slice(0, 2).map((item) => <div className="ai-focus-row" key={item.id}><strong>{item.title}</strong><small>{item.evidence}</small></div>)}</article></div>
        </>}
      </section>}

      {tab === "My results" && <section className="ai-panel" role="tabpanel" id={panelId("My results")} aria-labelledby={tabId("My results")}>
        <div className="ai-panel-heading"><div><span className="panel-kicker">RESULTS YOU ENTER</span><h2>Course results</h2><p>Organized by term; review every value before relying on the estimates.</p></div><div className="ai-button-row" data-guide="academic-actions"><button className="button button-secondary" onClick={() => { setShowImport((value) => !value); setShowManual(false); }}><FileUp size={14}/> Transcript</button><button className="button button-primary" onClick={() => { setShowManual((value) => !value); setShowImport(false); }}><Plus size={15}/> Add result</button></div></div>
        {showImport && <div className="ai-import-card"><div className="ai-panel-heading compact"><div><h3>Upload → review → save</h3><p>The transcript file isn’t saved to your Colosseum account. Extracted grades are only saved after you review and confirm them.</p></div><button className="icon-button" onClick={() => { setShowImport(false); setExtracted([]); setError(""); }} aria-label="Close transcript import"><X size={16}/></button></div><form onSubmit={extractTranscript} className="ai-import-form"><label className="ai-upload-box"><Upload size={18}/><span>{file ? file.name : "Choose a transcript file"}</span><small>PDF, PNG, JPG, WEBP, CSV or TXT · up to 15 MB</small><input type="file" accept="application/pdf,image/png,image/jpeg,image/webp,text/csv,text/plain,.pdf,.png,.jpg,.jpeg,.webp,.csv,.txt" onChange={chooseFile} disabled={Boolean(pastedText.trim())}/></label><label className="ai-field"><span>Or paste transcript text</span><textarea value={pastedText} onChange={(event) => setPastedText(event.target.value)} rows={3} maxLength={12000} placeholder="Term, course code, course, credits, grade, grade points" disabled={Boolean(file)}/></label><div className="ai-form-foot"><small>Choose a file or paste text. When you select Extract rows, it is sent to Google Gemini. CSV and structured text can be parsed without Gemini.</small><button className="button button-primary" disabled={extracting || (!file && !pastedText.trim())}>{extracting ? "Reading transcript…" : "Extract rows"}</button></div></form>
          {extracted.length > 0 && <div className="ai-preview"><div className="ai-preview-intro"><strong>Review {extracted.length} extracted rows</strong><span>{extractNote} Nothing is saved until you confirm below.</span></div><div className="ai-table-scroll"><table className="ai-result-table ai-extract-table"><thead><tr><th>Term</th><th>Code</th><th>Course</th><th>Credits</th><th>Grade</th><th>Points</th><th>Read quality</th><th/></tr></thead><tbody>{extracted.map((row, index) => <tr key={`${row.course}-${index}`}><td><input aria-label={`Term for row ${index + 1}`} value={row.term} onChange={(event) => updateExtracted(index, { term: event.target.value })}/></td><td><input aria-label={`Course code for row ${index + 1}`} value={row.code} onChange={(event) => updateExtracted(index, { code: event.target.value })}/></td><td><input aria-label={`Course name for row ${index + 1}`} value={row.course} onChange={(event) => updateExtracted(index, { course: event.target.value })}/></td><td><input aria-label={`Credits for row ${index + 1}`} type="number" min="0.1" step="0.1" value={row.credits} onChange={(event) => updateExtracted(index, { credits: Number(event.target.value) })}/></td><td><input aria-label={`Grade for row ${index + 1}`} value={row.grade} onChange={(event) => updateExtracted(index, { grade: event.target.value })}/></td><td><input aria-label={`Grade points for row ${index + 1}`} type="number" min="0" step="0.01" value={row.points} onChange={(event) => updateExtracted(index, { points: Number(event.target.value) })}/></td><td><span className={`ai-confidence confidence-${row.confidence}`}>{row.confidence}</span></td><td><button className="ai-icon-button" onClick={() => setExtracted((current) => current.filter((_, position) => position !== index))} aria-label={`Remove extracted row ${index + 1}`}><Trash2 size={14}/></button></td></tr>)}</tbody></table></div><button className="button button-primary" onClick={confirmExtracted}><Check size={15}/> Confirm and save reviewed results</button></div>}
        </div>}
        {showManual && <form className="ai-manual-form" onSubmit={addManual}><div className="ai-panel-heading compact"><div><h3>Add one course</h3><p>Keep the grade and credit values consistent with your selected scale.</p></div><button type="button" className="icon-button" onClick={() => setShowManual(false)} aria-label="Close form"><X size={16}/></button></div><div className="ai-form-grid"><label className="ai-field"><span>Course title</span><input name="course" required maxLength={160} placeholder="e.g. Cell biology"/></label><label className="ai-field"><span>Course code</span><input name="code" maxLength={30} placeholder="e.g. BIO 204"/></label><label className="ai-field"><span>Term / semester</span><input name="term" required defaultValue={settings.currentSemester} maxLength={80}/></label><label className="ai-field"><span>Status</span><select name="status">{statuses.map((status) => <option key={status} value={status}>{status[0].toUpperCase() + status.slice(1)}</option>)}</select></label><label className="ai-field"><span>Credits</span><input name="credits" type="number" min="0.1" step="0.1" required/></label><label className="ai-field"><span>Grade</span><input name="grade" maxLength={12} placeholder="e.g. A-" required/></label><label className="ai-field"><span>Grade points (0–{settings.scaleMax})</span><input name="points" type="number" min="0" max={settings.scaleMax} step="0.01" placeholder="Optional if grade maps"/></label></div><div className="ai-form-foot"><small>Grade can map to points using the selected scheme. Confirm it matches your school rules.</small><button className="button button-primary"><Plus size={14}/> Save result</button></div></form>}
        {combinedResults.length > 0 && <div className="ai-results-tools">
          <input type="search" value={resultSearch} onChange={(event) => setResultSearch(event.target.value)} placeholder="Search courses, codes, or terms…" aria-label="Search results" />
          <button type="button" className="button button-secondary" onClick={exportCsv}>Export CSV</button>
        </div>}
        {searchTerm && visibleTerms.length === 0 && <p className="form-footnote">No results match “{resultSearch}”.</p>}
        {combinedResults.length === 0 && !showImport && !showManual ? <div className="ai-empty"><div className="ai-empty-mark"><BookOpen size={19}/></div><div><strong>No results added</strong><p>Add a course result or upload a transcript to start your private record.</p></div><button className="button button-secondary" onClick={() => setShowImport(true)}><Upload size={14}/> Upload transcript</button></div> : <div className="ai-terms-list">{visibleTerms.slice().reverse().map((term) => <article className="ai-term-card" key={term.term}><div className="ai-term-card-heading"><div><h3>{term.term}</h3><span>{term.termCredits} included credits · {term.termQualityPoints.toFixed(2)} quality points</span></div><div><strong>GPA {term.termGpa?.toFixed(2) ?? "—"}</strong><small>CGPA {term.cumulativeGpa?.toFixed(2) ?? "—"}</small></div></div><div className="ai-table-scroll"><table className="ai-result-table"><thead><tr><th>Course</th><th>Credits</th><th>Grade</th><th>Points</th><th>Quality points</th><th>Status</th><th>Entry</th><th/></tr></thead><tbody>{term.courses.map((course) => <tr key={course.id} className={!course.includedInGpa ? "is-excluded" : ""}><td><strong>{course.course}</strong><small>{course.code || "No course code"}{course.exclusionReason ? ` · ${course.exclusionReason}` : ""}</small></td><td>{course.credits}</td><td>{course.grade}</td><td>{course.points.toFixed(2)}</td><td>{course.qualityPoints.toFixed(2)}</td><td><select aria-label={`Status for ${course.course}`} value={course.status ?? "completed"} disabled={course.source === "account"} onChange={(event) => patchResult(course.id, { status: event.target.value as CourseStatus })}>{statuses.map((status) => <option key={status} value={status}>{status}</option>)}</select></td><td>{course.source === "account" ? <span className="ai-entry-badge">Recorded in account · not school-verified</span> : course.verified ? <span className="ai-entry-badge">{course.source === "transcript" ? "Transcript entry · reviewed by you" : "Entered · reviewed by you"}</span> : <button className="ai-review-button" onClick={() => patchResult(course.id, { verified: true })}>Entered by you · mark reviewed</button>}</td><td>{course.source === "account" ? <button className="ai-icon-button" onClick={() => void removeAccountResult(course.id)} aria-label={`Remove saved ${course.course}`}><Trash2 size={14}/></button> : <button className="ai-icon-button" onClick={() => removeResult(course.id)} aria-label={`Remove ${course.course}`}><Trash2 size={14}/></button>}</td></tr>)}</tbody></table></div></article>)}</div>}
      </section>}

      {tab === "Performance" && <section className="ai-panel" role="tabpanel" id={panelId("Performance")} aria-labelledby={tabId("Performance")}><div className="ai-panel-heading"><div><span className="panel-kicker">THE PATTERN IN YOUR RESULTS</span><h2>Performance over time</h2><p>Calculated from the results you entered, using your selected repeat and grading rules. The summary comes first; course detail is on demand below.</p></div></div>{terms.length < 1 ? <div className="ai-empty"><div><strong>Add results to see a trend</strong><p>A chart appears when your record includes course results.</p></div><button className="button button-secondary" onClick={() => { setShowManual(true); setTab("My results"); }}>Add a result</button></div> : <><div className="ai-performance-callout">{report.latestTermDelta !== null ? <>{report.latestTermDelta >= 0 ? <ArrowUpRight size={17}/> : <ArrowDownRight size={17}/>} <span>Most recent term was <strong>{report.latestTermDelta > 0 ? "+" : ""}{report.latestTermDelta.toFixed(2)}</strong> GPA points compared with the term before. That describes entered grades — it is not a prediction, and one term is a small sample.</span></> : <><ShieldCheck size={17}/><span>Term comparisons need at least two terms with graded courses.</span></>}</div></>}<div className="ai-chart-grid ai-chart-grid-single"><article className="ai-chart-card"><h3>Term GPA and cumulative GPA</h3>
<div className="ai-chart-legend"><span><i className="ai-legend-line ai-legend-solid" aria-hidden="true"/> Term GPA — solid line, each term on its own</span><span><i className="ai-legend-line ai-legend-dashed" aria-hidden="true"/> Cumulative GPA — dashed line, every counted credit so far</span><ProvenanceTag kind="calculated"/></div>
<div className="ai-chart" role="img" aria-label={`Line chart of term GPA and cumulative GPA across ${terms.length} recorded terms. The same values are in the table below the chart.`}><ResponsiveContainer width="100%" height="100%"><LineChart data={terms} margin={{ top: 12, right: 16, bottom: 5, left: 0 }}><CartesianGrid strokeDasharray="3 3" stroke="var(--line)"/><XAxis dataKey="term" tick={{ fontSize: 11.5, fill: "var(--muted)" }} tickLine={false} interval="preserveStartEnd" tickFormatter={(value: string) => value.length > 20 ? `${value.slice(0, 19)}…` : value}/><YAxis domain={[0, settings.scaleMax]} tick={{ fontSize: 11, fill: "var(--muted)" }} tickLine={false} axisLine={false}/><Tooltip formatter={(value) => Number(value).toFixed(2)} contentStyle={{ borderRadius: 10, borderColor: "var(--line)", background: "var(--panel)", color: "var(--ink)", fontSize: 12.5 }}/><Line type="monotone" dataKey="termGpa" name="Term GPA" stroke="var(--green)" strokeWidth={2.5} dot={{ r: 4 }}/><Line type="monotone" dataKey="cumulativeGpa" name="Cumulative GPA" stroke="var(--gold)" strokeWidth={2.5} strokeDasharray="7 5" dot={{ r: 4 }}/></LineChart></ResponsiveContainer></div><p className="ai-chart-note">{terms.length > 1 ? `Your latest term is ${formatDelta(report.latestTermDelta).toLowerCase()}. The dashed cumulative line changes more gradually because it includes every counted credit — that is why one strong or difficult term moves your CGPA less than it moves that term's GPA.` : "One term is recorded so far. Add another to compare how your results change."}</p>
<details className="ai-breakdown ai-detail"><summary>Read this chart as a table</summary><div className="ai-table-scroll"><table className="ai-result-table ai-data-table"><thead><tr><th>Term (recorded)</th><th>Term GPA (calculated)</th><th>Cumulative GPA (calculated)</th><th>Included credits</th></tr></thead><tbody>{terms.map((term) => <tr key={term.term}><td>{term.term}</td><td>{term.termGpa?.toFixed(2) ?? "—"}</td><td>{term.cumulativeGpa?.toFixed(2) ?? "—"}</td><td>{term.termCredits}</td></tr>)}</tbody></table></div></details></article><details className="ai-breakdown ai-detail ai-course-detail"><summary>Course-level comparison for one term</summary><div><article className="ai-chart-card ai-chart-card-plain"><div className="ai-chart-heading"><h3>Grade points by course</h3><label><span>Term</span><select value={selectedSummary?.term ?? ""} onChange={(event) => setSelectedTerm(event.target.value)}>{terms.map((term) => <option key={term.term}>{term.term}</option>)}</select></label></div><div className="ai-chart ai-course-chart" role="img" aria-label={`Bar chart of entered grade points for included courses in ${selectedSummary?.term ?? "the selected term"}. Values are labelled on each bar and listed in the table below.`}><ResponsiveContainer width="100%" height="100%"><BarChart data={(selectedSummary?.courses ?? []).filter((course) => course.includedInGpa)} layout="vertical" margin={{ top: 6, right: 20, bottom: 0, left: 12 }}><CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="var(--line)"/><XAxis type="number" domain={[0, settings.scaleMax]} tick={{ fontSize: 11, fill: "var(--muted)" }} tickLine={false}/><YAxis type="category" dataKey="course" width={95} tick={{ fontSize: 11, fill: "var(--muted)" }} tickLine={false} axisLine={false}/><Tooltip formatter={(value) => Number(value).toFixed(2)} contentStyle={{ borderRadius: 10, borderColor: "var(--line)", background: "var(--panel)", color: "var(--ink)", fontSize: 12.5 }}/><Bar dataKey="points" name="Grade points" fill="var(--green)" radius={[0, 4, 4, 0]}><LabelList dataKey="points" position="right" formatter={(value: unknown) => Number(value).toFixed(2)} style={{ fontSize: 11, fill: "var(--ink-secondary)" }}/></Bar></BarChart></ResponsiveContainer></div><p className="ai-chart-note">Each bar is labelled with the grade points you entered — colour is never the only signal. Higher-credit courses move the term GPA more than lower-credit ones at the same points.</p>
<div className="ai-table-scroll"><table className="ai-result-table ai-data-table"><thead><tr><th>Course (entered)</th><th>Credits</th><th>Grade (entered)</th><th>Grade points</th></tr></thead><tbody>{(selectedSummary?.courses ?? []).filter((course) => course.includedInGpa).map((course) => <tr key={course.id}><td>{course.course}</td><td>{course.credits}</td><td>{course.grade}</td><td>{course.points.toFixed(2)}</td></tr>)}</tbody></table></div></article></div></details></div></section>}

      {tab === "Predictions" && <section className="ai-panel" role="tabpanel" id={panelId("Predictions")} aria-labelledby={tabId("Predictions")}><div className="ai-panel-heading"><div><span className="panel-kicker">TEST A POSSIBILITY</span><h2>What-if: plan toward a target</h2><p>Everything here is projected from assumptions you enter. A projection is arithmetic, not a promise, guarantee or official outcome.</p></div></div><div className="ai-prediction-grid"><article className="ai-subpanel"><div className="ai-subpanel-heading"><h3>Average that would reach a CGPA goal</h3><ProvenanceTag kind="projected"/></div><p>Enter a target and the credits still ahead of you. Colosseum works backwards from your calculated CGPA so far.</p>{report.cgpa === null ? <p>Add at least one course result before using this calculation.</p> : <><div className="ai-form-grid"><label className="ai-field"><span>Target CGPA (entered by you)</span><input type="number" min="0" max={settings.scaleMax} step="0.01" value={target !== "" ? target : settings.targetCgpa ?? ""} onChange={(event) => { setTarget(event.target.value); updateSettings({ targetCgpa: event.target.value ? Number(event.target.value) : null }); }} placeholder="Set a target"/></label><label className="ai-field"><span>Credits remaining (your estimate)</span><input type="number" min="0.1" step="0.1" value={remainingCredits} onChange={(event) => setRemainingCredits(event.target.value)} placeholder="e.g. 30"/></label></div>{required !== null && <div className={`ai-prediction-result ${feasible === false ? "is-unlikely" : ""}`}><span>Projected average over remaining credits that would reach it</span><strong>{required.toFixed(2)} / {settings.scaleMax}</strong><small>{required <= 0 ? "Under these assumptions your current calculated average is already above this target, so future terms mainly need to hold your pace." : feasible === null ? "Add a target and remaining credits." : feasible ? `Within the ${settings.scaleMax} maximum on your selected scale. Whether it happens depends on future results — this only shows the arithmetic.` : `Above the ${settings.scaleMax} maximum on your selected scale, so this exact target cannot be reached under these assumptions. A nearer target, or more remaining credits, changes the picture — try adjusting either.`}</small></div>}</>}</article><article className="ai-subpanel"><div className="ai-subpanel-heading"><div><h3>Future-term simulator</h3><p>Add possible courses, credits and grade points to see the projected effect. Nothing here is saved as a result.</p></div><ProvenanceTag kind="projected"/></div>{scenario.map((course) => <div className="ai-scenario-row" key={course.id}><input aria-label="Course name" value={course.name} onChange={(event) => updateScenario(course.id, { name: event.target.value })} placeholder="Course name"/><input aria-label="Credits" type="number" min="0.1" step="0.1" value={course.credits} onChange={(event) => updateScenario(course.id, { credits: Number(event.target.value) })}/><input aria-label="Expected grade points" type="number" min="0" max={settings.scaleMax} step="0.01" value={course.points ?? ""} onChange={(event) => updateScenario(course.id, { points: event.target.value === "" ? null : Number(event.target.value) })}/><button className="ai-icon-button" onClick={() => setScenario((items) => items.filter((item) => item.id !== course.id))} aria-label="Remove simulated course"><Trash2 size={14}/></button></div>)}{scenario.length === 0 && <p className="ai-scenario-empty">No future courses yet. Add one course to start — for example, your heaviest-credit course next term — and try two different grade points to see how much it moves the projection.</p>}<button className="button button-secondary" onClick={addScenario}><Plus size={14}/> Add a future course</button>{projectedCgpa !== null && <div className="ai-prediction-result"><span>Projected CGPA if these assumptions happen (hypothetical)</span><strong>{projectedCgpa.toFixed(2)} / {settings.scaleMax}</strong><small>{report.totalCredits} current credits plus {scenarioCredits} simulated credits at {futureGpa?.toFixed(2)} average{report.cgpa !== null ? ` — ${projectedCgpa >= report.cgpa ? "+" : ""}${(projectedCgpa - report.cgpa).toFixed(2)} compared with your calculated CGPA today` : ""}. Future results will differ; use this to compare options, not to predict an outcome.</small></div>}<small className="ai-assumption-note">Assumes the same grading scale and credit-weighted calculation. Repeat, resit, and institution-specific rules may change the result.</small></article></div></section>}

      {tab === "Improvement plan" && <section className="ai-panel" role="tabpanel" id={panelId("Improvement plan")} aria-labelledby={tabId("Improvement plan")}><div className="ai-panel-heading"><div><span className="panel-kicker">SMALL, PRACTICAL NEXT STEPS</span><h2>Study focus</h2><p>Practical suggestions calculated from your entered credits and grades. Choose one that fits your week, or skip them all — they are study prompts, not instructions or guarantees.</p></div></div>{report.recommendations.length ? <div className="ai-recommendations">{report.recommendations.map((item, index) => <article className="ai-recommendation" key={item.id}><span className="ai-recommendation-index">{String(index + 1).padStart(2, "0")}</span><div><span className={`ai-priority priority-${item.priority}`}>{item.priority === "high" ? "Start here" : "Also useful"}</span><h3>{item.title}</h3><p>{item.detail}</p><small>Based on entered results: {item.evidence}</small></div><button className="button button-secondary" onClick={() => onCreateTask(item.title, item.courseTitle ?? "")}><Plus size={14}/> Add to planner</button></article>)}</div> : <div className="ai-empty"><div className="ai-empty-mark"><BookOpen size={19}/></div><div><strong>Add course results to build a study focus</strong><p>Colosseum will use your own grades, credits, and term history to suggest a few next steps.</p></div><button className="button button-secondary" onClick={() => { setShowManual(true); setTab("My results"); }}>Add a result</button></div>}</section>}

      {tab === "Settings" && <section className="ai-panel" role="tabpanel" id={panelId("Settings")} aria-labelledby={tabId("Settings")}><div className="ai-panel-heading"><div><span className="panel-kicker">MAKE THE ESTIMATE FIT YOUR SCHOOL</span><h2>Grading settings</h2><p>Check your transcript or school handbook before choosing a grading rule.</p></div><Settings2 size={19}/></div><div className="ai-settings-grid"><label className="ai-field"><span>Grade scale</span><select value={settings.schemeId} onChange={(event) => { const scheme = GRADING_SCHEMES.find((item) => item.id === event.target.value); if (scheme) updateSettings({ schemeId: scheme.id, scaleMax: scheme.scaleMax, customGrades: scheme.id === "custom" ? [] : undefined }); setCustomGradeRows(scheme?.id === "custom" ? (settings.customGrades ?? []) : []); }}>{GRADING_SCHEMES.map((scheme) => <option key={scheme.id} value={scheme.id}>{scheme.name}</option>)}</select></label>{settings.schemeId === "custom" && <label className="ai-field"><span>Maximum grade points</span><input type="number" min="0.1" max="1000" step="0.1" value={settings.scaleMax} onChange={(event) => updateSettings({ scaleMax: Number(event.target.value) || 4 })}/></label>}<label className="ai-field"><span>Classification basis</span><select value={settings.classificationBasis ?? "cgpa"} onChange={(event) => updateSettings({ classificationBasis: event.target.value as "cgpa" | "fgpa" })}><option value="cgpa">Straight CGPA</option><option value="fgpa">FGPA weighted 1:1:2:2 (Levels 300–400 double)</option></select></label><label className="ai-field"><span>Repeated course rule</span><select value={settings.repeatPolicy} onChange={(event) => updateSettings({ repeatPolicy: event.target.value as AcademicSettings["repeatPolicy"] })}><option value="latest_only">Latest attempt counts</option><option value="highest_only">Highest attempt counts</option><option value="all_attempts">Count every attempt</option></select></label><label className="ai-field"><span>Current semester</span><input value={settings.currentSemester} maxLength={80} onChange={(event) => updateSettings({ currentSemester: event.target.value })} placeholder="e.g. Spring 2027"/></label><label className="ai-field"><span>Target CGPA</span><input type="number" min="0" max={settings.scaleMax} step="0.01" value={settings.targetCgpa ?? ""} onChange={(event) => updateSettings({ targetCgpa: event.target.value ? Number(event.target.value) : null })} placeholder="Optional goal"/></label></div>{settings.schemeId === "custom" && <div className="ai-custom-grades"><div className="ai-subpanel-heading"><div><h3>Custom grade map</h3><p>Add the grade labels your institution uses.</p></div><button className="button button-secondary" onClick={() => setCustomGradeRows((rows) => [...rows, { label: "", points: 0 }])}><Plus size={13}/> Add grade</button></div>{customGradeRows.map((row, index) => <div className="ai-scenario-row" key={index}><input aria-label="Grade label" value={row.label} maxLength={12} placeholder="e.g. A+" onChange={(event) => { const rows = [...customGradeRows]; rows[index] = { ...row, label: event.target.value }; setCustomGradeRows(rows); updateSettings({ customGrades: rows }); }}/><input aria-label="Grade point value" type="number" min="0" max={settings.scaleMax} step="0.01" value={row.points} onChange={(event) => { const rows = [...customGradeRows]; rows[index] = { ...row, points: Number(event.target.value) }; setCustomGradeRows(rows); updateSettings({ customGrades: rows }); }}/><button className="ai-icon-button" onClick={() => { const rows = customGradeRows.filter((_, i) => i !== index); setCustomGradeRows(rows); updateSettings({ customGrades: rows }); }} aria-label="Remove custom grade"><Trash2 size={14}/></button></div>)}</div>}<div className="ai-settings-note"><ShieldCheck size={16}/><span>These settings and course results sync to your account between devices. The grading scale changes how entries are interpreted; it doesn’t convert points you already entered.</span></div><button className="button button-secondary" onClick={() => { onChange(results, DEFAULT_ACADEMIC_SETTINGS); setNotice("Academic settings restored to the default 4.0 scale."); }}>Restore defaults</button></section>}
    </div>
  );
}
