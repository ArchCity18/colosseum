export type GroupAccessKind = "member" | "owner-reconnect" | "not-member" | "not-found" | "load-error";

export type MembershipRow = { user_id: string; role: string };

/**
 * Pick the signed-in user's own membership from the visible member list.
 * Regression guard: the room previously queried group_members without a
 * user_id filter and called maybeSingle(), so any group with 2+ members
 * returned an error + null and the owner was told they were not connected.
 */
export function pickOwnMembership(rows: MembershipRow[] | null | undefined, userId: string): MembershipRow | null {
  if (!rows || !userId) return null;
  return rows.find((row) => row.user_id === userId) ?? null;
}

export function resolveGroupAccess(input: {
  userId: string | null;
  group: { id: string; created_by?: string | null } | null;
  ownMembership: MembershipRow | null;
  loadFailed: boolean;
}): GroupAccessKind {
  if (input.loadFailed || !input.userId) return "load-error";
  if (input.ownMembership) return "member";
  if (input.group && input.group.created_by && input.group.created_by === input.userId) return "owner-reconnect";
  if (input.group) return "not-member";
  // RLS hides groups from non-members, so "no group row" cannot distinguish
  // deleted from not-a-member; the owner self-heal RPC decides server-side.
  return "not-found";
}

export const groupAccessCopy: Record<Exclude<GroupAccessKind, "member" | "owner-reconnect">, { title: string; message: string }> = {
  "not-member": {
    title: "You're not a member of this group yet",
    message: "Join with the invitation code from a group admin, or ask them to invite you.",
  },
  "not-found": {
    title: "This group room isn't available",
    message: "We couldn't find this group connected to your account. If you created it, reconnecting as owner was already tried. If a classmate created it, join with their invitation code.",
  },
  "load-error": {
    title: "We couldn't load this group room",
    message: "Something failed while checking your access. Check your connection and try again — your membership has not changed.",
  },
};
