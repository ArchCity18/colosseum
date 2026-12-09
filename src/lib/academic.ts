import { z } from "zod";

export const courseResultSchema = z.object({
  credits: z.number().positive(),
  gradePoints: z.number().min(0),
  included: z.boolean().default(true),
});
export const termResultsSchema = z.array(courseResultSchema);

export function calculateGpa(results: z.input<typeof termResultsSchema>): number | null {
  const parsed = termResultsSchema.parse(results);
  const included = parsed.filter((course) => course.included);
  const credits = included.reduce((sum, course) => sum + course.credits, 0);
  if (credits === 0) return null;
  return included.reduce((sum, course) => sum + course.credits * course.gradePoints, 0) / credits;
}

export type AcademicTerm = { results: z.input<typeof termResultsSchema> };
export function calculateCgpa(terms: AcademicTerm[]): number | null {
  return calculateGpa(terms.flatMap((term) => term.results));
}

/** Required future average to reach a target, weighted by completed and remaining credits. */
export function requiredFutureGpa(
  currentCgpa: number,
  completedCredits: number,
  remainingCredits: number,
  targetCgpa: number
): number | null {
  if (
    ![currentCgpa, completedCredits, remainingCredits, targetCgpa].every(Number.isFinite) ||
    completedCredits < 0 ||
    remainingCredits <= 0
  ) {
    return null;
  }
  return (targetCgpa * (completedCredits + remainingCredits) - currentCgpa * completedCredits) / remainingCredits;
}

export function projectCgpa(
  currentCgpa: number,
  completedCredits: number,
  futureGpa: number,
  futureCredits: number
): number | null {
  if (
    ![currentCgpa, completedCredits, futureGpa, futureCredits].every(Number.isFinite) ||
    completedCredits < 0 ||
    futureCredits < 0 ||
    completedCredits + futureCredits === 0
  ) {
    return null;
  }
  return (currentCgpa * completedCredits + futureGpa * futureCredits) / (completedCredits + futureCredits);
}

export function isTargetFeasible(requiredGpa: number | null, maximumGradePoint: number): boolean | null {
  if (requiredGpa === null || !Number.isFinite(maximumGradePoint)) return null;
  return requiredGpa <= maximumGradePoint;
}

export type GradeScaleId = "us-4.0" | "scale-5.0" | "scale-4.3" | "percentage-100";

export function gradePointsForGrade(grade: string, scale: GradeScaleId): number | null {
  const normalized = grade.trim().toUpperCase();
  if (!normalized) return null;
  if (scale === "percentage-100") {
    const percentage = Number(normalized.replace(/%$/, ""));
    return Number.isFinite(percentage) && percentage >= 0 && percentage <= 100 ? percentage : null;
  }
  const scheme = GRADING_SCHEMES.find((item) => item.id === scale);
  const points = scheme?.grades.find((item) => item.label.toUpperCase() === normalized)?.points;
  return points !== undefined && Number.isFinite(points) ? points : null;
}

export type CourseStatus = "completed" | "repeated" | "resit" | "withdrawn" | "incomplete";
export type RepeatPolicy = "latest_only" | "highest_only" | "all_attempts";
export type GradingSchemeId = "us-4.0" | "scale-5.0" | "scale-4.3" | "percentage-100" | "custom";

export type GradingScheme = {
  id: GradingSchemeId;
  name: string;
  scaleMax: number;
  grades: { label: string; points: number }[];
};

export const GRADING_SCHEMES: GradingScheme[] = [
  {
    id: "us-4.0",
    name: "4.0 Scale (Standard)",
    scaleMax: 4.0,
    grades: [
      { label: "A", points: 4.0 },
      { label: "A-", points: 3.7 },
      { label: "B+", points: 3.3 },
      { label: "B", points: 3.0 },
      { label: "B-", points: 2.7 },
      { label: "C+", points: 2.3 },
      { label: "C", points: 2.0 },
      { label: "C-", points: 1.7 },
      { label: "D+", points: 1.3 },
      { label: "D", points: 1.0 },
      { label: "F", points: 0.0 },
    ],
  },
  {
    id: "scale-5.0",
    name: "5.0 Scale",
    scaleMax: 5.0,
    grades: [
      { label: "A", points: 5.0 },
      { label: "B", points: 4.0 },
      { label: "C", points: 3.0 },
      { label: "D", points: 2.0 },
      { label: "E", points: 1.0 },
      { label: "F", points: 0.0 },
    ],
  },
  {
    id: "scale-4.3",
    name: "4.3 Scale (A+)",
    scaleMax: 4.3,
    grades: [
      { label: "A+", points: 4.3 },
      { label: "A", points: 4.0 },
      { label: "A-", points: 3.7 },
      { label: "B+", points: 3.3 },
      { label: "B", points: 3.0 },
      { label: "B-", points: 2.7 },
      { label: "C+", points: 2.3 },
      { label: "C", points: 2.0 },
      { label: "D", points: 1.0 },
      { label: "F", points: 0.0 },
    ],
  },
  {
    id: "percentage-100",
    name: "Percentage (100 point)",
    scaleMax: 100,
    grades: [
      { label: "A", points: 90 },
      { label: "B", points: 80 },
      { label: "C", points: 70 },
      { label: "D", points: 60 },
      { label: "F", points: 0 },
    ],
  },
  {
    id: "custom",
    name: "Custom scale",
    scaleMax: 4.0,
    grades: [
      { label: "A", points: 4.0 },
      { label: "B", points: 3.0 },
      { label: "C", points: 2.0 },
      { label: "D", points: 1.0 },
      { label: "F", points: 0.0 },
    ],
  },
];

export type AcademicSettings = {
  schemeId: GradingSchemeId;
  scaleMax: number;
  repeatPolicy: RepeatPolicy;
  targetCgpa: number | null;
  currentSemester: string;
  customGrades?: { label: string; points: number }[];
};

export function resolveGradePoints(grade: string, settings: AcademicSettings): number | null {
  const normalized = grade.trim().toUpperCase();
  if (settings.schemeId === "custom") {
    const points = settings.customGrades?.find((row) => row.label.trim().toUpperCase() === normalized)?.points;
    return points !== undefined && Number.isFinite(points) && points >= 0 && points <= settings.scaleMax ? points : null;
  }
  return gradePointsForGrade(grade, settings.schemeId);
}

export const DEFAULT_ACADEMIC_SETTINGS: AcademicSettings = {
  schemeId: "us-4.0",
  scaleMax: 4.0,
  repeatPolicy: "latest_only",
  targetCgpa: null,
  currentSemester: "Fall 2026",
};

export type CourseRecordInput = {
  id: string;
  term: string;
  code?: string;
  course: string;
  credits: number;
  grade: string;
  points: number;
  status?: CourseStatus;
  source?: "manual" | "transcript" | "account";
  verified?: boolean;
  forceExcluded?: boolean;
  createdAt: string;
};

export type EvaluatedCourse = CourseRecordInput & {
  includedInGpa: boolean;
  exclusionReason: string | null;
  qualityPoints: number;
};

export type TermSummary = {
  term: string;
  courses: EvaluatedCourse[];
  termGpa: number | null;
  cumulativeGpa: number | null;
  termCredits: number;
  termQualityPoints: number;
  deltaFromPrevious: number | null;
};

export type PerformanceDirection = "improving" | "steady" | "declining" | "insufficient_data";

export type AcademicRecommendation = {
  id: string;
  title: string;
  detail: string;
  evidence: string;
  courseTitle?: string;
  priority: "high" | "medium";
};

export type AcademicSummaryReport = {
  cgpa: number | null;
  totalCredits: number;
  totalQualityPoints: number;
  verifiedCount: number;
  draftCount: number;
  terms: TermSummary[];
  evaluatedCourses: EvaluatedCourse[];
  direction: PerformanceDirection;
  latestTermDelta: number | null;
  strongestCourses: EvaluatedCourse[];
  attentionCourses: EvaluatedCourse[];
  recommendations: AcademicRecommendation[];
};

const NON_GPA_STATUSES = new Set<CourseStatus>(["withdrawn", "incomplete"]);

function courseKey(item: CourseRecordInput): string {
  const code = (item.code ?? "").trim().toUpperCase();
  if (code) return `code:${code}`;
  return `name:${item.course.trim().toLowerCase()}`;
}

function termSortValue(term: string): number | null {
  const normalized = term.toLowerCase();
  const year = Number(normalized.match(/(?:19|20)\d{2}/)?.[0]);
  if (!Number.isFinite(year)) return null;
  const season = normalized.match(/spring|summer|fall|autumn|winter|term\s*([1-4])/);
  const label = season?.[0] ?? "";
  const seasonOrder = /spring/.test(label) ? 1 : /summer/.test(label) ? 2 : /fall|autumn/.test(label) ? 3 : /winter/.test(label) ? 4 : Number(season?.[1] ?? 0);
  return year * 10 + seasonOrder;
}

export function evaluateAcademicRecords(
  records: CourseRecordInput[],
  settings: AcademicSettings
): AcademicSummaryReport {
  const chronological = [...records].sort((a, b) => {
    const termA = termSortValue(a.term);
    const termB = termSortValue(b.term);
    if (termA !== null && termB !== null && termA !== termB) return termA - termB;
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });

  // A resit replaces the previous result for the course, so the selected repeat rule applies.
  const winningIdByCourse = new Map<string, string>();
  if (settings.repeatPolicy !== "all_attempts") {
    const grouped = new Map<string, CourseRecordInput[]>();
    for (const item of chronological) {
      const status = item.status ?? "completed";
      if (NON_GPA_STATUSES.has(status)) continue;
      const key = courseKey(item);
      const list = grouped.get(key) ?? [];
      list.push(item);
      grouped.set(key, list);
    }
    for (const [key, list] of grouped.entries()) {
      if (list.length <= 1) {
        if (list[0]) winningIdByCourse.set(key, list[0].id);
        continue;
      }
      if (settings.repeatPolicy === "latest_only") {
        winningIdByCourse.set(key, list[list.length - 1].id);
      } else {
        const best = [...list].sort((a, b) => b.points - a.points)[0];
        winningIdByCourse.set(key, best.id);
      }
    }
  }

  const evaluatedCourses: EvaluatedCourse[] = chronological.map((item) => {
    const status = item.status ?? "completed";
    let includedInGpa = true;
    let exclusionReason: string | null = null;

    if (item.forceExcluded) {
      includedInGpa = false;
      exclusionReason = "Excluded in the saved academic account record.";
    } else if (status === "withdrawn") {
      includedInGpa = false;
      exclusionReason = "Withdrawn courses are excluded from GPA credits.";
    } else if (status === "incomplete") {
      includedInGpa = false;
      exclusionReason = "Incomplete courses are excluded until a final grade is recorded.";
    } else if (settings.repeatPolicy !== "all_attempts") {
      const winnerId = winningIdByCourse.get(courseKey(item));
      if (winnerId && winnerId !== item.id) {
        includedInGpa = false;
        exclusionReason =
          settings.repeatPolicy === "latest_only"
            ? "Superseded by a more recent attempt under your repeat policy."
            : "Excluded because a higher-graded attempt counts under your repeat policy.";
      }
    }

    const qualityPoints = includedInGpa ? item.credits * item.points : 0;
    return { ...item, includedInGpa, exclusionReason, qualityPoints };
  });

  // Group into terms preserving chronological order of first appearance.
  const termOrder: string[] = [];
  const byTerm = new Map<string, EvaluatedCourse[]>();
  for (const item of evaluatedCourses) {
    if (!byTerm.has(item.term)) {
      termOrder.push(item.term);
      byTerm.set(item.term, []);
    }
    byTerm.get(item.term)!.push(item);
  }

  let runningCredits = 0;
  let runningQualityPoints = 0;
  let prevTermGpa: number | null = null;

  const terms: TermSummary[] = termOrder.map((term) => {
    const courses = byTerm.get(term)!;
    const termCredits = courses.reduce((sum, c) => sum + (c.includedInGpa ? c.credits : 0), 0);
    const termQualityPoints = courses.reduce((sum, c) => sum + c.qualityPoints, 0);
    const termGpa = termCredits > 0 ? termQualityPoints / termCredits : null;

    runningCredits += termCredits;
    runningQualityPoints += termQualityPoints;
    const cumulativeGpa = runningCredits > 0 ? runningQualityPoints / runningCredits : null;

    const deltaFromPrevious =
      termGpa !== null && prevTermGpa !== null ? Number((termGpa - prevTermGpa).toFixed(3)) : null;
    if (termGpa !== null) prevTermGpa = termGpa;

    return {
      term,
      courses,
      termGpa,
      cumulativeGpa,
      termCredits,
      termQualityPoints,
      deltaFromPrevious,
    };
  });

  const cgpa = runningCredits > 0 ? runningQualityPoints / runningCredits : null;
  const gradedTerms = terms.filter((t) => t.termGpa !== null);
  let direction: PerformanceDirection = "insufficient_data";
  let latestTermDelta: number | null = null;

  if (gradedTerms.length >= 2) {
    const latest = gradedTerms[gradedTerms.length - 1];
    const previous = gradedTerms[gradedTerms.length - 2];
    latestTermDelta = (latest.termGpa ?? 0) - (previous.termGpa ?? 0);
    if (latestTermDelta >= 0.1) direction = "improving";
    else if (latestTermDelta <= -0.1) direction = "declining";
    else direction = "steady";
  }

  const includedCourses = evaluatedCourses.filter((c) => c.includedInGpa);
  const strongestCourses = [...includedCourses]
    .sort((a, b) => b.points - a.points || b.credits - a.credits)
    .slice(0, 3);

  const scaleThreshold = settings.scaleMax * 0.65;
  const attentionCourses = [...includedCourses]
    .filter((c) => c.points < scaleThreshold || (cgpa !== null && c.points < cgpa - 0.3))
    .sort((a, b) => a.points - b.points || b.credits - a.credits)
    .slice(0, 3);

  const recommendations: AcademicRecommendation[] = [];
  if (attentionCourses.length > 0) {
    const topAttention = attentionCourses[0];
    recommendations.push({
      id: `review-${topAttention.id}`,
      title: `Review core concepts from ${topAttention.course}`,
      detail: `This course had ${topAttention.points.toFixed(2)} grade points across ${topAttention.credits} credits. Reviewing foundational material here can help prevent gaps in follow-on courses.`,
      evidence: `${topAttention.term} · ${topAttention.grade} (${topAttention.points.toFixed(2)} pts, ${topAttention.credits} cr)`,
      courseTitle: topAttention.course,
      priority: "high",
    });
  }

  const highCreditLower = [...includedCourses]
    .filter((c) => c.credits >= 3 && cgpa !== null && c.points < cgpa)
    .sort((a, b) => b.credits * (cgpa! - b.points) - a.credits * (cgpa! - a.points))[0];
  if (highCreditLower && highCreditLower.id !== attentionCourses[0]?.id) {
    recommendations.push({
      id: `credit-weight-${highCreditLower.id}`,
      title: `Prioritise high-credit subjects like ${highCreditLower.course}`,
      detail: `At ${highCreditLower.credits} credits, this course carries above-average weight in your cumulative average. Allocating steady weekly study blocks to high-credit courses has the largest effect on future terms.`,
      evidence: `${highCreditLower.credits} credits · ${highCreditLower.grade} (${highCreditLower.points.toFixed(2)} pts)`,
      courseTitle: highCreditLower.course,
      priority: "medium",
    });
  }

  if (direction === "declining" && gradedTerms.length >= 2) {
    const latest = gradedTerms[gradedTerms.length - 1];
    recommendations.push({
      id: "trend-check-in",
      title: `Schedule a mid-semester check-in for ${settings.currentSemester}`,
      detail: `Your most recent term average (${latest.termGpa?.toFixed(2)}) dipped compared with the previous term. Setting an early study schedule and joining a study group can help stabilise your workload.`,
      evidence: `${latest.term} GPA ${latest.termGpa?.toFixed(2)} (${latestTermDelta?.toFixed(2)} vs prior term)`,
      priority: "high",
    });
  }

  if (recommendations.length === 0 && includedCourses.length > 0) {
    recommendations.push({
      id: "maintain-pace",
      title: "Maintain your current study routine",
      detail: "Your recorded courses are consistent with your overall average. Use the Predictions tab to test how upcoming credits will affect your target.",
      evidence: `Cumulative average ${cgpa?.toFixed(2) ?? "—"} across ${runningCredits} credits`,
      priority: "medium",
    });
  }

  return {
    cgpa,
    totalCredits: runningCredits,
    totalQualityPoints: runningQualityPoints,
    verifiedCount: records.filter((r) => r.verified).length,
    draftCount: records.filter((r) => !r.verified).length,
    terms,
    evaluatedCourses,
    direction,
    latestTermDelta,
    strongestCourses,
    attentionCourses,
    recommendations,
  };
}
