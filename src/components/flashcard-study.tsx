"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, BookOpen, Check, ChevronLeft, ChevronRight, Layers3, RotateCcw } from "lucide-react";
import type { FlashcardRating, LocalDeck, LocalFlashcardReview } from "@/lib/local-workspace";
import { RichText } from "@/components/rich-text";
import { ConfidencePicker, CalibrationSummary } from "@/components/confidence-picker";
import { dueQueue, intervalLabel, migrateSrsState, outcomeTopic, scheduleCard, type CalibrationEntry, type Confidence, type StudyOutcome } from "@/lib/learning";

const ratingOptions: { value: FlashcardRating; label: string; detail: string }[] = [
  { value: "again", label: "Again", detail: "I didn’t remember" },
  { value: "hard", label: "Hard", detail: "It took some effort" },
  { value: "good", label: "Good", detail: "I remembered it" },
  { value: "easy", label: "Easy", detail: "Instant recall" },
];

function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(target.tagName);
}

export function FlashcardStudy({ deck, onDeckChange, onClose, onOutcomes }: {
  deck: LocalDeck;
  onDeckChange: (deck: LocalDeck) => void;
  onClose: () => void;
  onOutcomes?: (outcomes: StudyOutcome[]) => void;
}) {
  const [queueIds, setQueueIds] = useState(() => dueQueue(deck.cards).map((card) => card.id));
  const [cardIndex, setCardIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);
  const [ratings, setRatings] = useState<Record<string, FlashcardRating>>({});
  const [confidence, setConfidence] = useState<Record<string, Confidence>>({});
  const [seenAnswers, setSeenAnswers] = useState<Record<string, boolean>>({});
  const calibrationEntries: CalibrationEntry[] = Object.entries(confidence).flatMap(([id, value]) => ratings[id] ? [{ confidence: value, correct: ratings[id] !== "again" }] : []);
  const animationTimer = useRef<number | null>(null);
  const queueCards = useMemo(() => {
    const byId = new Map(deck.cards.map((item) => [item.id, item]));
    return queueIds.flatMap((id) => {
      const card = byId.get(id);
      return card ? [card] : [];
    });
  }, [deck.cards, queueIds]);
  const card = queueCards[cardIndex] ?? null;
  const ratedCount = Object.keys(ratings).length;
  const rememberedCount = Object.values(ratings).filter((rating) => rating !== "again").length;
  const difficultIds = queueIds.filter((id) => ratings[id] === "again");
  const isComplete = queueIds.length > 0 && ratedCount === queueIds.length;
  const progress = queueIds.length ? Math.round((ratedCount / queueIds.length) * 100) : 0;
  // Mastery outcomes once per session (Stage 4): Again = not yet
  // known; Hard/Good/Easy = recalled. Topic-level labels per card.
  // Sent on completion OR on leaving part-way with rated cards, so
  // partial sessions still teach Eddy (empty-topics root cause).
  const outcomesSent = useRef(false);
  const outcomesRef = useRef<StudyOutcome[]>([]);
  const currentOutcomes = queueIds.flatMap((id) => {
    if (!ratings[id]) return [];
    const card = deck.cards.find((c) => c.id === id);
    return [{
      topic: outcomeTopic({ topic: card?.topic, prompt: card?.front, fallbackTitle: deck.title }),
      course: deck.course || undefined, correct: ratings[id] !== "again",
    }];
  });
  const onOutcomesRef = useRef(onOutcomes);
  useEffect(() => {
    outcomesRef.current = currentOutcomes;
    onOutcomesRef.current = onOutcomes;
  });
  useEffect(() => {
    if (!isComplete || outcomesSent.current) return;
    outcomesSent.current = true;
    onOutcomesRef.current?.(outcomesRef.current);
  }, [isComplete]);
  useEffect(() => () => {
    if (!outcomesSent.current && outcomesRef.current.length) {
      outcomesSent.current = true;
      onOutcomesRef.current?.(outcomesRef.current);
    }
  }, []);

  useEffect(() => () => {
    if (animationTimer.current !== null) window.clearTimeout(animationTimer.current);
  }, []);

  const moveTo = useCallback((nextIndex: number) => {
    if (isAnimating || nextIndex < 0 || nextIndex >= queueIds.length || nextIndex === cardIndex) return;
    setFlipped(false);
    setCardIndex(nextIndex);
  }, [cardIndex, isAnimating, queueIds.length]);

  const flipCard = useCallback(() => {
    if (!card || isAnimating || isComplete) return;
    if (!flipped && card) setSeenAnswers((s) => ({ ...s, [card.id]: true }));
    setFlipped((value) => !value);
    setIsAnimating(true);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    animationTimer.current = window.setTimeout(() => setIsAnimating(false), reducedMotion ? 30 : 520);
  }, [card, flipped, isAnimating, isComplete]);


  function startSession(ids: string[]) {
    setQueueIds(ids);
    setRatings({}); setConfidence({}); outcomesSent.current = false;
    setCardIndex(0);
    setFlipped(false);
    setIsAnimating(false);
  }

  const rateCard = useCallback((rating: FlashcardRating) => {
    if (!card || !flipped || isAnimating || ratings[card.id]) return;
    const now = new Date();
    const schedule = scheduleCard(migrateSrsState(card.review, now), rating, now);
    const entry: LocalFlashcardReview = {
      rating,
      reviewedAt: now.toISOString(),
      nextReviewAt: schedule.nextReviewAt,
      intervalDays: schedule.intervalDays,
      confidence: confidence[card.id],
    };
    const updatedDeck: LocalDeck = {
      ...deck,
      cards: deck.cards.map((item) => item.id === card.id
        ? { ...item, review: { ...schedule, history: [...(item.review?.history ?? []), entry] } }
        : item),
    };
    onDeckChange(updatedDeck);
    setRatings((current) => ({ ...current, [card.id]: rating }));

    const nextUnrated = queueIds.findIndex((id) => id !== card.id && !ratings[id]);
    if (nextUnrated >= 0) {
      setFlipped(false);
      setCardIndex(nextUnrated);
    }
  }, [card, confidence, deck, flipped, isAnimating, onDeckChange, queueIds, ratings]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (isTypingTarget(event.target) || !card || isComplete) return;
      if (event.code === "Space") {
        event.preventDefault();
        flipCard();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        moveTo(cardIndex - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        moveTo(cardIndex + 1);
      } else if (flipped && ["1", "2", "3", "4"].includes(event.key)) {
        event.preventDefault();
        rateCard(ratingOptions[Number(event.key) - 1].value);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [card, cardIndex, flipCard, flipped, isComplete, moveTo, rateCard]);

  const nearestDue = useMemo(() => {
    let nearest: string | undefined;
    let nearestTime = Infinity;
    for (const item of deck.cards) {
      const value = item.review?.nextReviewAt;
      if (!value) continue;
      const time = new Date(value).getTime();
      if (time < nearestTime) { nearestTime = time; nearest = value; }
    }
    return nearest;
  }, [deck.cards]);

  if (deck.cards.length === 0) {
    return <div className="flashcard-study-empty"><BookOpen size={20}/><h3>This deck has no cards yet.</h3><p>Add a card to start a study session.</p><button className="button button-secondary" onClick={onClose}>Back to decks</button></div>;
  }

  if (!queueIds.length) {
    return <div className="flashcard-study-empty"><div className="flashcard-study-empty-icon"><Check size={18}/></div><span className="flashcard-eyebrow">YOU’RE UP TO DATE</span><h3>No cards due right now.</h3><p>{nearestDue ? `Your next card is due ${formatDate(nearestDue)}. You can still review the full deck if you want an extra round.` : "There are no cards scheduled yet. Start a session whenever you’re ready."}</p><div className="flashcard-complete-actions"><button className="button button-primary" onClick={() => startSession(deck.cards.map((item) => item.id))}>Review all cards</button><button className="button button-secondary" onClick={onClose}>Back to decks</button></div></div>;
  }

  if (isComplete) {
    return <div className="flashcard-study-empty flashcard-session-complete"><div className="flashcard-study-empty-icon"><Check size={18}/></div><span className="flashcard-eyebrow">SESSION COMPLETE</span><h3>Good work. That’s {ratedCount} {ratedCount === 1 ? "card" : "cards"} reviewed.</h3><div className="flashcard-session-stats"><div><strong>{ratedCount}</strong><span>Reviewed</span></div><div><strong>{rememberedCount}</strong><span>Remembered</span></div><div><strong>{difficultIds.length}</strong><span>More practice</span></div></div><div className="flashcard-rating-breakdown" aria-label="Rating breakdown">{ratingOptions.map((o) => <span key={o.value} className={`flashcard-breakdown-${o.value}`}>{o.label} <strong>{Object.values(ratings).filter((r) => r === o.value).length}</strong></span>)}</div><CalibrationSummary entries={calibrationEntries} /><p>Spaced repetition scheduled each card from your grade — Again returns in 10 minutes, Easy pushes furthest. Ratings sync to your account, so your schedule follows you between devices.</p><div className="flashcard-complete-actions">{difficultIds.length > 0 && <button className="button button-primary" onClick={() => startSession(difficultIds)}><RotateCcw size={15}/> Review difficult cards</button>}<button className="button button-secondary" onClick={onClose}>Back to decks</button></div></div>;
  }

  return <div className="flashcard-study">
    <div className="flashcard-study-overview">
      <div className="flashcard-deck-context"><span className="flashcard-study-icon"><Layers3 size={17}/></span><div><span className="flashcard-eyebrow">{deck.course || "PERSONAL STUDY"}</span><h3>{deck.title}</h3></div></div>
      <div className="flashcard-session-count"><strong>{ratedCount}</strong><span>of {queueIds.length} reviewed</span></div>
    </div>
    <div className="flashcard-progress-track" role="progressbar" aria-label="Session progress" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${progress}%` }}/></div>
    <p className="sr-only" role="status">{ratedCount} of {queueIds.length} reviewed. Card {cardIndex + 1}.</p><div className="flashcard-topic-line"><span>{deck.course || "Deck review"}</span><span>Card {cardIndex + 1} of {queueIds.length} · {queueIds.length - ratedCount} to go</span></div>

    {card && !flipped && !seenAnswers[card.id] && !ratings[card.id] && <ConfidencePicker value={confidence[card.id] ?? null} onChange={(value) => setConfidence((c) => ({ ...c, [card.id]: value }))} />}
    {card && <div className="flashcard-scene" key={`scene-${card.id}`}>
      <div
        key={card.id}
        role="button"
        tabIndex={ratings[card.id] ? -1 : 0}
        className={`flashcard-object${flipped ? " is-flipped" : ""}${isAnimating ? " is-animating" : ""}`}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest(".ide-panel-copy")) return;
          flipCard();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !(event.target as HTMLElement).closest(".ide-panel-copy")) {
            event.preventDefault();
            flipCard();
          }
        }}
        onTransitionEnd={(event) => {
          if (event.target === event.currentTarget && event.propertyName === "transform") {
            if (animationTimer.current !== null) window.clearTimeout(animationTimer.current);
            animationTimer.current = null;
            setIsAnimating(false);
          }
        }}
        aria-pressed={flipped}
        aria-label={`${flipped ? "Answer" : "Question"}: ${flipped ? card.back : card.front}. ${isAnimating ? "Card turning" : "Activate to flip"}`}
        aria-disabled={Boolean(ratings[card.id])}
      >
        <span className="flashcard-face flashcard-face-front" aria-hidden={flipped}>
          <span className="flashcard-face-top"><span>QUESTION</span><Layers3 size={17}/></span>
          <strong className="flashcard-face-text"><RichText text={card.front} /></strong>
          <small>Tap or press Space to reveal answer</small>
        </span>
        <span className="flashcard-face flashcard-face-back" aria-hidden={!flipped}>
          <span className="flashcard-face-top"><span>ANSWER</span><BookOpen size={17}/></span>
          <strong className="flashcard-face-text"><RichText text={card.back} /></strong>
          <small>Take a moment to rate how well you remembered</small>
        </span>
      </div>
    </div>}

    <div className="flashcard-study-navigation">
      <button className="button button-secondary" onClick={() => moveTo(cardIndex - 1)} disabled={cardIndex === 0 || isAnimating}><ChevronLeft size={16}/>Previous</button>
      <div className="flashcard-shortcuts"><span><kbd>Space</kbd> flip</span><span><kbd>←</kbd> previous</span><span><kbd>→</kbd> next</span>{flipped && <span><kbd>1–4</kbd> rate</span>}</div>
      <button className="button button-secondary" onClick={() => moveTo(cardIndex + 1)} disabled={cardIndex === queueIds.length - 1 || isAnimating}>Next<ChevronRight size={16}/></button>
    </div>

    <div className={`flashcard-rating-panel${flipped ? " is-visible" : ""}`} aria-live="polite" aria-hidden={!flipped}>
      <div className="flashcard-rating-heading"><strong>{ratings[card?.id ?? ""] ? "Reviewed for this session" : "How well did you remember?"}</strong><span>{ratings[card?.id ?? ""] ? "Your rating is saved." : "Your next review will be scheduled from your answer."}</span></div>
      <div className="flashcard-rating-options">{ratingOptions.map((option) => <button key={option.value} className={`flashcard-rating flashcard-rating-${option.value}`} onClick={() => rateCard(option.value)} disabled={!flipped || isAnimating || Boolean(ratings[card?.id ?? ""])}><strong>{option.label} <kbd aria-hidden="true">{ratingOptions.indexOf(option) + 1}</kbd></strong><span>{option.detail}</span>{card && <small className="flashcard-interval">{intervalLabel(migrateSrsState(card.review), option.value)}</small>}</button>)}</div>
      {ratings[card?.id ?? ""] && <div className="flashcard-rated-note"><Check size={14}/> Saved. Choose another card or close this session.</div>}
    </div>
    <div className="flashcard-study-footnote"><ArrowLeft size={13}/><span>Ratings sync to your account with this deck.</span><ArrowRight size={13}/></div>
  </div>;
}
