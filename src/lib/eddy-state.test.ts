import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveEddyState, EDDY_STATES, EDDY_STATE_COPY, type EddyStateInput,
} from "./eddy-state";

/**
 * UI Stage 4 (brief section 7): Eddy's seven states derive from
 * what is actually happening — running only while work runs,
 * completed only on real success, and a declined/expired/revoked/
 * blocked/failed proposal never reads as done.
 */

const NOW = Date.parse("2027-01-02T00:00:00.000Z");
const live = { id: "p1", expiresAt: "2027-01-02T00:10:00.000Z" };
const stale = { id: "p1", expiresAt: "2027-01-01T23:50:00.000Z" };
const base: EddyStateInput = { running: false, working: false, failed: false, nowMs: NOW };
const derive = (over: Partial<EddyStateInput>) => deriveEddyState({ ...base, ...over });

test("seven states, each with label + header copy", () => {
  assert.deepEqual([...EDDY_STATES], [
    "idle", "thinking", "working", "awaiting-approval",
    "completed", "failed", "needs-intervention",
  ]);
  for (const state of EDDY_STATES) {
    assert.ok(EDDY_STATE_COPY[state].label.length > 0, state);
    assert.ok(EDDY_STATE_COPY[state].header.length > 0, state);
  }
  assert.match(EDDY_STATE_COPY["awaiting-approval"].header, /nothing has run yet/);
  assert.match(EDDY_STATE_COPY.failed.header, /nothing was marked done/);
});

test("idle, thinking and working only while work really runs", () => {
  assert.equal(derive({}), "idle");
  assert.equal(derive({ running: true }), "thinking");
  assert.equal(derive({ working: true }), "working");
  // Approved action executing outranks the run that proposed it.
  assert.equal(derive({ running: true, working: true }), "working");
  // A finished run is never still thinking/working.
  assert.equal(derive({ resultStatus: "completed" }), "completed");
  assert.equal(derive({ resultStatus: "settings" }), "completed");
});

test("awaiting approval while a live card waits; expiry/revoke end it", () => {
  assert.equal(
    derive({ resultStatus: "needs-approval", proposals: [live] }),
    "awaiting-approval");
  assert.equal(
    derive({ resultStatus: "needs-approval", proposals: [stale] }),
    "needs-intervention", "expired card needs a fresh ask, not done");
  assert.equal(
    derive({ resultStatus: "needs-approval", proposals: [live], revoked: true }),
    "needs-intervention", "revoked card never reads as awaiting or done");
});

test("settled cards: done completes, declined idles, blocked escalates", () => {
  const at = (outcome: "done" | "declined" | "blocked") =>
    derive({ resultStatus: "needs-approval", proposals: [live], outcomes: { p1: outcome } });
  assert.equal(at("done"), "completed");
  assert.equal(at("declined"), "idle", "declined work must not read as completed");
  assert.equal(at("blocked"), "needs-intervention");
  // One live card among settled ones still waits on the student.
  assert.equal(derive({
    resultStatus: "needs-approval",
    proposals: [live, { id: "p2", expiresAt: live.expiresAt }],
    outcomes: { p1: "done" },
  }), "awaiting-approval");
});

test("failure and intervention statuses never read as completed", () => {
  assert.equal(derive({ failed: true }), "failed");
  assert.equal(derive({ resultStatus: "failed" }), "failed");
  assert.equal(derive({ resultStatus: "step-cap" }), "failed");
  assert.equal(derive({ resultStatus: "escalated", escalation: true }), "needs-intervention");
  assert.equal(derive({ resultStatus: "refused-budget" }), "needs-intervention");
  // A failed approved action outranks its still-live card: the
  // student sees didn't-complete before retrying or declining.
  assert.equal(derive({
    failed: true, resultStatus: "needs-approval", proposals: [live],
  }), "failed");
  // But in-flight work outranks a stale failure flag.
  assert.equal(derive({ failed: true, working: true }), "working");
  assert.equal(derive({ failed: true, running: true }), "thinking");
});
