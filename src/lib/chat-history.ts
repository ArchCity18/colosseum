import type { CouncilInfo } from "./council";
import type { DocumentKind } from "./document-markdown";

/**
 * Assistant chat history, stored account-scoped in the browser workspace
 * (same pattern as decks/textbooks — no database migration). History
 * lives in this browser for this account; clearing browser data removes
 * it. Capped so it can never crowd out the rest of the workspace.
 */

/** Photo attached to a user message: thumbnail + canonical markdown. */
export type ChatPhotoAttachment = {
  /** Small JPEG data URL (<=320px) so history shows the original. */
  thumbnail: string;
  /** Markdown extracted once by Gemini vision; answers read this. */
  markdown: string;
  kind: DocumentKind;
  confidence: number;
  tokenEstimate: number;
  sourceTokenEstimate: number;
};

export type LocalChatMessage = {
  role: "user" | "model";
  content: string;
  council?: CouncilInfo;
  attachment?: ChatPhotoAttachment;
};

export type LocalChat = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: LocalChatMessage[];
};

export const MAX_STORED_CHATS = 50;
/** Soft byte budget for all stored chats together (~1.5 MB of JSON). */
export const MAX_CHAT_HISTORY_BYTES = 1_500_000;

export function chatTitleFromMessages(messages: LocalChatMessage[]): string {
  const first = messages.find((message) => message.role === "user")?.content ?? "";
  const clean = first.replace(/\s+/g, " ").trim();
  if (!clean) return "New chat";
  if (clean.length <= 56) return clean;
  const cut = clean.slice(0, 56);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 24 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export function chatUsesCouncil(chat: LocalChat): boolean {
  return chat.messages.some((message) => Boolean(message.council));
}

function chatBytes(chat: LocalChat): number {
  return JSON.stringify(chat).length;
}

/**
 * Insert or replace a chat, newest first. Prunes beyond the count cap
 * and the byte budget, oldest first — but never the chat just saved.
 * Returns the pruned list and whether anything was dropped.
 */
export function upsertChat(
  chats: LocalChat[],
  chat: LocalChat
): { chats: LocalChat[]; pruned: boolean } {
  const rest = chats.filter((item) => item.id !== chat.id);
  let next = [chat, ...rest].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  let pruned = false;
  if (next.length > MAX_STORED_CHATS) {
    pruned = true;
    next = next.slice(0, MAX_STORED_CHATS);
  }
  let total = next.reduce((sum, item) => sum + chatBytes(item), 0);
  while (total > MAX_CHAT_HISTORY_BYTES && next.length > 1) {
    const dropped = next[next.length - 1];
    if (dropped.id === chat.id) break;
    total -= chatBytes(dropped);
    next = next.slice(0, -1);
    pruned = true;
  }
  return { chats: next, pruned };
}

export function deleteChat(chats: LocalChat[], id: string): LocalChat[] {
  return chats.filter((chat) => chat.id !== id);
}

export function renameChat(chats: LocalChat[], id: string, title: string): LocalChat[] {
  const clean = title.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!clean) return chats;
  return chats.map((chat) => (chat.id === id ? { ...chat, title: clean } : chat));
}

export function filterChats(chats: LocalChat[], query: string): LocalChat[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return chats;
  return chats.filter(
    (chat) =>
      chat.title.toLowerCase().includes(needle) ||
      chat.messages.some((message) => message.content.toLowerCase().includes(needle))
  );
}

/** Desktop history-sidebar preference, persisted in the account workspace. */
export function parseHistoryCollapsed(value: unknown): boolean {
  return value === true;
}

export function toggleHistoryCollapsed(collapsed: boolean): boolean {
  return !collapsed;
}
