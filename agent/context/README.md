# Colosseum agent context (ICM-style layers)

Interpretable Context Methodology (ICM) principles only — no external
icm-architect repo, no dependency, no copied content. Each layer is a
human-readable folder stating purpose, inputs, and outputs.

Single source of truth at runtime: the TypeScript modules named in
each layer. These markdown files are the interpretable mirror;
`src/lib/agent.test.ts` pins the key facts in both so they cannot
drift silently. Edit the TS first, then mirror here (test enforces).

| ICM layer | Folder | Runtime source |
|---|---|---|
| Identity / role | identity/ | src/lib/agent-knowledge.ts (prompt) |
| Knowledge | knowledge/ | src/lib/agent-knowledge.ts |
| Tools | tools/ | src/lib/agent.ts (AGENT_TOOLS + harness) |
| Memory | memory/ | src/lib/agent-memory.ts |
| Inference | inference/ | src/lib/agent-server.ts + src/app/api/agent/route.ts |
| Evals | evals/ | src/lib/agent.test.ts (scripted fake model) |
| Retrieval (RAG) | tools/ | src/lib/agent-rag.ts (BM25+heading hybrid) |
| Loop + IA | inference/ | src/lib/agent.ts (loop trace, escalation) |
