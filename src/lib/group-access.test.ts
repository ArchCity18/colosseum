import assert from "node:assert/strict";
import test from "node:test";
import { pickOwnMembership, resolveGroupAccess } from "./group-access";

test("owner membership is found in a multi-member group (regression)", () => {
  const rows = [
    { user_id: "owner", role: "admin" },
    { user_id: "classmate", role: "student" },
    { user_id: "classmate-2", role: "student" },
  ];
  assert.deepEqual(pickOwnMembership(rows, "owner"), { user_id: "owner", role: "admin" });
  assert.equal(pickOwnMembership(rows, "stranger"), null);
  assert.equal(pickOwnMembership(null, "owner"), null);
});

test("access resolution distinguishes member, owner-reconnect, not-member, not-found, load-error", () => {
  const group = { id: "g1", created_by: "owner" };
  assert.equal(resolveGroupAccess({ userId: "owner", group, ownMembership: { user_id: "owner", role: "admin" }, loadFailed: false }), "member");
  assert.equal(resolveGroupAccess({ userId: "owner", group, ownMembership: null, loadFailed: false }), "owner-reconnect");
  assert.equal(resolveGroupAccess({ userId: "other", group, ownMembership: null, loadFailed: false }), "not-member");
  assert.equal(resolveGroupAccess({ userId: "other", group: null, ownMembership: null, loadFailed: false }), "not-found");
  assert.equal(resolveGroupAccess({ userId: "owner", group, ownMembership: null, loadFailed: true }), "load-error");
  assert.equal(resolveGroupAccess({ userId: null, group, ownMembership: null, loadFailed: false }), "load-error");
});
