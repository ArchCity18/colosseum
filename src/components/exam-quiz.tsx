"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, PenLine } from "lucide-react";
import type { LocalQuiz } from "@/lib/local-workspace";
import { RichText } from "@/components/rich-text";
import { ConfidencePicker, CalibrationSummary } from "@/components/confidence-picker";
import { outcomeTopic, type CalibrationEntry, type Confidence, type StudyOutcome } from "@/lib/learning";

type SelfMark = "full" | "partial" | "missed";

/**
 * Examination-style player. Multiple choice is marked instantly;
 * essay answers are written under exam conditions, then compared
 * against the model answer / marking guide and self-marked.
 */
export function ExamQuiz({ quiz, onExit, onConfidence, onOutcomes }: { quiz: LocalQuiz; onExit: () => void; onConfidence?: (entries: CalibrationEntry[]) => void; onOutcomes?: (outcomes: StudyOutcome[]) => void }) {
  const isEssay = quiz.format === "essay";
  const [index, setIndex] = useState(0);
  const [choice, setChoice] = useState<number | null>(null);
  const [choices, setChoices] = useState<number[]>([]);
  const [essayText, setEssayText] = useState("");
  const [essays, setEssays] = useState<string[]>([]);
  const [selfMarks, setSelfMarks] = useState<SelfMark[]>([]);
  const [checked, setChecked] = useState(false);
  const [confidence, setConfidence] = useState<(Confidence | null)[]>([]);

  const totalMarks = useMemo(
    () => quiz.questions.reduce((sum, question) => sum + (question.marks ?? 1), 0),
    [quiz.questions]
  );
  const finished = index >= quiz.questions.length;
  const item = quiz.questions[index];

  const earned = isEssay
    ? selfMarks.reduce((sum, mark, position) => {
        const marks = quiz.questions[position]?.marks ?? 1;
        return sum + (mark === "full" ? marks : mark === "partial" ? marks / 2 : 0);
      }, 0)
    : choices.reduce(
        (sum, given, position) =>
          sum + (given === quiz.questions[position]?.answer ? quiz.questions[position]?.marks ?? 1 : 0),
        0
      );

  function restart() {
    setOutcomesSent(false);
    setIndex(0);
    setChoice(null);
    setChoices([]);
    setEssayText("");
    setEssays([]);
    setSelfMarks([]);
    setChecked(false);
    setConfidence([]);
  }

  // Mastery outcomes (Stage 4): topic-level labels, sent once —
  // on finishing OR on leaving part-way, so a partial session is
  // not silently dropped from learning (a root cause of empty
  // topics). Consent is re-checked by the receiver at send time.
  const [outcomesSent, setOutcomesSent] = useState(false);
  const outcomesRef = useRef<{ sent: boolean; outcomes: StudyOutcome[] }>({ sent: false, outcomes: [] });
  const currentOutcomes = quiz.questions.flatMap((question, position) => {
    const correct = isEssay
      ? selfMarks[position] === "full"
      : choices[position] !== undefined && choices[position] === question.answer;
    const answered = isEssay ? selfMarks[position] !== undefined : choices[position] !== undefined;
    return answered ? [{
      topic: outcomeTopic({ topic: question.topic, prompt: question.prompt, fallbackTitle: quiz.title }),
      course: question.course || quiz.course || undefined, correct,
    }] : [];
  });
  const onOutcomesRef = useRef(onOutcomes);
  useEffect(() => {
    outcomesRef.current = { sent: outcomesSent, outcomes: currentOutcomes };
    onOutcomesRef.current = onOutcomes;
  });
  useEffect(() => () => {
    if (!outcomesRef.current.sent && outcomesRef.current.outcomes.length) {
      onOutcomesRef.current?.(outcomesRef.current.outcomes);
    }
  }, []);

  function next() {
    if (index + 1 >= quiz.questions.length && !outcomesSent) {
      setOutcomesSent(true);
      onConfidence?.(calibrationEntries);
      onOutcomes?.(currentOutcomes);
    }
    setIndex((current) => current + 1);
    setChoice(null);
    setEssayText("");
    setChecked(false);
  }

  const calibrationEntries: CalibrationEntry[] = confidence.flatMap((value, position) => {
    if (!value) return [];
    const correct = isEssay ? selfMarks[position] === "full" : choices[position] === quiz.questions[position]?.answer;
    return [{ confidence: value, correct }];
  });
  const wordCount = essayText.trim() ? essayText.trim().split(/\s+/).length : 0;

  if (quiz.questions.length === 0) return <div className="item-card quiz-run exam-paper"><button className="back-link" onClick={onExit}>← Back to your quizzes</button><h2>{quiz.title}</h2><p className="quiz-prompt">This quiz has no questions yet, so there is nothing to sit.</p><p className="exam-instructions">Generate a study set from a document, or create a practice quiz with your own questions, then come back to this paper.</p><div className="quiz-run-actions"><button className="button button-primary" onClick={onExit}>Back to quizzes</button></div></div>;
  return (
    <div className="item-card quiz-run exam-paper">
      <button className="back-link" onClick={onExit}>← Back to your quizzes</button>
      <div className="exam-paper-head">
        <span className="pill">{isEssay ? "ESSAY EXAMINATION" : "MULTIPLE-CHOICE EXAMINATION"}</span>
        <span className="exam-total-marks">Total: {totalMarks} marks</span>
      </div>
      <h2>{quiz.title}</h2>
      <p className="exam-instructions">
        {isEssay
          ? "Answer each question in your own words, as you would in the examination hall. Submit to compare with the marking guide, then mark yourself honestly."
          : "Choose the one best answer for each question. Marks are shown beside each question."}
      </p>
      <div className="exam-progress" role="progressbar" aria-label="Paper progress" aria-valuemin={0} aria-valuemax={quiz.questions.length} aria-valuenow={Math.min(index, quiz.questions.length)}>
        <span style={{ width: `${Math.min(100, (index / Math.max(1, quiz.questions.length)) * 100)}%` }} />
      </div>

      {finished ? (
        <>
          <p className="quiz-prompt quiz-score" role="status">
            You scored {Number.isInteger(earned) ? earned : earned.toFixed(1)} of {totalMarks} marks
            ({totalMarks ? Math.round((earned / totalMarks) * 100) : 0}%).
          </p>
          <div className={`quiz-feedback ${earned === totalMarks ? "correct" : "review"}`} role="status">
            {earned === totalMarks
              ? "Full marks. Examination ready."
              : "That is a real attempt on the record. Review the questions where marks were dropped below, then sit the paper again when you are ready."}
          </div>
          <CalibrationSummary entries={calibrationEntries} />
          <details className="exam-review-details">
            <summary>Review each question ({quiz.questions.length})</summary>
          <div className="exam-review">
            {quiz.questions.map((question, position) => (
              <article key={position}>
                <strong>Question {position + 1} · {question.marks ?? 1} marks</strong>
                <div className="exam-review-prompt"><RichText text={question.prompt} /></div>
                {isEssay ? (
                  <>
                    <div className="exam-review-answer"><span>Your answer:</span> <RichText text={essays[position] || "—"} /></div>
                    <div className="exam-review-answer"><span>Marking guide:</span> <RichText text={question.modelAnswer ?? ""} /></div>
                    <small>Self-mark: {selfMarks[position] ?? "—"}</small>
                  </>
                ) : (
                  <small>
                    {choices[position] === question.answer
                      ? "Correct."
                      : <>Correct answer: {String.fromCharCode(65 + question.answer)} · <RichText text={question.options[question.answer] ?? ""} /></>}
                  </small>
                )}
              </article>
            ))}
          </div>
          </details>
          <div className="quiz-run-actions">
            <button className="button button-primary" onClick={restart}>Sit the paper again</button>
            <button className="button button-secondary" onClick={onExit}>Back to quizzes</button>
          </div>
        </>
      ) : item ? (
        <>
          <p className="quiz-progress">
            <span>Question {index + 1} of {quiz.questions.length} · {quiz.questions.length - index - 1 === 0 ? "last question" : `${quiz.questions.length - index - 1} to go after this`}</span>
            <span className="exam-question-marks">[{item.marks ?? 1} marks]</span>
          </p>
          <div className="quiz-prompt"><RichText text={item.prompt} /></div>
          {!checked && <ConfidencePicker value={confidence[index] ?? null} onChange={(value) => setConfidence((c) => { const n=[...c]; n[index]=value; return n; })} />}

          {isEssay ? (
            !checked ? (
              <>
                <label className="exam-essay-field">
                  <span><PenLine size={14} /> Your answer</span>
                  <textarea
                    rows={9}
                    value={essayText}
                    onChange={(event) => setEssayText(event.target.value)}
                    placeholder="Write as you would in the examination hall…"
                  />
                  <small aria-live="polite">{wordCount} words{wordCount < 10 ? ` · ${10 - wordCount} more to submit` : ""}</small>
                </label>
                <button
                  className="button button-primary"
                  disabled={wordCount < 10}
                  onClick={() => {
                    setEssays((current) => {
                      const nextEssays = [...current];
                      nextEssays[index] = essayText.trim();
                      return nextEssays;
                    });
                    setChecked(true);
                  }}
                >
                  Submit for marking
                </button>
                {wordCount < 10 && <p className="form-footnote">Write at least a short paragraph before submitting.</p>}
              </>
            ) : (
              <>
                <div className="exam-model-answer">
                  <strong>Your answer</strong>
                  <RichText text={essays[index] || essayText} />
                </div>
                <div className="exam-model-answer">
                  <strong>Model answer / marking guide</strong>
                  <RichText text={item.modelAnswer || "No model answer was saved for this question."} />
                </div>
                <p className="exam-self-mark-label">Mark yourself against the guide:</p>
                <div className="exam-self-mark" role="radiogroup" aria-label="Self mark">
                  {(
                    [
                      ["full", "Full marks"],
                      ["partial", "Partial"],
                      ["missed", "Missed it"],
                    ] as [SelfMark, string][]
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={selfMarks[index] === value}
                      className={selfMarks[index] === value ? "is-active" : ""}
                      onClick={() =>
                        setSelfMarks((current) => {
                          const nextMarks = [...current];
                          nextMarks[index] = value;
                          return nextMarks;
                        })
                      }
                    >
                      {selfMarks[index] === value && <Check size={14} />} {label}
                    </button>
                  ))}
                </div>
                <button className="button button-primary" disabled={!selfMarks[index]} onClick={next}>
                  {index + 1 === quiz.questions.length ? "See my result" : "Next question"}
                </button>
              </>
            )
          ) : (
            <>
              <div role="radiogroup" aria-label="Answer choices">
              {item.options.map((option, optionIndex) => (
                <label
                  className={`quiz-option ${choice === optionIndex ? "chosen" : ""} ${
                    checked && optionIndex === item.answer ? "is-correct" : ""
                  } ${checked && choice === optionIndex && optionIndex !== item.answer ? "is-wrong" : ""}`}
                  key={optionIndex}
                >
                  <input
                    type="radio"
                    name="answer"
                    checked={choice === optionIndex}
                    disabled={checked}
                    onChange={() => setChoice(optionIndex)}
                  />
                  <span className="exam-option-letter">{String.fromCharCode(65 + optionIndex)}</span>
                  <RichText text={option} className="quiz-option-text" />
                </label>
              ))}
              </div>
              {!checked ? (
                <button
                  className="button button-primary"
                  disabled={choice === null}
                  onClick={() => {
                    if (choice === null) return;
                    setChoices((current) => {
                      const nextChoices = [...current];
                      nextChoices[index] = choice;
                      return nextChoices;
                    });
                    setChecked(true);
                  }}
                >
                  Check my answer
                </button>
              ) : (
                <>
                  <div className={`quiz-feedback ${choice === item.answer ? "correct" : "review"}`} role="status" aria-live="polite">
                    {choice === item.answer
                      ? `Correct — ${item.marks ?? 1} mark${(item.marks ?? 1) === 1 ? "" : "s"} earned.`
                      : <>Not quite. The correct answer is {String.fromCharCode(65 + item.answer)} · <RichText text={item.options[item.answer] ?? ""} /></>}
                  </div>
                  <button className="button button-primary" onClick={next}>
                    {index + 1 === quiz.questions.length ? "See my result" : "Next question"}
                  </button>
                </>
              )}
            </>
          )}
        </>
      ) : null}
    </div>
  );
}
