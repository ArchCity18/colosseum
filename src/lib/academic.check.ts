import { academicReferenceCases } from "./academic.test-cases";

const failed = academicReferenceCases.filter((test) => !test.run());
if (failed.length) {
  throw new Error(`Academic calculation checks failed: ${failed.map((test) => test.name).join(", ")}`);
}
console.log(`Passed ${academicReferenceCases.length} academic calculation checks.`);
