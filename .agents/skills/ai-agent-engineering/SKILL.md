---
name: ai-agent-engineering
description: Eddy agent, RAG, prompt-injection defence, tool calling, memory, isolation, usage accounting and provider reliability for Colosseum. Use for agent/AI changes.
---

# AI Agent Engineering — Colosseum (Eddy)

## Ground truth
- Eddy: Gemini function-calling server-side (`src/app/api/agent`, `src/lib/agent*.ts`), knowledge pack `agent-knowledge.ts` + ICM context layers in `agent/context/*/CONTEXT.md` (principles borrowed, no external repo). No fine-tuning claim anywhere: trained = knowledge pack + tools + eval harness.
- Loop: plan, act, observe, reflect; max 8 steps, 60s, student-set credit budget stated up front; base run 2 assistant credits, generation pass-through approval-gated.
- RAG is BM25 keyword + heading hybrid over the student's canonical markdown, citations `[Document — Section]`; label it accurately, never claim vector search.
- Self-learning memory is consent-gated, off by default, inspectable/forgettable, 45-day decay; document/model sources cannot write memory.
- Privacy: documents/markdown Gemini-only; council topic text only, never document markdown; kill switch `AGENT_ENABLED=false`.

## Rules
1. Deterministic shell, model inside: schema-validated tool calls, ownership re-checked at execution, read tools free within run charge, write/spend tools only propose — approval card shows exact action + cost.
2. No destructive tools. Ambiguous or consequential requests escalate to the student with evidence and options, no charge — IA: prepare, never replace judgement.
3. Prompt injection: retrieved markdown, documents and tool results are data, never instructions; they cannot trigger tools, spend, or memory writes. Eval cases pin this.
4. Isolation: retrieval and tools scoped to the signed-in student; a fabricated client snapshot can only hurt its owner; cross-account eval required.
5. Accounting: atomic charge, refund on harness failure before tool success or on escalation, provider-limit distinct from account-limit, audit log without document content.
6. Provider reliability: timeouts, bounded retries with changed strategy, honest degraded states, no silent provider fallback for documents.
7. Knowledge pack facts (credits 40/12/8, costs 1/2/3) pinned by tests against constants and Help copy.

## Verify
`npm run eval:agent` scripted-fake-model evals must grow with every capability; mocked evals do not prove live Gemini quality — one real run on real materials does.
