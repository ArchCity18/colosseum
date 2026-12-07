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
export function requiredFutureGpa(currentCgpa: number, completedCredits: number, remainingCredits: number, targetCgpa: number): number | null {
  if (![currentCgpa, completedCredits, remainingCredits, targetCgpa].every(Number.isFinite) || completedCredits < 0 || remainingCredits <= 0) return null;
  return (targetCgpa * (completedCredits + remainingCredits) - currentCgpa * completedCredits) / remainingCredits;
}

export function projectCgpa(currentCgpa: number, completedCredits: number, futureGpa: number, futureCredits: number): number | null {
  if (![currentCgpa, completedCredits, futureGpa, futureCredits].every(Number.isFinite) || completedCredits < 0 || futureCredits < 0 || completedCredits + futureCredits === 0) return null;
  return (currentCgpa * completedCredits + futureGpa * futureCredits) / (completedCredits + futureCredits);
}

export function isTargetFeasible(requiredGpa: number | null, maximumGradePoint: number): boolean | null {
  if (requiredGpa === null || !Number.isFinite(maximumGradePoint)) return null;
  return requiredGpa <= maximumGradePoint;
}
