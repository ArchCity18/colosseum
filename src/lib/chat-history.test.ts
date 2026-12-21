import assert from "node:assert/strict";
import test from "node:test";
import {
  chatTitleFromMessages,
  chatUsesCouncil,
  deleteChat,
  filterChats,
  MAX_STORED_CHATS,
  parseHistoryCollapsed,
  renameChat,
  toggleHistoryCollapsed,
  upsertChat,
  type LocalChat,
} from "./chat-history";
import { parseWorkspaceData } from "./local-workspace";

function chat(id: string, updatedAt: string, content = "Explain triggers in DBMS"): LocalChat {
  return {
    id,
    title: chatTitleFromMessages([{ role: "user", content }]),
    createdAt: updatedAt,
    updatedAt,
    messages: [
      { role: "user", content },
      {
        role: "model",
        content: "A trigger is…",
        council: {
          confidence: "mostly-agreed",
          agreement: ["Both agreed"],
          differences: [],
          members: [
            { id: "gemini", label: "Gemini", answer: "A" },
            { id: "gpt-oss", label: "GPT-OSS (Groq)", answer: "B" },
          ],
          tiebreakerUsed: false,
          judgedBy: "Qwen (Groq)",
          creditsCharged: 3,
        },
      },
    ],
  };
}

test("title comes from first question, truncated cleanly", () => {
  assert.equal(chatTitleFromMessages([{ role: "user", content: "  explain   triggers\nin DBMS " }]), "explain triggers in DBMS");
  const long = chatTitleFromMessages([
    { role: "user", content: "Please explain in great detail how database triggers work in MySQL and PostgreSQL with examples" },
  ]);
  assert.ok(long.length <= 57 && long.endsWith("…"));
  assert.equal(chatTitleFromMessages([]), "New chat");
});

test("upsert replaces, sorts newest first, prunes beyond cap", () => {
  let chats: LocalChat[] = [];
  for (let i = 0; i < MAX_STORED_CHATS + 5; i += 1) {
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
    chats = upsertChat(chats, chat(`c${i}`, stamp)).chats;
  }
  assert.equal(chats.length, MAX_STORED_CHATS);
  assert.equal(chats[0].id, `c${MAX_STORED_CHATS + 4}`);
  const updated = upsertChat(chats, chat(chats[10].id, "2027-01-01T00:00:00.000Z"));
  assert.equal(updated.chats.length, MAX_STORED_CHATS);
  assert.equal(updated.chats[0].id, chats[10].id);
});

test("delete, rename and search", () => {
  const chats = [chat("a", "2026-01-02T00:00:00.000Z"), chat("b", "2026-01-01T00:00:00.000Z", "What is recursion?")];
  assert.equal(deleteChat(chats, "a").length, 1);
  assert.equal(renameChat(chats, "a", "  Triggers   revision ")[0].title, "Triggers revision");
  assert.equal(renameChat(chats, "a", "   ")[0].title, chats[0].title);
  assert.deepEqual(filterChats(chats, "recursion").map((c) => c.id), ["b"]);
  assert.equal(filterChats(chats, "").length, 2);
  assert.equal(chatUsesCouncil(chats[0]), true);
});

test("workspace round-trip preserves chats incl. council metadata, drops malformed", () => {
  const stored = JSON.parse(JSON.stringify({ chats: [chat("a", "2026-01-01T00:00:00.000Z"), { id: "bad" }, "junk"] }));
  const parsed = parseWorkspaceData(stored);
  assert.equal(parsed.chats.length, 1);
  assert.equal(parsed.chats[0].messages[1].council?.judgedBy, "Qwen (Groq)");
  assert.equal(parsed.chats[0].messages[1].council?.members.length, 2);
});

test("history sidebar collapsed preference parses strictly and toggles", () => {
  assert.equal(parseHistoryCollapsed(true), true);
  assert.equal(parseHistoryCollapsed(false), false);
  assert.equal(parseHistoryCollapsed("true"), false);
  assert.equal(parseHistoryCollapsed(undefined), false);
  assert.equal(toggleHistoryCollapsed(false), true);
  assert.equal(toggleHistoryCollapsed(true), false);
});
