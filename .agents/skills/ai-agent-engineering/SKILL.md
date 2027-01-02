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
- Privacy: documents/markdown Gemini-only; council topic text only, never document markdown; kill switch `AGENT_ENABLED` tolerant/fail-closed, revokes issued proposals (local claim + spend header) before charge; structured `agent.run` metrics (stage/error-class/model/steps/charge/latency, no content) from `agent-ops.ts`.

## Rules
1. Deterministic shell, model inside: strict schema-validated tool calls, ownership re-checked at proposal and execution, read tools free within run charge, write/spend tools only propose — approval card shows the exact bound action (all tasks/target/topic/memory, costs, expiry, fingerprint). Approvals are SHA-256-bound (v2, unkeyed — no client secret exists) over canonical params+cost+owner+expiry+provenance, 15-minute TTL, single-use server-side: spend routes get a deterministic approval-derived idempotency key, local writes claim scope `eddy-approval` (migration 0030, POST /api/agent/approval) before executing and settle after; the capped audit log is only a fast-path record and stores kind/counts/provenance + hash, never labels/topics/goal text (`agent-approval.ts`).
2. No destructive tools. Ambiguous or consequential requests escalate to the student with evidence and options, no charge — IA: prepare, never replace judgement.
3. Prompt injection: retrieved markdown, documents, tool results, titles, card fronts and memory are framed untrusted data, never instructions; they cannot trigger tools, spend, or memory writes. Deterministic guards behind the prompt: council topic verbatim-span check, memory instruction-shape rejection, consent-off memory-proposal refusal, after-materials provenance warning on the card. Eval cases pin this.
4. Isolation: retrieval and tools scoped to the signed-in student; a fabricated client snapshot can only hurt its owner; cross-account eval required.
5. Accounting: atomic charge; one `agentChargeDecision` governs refund vs stands (failure/timeout/abort/escalation/budget-refusal before tool success refunds), provider-limit distinct from account-limit, audit log kind/counts only, no labels/topics/goal/document content. Mastery/pacing learn from real quiz/flashcard/planner outcomes (consent-gated, count-only audit).
6. Provider reliability: timeouts, bounded retries with changed strategy, honest degraded states, no silent provider fallback for documents.
7. Knowledge pack facts (credits 40/12/8, costs 1/2/3) pinned by tests against constants and Help copy.

## Verify
`npm run eval:agent` scripted-fake-model evals must grow with every capability; mocked evals do not prove live Gemini quality — one real run on real materials does. Live eval `npm run eval:agent:live` is opt-in only (caps required, never CI; docs/eddy-live-eval.md). Rendered panel/approval/guide a11y tests in `eddy-rendered.test.tsx`.
