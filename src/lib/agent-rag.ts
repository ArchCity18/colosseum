import type { AgentSnapshot } from "./agent";

/**
 * Retrieval over the student's own canonical markdown.
 *
 * Honest labelling: this is BM25-style keyword + heading hybrid
 * retrieval (v1), NOT vector/embedding RAG — no embedding provider
 * is in the stack, and private markdown must stay Gemini-only, so
 * chunks are scored locally on the server and only the retrieved
 * excerpts go to Gemini with the agent run. Scope is the snapshot of
 * the signed-in student's own workspace; there is no cross-student
 * index to leak from.
 *
 * Chunking follows document structure: markdown headings (which is
 * how slides/sheets/pages were converted), falling back to
 * paragraph windows. Every hit carries a citation: document +
 * section heading.
 */

export type RagChunk = {
  document: string;
  course: string;
  path: string;
  section: string;
  text: string;
};
export type RagHit = RagChunk & { score: number; citation: string };

export function chunkMarkdown(doc: AgentSnapshot["documents"][number]): RagChunk[] {
  const chunks: RagChunk[] = [];
  let section = doc.displayName;
  let buffer: string[] = [];
  const flush = () => {
    const text = buffer.join("\n").trim();
    if (text.length >= 20) {
      chunks.push({ document: doc.displayName, course: doc.course, path: doc.path, section, text: text.slice(0, 2_000) });
    }
    buffer = [];
  };
  for (const line of doc.markdown.split("\n")) {
    const heading = line.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      flush();
      section = heading[1].trim().slice(0, 160);
      buffer.push(line);
    } else {
      buffer.push(line);
      if (buffer.join("\n").length > 1_800) flush();
    }
  }
  flush();
  return chunks.slice(0, 200);
}

function terms(text: string): string[] {
  // Unicode letters/numbers (Stage 5): non-ASCII course material
  // (accents, Twi, Greek symbols in maths) must be searchable too.
  return text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{1,}/gu) ?? [];
}

/** Corpus bound: retrieval cost stays flat however large the snapshot. */
export const MAX_RAG_CHUNKS = 2_000;

/** BM25 (k1=1.4, b=0.75) with a heading-match boost. */
export function retrieveChunks(snapshot: AgentSnapshot, query: string, limit = 5): RagHit[] {
  const boundedLimit = Math.max(1, Math.min(limit, 10));
  const chunks = snapshot.documents.flatMap(chunkMarkdown).slice(0, MAX_RAG_CHUNKS);
  if (chunks.length === 0) return [];
  const queryTerms = [...new Set(terms(query))];
  if (queryTerms.length === 0) return [];
  const docFreq = new Map<string, number>();
  const chunkTerms = chunks.map((chunk) => terms(chunk.text));
  for (const list of chunkTerms) {
    for (const term of new Set(list)) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }
  const avgLength = chunkTerms.reduce((n, l) => n + l.length, 0) / chunks.length || 1;
  const scored = chunks.map((chunk, index) => {
    const list = chunkTerms[index];
    const freq = new Map<string, number>();
    for (const term of list) freq.set(term, (freq.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of queryTerms) {
      const tf = freq.get(term) ?? 0;
      if (tf === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
      score += idf * ((tf * 2.4) / (tf + 1.4 * (0.25 + 0.75 * (list.length / avgLength))));
      if (chunk.section.toLowerCase().includes(term)) score += 1.5; // heading boost
    }
    return { ...chunk, score: Math.round(score * 100) / 100,
      citation: `[${chunk.document} — ${chunk.section}]` };
  });
  return scored.filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score).slice(0, boundedLimit);
}
