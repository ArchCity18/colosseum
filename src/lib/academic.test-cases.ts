/** Small reference cases for manual verification and future unit-test wiring. */
import { calculateCgpa, calculateGpa, isTargetFeasible, projectCgpa, requiredFutureGpa } from "./academic";

export const academicReferenceCases = [
  { name: "credit weighted term", run: () => calculateGpa([{ credits: 3, gradePoints: 4, included: true }, { credits: 1, gradePoints: 2, included: true }]) === 3.5 },
  { name: "excluded course omitted", run: () => calculateGpa([{ credits: 3, gradePoints: 4, included: true }, { credits: 3, gradePoints: 0, included: false }]) === 4 },
  { name: "empty record", run: () => calculateCgpa([]) === null },
  { name: "required future average", run: () => requiredFutureGpa(3, 30, 30, 3.5) === 4 },
  { name: "impossible target", run: () => isTargetFeasible(requiredFutureGpa(2, 30, 10, 3.5), 4) === false },
  { name: "credit weighted projection", run: () => projectCgpa(3, 30, 4, 30) === 3.5 },
] as const;
