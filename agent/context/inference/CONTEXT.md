# Inference
Purpose: model routing, budgets, timeouts, fallback honesty.
Routing: agent + documents Gemini only; no silent provider switch
for documents. Council text-only rules unchanged.
Budgets: base run 2 assistant credits charged atomically, refunded
if harness/model fails before any tool success; max 8 steps;
60s run timeout; max 4 proposed document credits per run;
student-set assistant budget enforced before proposals execute.
Tool calls are schema-validated before execution; invalid calls are
fed back as errors for recovery. Kill switch: AGENT_ENABLED=false.
Observability logs status/steps/costs only, never content.
Loop engineering: plan -> act -> observe -> reflect, max 8 steps,
one reflection retry with changed strategy, termination on answer /
approval proposal / budget refusal / step cap / timeout / escalation.
IA: classify request+risk first; escalate ambiguous/consequential
choices with evidence + options; confidence + citations on answers;
prepare-not-replace; student override always; no grade prediction.
