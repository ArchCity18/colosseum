import assert from "node:assert/strict";
import test from "node:test";
import {
  batchCreditTotal,
  planBatchWithinQuota,
  runBatchSequentially,
  validateBatchFiles,
} from "./pdf-batch";

const pdf = (name: string, size = 1024) => ({ name, size, type: "application/pdf" });

test("batch validation rejects non-PDF, oversize, empty and duplicate names", () => {
  const { accepted, rejected } = validateBatchFiles(
    [pdf("a.pdf"), pdf("notes.txt"), pdf("big.pdf", 51 * 1024 * 1024), pdf("empty.pdf", 0), pdf("A.PDF"), pdf("b.pdf")],
    ["b.pdf"],
  );
  assert.deepEqual(accepted.map((f) => f.name), ["a.pdf"]);
  assert.equal(rejected.length, 5);
  assert.match(rejected[0].reason, /Not a PDF, PowerPoint/);
  assert.match(rejected[1].reason, /50 MB/);
  assert.match(rejected[3].reason, /Already in the queue/);
});

test("credit totals per output mode", () => {
  assert.equal(batchCreditTotal(3, "textbook"), 6);
  assert.equal(batchCreditTotal(3, "study-set"), 3);
  assert.equal(batchCreditTotal(3, "library"), 0);
});

test("quota plan generates what fits the hour and files the rest", () => {
  // 7 textbook chapters = 14 credits > 12/hr: 6 generate (12 credits), 1 library-only.
  assert.deepEqual(planBatchWithinQuota(7, "textbook"), {
    generateCount: 6, libraryOnlyCount: 1, creditsNeeded: 14, exceedsQuota: true,
  });
  // With only 3 credits actually remaining, 1 of 4 chapters generates now.
  assert.deepEqual(planBatchWithinQuota(4, "textbook", 3), {
    generateCount: 1, libraryOnlyCount: 3, creditsNeeded: 8, exceedsQuota: true,
  });
  assert.deepEqual(planBatchWithinQuota(3, "study-set"), {
    generateCount: 3, libraryOnlyCount: 0, creditsNeeded: 3, exceedsQuota: false,
  });
  assert.equal(planBatchWithinQuota(9, "library").exceedsQuota, false);
});

test("sequential processor preserves partial success and order", async () => {
  const order: number[] = [];
  const results = await runBatchSequentially([1, 2, 3], async (n) => {
    order.push(n);
    if (n === 2) throw new Error("generation failed");
    return n * 10;
  });
  assert.deepEqual(order, [1, 2, 3]);
  assert.deepEqual(results.map((r) => r.status), ["done", "failed", "done"]);
});

test("cancel stops unstarted items; retry of failed item can succeed", async () => {
  let cancelled = false;
  const results = await runBatchSequentially([1, 2, 3], async (n) => {
    if (n === 1) cancelled = true;
    return n;
  }, { isCancelled: () => cancelled });
  assert.deepEqual(results.map((r) => r.status), ["done", "cancelled", "cancelled"]);

  let attempts = 0;
  const flaky = async () => { attempts += 1; if (attempts === 1) throw new Error("busy"); return "ok"; };
  assert.equal((await runBatchSequentially([1], flaky))[0].status, "failed");
  assert.equal((await runBatchSequentially([1], flaky))[0].status, "done");
});
